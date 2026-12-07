import { workerData } from "node:worker_threads";
import mysql from "mysql2/promise";
import { initializeSchema, verifySchema } from "./schema.js";
import { mysqlConnectionOptions } from "./config.js";
import { mysqlQuery } from "./dialect.js";

const { port, signal } = workerData;
let connection;
let fatalError;
let transactionOpen = false;
async function openConnection() {
  let candidate;
  let candidateError;
  try {
    candidate = await mysql.createConnection(mysqlConnectionOptions());
    candidate.on("error", error => {
      if (connection === candidate) fatalError = error;
      else candidateError = error;
    });
    await candidate.query("SET NAMES utf8mb4 COLLATE utf8mb4_0900_bin");
    await candidate.query("SET SESSION sql_mode=CONCAT_WS(',', NULLIF(@@sql_mode, ''), 'PIPES_AS_CONCAT', 'STRICT_ALL_TABLES')");
    await candidate.query("SET time_zone='+00:00'");
    await candidate.query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
    if (process.env.ERMES_HOSTED === "vercel") {
      const [[tls]] = await candidate.query("SHOW STATUS LIKE 'Ssl_cipher'");
      if (!tls?.Value) throw new Error("Conexão MySQL hospedada sem TLS.");
      await verifySchema(candidate);
    } else await initializeSchema(candidate);
    if (candidateError) throw candidateError;
    const previous = connection;
    connection = candidate;
    fatalError = undefined;
    if (previous) {
      previous.removeAllListeners("error");
      previous.destroy();
    }
  } catch (error) {
    if (candidate) {
      candidate.removeAllListeners("error");
      candidate.destroy();
    }
    fatalError = error;
    throw error;
  }
}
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
  if (method === "open") {
    await openConnection();
    return;
  }
  if (fatalError && !transactionOpen && method !== "close") await openConnection();
  if (fatalError) throw fatalError;
  if (method === "close") return connection.end();
  if (sql === "BEGIN IMMEDIATE") {
    await connection.beginTransaction();
    transactionOpen = true;
    try {
      await connection.query("SELECT id FROM ermes_schema WHERE id=1 FOR UPDATE");
    } catch (error) {
      await connection.rollback();
      transactionOpen = false;
      throw error;
    }
    return;
  }
  if (method === "exec") {
    await connection.query(sql);
    if (sql === "COMMIT" || sql === "ROLLBACK") transactionOpen = false;
    return;
  }
  // MySQL tentaria executar gatilhos UPDATE mesmo num upsert sem mudanças.
  // Ignore exclusivamente a colisão da chave especificada pelo comando original.
  const conflict = /\s+ON CONFLICT\(([\w, ]+)\) DO NOTHING\s*$/i.exec(sql);
  const statement = mysqlQuery(conflict ? sql.slice(0, conflict.index) : sql);
  let rows;
  try {
    [rows] = await query(statement, params);
  } catch (error) {
    if (["PROTOCOL_CONNECTION_LOST", "ECONNRESET", "EPIPE"].includes(error.code)) fatalError = error;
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
    if (error.fatal || ["PROTOCOL_CONNECTION_LOST", "ECONNRESET", "EPIPE"].includes(error.code)) {
      fatalError = error;
    }
    response = { error: { message: error.message, code: error.code, errno: error.errno } };
  }
  port.postMessage(response);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});
