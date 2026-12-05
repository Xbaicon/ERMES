import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mysql from "mysql2/promise";
import { DELIVERY_STATES } from "../../src/deliveries.js";

const pool = mysql.createPool({
  host: "127.0.0.1",
  port: Number(process.env.ERMES_MYSQL_PORT || 3307),
  database: "ermes_demo",
  user: "ermes",
  password: process.env.MYSQL_PASSWORD,
  connectionLimit: 2,
});
const suffix = randomUUID().replaceAll("-", "");

async function verifyDeliveries(writer) {
  const table = `probe_deliveries_${suffix}`;
  await writer.query(`CREATE TABLE ${table} (
    id BIGINT PRIMARY KEY,
    courier_id BIGINT,
    status VARCHAR(40) NOT NULL,
    active_courier_id BIGINT GENERATED ALWAYS AS (
      CASE WHEN status NOT IN ('completed', 'cancelled', 'returned') THEN courier_id END
    ) STORED,
    UNIQUE KEY one_active_delivery_per_courier (active_courier_id)
  ) ENGINE=InnoDB`);
  const accept = (connection, deliveryId, courierId) => connection.execute(
    `UPDATE ${table} SET courier_id = ?, status = ?
     WHERE id = ? AND status = ? AND courier_id IS NULL`,
    [courierId, DELIVERY_STATES.HEADING_TO_PICKUP, deliveryId, DELIVERY_STATES.AVAILABLE],
  );
  try {
    await writer.execute(`INSERT INTO ${table} (id, status) VALUES (1, ?), (2, ?)`,
      [DELIVERY_STATES.AVAILABLE, DELIVERY_STATES.AVAILABLE]);
    await writer.beginTransaction();
    const [first] = await accept(writer, 1, 101);
    assert.equal(first.affectedRows, 1);
    // A segunda conexão precisa encontrar a linha efetivamente travada pela primeira.
    await assert.rejects(pool.query(`SELECT id FROM ${table} WHERE id = 1 FOR UPDATE NOWAIT`),
      { code: "ER_LOCK_NOWAIT" });
    const [[second]] = await Promise.all([accept(pool, 1, 102), writer.commit()]);
    assert.equal(second.affectedRows, 0);
    const [[accepted]] = await writer.query(`SELECT courier_id FROM ${table} WHERE id = 1`);
    assert.equal(accepted.courier_id, 101);
    await assert.rejects(accept(pool, 2, 101), { code: "ER_DUP_ENTRY" });
    await writer.execute(`UPDATE ${table} SET status = ? WHERE id = 1`, [DELIVERY_STATES.COMPLETED]);
    const [next] = await accept(pool, 2, 101);
    assert.equal(next.affectedRows, 1);
    console.log("OK — aceite exclusivo e uma entrega ativa por motoboy até o encerramento.");
  } finally {
    await writer.rollback();
    await writer.query(`DROP TABLE ${table}`);
  }
}

async function verifyPayments(writer) {
  const table = `probe_payments_${suffix}`;
  await writer.query(`CREATE TABLE ${table} (
    idempotency_key VARCHAR(128) PRIMARY KEY,
    amount_cents BIGINT NOT NULL CHECK (amount_cents BETWEEN 0 AND 9007199254740991)
  ) ENGINE=InnoDB`);
  const insert = (connection, key, cents) => connection.execute(
    `INSERT INTO ${table} (idempotency_key, amount_cents) VALUES (?, ?)`, [key, cents],
  );
  try {
    await writer.beginTransaction();
    await insert(writer, "payment:1:products", 1990);
    await insert(writer, "payment:1:freight", 550);
    await writer.commit();
    await assert.rejects(insert(pool, "payment:1:products", 1990), { code: "ER_DUP_ENTRY" });
    // Um frete inválido deve desfazer também o lançamento de produtos do mesmo pedido.
    await writer.beginTransaction();
    await insert(writer, "payment:2:products", 4990);
    await assert.rejects(insert(writer, "payment:2:freight", -1), { code: "ER_CHECK_CONSTRAINT_VIOLATED" });
    await writer.rollback();
    const [rows] = await pool.query(`SELECT idempotency_key, amount_cents FROM ${table} ORDER BY idempotency_key`);
    assert.deepEqual(rows.map(row => [row.idempotency_key, row.amount_cents]),
      [["payment:1:freight", 550], ["payment:1:products", 1990]]);
    console.log("OK — valores em centavos, pagamento duplicado bloqueado e rollback dos lançamentos incompletos.");
  } finally {
    await writer.rollback();
    await writer.query(`DROP TABLE ${table}`);
  }
}

try {
  const writer = await pool.getConnection();
  try {
    const [[server]] = await writer.query(`SELECT VERSION() AS version,
      @@default_storage_engine AS engine, @@collation_database AS collation`);
    assert.match(server.version, /^8\.4\./);
    assert.equal(server.engine, "InnoDB");
    assert.equal(server.collation, "utf8mb4_0900_bin");
    console.log(`MySQL ${server.version} · ${server.engine} · ${server.collation}`);
    await verifyDeliveries(writer);
    await verifyPayments(writer);
  } finally {
    writer.release();
  }
} finally {
  await pool.end();
}
