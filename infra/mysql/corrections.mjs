import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { Worker } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import mysql from "mysql2/promise";
import { initializeSchema } from "../../src/mysql/schema.js";
import { hashToken } from "../../src/security.js";

const connectionOptions = {
  host: process.env.ERMES_MYSQL_HOST, port: Number(process.env.ERMES_MYSQL_PORT),
  user: process.env.ERMES_MYSQL_USER, password: process.env.MYSQL_PASSWORD,
  database: process.env.ERMES_MYSQL_DATABASE,
};
const connect = () => mysql.createConnection(connectionOptions);

test("MYSQL-003 detecta objetos ausentes e retoma instalação incompleta sem perder dados", async () => {
  const connection = await connect();
  try {
    await initializeSchema(connection);
    await connection.query("INSERT INTO companies (name, cnpj, email) VALUES ('Teste', '00000000000191', 'teste@ermes.local')");
    const objects = [
      ["DROP TABLE freight_location_candidates", "freight_location_candidates"],
      ["DROP INDEX financial_entries_party_company ON financial_entries", "financial_entries.financial_entries_party_company"],
      ["DROP TRIGGER delivery_retained_evidence_delete", "delivery_retained_evidence_delete"],
      ["DROP FUNCTION is_canonical_timestamp", "is_canonical_timestamp"],
    ];
    for (const [drop, name] of objects) {
      await connection.query(drop);
      await assert.rejects(initializeSchema(connection), error =>
        error.message.includes("Esquema MySQL incompleto") && error.message.includes(name));
      assert.equal((await connection.query("SELECT ready FROM ermes_schema WHERE id=1"))[0][0].ready, 1);
      await connection.query("UPDATE ermes_schema SET ready=false WHERE id=1");
      await initializeSchema(connection);
      assert.equal((await connection.query("SELECT ready FROM ermes_schema WHERE id=1"))[0][0].ready, 1);
    }
    await initializeSchema(connection);
    assert.equal((await connection.query("SELECT COUNT(*) AS n FROM companies WHERE email='teste@ermes.local'"))[0][0].n, 1);
    const [[version]] = await connection.query("SELECT checksum FROM ermes_schema WHERE id=1");
    await connection.query("UPDATE ermes_schema SET checksum=REPEAT('0',64) WHERE id=1");
    await assert.rejects(initializeSchema(connection), /requer uma migração de esquema/);
    await connection.execute("UPDATE ermes_schema SET checksum=? WHERE id=1", [version.checksum]);
  } finally {
    await connection.end();
  }
});

function startPosition(port, deliveryId, cookie, body, periodId) {
  let response;
  const result = new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: "127.0.0.1", port, method: "POST",
      path: `/api/courier/deliveries/${deliveryId}/positions`,
      headers: { Cookie: cookie, "Content-Type": "application/json",
        "X-ERMES-Tracking-Period": String(periodId) } }, res => {
      res.resume();
      res.once("end", () => resolve(res.statusCode));
    });
    req.once("error", reject);
    response = req;
  });
  response.write(JSON.stringify(body).slice(0, 12));
  response.flushHeaders();
  return { finish: () => response.end(JSON.stringify(body).slice(12)), result };
}

async function waitForControlLock(connection) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const [rows] = await connection.query("SHOW PROCESSLIST");
    if (rows.some(row => row.db === process.env.ERMES_MYSQL_DATABASE
      && String(row.Info).includes("SELECT id FROM ermes_schema WHERE id=1 FOR UPDATE"))) return;
    await delay(10);
  }
  throw new Error("A segunda instância não aguardou o bloqueio de transação.");
}

