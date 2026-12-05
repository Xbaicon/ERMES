import { workerData } from "node:worker_threads";
import mysql from "mysql2/promise";
import { initializeSchema } from "./schema.js";
import { mysqlQuery } from "./dialect.js";

const { port, signal } = workerData;
let connection;
let fatalError;
async function query(statement, params) {
  if (!params.length) return connection.query(statement);
  try {
    return await connection.execute(statement, params);
  } catch (error) {
    // O servidor rejeitou a preparação após uma mudança de metadados, antes do DML.
    if (error.code !== "ER_NEED_REPREPARE") throw error;
    connection.unprepare(statement);
    return connection.execute(statement, params);
  }
}

async function execute({ method, sql, params }) {
  if (fatalError) throw fatalError;
  if (method === "open") {
    connection = await mysql.createConnection({
      host: process.env.ERMES_MYSQL_HOST || "127.0.0.1",
      port: Number(process.env.ERMES_MYSQL_PORT || 3307),
      user: process.env.ERMES_MYSQL_USER || "ermes",
      database: process.env.ERMES_MYSQL_DATABASE || "ermes_demo",
      password: process.env.MYSQL_PASSWORD,
      dateStrings: true, decimalNumbers: true, supportBigNumbers: true,
      charset: "utf8mb4", timezone: "Z",
    });
    connection.on("error", error => { fatalError = error; });
    await connection.query("SET NAMES utf8mb4 COLLATE utf8mb4_0900_bin");
    await connection.query("SET SESSION sql_mode=CONCAT_WS(',', NULLIF(@@sql_mode, ''), 'PIPES_AS_CONCAT', 'STRICT_ALL_TABLES')");
    await connection.query("SET time_zone='+00:00'");
    await connection.query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
    await initializeSchema(connection);
    return;
  }
  if (method === "close") return connection.end();
  if (sql === "BEGIN IMMEDIATE") {
    await connection.beginTransaction();
    try {
      await connection.query("SELECT id FROM ermes_schema WHERE id=1 FOR UPDATE");
    } catch (error) {
      await connection.rollback();
      throw error;
    }
    return;
  }
  if (method === "exec") { await connection.query(sql); return; }
  // MySQL tentaria executar gatilhos UPDATE mesmo num upsert sem mudanças.
  // Ignore exclusivamente a colisão da chave especificada pelo comando original.
  const conflict = /\s+ON CONFLICT\(([\w, ]+)\) DO NOTHING\s*$/i.exec(sql);
  const statement = mysqlQuery(conflict ? sql.slice(0, conflict.index) : sql);
  let rows;
  try {
    [rows] = await query(statement, params);
  } catch (error) {
    if (conflict && error.code === "ER_DUP_ENTRY") {
      const fields = conflict[1].split(",").map(column => column.trim()).join(",");
      const expected = { idempotency_key: "idempotency_key", "order_id,quote_generation": "PRIMARY",
        "order_id,version": "PRIMARY", "period_id,courier_id,captured_at,latitude,longitude": "period_id" }[fields];
      if (expected && error.message.endsWith(`.${expected}'`)) return { changes: 0, lastInsertRowid: 0 };
    }
    throw error;
  }
  if (method === "get") return rows[0];
  if (method === "all") return rows;
  return { changes: rows.affectedRows, lastInsertRowid: rows.insertId };
}

port.on("message", async request => {
  let response;
  try {
    response = { value: await execute(request) };
  } catch (error) {
    response = { error: { message: error.message, code: error.code, errno: error.errno } };
  }
  port.postMessage(response);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});
