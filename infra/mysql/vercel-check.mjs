import test from "node:test";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import { initializeSchema, verifySchema } from "../../src/mysql/schema.js";
import { openMysql } from "../../src/mysql/connection.js";

const options = { host: process.env.ERMES_MYSQL_HOST,
  port: Number(process.env.ERMES_MYSQL_PORT), user: process.env.ERMES_MYSQL_USER,
  password: process.env.MYSQL_PASSWORD, database: process.env.ERMES_MYSQL_DATABASE };

test("runtime hospedado verifica esquema real sem DDL", async () => {
  const connection = await mysql.createConnection(options);
  try {
    await initializeSchema(connection);
    const readOnly = { query: sql => {
      assert.match(sql, /^(SELECT|SHOW) /);
      return connection.query(sql);
    } };
    await verifySchema(readOnly);
    await connection.query("UPDATE ermes_schema SET ready=false WHERE id=1");
    await assert.rejects(verifySchema(readOnly), /incompleto/);
    await connection.query("UPDATE ermes_schema SET ready=true WHERE id=1");
    await verifySchema(readOnly);
  } finally {
    await connection.end();
  }
});

test("reconexão ociosa recupera a sessão sem repetir o comando interrompido", async () => {
  const admin = await mysql.createConnection(options);
  const database = openMysql();
  try {
    const { id } = database.prepare("SELECT CONNECTION_ID() AS id").get();
    await admin.query(`KILL CONNECTION ${Number(id)}`);
    // O erro de desconexão pode chegar antes ou durante a primeira consulta.
    try { database.prepare("SELECT 1 AS value").get(); } catch { /* A chamada falhou sem repetição automática. */ }
    assert.equal(database.prepare("SELECT 1 AS value").get().value, 1);
    assert.notEqual(database.prepare("SELECT CONNECTION_ID() AS id").get().id, id);
  } finally {
    try { database.close(); } catch { /* A sessão já pode ter sido encerrada. */ }
    await admin.end();
  }
});

test("desconexão em transação bloqueia recuperação e não repete COMMIT ambíguo", async () => {
  const admin = await mysql.createConnection(options);
  const database = openMysql();
  try {
    database.exec("BEGIN IMMEDIATE");
    const { id } = database.prepare("SELECT CONNECTION_ID() AS id").get();
    await admin.query(`KILL CONNECTION ${Number(id)}`);
    assert.throws(() => database.exec("COMMIT"));
    assert.throws(() => database.prepare("SELECT 1 AS value").get());
  } finally {
    try { database.close(); } catch { /* Resultado da transação permanece indeterminado. */ }
    await admin.end();
  }
});