test("MYSQL-006 serializa logout com posição e rejeita sessão revogada ou expirada", async t => {
  const setup = await connect();
  t.after(async () => setup.end());
  const [company] = await setup.query("INSERT INTO companies(name,cnpj,email) VALUES('Outra empresa','00000000000192','outra@ermes.local')");
  const [client] = await setup.query("INSERT INTO users(role,full_name,email,password_hash) VALUES('client','Cliente','cliente@ermes.local','hash')");
  const [courier] = await setup.execute("INSERT INTO users(company_id,role,full_name,email,password_hash) VALUES(?,'courier','Motoboy','motoboy@ermes.local','hash')", [company.insertId]);
  await setup.execute("INSERT INTO couriers(user_id,vehicle_type) VALUES(?,'motorcycle')", [courier.insertId]);
  const [order] = await setup.execute("INSERT INTO orders(client_id,company_id) VALUES(?,?)", [client.insertId, company.insertId]);
  const [delivery] = await setup.execute("INSERT INTO deliveries(order_id,courier_id,status) VALUES(?,?,'heading_to_pickup')", [order.insertId, courier.insertId]);
  const [period] = await setup.execute("INSERT INTO delivery_tracking_periods(delivery_id,courier_id,started_at) VALUES(?,?,?)",
    [delivery.insertId, courier.insertId, new Date(Date.now() - 2000).toISOString()]);
  const session = async token => setup.execute("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,'2030-01-01 00:00:00')", [hashToken(token), courier.insertId]);
  await session("audit-valid");
  const worker = new Worker(new URL("../../tests/fixtures/independent-server.js", import.meta.url));
  t.after(async () => worker.terminate());
  const [port] = await once(worker, "message");
  const url = `http://127.0.0.1:${port}`;
  const cookie = token => `ermes_session=${token}`;
  const post = (token, latitude) => fetch(`${url}/api/courier/deliveries/${delivery.insertId}/positions`, {
    method: "POST", headers: { Cookie: cookie(token), "Content-Type": "application/json",
      "X-ERMES-Tracking-Period": String(period.insertId) },
    body: JSON.stringify({ latitude, longitude: -38.5, capturedAt: new Date().toISOString() }),
  });
  const count = async () => Number((await setup.execute("SELECT COUNT(*) AS n FROM delivery_tracking_positions WHERE delivery_id=?", [delivery.insertId]))[0][0].n);
  assert.equal((await post("audit-valid", -12.9)).status, 201);
  assert.equal(await count(), 1);

  const held = await connect();
  try {
    await held.beginTransaction();
    await held.query("SELECT id FROM ermes_schema WHERE id=1 FOR UPDATE");
    const [authorized] = await held.execute("SELECT u.id FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>CURRENT_TIMESTAMP", [hashToken("audit-valid")]);
    assert.equal(authorized.length, 1);
    let logoutFinished = false;
    const logout = fetch(`${url}/api/auth/logout`, { method: "POST", headers: { Cookie: cookie("audit-valid") } })
      .then(response => { logoutFinished = true; return response; });
    await waitForControlLock(setup);
    assert.equal(logoutFinished, false);
    const stamp = new Date().toISOString();
    await held.execute("INSERT INTO delivery_tracking_positions(delivery_id,period_id,courier_id,latitude,longitude,captured_at,received_at) VALUES(?,?,?,?,?,?,?)",
      [delivery.insertId, period.insertId, courier.insertId, -12.8, -38.5, stamp, stamp]);
    await held.commit();
    assert.equal((await logout).status, 200);
    assert.equal(await count(), 2);
    assert.equal((await post("audit-valid", -12.7)).status, 401);
    assert.equal(await count(), 2);
  } finally {
    await held.rollback();
    await held.end();
  }

  await session("audit-revoked");
  const delayed = startPosition(port, delivery.insertId, cookie("audit-revoked"),
    { latitude: -12.6, longitude: -38.5, capturedAt: new Date().toISOString() }, period.insertId);
  assert.equal((await fetch(`${url}/api/auth/logout`, { method: "POST", headers: { Cookie: cookie("audit-revoked") } })).status, 200);
  delayed.finish();
  assert.equal(await delayed.result, 401);
  assert.equal(await count(), 2);

  await session("audit-expired");
  const expiring = startPosition(port, delivery.insertId, cookie("audit-expired"),
    { latitude: -12.5, longitude: -38.5, capturedAt: new Date().toISOString() }, period.insertId);
  await setup.execute("UPDATE sessions SET expires_at='2000-01-01 00:00:00' WHERE token_hash=?", [hashToken("audit-expired")]);
  expiring.finish();
  assert.equal(await expiring.result, 401);
  assert.equal(await count(), 2);
});
