import test from "node:test";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import { initializeSchema, verifySchema } from "../../src/mysql/schema.js";

test("runtime hospedado verifica esquema real sem DDL", async () => {
  const connection = await mysql.createConnection({ host: process.env.ERMES_MYSQL_HOST,
    port: Number(process.env.ERMES_MYSQL_PORT), user: process.env.ERMES_MYSQL_USER,
    password: process.env.MYSQL_PASSWORD, database: process.env.ERMES_MYSQL_DATABASE });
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
