import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { mysqlConnectionOptions } from "../src/mysql/config.js";
import { verifySchema } from "../src/mysql/schema.js";

const hosted = { ERMES_HOSTED: "vercel", ERMES_MYSQL_HOST: "mysql.example.invalid",
  ERMES_MYSQL_PORT: "3306", ERMES_MYSQL_USER: "runtime", ERMES_MYSQL_DATABASE: "ermes",
  MYSQL_PASSWORD: "fictional-test-only" };

test("hospedagem exige credenciais explícitas, hostname e TLS verificado", () => {
  const options = mysqlConnectionOptions(hosted);
  assert.equal(options.ssl.rejectUnauthorized, true);
  assert.equal(options.ssl.verifyIdentity, true);
  assert.equal(options.ssl.minVersion, "TLSv1.2");
  assert.throws(() => mysqlConnectionOptions({ ...hosted, ERMES_MYSQL_HOST: "127.0.0.1" }), /hostname TLS/);
  assert.throws(() => mysqlConnectionOptions({ ...hosted, MYSQL_PASSWORD: "" }), /incompleta/);
  assert.throws(() => mysqlConnectionOptions({ ...hosted, ERMES_MYSQL_PORT: "" }), /incompleta/);
  assert.throws(() => mysqlConnectionOptions({ ...hosted, ERMES_MYSQL_TLS_CA_BASE64: "ZmFrZQ==" }), /CA TLS/);
  assert.equal(mysqlConnectionOptions({ MYSQL_PASSWORD: "local" }).ssl, undefined);
});

test("entrada hospedada falha antes de abrir banco sem chave criptográfica", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", "import('./api/index.js')"],
    { cwd: new URL("..", import.meta.url), env: { ...process.env, NODE_ENV: "production",
      ERMES_CONFIRMATION_CODE_KEY: "" }, encoding: "utf8", timeout: 3000 });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ERMES_CONFIRMATION_CODE_KEY/);
});

test("mesma chave hospedada decifra códigos entre processos sem arquivo local", () => {
  const key = randomBytes(32).toString("base64url");
  const env = { ...process.env, ERMES_HOSTED: "vercel", ERMES_CONFIRMATION_CODE_KEY: key };
  const encrypted = spawnSync(process.execPath, ["--input-type=module", "-e",
    "import {encryptConfirmationCode} from './src/security.js'; process.stdout.write(encryptConfirmationCode('123456'))"],
  { cwd: new URL("..", import.meta.url), env, encoding: "utf8" });
  assert.equal(encrypted.status, 0);
  const decrypted = spawnSync(process.execPath, ["--input-type=module", "-e",
    "import {decryptConfirmationCode} from './src/security.js'; let value=''; for await(const chunk of process.stdin) value+=chunk; process.stdout.write(decryptConfirmationCode(value))"],
  { cwd: new URL("..", import.meta.url), env, input: encrypted.stdout, encoding: "utf8" });
  assert.equal(decrypted.status, 0);
  assert.equal(decrypted.stdout, "123456");
});

test("modo hospedado só verifica esquema completo e checksum", async () => {
  const files = await Promise.all(["tables.sql", "indexes.sql", "triggers.sql", "functions.sql"]
    .map(name => readFile(new URL(`../src/mysql/${name}`, import.meta.url), "utf8")));
  const { createHash } = await import("node:crypto");
  const checksum = createHash("sha256").update(files.join("\n")).digest("hex");
  let writes = 0;
  const connection = { async query(sql) {
    if (/CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|GET_LOCK/i.test(sql)) writes++;
    if (sql.includes("SELECT DATABASE()")) return [[{ name: "ermes", collation: "utf8mb4_0900_bin", version: "8.4.7" }]];
    if (sql.includes("FROM ermes_schema")) return [[{ checksum, ready: 1 }]];
    if (sql.includes("information_schema.tables")) return [[...files[0].matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map(([, name]) => ({ name }))];
    if (sql.includes("information_schema.statistics")) return [[...files[1].matchAll(/CREATE (?:UNIQUE )?INDEX (\w+)\s+ON\s+(\w+)/g)]
      .map(([, indexName, tableName]) => ({ tableName, indexName }))];
    if (sql.includes("information_schema.triggers")) return [[...files[2].matchAll(/CREATE TRIGGER (\w+)/g)].map(([, name]) => ({ name }))];
    if (sql.includes("information_schema.routines")) return [[...files[3].matchAll(/CREATE FUNCTION (\w+)/g)].map(([, name]) => ({ name }))];
    throw new Error(`Consulta inesperada: ${sql}`);
  } };
  await verifySchema(connection);
  assert.equal(writes, 0);
  const incomplete = { query: async sql => sql.includes("information_schema.triggers") ? [[]] : connection.query(sql) };
  await assert.rejects(verifySchema(incomplete), /incompleto/);
});

test("roteamento e empacotamento incluem frontend, worker e DDL", async () => {
  const config = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url)));
  assert.equal(config.buildCommand, "npm run check:vercel");
  assert.equal(config.rewrites[0].destination, "/api/index.js");
  assert.equal(config.functions["api/index.js"].maxDuration, 60);
  for (const required of ["public/**", "src/mysql/worker.js", "src/mysql/*.sql"]) {
    assert.ok(config.functions["api/index.js"].includeFiles.includes(required));
  }
});
