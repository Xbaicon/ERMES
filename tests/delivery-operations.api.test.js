import test from "node:test";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const destination = JSON.stringify({
  postalCode: "01001000", state: "SP", city: "São Paulo", neighborhood: "Centro",
  street: "Rua Um", number: "10", complement: "",
});

test("acompanhamento operacional completo de entregas", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "ermes-delivery-operations-"));
  process.env.ERMES_DB_PATH = join(directory, "test.sqlite");
  process.env.NODE_ENV = "production";
  const { server, startServer } = await import(`../src/server.js?deliveries=${Date.now()}`);
  const { db, transaction } = await import("./fixtures/database.js");
  const { hashPassword } = await import("../src/security.js");
  const { createDeliveryForEligibleOrderInTransaction } = await import("../src/delivery-creation.js");
  const { createDeliveryAttemptInTransaction } = await import("../src/delivery-attempts.js");
  const { createDeliveryOccurrenceInTransaction } = await import("../src/delivery-occurrences.js");
  const { clientAddressEvidence } = await import("../src/client-address-evidence.js");
  const { systemAddressEvidence, SYSTEM_ADDRESS_PERSISTENT_SQL, isSystemAddressBlocked,
    canonicalSystemAddress } =
    await import("../src/system-address-evidence.js");
  const { recordPaymentInTransaction } = await import("../src/finance.js");
  await startServer(0);
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, { cookie, method = "GET", body } = {}) => fetch(base + path, {
    method, headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const passwordHash = hashPassword("Senha123!");
  const company1 = Number(db.prepare("INSERT INTO companies (name, cnpj, email, address_json) VALUES (?, ?, ?, ?)")
    .run("Empresa 1", "11222333000181", "e1@ermes.local", destination).lastInsertRowid);
  const company2 = Number(db.prepare("INSERT INTO companies (name, cnpj, email, address_json) VALUES (?, ?, ?, ?)")
    .run("Empresa 2", "22333444000181", "e2@ermes.local", destination).lastInsertRowid);
  const user = (role, email, companyId = null) => Number(db.prepare(`INSERT INTO users
    (company_id, role, company_profile, full_name, email, password_hash) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(companyId, role, role === "company" ? "RESPONSAVEL" : null, email, email, passwordHash).lastInsertRowid);
  const client1 = user("client", "cliente1@ermes.local");
  const client2 = user("client", "cliente2@ermes.local");
  const companyUser1 = user("company", "empresa1@ermes.local", company1);
  const companyUser2 = user("company", "empresa2@ermes.local", company2);
  const courier1 = user("courier", "motoboy1@ermes.local", company1);
  const courier2 = user("courier", "motoboy2@ermes.local", company1);
  const offlineCourier = user("courier", "offline@ermes.local", company1);
  const otherCourier = user("courier", "outro@ermes.local", company2);
  const indexCourier = user("courier", "indice@ermes.local", company1);
  for (const id of [courier1, courier2, otherCourier, indexCourier]) {
    db.prepare(`INSERT INTO couriers
      (user_id, vehicle_type, vehicle_identifier, plate, is_online)
      VALUES (?, 'motorcycle', 'Moto vermelha', 'ABC1D23', 1)`).run(id);
  }
  db.prepare("INSERT INTO couriers (user_id, vehicle_type, is_online) VALUES (?, 'motorcycle', 0)").run(offlineCourier);
  db.prepare(`INSERT INTO client_default_addresses
    (client_id, postal_code, state, city, neighborhood, street, number)
    VALUES (?, '01001000', 'SP', 'São Paulo', 'Centro', 'Rua Um', '10')`).run(client1);
  const product = Number(db.prepare(`INSERT INTO products
    (company_id, name, price_cents, unit_weight_kg) VALUES (?, 'Produto', 1000, 1)`)
    .run(company1).lastInsertRowid);

  async function login(email) {
    const response = await request("/api/auth/login", { method: "POST", body: { email, password: "Senha123!" } });
    assert.equal(response.status, 200);
    return response.headers.get("set-cookie").split(";")[0];
  }
  const cookies = {
    client1: await login("cliente1@ermes.local"), client2: await login("cliente2@ermes.local"),
    company1: await login("empresa1@ermes.local"), company2: await login("empresa2@ermes.local"),
    courier1: await login("motoboy1@ermes.local"), courier2: await login("motoboy2@ermes.local"),
    offline: await login("offline@ermes.local"), otherCourier: await login("outro@ermes.local"),
  };
  function createDelivery(companyId = company1, clientId = client1, withStoredItem = false,
    freightCents = null, destinationJson = destination) {
    const recipient = JSON.stringify({ type: "self",
      name: db.prepare("SELECT full_name AS fullName FROM users WHERE id = ?").get(clientId).fullName });
    const orderId = Number(db.prepare(`INSERT INTO orders
      (client_id, company_id, status, destination_snapshot_json, recipient_snapshot_json, items_total_cents,
       freight_total_cents, payment_status, payment_paid_at, confirmed_at)
      VALUES (?, ?, 'confirmed', ?, ?, 1000, ?, 'paid', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
      .run(clientId, companyId, destinationJson, recipient, freightCents).lastInsertRowid);
    if (withStoredItem) {
      db.prepare(`INSERT INTO order_items
        (order_id, product_id, quantity, unit_price_cents, unit_weight_kg)
        VALUES (?, ?, 1, 1000, 1)`).run(orderId, product);
    }
    return transaction(() => {
      const result = createDeliveryForEligibleOrderInTransaction(orderId);
      recordPaymentInTransaction(db, {
        id: orderId, clientId, itemsTotalCents: 1000,
        freightTotalCents: freightCents,
        paymentPaidAt: db.prepare("SELECT payment_paid_at AS value FROM orders WHERE id = ?")
          .get(orderId).value,
      }, result.delivery.id);
      return result;
    });
  }
  const post = (cookie, id, action, body = {}) => request(`/api/courier/deliveries/${id}/${action}`,
    { cookie, method: "POST", body });
  async function failConfirmation(item) {
    const wrong = item.confirmationCode === "111111" ? "222222" : "111111";
    for (let i = 0; i < 3; i++) {
      assert.equal((await post(cookies.courier1, item.delivery.id, "confirm", { code: wrong })).status, 422);
    }
  }
  const storedAttempts = (deliveryId) => db.prepare(`SELECT id, delivery_id AS deliveryId,
    attempt_number AS attemptNumber, courier_id AS courierId, status,
    invalid_code_attempts AS invalidCodeAttempts,
    started_at AS startedAt, ended_at AS endedAt,
    end_reason AS endReason, end_nature AS endNature
    FROM delivery_attempts WHERE delivery_id = ? ORDER BY attempt_number`).all(deliveryId)
    .map((row) => ({ ...row }));
  const storedOccurrences = (deliveryId) => db.prepare(`SELECT id, delivery_id AS deliveryId,
    delivery_attempt_id AS deliveryAttemptId, type, description,
    reported_by_user_id AS reportedByUserId, reported_at AS reportedAt,
    evidence_json AS evidenceJson, responsibility,
    classified_by_user_id AS classifiedByUserId, classified_at AS classifiedAt,
    analysis_result AS analysisResult
    FROM delivery_occurrences WHERE delivery_id = ? ORDER BY id`).all(deliveryId)
    .map(({ evidenceJson, ...row }) => ({ ...row, evidence: JSON.parse(evidenceJson) }));

  await context.test("isola consultas por papel, cliente e empresa", async () => {
    const own = createDelivery();
    const foreign = createDelivery(company2, client2);
    assert.equal((await request("/api/courier/deliveries/available")).status, 401);
    assert.equal((await request("/api/courier/deliveries/available", { cookie: cookies.client1 })).status, 403);
    const available = await (await request("/api/courier/deliveries/available", { cookie: cookies.courier1 })).json();
    const ownAvailable = available.deliveries.find(({ id }) => id === own.delivery.id);
    assert.ok(ownAvailable);
    assert.equal(Object.hasOwn(ownAvailable, "destination"), false);
    assert.equal(Object.hasOwn(ownAvailable, "client"), false);
    assert.equal(Object.hasOwn(ownAvailable, "itemsTotalCents"), false);
    assert.ok(!available.deliveries.some(({ id }) => id === foreign.delivery.id));
    assert.equal((await request(`/api/client/deliveries/${foreign.delivery.id}`, { cookie: cookies.client1 })).status, 404);
    assert.equal((await request(`/api/company/deliveries/${foreign.delivery.id}`, { cookie: cookies.company1 })).status, 404);
    assert.equal((await request(`/api/client/deliveries/${foreign.delivery.id}/cancel`,
      { cookie: cookies.client1, method: "POST", body: {} })).status, 404);
    assert.equal((await request(`/api/company/deliveries/${foreign.delivery.id}/product-unavailable`,
      { cookie: cookies.company1, method: "POST", body: {} })).status, 404);
    assert.equal((await request(`/api/client/deliveries/${own.delivery.id}/cancel`,
      { cookie: cookies.company1, method: "POST", body: {} })).status, 403);
    const clientDetail = await (await request(`/api/client/deliveries/${own.delivery.id}`,
      { cookie: cookies.client1 })).json();
    assert.equal(clientDetail.delivery.confirmationCode, own.confirmationCode);
    assert.doesNotMatch(JSON.stringify(clientDetail), /confirmationCodeHash|ciphertext|scrypt\$|aes-256-gcm/i);
    const companyDetail = await (await request(`/api/company/deliveries/${own.delivery.id}`,
      { cookie: cookies.company1 })).json();
    assert.equal(Object.hasOwn(companyDetail.delivery, "confirmationCode"), false);
    assert.doesNotMatch(JSON.stringify(companyDetail), /actorUserId|courierId|confirmationCodeHash/i);
    for (const body of [{}, { isOnline: 1 }, { isOnline: "false" }, { isOnline: true, courierId: courier1 }]) {
      assert.equal((await request("/api/courier/availability",
        { cookie: cookies.courier1, method: "PATCH", body })).status, 400);
    }
  });

  await context.test("falha ao registrar evento desfaz atomicamente o aceite", async () => {
    const item = createDelivery();
    db.exec(`CREATE TRIGGER fail_delivery_accepted BEFORE INSERT ON delivery_events
             WHEN NEW.event_type = 'delivery_accepted'
             BEGIN SELECT RAISE(ABORT, 'forced accepted event failure'); END;`);
    const response = await post(cookies.courier1, item.delivery.id, "accept");
    db.exec("DROP TRIGGER fail_delivery_accepted");
    assert.equal(response.status, 500);
    assert.deepEqual({ ...db.prepare("SELECT status, courier_id AS courierId, accepted_at AS acceptedAt FROM deliveries WHERE id = ?")
      .get(item.delivery.id) }, { status: "available", courierId: null, acceptedAt: null });
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM delivery_events WHERE delivery_id = ?")
      .get(item.delivery.id).total, 1);
  });

  await context.test("motoboy consulta a própria atribuição após aceitar a entrega", async () => {
    const item = createDelivery();
    const available = await (await request("/api/courier/deliveries/available",
      { cookie: cookies.courier1 })).json();
    const availableDelivery = available.deliveries.find(({ id }) => id === item.delivery.id);
    assert.ok(availableDelivery);
    assert.equal(db.prepare("SELECT courier_id AS courierId FROM deliveries WHERE id = ?")
      .get(item.delivery.id).courierId, null);
    assert.equal(Object.hasOwn(availableDelivery, "courier"), false);

    const accepted = await post(cookies.courier1, item.delivery.id, "accept");
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).delivery.status, "heading_to_pickup");

    const current = await (await request("/api/courier/deliveries/current",
      { cookie: cookies.courier1 })).json();
    assert.equal(current.delivery.id, item.delivery.id);
    assert.equal(current.delivery.status, "heading_to_pickup");
    assert.deepEqual(current.delivery.courier, {
      fullName: "motoboy1@ermes.local",
      vehicleType: "motorcycle",
      vehicleIdentifier: "Moto vermelha",
      plate: "ABC1D23",
    });
    assert.deepEqual(Object.keys(current.delivery.courier).sort(),
      ["fullName", "plate", "vehicleIdentifier", "vehicleType"]);

    db.prepare("UPDATE deliveries SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(item.delivery.id);
  });

  await context.test("aceite exige disponibilidade e resolve disputa concorrente uma única vez", async () => {
    const item = createDelivery();
    assert.equal((await post(cookies.offline, item.delivery.id, "accept")).status, 409);
    assert.equal((await post(cookies.otherCourier, item.delivery.id, "accept")).status, 404);
    const otherServer = new Worker(new URL("./fixtures/independent-server.js", import.meta.url));
    try {
      const [port] = await once(otherServer, "message");
      const responses = await Promise.all([
        post(cookies.courier1, item.delivery.id, "accept"),
        fetch(`http://127.0.0.1:${port}/api/courier/deliveries/${item.delivery.id}/accept`, {
          method: "POST", headers: { Cookie: cookies.courier2, "Content-Type": "application/json" }, body: "{}",
        }),
      ]);
      assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
    } finally {
      await otherServer.terminate();
    }
    const stored = db.prepare("SELECT courier_id AS courierId, status FROM deliveries WHERE id = ?").get(item.delivery.id);
    assert.ok([courier1, courier2].includes(stored.courierId));
    assert.equal(stored.status, "heading_to_pickup");
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM delivery_events WHERE delivery_id = ? AND event_type = 'delivery_accepted'")
      .get(item.delivery.id).total, 1);
    const second = createDelivery();
    const winnerCookie = stored.courierId === courier1 ? cookies.courier1 : cookies.courier2;
    assert.equal((await post(winnerCookie, second.delivery.id, "accept")).status, 409);
    db.prepare("UPDATE deliveries SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?").run(item.delivery.id);
  });

  await context.test("não cria tentativa antes da coleta nem na falha pré-coleta", async () => {
    const item = createDelivery();
    assert.deepEqual(storedAttempts(item.delivery.id), []);
    assert.equal((await post(cookies.courier1, item.delivery.id, "accept")).status, 200);
    assert.deepEqual(storedAttempts(item.delivery.id), []);
    assert.equal((await post(cookies.courier1, item.delivery.id, "arrive-pickup")).status, 200);
    assert.deepEqual(storedAttempts(item.delivery.id), []);
    const failed = await post(cookies.courier1, item.delivery.id, "fail", { reason: "Pneu furou" });
    assert.equal(failed.status, 200);
    assert.equal((await failed.json()).delivery.status, "available");
    assert.deepEqual(storedAttempts(item.delivery.id), []);
    const [occurrence] = storedOccurrences(item.delivery.id);
    assert.deepEqual({
      type: occurrence.type,
      deliveryAttemptId: occurrence.deliveryAttemptId,
      description: occurrence.description,
      reportedByUserId: occurrence.reportedByUserId,
      responsibility: occurrence.responsibility,
      evidence: occurrence.evidence,
    }, {
      type: "courier_failure_before_pickup",
      deliveryAttemptId: null,
      description: "Pneu furou",
      reportedByUserId: courier1,
      responsibility: null,
      evidence: { deliveryState: "awaiting_pickup" },
    });
  });

  await context.test("coleta cria atomicamente a tentativa 1 e código válido a conclui", async () => {
    const item = createDelivery();
    await post(cookies.courier1, item.delivery.id, "accept");
    await post(cookies.courier1, item.delivery.id, "arrive-pickup");
    const collectedResponse = await post(cookies.courier1, item.delivery.id, "collect");
    assert.equal(collectedResponse.status, 200);
    const collected = (await collectedResponse.json()).delivery;
    const attempts = storedAttempts(item.delivery.id);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].attemptNumber, 1);
    assert.equal(attempts[0].courierId, courier1);
    assert.equal(attempts[0].status, "active");
    assert.match(attempts[0].startedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.equal(attempts[0].endedAt, null);
    assert.deepEqual(collected.attempts.map(({ attemptNumber, status, courier }) => (
      { attemptNumber, status, courier }
    )), [{ attemptNumber: 1, status: "active", courier: { fullName: "motoboy1@ermes.local" } }]);
    assert.deepEqual({ ...db.prepare(`SELECT confirmation_code_hash IS NOT NULL AS hasHash,
      confirmation_code_ciphertext IS NOT NULL AS hasCiphertext
      FROM deliveries WHERE id = ?`).get(item.delivery.id) }, { hasHash: 1, hasCiphertext: 1 });
    const attemptColumns = db.prepare("PRAGMA table_info(delivery_attempts)").all().map(({ name }) => name);
    assert.ok(!attemptColumns.some((name) => name.includes("confirmation_code")));
    assert.equal((await post(cookies.courier1, item.delivery.id, "collect")).status, 409);
    assert.equal(storedAttempts(item.delivery.id).length, 1);

    await post(cookies.courier1, item.delivery.id, "arrive-destination");
    const completedResponse = await post(cookies.courier1, item.delivery.id, "confirm", {
      code: item.confirmationCode,
    });
    assert.equal(completedResponse.status, 200);
    const completedAttempt = storedAttempts(item.delivery.id)[0];
    assert.equal(completedAttempt.status, "completed");
    assert.match(completedAttempt.endedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.equal(completedAttempt.endReason, null);
    assert.equal(completedAttempt.endNature, null);
    assert.equal((await post(cookies.courier1, item.delivery.id, "confirm", {
      code: item.confirmationCode,
    })).status, 409);
    assert.equal(storedAttempts(item.delivery.id).length, 1);
  });

  await context.test("histórico operacional pertence só ao motoboy participante, inclusive offline e após troca", async () => {
    const completed = createDelivery(company1, client1, true, 1000);
    const id = completed.delivery.id;
    assert.equal((await post(cookies.courier1, id, "accept")).status, 200);
    const current = (await (await request(`/api/courier/deliveries/current`,
      { cookie: cookies.courier1 })).json()).delivery;
    assert.equal(Object.hasOwn(current, "commercial"), false);
    const client = (await (await request(`/api/client/deliveries/${id}`,
      { cookie: cookies.client1 })).json()).delivery;
    const company = (await (await request(`/api/company/deliveries/${id}`,
      { cookie: cookies.company1 })).json()).delivery;
    for (const detail of [client, company]) {
      assert.equal(detail.commercial.items[0].name, "Produto");
      assert.equal(detail.commercial.items[0].nameSource, "catalog_reference");
      assert.equal(detail.commercial.items[0].unitPriceCents, 1000);
      assert.equal(detail.commercial.items[0].subtotalCents, 1000);
      assert.equal(detail.commercial.productsTotalCents, 1000);
      assert.equal(detail.commercial.freightTotalCents, 1000);
    }
    db.prepare("UPDATE products SET name = 'Produto renomeado', price_cents = 2500, is_available = 0 WHERE id = ?")
      .run(product);
    const preserved = (await (await request(`/api/company/deliveries/${id}`,
      { cookie: cookies.company1 })).json()).delivery.commercial;
    assert.equal(preserved.items[0].name, "Produto renomeado");
    assert.equal(preserved.items[0].nameSource, "catalog_reference");
    assert.equal(preserved.items[0].unitPriceCents, 1000);
    assert.equal(preserved.productsTotalCents, 1000);
    assert.equal(db.prepare("SELECT name_snapshot FROM order_items WHERE order_id = ?")
      .get(completed.delivery.orderId).name_snapshot, null);
    db.prepare("UPDATE order_items SET name_snapshot = 'Produto histórico' WHERE order_id = ?")
      .run(completed.delivery.orderId);
    for (const [path, cookie] of [[`/api/client/deliveries/${id}`, cookies.client1],
      [`/api/company/deliveries/${id}`, cookies.company1]]) {
      const detail = (await (await request(path, { cookie })).json()).delivery.commercial;
      assert.equal(detail.items[0].name, "Produto histórico");
      assert.equal(detail.items[0].nameSource, "historical");
      assert.equal(detail.items[0].unitPriceCents, 1000);
    }
    db.prepare("UPDATE products SET name = 'Produto', price_cents = 1000, is_available = 1 WHERE id = ?")
      .run(product);

    assert.equal((await post(cookies.courier1, id, "arrive-pickup")).status, 200);
    assert.equal((await post(cookies.courier1, id, "collect")).status, 200);
    assert.equal((await post(cookies.courier1, id, "arrive-destination")).status, 200);
    assert.equal((await post(cookies.courier1, id, "confirm",
      { code: completed.confirmationCode })).status, 200);
    db.prepare("UPDATE couriers SET is_online = 0 WHERE user_id = ?").run(courier1);
    const historyResponse = await request("/api/courier/deliveries/history", { cookie: cookies.courier1 });
    assert.equal(historyResponse.status, 200);
    const own = (await historyResponse.json()).deliveries.find((item) => item.deliveryId === id);
    assert.equal(own.orderId, completed.delivery.orderId);
    assert.equal(own.attempts[0].status, "completed");
    assert.equal(own.participationResult, "completed");
    assert.equal(own.financial.totalReceivedCents, 700);
    assert.equal(own.financial.status, "registered");
    assert.equal(JSON.stringify(own).includes("confirmationCode"), false);
    assert.equal(Object.hasOwn(own, "destination"), false);
    assert.equal(JSON.stringify(own).includes("positions"), false);
    assert.equal((await request("/api/courier/deliveries/history", { cookie: cookies.client1 })).status, 403);
    assert.equal((await request("/api/courier/deliveries/history")).status, 401);
    for (const cookie of [cookies.courier2, cookies.otherCourier, cookies.offline]) {
      const response = await request("/api/courier/deliveries/history", { cookie });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).deliveries.some((item) => item.deliveryId === id), false);
    }
    db.prepare("UPDATE couriers SET is_online = 1 WHERE user_id = ?").run(courier1);

    const reassigned = createDelivery();
    const switchedId = reassigned.delivery.id;
    assert.equal((await post(cookies.courier1, switchedId, "accept")).status, 200);
    assert.equal((await post(cookies.courier1, switchedId, "fail", { reason: "Falha de teste" })).status, 200);
    assert.equal((await post(cookies.courier2, switchedId, "accept")).status, 200);
    const previous = (await (await request("/api/courier/deliveries/history",
      { cookie: cookies.courier1 })).json()).deliveries.find((item) => item.deliveryId === switchedId);
    assert.ok(previous.events.some((event) => event.eventType === "courier_failed_before_pickup"));
    assert.equal(previous.financial.totalReceivedCents, 0);
    assert.equal(previous.financial.status, "none");
    assert.equal(previous.participationResult, "failed_before_pickup");
    assert.equal(previous.events.some((event) => event.eventType === "delivery_accepted"), true);
    const secondBeforeCompletion = (await (await request("/api/courier/deliveries/history",
      { cookie: cookies.courier2 })).json()).deliveries;
    assert.equal(secondBeforeCompletion.some((item) => item.deliveryId === switchedId), false);
    assert.equal((await post(cookies.courier2, switchedId, "arrive-pickup")).status, 200);
    assert.equal((await post(cookies.courier2, switchedId, "collect")).status, 200);
    assert.equal((await post(cookies.courier2, switchedId, "arrive-destination")).status, 200);
    assert.equal((await post(cookies.courier2, switchedId, "confirm",
      { code: reassigned.confirmationCode })).status, 200);
    const second = (await (await request("/api/courier/deliveries/history",
      { cookie: cookies.courier2 })).json()).deliveries.find((item) => item.deliveryId === switchedId);
    assert.equal(second.attempts[0].status, "completed");
    assert.equal(second.events.some((event) => event.eventType === "courier_failed_before_pickup"), false);
    const cancelled = createDelivery(company1, client1, true);
    assert.equal((await post(cookies.courier1, cancelled.delivery.id, "accept")).status, 200);
    const cancellation = await request(`/api/client/deliveries/${cancelled.delivery.id}/cancel`,
      { cookie: cookies.client1, method: "POST", body: {} });
    assert.equal(cancellation.status, 200);
    const cancelledParticipation = (await (await request("/api/courier/deliveries/history",
      { cookie: cookies.courier1 })).json()).deliveries.find((item) =>
      item.deliveryId === cancelled.delivery.id);
    assert.ok(cancelledParticipation);
    assert.deepEqual(cancelledParticipation.attempts, []);
    assert.equal(cancelledParticipation.financial.status, "none");
    assert.equal(cancelledParticipation.participationResult, "cancelled_before_pickup");
    assert.equal(cancelledParticipation.events.some((event) => event.eventType === "delivery_accepted"), true);
    assert.equal((await request(`/api/courier/deliveries/${id}/tracking-state`,
      { cookie: cookies.courier1 })).status, 404);
  });

  await context.test("falha no evento da coleta desfaz tentativa, horário e transição", async () => {
    const item = createDelivery();
    await post(cookies.courier1, item.delivery.id, "accept");
    await post(cookies.courier1, item.delivery.id, "arrive-pickup");
    db.exec(`CREATE TRIGGER fail_order_collected BEFORE INSERT ON delivery_events
      WHEN NEW.event_type = 'order_collected'
      BEGIN SELECT RAISE(ABORT, 'forced collected event failure'); END;`);
    const failed = await post(cookies.courier1, item.delivery.id, "collect");
    db.exec("DROP TRIGGER fail_order_collected");
    assert.equal(failed.status, 500);
    assert.deepEqual({ ...db.prepare(`SELECT status, collected_at AS collectedAt
      FROM deliveries WHERE id = ?`).get(item.delivery.id) }, {
      status: "awaiting_pickup", collectedAt: null,
    });
    assert.deepEqual(storedAttempts(item.delivery.id), []);
    assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM delivery_events
      WHERE delivery_id = ? AND event_type = 'order_collected'`).get(item.delivery.id).total, 0);
    await post(cookies.courier1, item.delivery.id, "collect");
    await post(cookies.courier1, item.delivery.id, "arrive-destination");
    await post(cookies.courier1, item.delivery.id, "confirm", { code: item.confirmationCode });
  });

  await context.test("coletas concorrentes convergem para uma única tentativa ativa", async () => {
    const item = createDelivery();
    await post(cookies.courier1, item.delivery.id, "accept");
    await post(cookies.courier1, item.delivery.id, "arrive-pickup");
    const responses = await Promise.all([
      post(cookies.courier1, item.delivery.id, "collect"),
      post(cookies.courier1, item.delivery.id, "collect"),
    ]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
    const attempts = storedAttempts(item.delivery.id);
    assert.equal(attempts.length, 1);
    assert.deepEqual({ attemptNumber: attempts[0].attemptNumber, status: attempts[0].status }, {
      attemptNumber: 1, status: "active",
    });
    await post(cookies.courier1, item.delivery.id, "arrive-destination");
    await post(cookies.courier1, item.delivery.id, "confirm", { code: item.confirmationCode });
  });

  await context.test("Entrega legada pós-coleta sem tentativa exige reconciliação explícita", async () => {
    const item = createDelivery();
    db.prepare(`UPDATE deliveries SET courier_id = ?, status = 'awaiting_confirmation',
      accepted_at = CURRENT_TIMESTAMP, collected_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(courier1, item.delivery.id);
    const response = await post(cookies.courier1, item.delivery.id, "confirm", {
      code: item.confirmationCode,
    });
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /reconciliação dos dados legados/i);
    assert.equal(db.prepare("SELECT status FROM deliveries WHERE id = ?").get(item.delivery.id).status,
      "awaiting_confirmation");
    assert.deepEqual(storedAttempts(item.delivery.id), []);
    db.prepare("UPDATE deliveries SET courier_id = NULL, status = 'cancelled' WHERE id = ?")
      .run(item.delivery.id);
  });

  await context.test("índice impede duas tentativas abertas e cada Entrega inicia sua sequência em 1", async () => {
    const first = createDelivery();
    for (const action of ["accept", "arrive-pickup", "collect"]) {
      await post(cookies.courier1, first.delivery.id, action);
    }
    assert.throws(() => db.prepare(`INSERT INTO delivery_attempts
      (delivery_id, attempt_number, courier_id, status) VALUES (?, 2, ?, 'active')`)
      .run(first.delivery.id, courier1), /UNIQUE constraint failed|Duplicate entry/);
    await post(cookies.courier1, first.delivery.id, "arrive-destination");
    await post(cookies.courier1, first.delivery.id, "confirm", { code: first.confirmationCode });

    const second = createDelivery();
    for (const action of ["accept", "arrive-pickup", "collect"]) {
      await post(cookies.courier1, second.delivery.id, action);
    }
    assert.equal(storedAttempts(second.delivery.id)[0].attemptNumber, 1);
    await post(cookies.courier1, second.delivery.id, "arrive-destination");
    await post(cookies.courier1, second.delivery.id, "confirm", { code: second.confirmationCode });
  });

  await context.test("criação interna valida inteiro, papel, empresa e atribuição do motoboy", () => {
    const invalidRole = createDelivery().delivery.id;
    db.prepare("UPDATE deliveries SET courier_id = ?, status = 'awaiting_pickup' WHERE id = ?")
      .run(client1, invalidRole);
    assert.throws(() => transaction(() => createDeliveryAttemptInTransaction(db, invalidRole, client1)),
      /motoboy atribuído não é válido/i);
    assert.equal(storedAttempts(invalidRole).length, 0);
    db.prepare("UPDATE deliveries SET courier_id = NULL, status = 'cancelled' WHERE id = ?").run(invalidRole);

    const wrongCompany = createDelivery().delivery.id;
    db.prepare("UPDATE deliveries SET courier_id = ?, status = 'awaiting_pickup' WHERE id = ?")
      .run(otherCourier, wrongCompany);
    assert.throws(() => transaction(() => createDeliveryAttemptInTransaction(db, wrongCompany, otherCourier)),
      /motoboy atribuído não é válido/i);
    assert.equal(storedAttempts(wrongCompany).length, 0);
    db.prepare("UPDATE deliveries SET courier_id = NULL, status = 'cancelled' WHERE id = ?").run(wrongCompany);

    const wrongAssignment = createDelivery().delivery.id;
    db.prepare("UPDATE deliveries SET courier_id = ?, status = 'awaiting_pickup' WHERE id = ?")
      .run(courier1, wrongAssignment);
    assert.throws(() => transaction(() => createDeliveryAttemptInTransaction(db, wrongAssignment, courier2)),
      /motoboy atribuído não é válido/i);
    assert.throws(() => transaction(() => createDeliveryAttemptInTransaction(db, wrongAssignment, 1.5)),
      /identificadores inteiros positivos/i);
    assert.equal(storedAttempts(wrongAssignment).length, 0);
    db.prepare("UPDATE deliveries SET courier_id = NULL, status = 'cancelled' WHERE id = ?")
      .run(wrongAssignment);
  });

  await context.test("cada tentativa 2 começa em zero após 0, 1 ou 2 erros na tentativa anterior", async () => {
    for (const previousInvalidAttempts of [0, 1, 2]) {
      const item = createDelivery();
      for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
        assert.equal((await post(cookies.courier1, item.delivery.id, action)).status, 200);
      }
      const wrongCodes = ["111111", "222222", "333333", "444444"]
        .filter((code) => code !== item.confirmationCode).slice(0, 3);
      for (const code of wrongCodes.slice(0, previousInvalidAttempts)) {
        assert.equal((await post(cookies.courier1, item.delivery.id, "confirm", { code })).status, 422);
      }
      assert.equal(storedAttempts(item.delivery.id)[0].invalidCodeAttempts, previousInvalidAttempts);
      assert.equal(db.prepare("SELECT invalid_code_attempts AS value FROM deliveries WHERE id = ?")
        .get(item.delivery.id).value, 0);

      assert.equal((await post(cookies.courier1, item.delivery.id, "fail", {
        reason: "Veículo avariado",
      })).status, 200);
      assert.equal((await post(cookies.courier1, item.delivery.id, "collect")).status, 409);
      assert.equal((await post(cookies.courier1, item.delivery.id, "report-return")).status, 200);
      assert.equal((await post(cookies.courier1, item.delivery.id, "collect")).status, 409);
      assert.equal((await post(cookies.courier1, item.delivery.id, "report-return")).status, 409);
      const confirmed = await request(`/api/company/deliveries/${item.delivery.id}/confirm-return`,
        { cookie: cookies.company1, method: "POST", body: {} });
      assert.equal(confirmed.status, 200);
      const firstAttempt = storedAttempts(item.delivery.id)[0];
      assert.deepEqual({
        status: firstAttempt.status,
        invalidCodeAttempts: firstAttempt.invalidCodeAttempts,
        endNature: firstAttempt.endNature,
        endReason: firstAttempt.endReason,
      }, {
        status: "closed_unsuccessfully",
        invalidCodeAttempts: previousInvalidAttempts,
        endNature: "recoverable",
        endReason: "courier_failure_after_pickup",
      });

      for (const action of ["accept", "arrive-pickup", "collect"]) {
        assert.equal((await post(cookies.courier1, item.delivery.id, action)).status, 200);
      }
      let attempts = storedAttempts(item.delivery.id);
      assert.deepEqual(attempts.map(({ attemptNumber, status, invalidCodeAttempts }) => ({
        attemptNumber, status, invalidCodeAttempts,
      })), [
        { attemptNumber: 1, status: "closed_unsuccessfully", invalidCodeAttempts: previousInvalidAttempts },
        { attemptNumber: 2, status: "active", invalidCodeAttempts: 0 },
      ]);
      assert.equal((await post(cookies.courier1, item.delivery.id, "arrive-destination")).status, 200);

      const firstInvalid = await post(cookies.courier1, item.delivery.id, "confirm", { code: wrongCodes[0] });
      assert.equal(firstInvalid.status, 422);
      assert.equal((await firstInvalid.json()).delivery.invalidCodeAttempts, 1);
      attempts = storedAttempts(item.delivery.id);
      assert.equal(attempts[1].invalidCodeAttempts, 1);
      assert.equal(attempts[1].status, "active");

      if (previousInvalidAttempts < 2) {
        const completed = await post(cookies.courier1, item.delivery.id, "confirm", {
          code: item.confirmationCode,
        });
        assert.equal(completed.status, 200);
        assert.equal((await completed.json()).delivery.status, "completed");
      } else {
        for (const code of wrongCodes.slice(1, 3)) {
          assert.equal((await post(cookies.courier1, item.delivery.id, "confirm", { code })).status, 422);
        }
        const secondAttempt = storedAttempts(item.delivery.id)[1];
        assert.deepEqual({ status: secondAttempt.status, invalidCodeAttempts: secondAttempt.invalidCodeAttempts },
          { status: "returning", invalidCodeAttempts: 3 });
        assert.equal(db.prepare("SELECT status FROM deliveries WHERE id = ?").get(item.delivery.id).status,
          "returning");
        await post(cookies.courier1, item.delivery.id, "report-return");
        await request(`/api/company/deliveries/${item.delivery.id}/confirm-return`, {
          cookie: cookies.company1, method: "POST", body: {},
        });
      }
    }
  });

  await context.test("executa fluxo normal, rejeita atalhos e conclui somente com código correto", async () => {
    const item = createDelivery();
    assert.equal((await post(cookies.courier1, item.delivery.id, "accept")).status, 200);
    assert.equal((await post(cookies.courier2, item.delivery.id, "arrive-pickup")).status, 404);
    assert.equal((await post(cookies.courier1, item.delivery.id, "arrive-destination")).status, 409);
    assert.equal((await post(cookies.courier1, item.delivery.id, "arrive-pickup")).status, 200);
    assert.equal((await post(cookies.courier1, item.delivery.id, "collect")).status, 200);
    assert.equal((await post(cookies.courier1, item.delivery.id, "arrive-destination")).status, 200);
    const wrongCodes = ["111111", "222222", "333333"]
      .filter((code) => code !== item.confirmationCode).slice(0, 2);
    for (const code of wrongCodes) {
      const response = await post(cookies.courier1, item.delivery.id, "confirm", { code });
      assert.equal(response.status, 422);
      assert.match((await response.json()).error, /código inválido/i);
    }
    const complete = await post(cookies.courier1, item.delivery.id, "confirm", { code: item.confirmationCode });
    assert.equal(complete.status, 200);
    const delivery = (await complete.json()).delivery;
    assert.equal(delivery.status, "completed");
    assert.ok(delivery.completedAt);
    assert.equal(delivery.invalidCodeAttempts, 2);
    assert.deepEqual(delivery.events.map(({ eventType }) => eventType), [
      "delivery_created", "delivery_accepted", "courier_arrived_at_pickup", "order_collected",
      "courier_arrived_at_destination", "confirmation_code_invalid", "confirmation_code_invalid",
      "delivery_completed",
    ]);
    for (const code of wrongCodes) assert.equal(JSON.stringify(delivery.events).includes(code), false);
    const accepted = delivery.events.find(({ eventType }) => eventType === "delivery_accepted");
    assert.deepEqual(accepted.actor, { fullName: "motoboy1@ermes.local", role: "courier" });
    assert.equal(Object.hasOwn(accepted, "actorUserId"), false);
    assert.equal(Object.hasOwn(accepted.details, "courierId"), false);
    const clientDetail = await (await request(`/api/client/deliveries/${item.delivery.id}`,
      { cookie: cookies.client1 })).json();
    assert.equal(Object.hasOwn(clientDetail.delivery, "confirmationCode"), false);
    assert.deepEqual(clientDetail.delivery.courier, {
      fullName: "motoboy1@ermes.local", vehicleType: "motorcycle",
      vehicleIdentifier: "Moto vermelha", plate: "ABC1D23",
    });
  });

  await context.test("terceiro código inválido exige retorno e dupla verificação", async () => {
    const item = createDelivery();
    for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
      assert.equal((await post(cookies.courier1, item.delivery.id, action)).status, 200);
    }
    const wrongCodes = ["111111", "222222", "333333", "444444"]
      .filter((code) => code !== item.confirmationCode).slice(0, 3);
    for (const [index, code] of wrongCodes.entries()) {
      assert.equal((await post(cookies.courier1, item.delivery.id, "confirm", { code })).status, 422);
      const attempt = storedAttempts(item.delivery.id)[0];
      assert.equal(attempt.invalidCodeAttempts, index + 1);
      assert.equal(attempt.status, index === 2 ? "returning" : "active");
      assert.equal(attempt.endedAt, null);
    }
    assert.equal(db.prepare("SELECT status FROM deliveries WHERE id = ?").get(item.delivery.id).status, "returning");
    const returningAttempt = storedAttempts(item.delivery.id)[0];
    assert.equal(returningAttempt.status, "returning");
    assert.equal(returningAttempt.endedAt, null);
    assert.equal(returningAttempt.endNature, null);
    assert.equal((await post(cookies.courier1, item.delivery.id, "confirm", { code: item.confirmationCode })).status, 409);
    const occurrencesAfterRetry = storedOccurrences(item.delivery.id);
    assert.equal(occurrencesAfterRetry.length, 1);
    assert.equal(occurrencesAfterRetry[0].responsibility, null);
    assert.equal(storedAttempts(item.delivery.id)[0].invalidCodeAttempts, 3);
    assert.equal((await post(cookies.courier1, item.delivery.id, "report-return")).status, 200);
    const confirmed = await request(`/api/company/deliveries/${item.delivery.id}/confirm-return`,
      { cookie: cookies.company1, method: "POST", body: {} });
    assert.equal(confirmed.status, 200);
    assert.equal((await confirmed.json()).delivery.status, "returned");
    const failedAttempt = storedAttempts(item.delivery.id)[0];
    assert.deepEqual({
      status: failedAttempt.status,
      invalidCodeAttempts: failedAttempt.invalidCodeAttempts,
      endReason: failedAttempt.endReason,
      endNature: failedAttempt.endNature,
    }, {
      status: "closed_unsuccessfully",
      invalidCodeAttempts: 3,
      endReason: "confirmation_failed",
      endNature: "terminal",
    });
    const failureEvent = db.prepare(`SELECT details_json AS detailsJson FROM delivery_events
      WHERE delivery_id = ? AND event_type = 'confirmation_failed'`).get(item.delivery.id);
    const failureDetails = JSON.parse(failureEvent.detailsJson);
    assert.deepEqual({ ...failureDetails, occurrenceId: undefined }, {
      attempt: 3, remainingAttempts: 0, occurrenceId: undefined,
    });
    assert.ok(Number.isSafeInteger(failureDetails.occurrenceId));
    const [occurrence] = storedOccurrences(item.delivery.id);
    assert.equal(occurrence.id, failureDetails.occurrenceId);
    assert.equal(occurrence.type, "confirmation_failed");
    assert.equal(occurrence.deliveryAttemptId, returningAttempt.id);
    assert.equal(occurrence.responsibility, null);
    assert.deepEqual(occurrence.evidence, { invalidCodeAttempts: 3 });
  });

  await context.test("falhas antes e depois da coleta seguem redisponibilização definida", async () => {
    const before = createDelivery();
    await post(cookies.courier1, before.delivery.id, "accept");
    const failedBefore = await post(cookies.courier1, before.delivery.id, "fail", { reason: "Pneu furou" });
    assert.equal(failedBefore.status, 200);
    assert.equal((await failedBefore.json()).delivery.status, "available");
    assert.equal(storedOccurrences(before.delivery.id)[0].deliveryAttemptId, null);
    const after = createDelivery();
    for (const action of ["accept", "arrive-pickup", "collect"]) await post(cookies.courier1, after.delivery.id, action);
    assert.equal((await post(cookies.courier1, after.delivery.id, "fail", { reason: "Veículo avariado" })).status, 200);
    const returningAttempt = storedAttempts(after.delivery.id)[0];
    const afterOccurrence = storedOccurrences(after.delivery.id)[0];
    assert.equal(afterOccurrence.type, "courier_failure_after_pickup");
    assert.equal(afterOccurrence.deliveryAttemptId, returningAttempt.id);
    assert.equal(returningAttempt.status, "returning");
    assert.equal(returningAttempt.endedAt, null);
    assert.equal(returningAttempt.endNature, null);
    assert.equal((await post(cookies.courier1, after.delivery.id, "fail", {
      reason: "Repetição indevida",
    })).status, 409);
    assert.equal(storedOccurrences(after.delivery.id).length, 1);
    await post(cookies.courier1, after.delivery.id, "report-return");
    const confirmed = await request(`/api/company/deliveries/${after.delivery.id}/confirm-return`,
      { cookie: cookies.company1, method: "POST", body: {} });
    const returned = (await confirmed.json()).delivery;
    assert.equal(returned.status, "available");
    assert.equal(db.prepare("SELECT courier_id AS value FROM deliveries WHERE id = ?").get(after.delivery.id).value, null);
    assert.ok(returned.events.some(({ eventType }) => eventType === "delivery_reavailable"));
    const closedAttempt = storedAttempts(after.delivery.id)[0];
    assert.equal(closedAttempt.status, "closed_unsuccessfully");
    assert.match(closedAttempt.endedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.equal(closedAttempt.endNature, "recoverable");
    assert.equal(closedAttempt.endReason, "courier_failure_after_pickup");
  });

  await context.test("falha no evento ao iniciar retorno restaura tentativa e Entrega", async () => {
    const item = createDelivery();
    for (const action of ["accept", "arrive-pickup", "collect"]) {
      assert.equal((await post(cookies.courier1, item.delivery.id, action)).status, 200);
    }
    db.exec(`CREATE TRIGGER fail_courier_return_event BEFORE INSERT ON delivery_events
      WHEN NEW.event_type = 'courier_failed_after_pickup'
      BEGIN SELECT RAISE(ABORT, 'forced return start event failure'); END;`);
    const failed = await post(cookies.courier1, item.delivery.id, "fail", { reason: "Pane" });
    db.exec("DROP TRIGGER fail_courier_return_event");
    assert.equal(failed.status, 500);
    assert.deepEqual({ ...db.prepare(`SELECT status, return_reason AS returnReason
      FROM deliveries WHERE id = ?`).get(item.delivery.id) }, {
      status: "in_transit", returnReason: null,
    });
    assert.deepEqual(storedAttempts(item.delivery.id).map(({ status, endedAt }) => ({ status, endedAt })), [
      { status: "active", endedAt: null },
    ]);
    assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM delivery_events
      WHERE delivery_id = ? AND event_type = 'courier_failed_after_pickup'`).get(item.delivery.id).total, 0);
    assert.equal(storedOccurrences(item.delivery.id).length, 0);

    await post(cookies.courier1, item.delivery.id, "fail", { reason: "Encerramento do teste" });
    await post(cookies.courier1, item.delivery.id, "report-return");
    await request(`/api/company/deliveries/${item.delivery.id}/confirm-return`, {
      cookie: cookies.company1, method: "POST", body: {},
    });
  });

  await context.test("falha no evento final desfaz encerramento recuperável e redisponibilização", async () => {
    const item = createDelivery();
    for (const action of ["accept", "arrive-pickup", "collect"]) {
      await post(cookies.courier1, item.delivery.id, action);
    }
    await post(cookies.courier1, item.delivery.id, "fail", { reason: "Pane recuperável" });
    await post(cookies.courier1, item.delivery.id, "report-return");
    const before = { ...db.prepare(`SELECT status, courier_id AS courierId,
      collected_at AS collectedAt, return_reason AS returnReason,
      return_reported_at AS returnReportedAt FROM deliveries WHERE id = ?`).get(item.delivery.id) };
    db.exec(`CREATE TRIGGER fail_reavailable_event BEFORE INSERT ON delivery_events
      WHEN NEW.event_type = 'delivery_reavailable'
      BEGIN SELECT RAISE(ABORT, 'forced recoverable close event failure'); END;`);
    const failed = await request(`/api/company/deliveries/${item.delivery.id}/confirm-return`, {
      cookie: cookies.company1, method: "POST", body: {},
    });
    db.exec("DROP TRIGGER fail_reavailable_event");
    assert.equal(failed.status, 500);
    assert.deepEqual({ ...db.prepare(`SELECT status, courier_id AS courierId,
      collected_at AS collectedAt, return_reason AS returnReason,
      return_reported_at AS returnReportedAt FROM deliveries WHERE id = ?`).get(item.delivery.id) }, before);
    assert.deepEqual(storedAttempts(item.delivery.id).map(({ status, endedAt, endNature }) => (
      { status, endedAt, endNature }
    )), [{ status: "returning", endedAt: null, endNature: null }]);
    assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM delivery_events
      WHERE delivery_id = ? AND event_type = 'delivery_reavailable'`).get(item.delivery.id).total, 0);

    assert.equal((await request(`/api/company/deliveries/${item.delivery.id}/confirm-return`, {
      cookie: cookies.company1, method: "POST", body: {},
    })).status, 200);
  });

  await context.test("ocorrências definidas no destino exigem retorno confirmado pela empresa", async () => {
    for (const type of ["recipient_absent", "recipient_refused", "confirmation_failed"]) {
      const item = createDelivery(company1, client1, true);
      const financialBefore = db.prepare("SELECT * FROM financial_entries ORDER BY id").all();
      for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
        assert.equal((await post(cookies.courier1, item.delivery.id, action)).status, 200);
      }
      if (type === "confirmation_failed") await failConfirmation(item);
      else assert.equal((await post(cookies.courier1, item.delivery.id, "occurrences", { type })).status, 200);
      const returningDelivery = (await (await request(`/api/company/deliveries/${item.delivery.id}`, {
        cookie: cookies.company1,
      })).json()).delivery;
      assert.equal(returningDelivery.status, "returning");
      assert.equal(returningDelivery.officialStatus, "RETORNO_AO_ESTABELECIMENTO");
      assert.equal(returningDelivery.orderOfficialStatus, "CONFIRMADO");
      assert.equal((await post(cookies.courier1, item.delivery.id,
        type === "confirmation_failed" ? "confirm" : "occurrences",
        type === "confirmation_failed" ? { code: item.confirmationCode } : { type })).status, 409);
      assert.equal(storedOccurrences(item.delivery.id).length, 1);
      const returningAttempt = storedAttempts(item.delivery.id)[0];
      assert.equal(returningAttempt.status, "returning");
      assert.equal(returningAttempt.endedAt, null);
      assert.equal(returningAttempt.endNature, null);
      const reported = await post(cookies.courier1, item.delivery.id, "report-return");
      assert.equal(reported.status, 200);
      const reportedDelivery = (await reported.json()).delivery;
      assert.equal(reportedDelivery.status, "awaiting_return_confirmation");
      assert.equal(reportedDelivery.officialStatus, "RETORNO_AO_ESTABELECIMENTO");
      assert.equal(reportedDelivery.orderOfficialStatus, "CONFIRMADO");
      assert.equal((await post(cookies.courier1, item.delivery.id, "report-return")).status, 409);
      const confirmed = await request(`/api/company/deliveries/${item.delivery.id}/confirm-return`,
        { cookie: cookies.company1, method: "POST", body: {} });
      assert.equal(confirmed.status, 200);
      const delivery = (await confirmed.json()).delivery;
      assert.equal(delivery.status, "returned");
      assert.equal(delivery.officialStatus, "NAO_REALIZADA");
      assert.equal(delivery.orderOfficialStatus, "ENCERRADO");
      assert.equal(delivery.courier, null);
      assert.match(delivery.returnedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      assert.ok(delivery.events.some(({ eventType }) => eventType === type));
      assert.ok(delivery.events.some(({ eventType }) => eventType === "return_confirmed"));
      const closedAttempt = storedAttempts(item.delivery.id)[0];
      assert.equal(closedAttempt.status, "closed_unsuccessfully");
      assert.match(closedAttempt.endedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      assert.equal(closedAttempt.endNature, "terminal");
      assert.equal(closedAttempt.endReason, type);
      const [storedOccurrence] = storedOccurrences(item.delivery.id);
      assert.equal(storedOccurrence.type, type);
      assert.equal(storedOccurrence.deliveryAttemptId, closedAttempt.id);
      assert.equal(storedOccurrence.responsibility, null);

      const clientDetail = await (await request(`/api/client/deliveries/${item.delivery.id}`, {
        cookie: cookies.client1,
      })).json();
      const companyDetail = await (await request(`/api/company/deliveries/${item.delivery.id}`, {
        cookie: cookies.company1,
      })).json();
      for (const projected of [clientDetail.delivery, companyDetail.delivery]) {
        assert.equal(projected.officialStatus, "NAO_REALIZADA");
        assert.equal(projected.orderOfficialStatus, "ENCERRADO");
      }
      assert.equal(Object.hasOwn(clientDetail.delivery, "confirmationCode"), false);
      const clientList = await (await request("/api/client/deliveries", {
        cookie: cookies.client1,
      })).json();
      const companyList = await (await request("/api/company/deliveries", {
        cookie: cookies.company1,
      })).json();
      assert.equal(clientList.deliveries.find(({ id }) => id === item.delivery.id).officialStatus,
        "NAO_REALIZADA");
      assert.equal(companyList.deliveries.find(({ id }) => id === item.delivery.id).officialStatus,
        "NAO_REALIZADA");
      const orderDetail = await request(`/api/client/orders/confirmed/${item.delivery.orderId}`, {
        cookie: cookies.client1,
      });
      assert.equal(orderDetail.status, 200);
      assert.equal((await orderDetail.json()).order.officialStatus, "ENCERRADO");

      const repeatedPayment = await request(`/api/client/orders/${item.delivery.orderId}/pay`, {
        cookie: cookies.client1, method: "POST", body: {},
      });
      assert.equal(repeatedPayment.status, 200);
      const repeatedPaymentBody = await repeatedPayment.json();
      assert.equal(repeatedPaymentBody.created, false);
      assert.equal(repeatedPaymentBody.delivery.id, item.delivery.id);
      assert.equal(repeatedPaymentBody.delivery.officialStatus, "NAO_REALIZADA");
      assert.equal(repeatedPaymentBody.confirmationCode, null);

      assert.equal((await post(cookies.courier1, item.delivery.id, "accept")).status, 409);
      assert.equal((await post(cookies.courier1, item.delivery.id, "collect")).status, 404);
      assert.equal((await post(cookies.courier1, item.delivery.id, "confirm", {
        code: item.confirmationCode,
      })).status, 404);
      assert.equal((await request(`/api/company/deliveries/${item.delivery.id}/revalidate`, {
        cookie: cookies.company1, method: "POST", body: {
          revalidationId: Number.MAX_SAFE_INTEGER,
          release: true,
          verificationResult: "Não deve reabrir uma entrega terminal.",
        },
      })).status, 404);
      assert.equal((await request(`/api/company/deliveries/${item.delivery.id}/confirm-return`, {
        cookie: cookies.company1, method: "POST", body: {},
      })).status, 409);

      assert.equal(storedAttempts(item.delivery.id).length, 1);
      assert.equal(storedOccurrences(item.delivery.id).length, 1);
      assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM delivery_revalidations
        WHERE delivery_id = ?`).get(item.delivery.id).total, 0);
      assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM delivery_events
        WHERE delivery_id = ? AND event_type = 'return_confirmed'`)
        .get(item.delivery.id).total, 1);
      const financialAfter = db.prepare("SELECT * FROM financial_entries ORDER BY id").all();
      if (type === "confirmation_failed") {
        assert.deepEqual(financialAfter, financialBefore);
      } else {
        const added = financialAfter.slice(financialBefore.length);
        assert.equal(added.length, 1);
        assert.equal(added[0].entry_type, "refund");
        assert.equal(added[0].component, "products");
        assert.equal(added[0].amount_cents, 1000);
        assert.equal(added[0].reason, type);
      }
      const currentCourier = await (await request("/api/courier/deliveries/current", {
        cookie: cookies.courier1,
      })).json();
      assert.equal(currentCourier.delivery, null);
    }
  });

  await context.test("falha de código terminal aplica financeiro apenas na classificação", async () => {
    for (const responsibility of ["CLIENTE", "MOTOBOY", "SISTEMA", "INDEFINIDO"]) {
      const item = createDelivery(company1, client1, true);
      for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
        assert.equal((await post(cookies.courier1, item.delivery.id, action)).status, 200);
      }
      const ledger = db.prepare("SELECT * FROM financial_entries ORDER BY id").all();
      const code = { ...db.prepare(`SELECT confirmation_code_hash, confirmation_code_ciphertext
        FROM deliveries WHERE id = ?`).get(item.delivery.id) };
      await failConfirmation(item);
      const [occurrence] = storedOccurrences(item.delivery.id);
      assert.equal(occurrence.responsibility, null);
      const classify = (value, cookie = cookies.company1) => request(
        `/api/company/delivery-occurrences/${occurrence.id}/classify`, {
          cookie, method: "POST", body: {
            responsibility: value, analysisResult: "Análise após recebimento físico.",
          },
        });
      const snapshot = () => ({
        occurrence: storedOccurrences(item.delivery.id),
        delivery: db.prepare("SELECT * FROM deliveries WHERE id = ?").get(item.delivery.id),
        attempts: storedAttempts(item.delivery.id),
        events: db.prepare("SELECT * FROM delivery_events WHERE delivery_id = ? ORDER BY id").all(item.delivery.id),
        ledger: db.prepare("SELECT * FROM financial_entries ORDER BY id").all(),
      });
      const rejectUnchanged = async (value, status, cookie = cookies.company1) => {
        const before = snapshot();
        const response = await classify(value, cookie);
        assert.equal(response.status, status);
        assert.deepEqual(snapshot(), before);
      };
      assert.equal(snapshot().delivery.status, "returning");
      await rejectUnchanged("CLIENTE", 409);
      await rejectUnchanged("CLIENTE", 401, null);
      await rejectUnchanged("CLIENTE", 403, cookies.client1);
      await rejectUnchanged("CLIENTE", 403, cookies.courier1);
      await rejectUnchanged("CLIENTE", 404, cookies.company2);
      assert.equal((await request(`/api/company/deliveries/${item.delivery.id}/confirm-return`, {
        cookie: cookies.company1, method: "POST", body: {},
      })).status, 409);
      await post(cookies.courier1, item.delivery.id, "report-return");
      assert.equal(snapshot().delivery.status, "awaiting_return_confirmation");
      await rejectUnchanged("SISTEMA", 409);
      assert.equal((await request(`/api/company/deliveries/${item.delivery.id}/confirm-return`, {
        cookie: cookies.company1, method: "POST", body: {},
      })).status, 200);
      assert.equal(storedOccurrences(item.delivery.id)[0].responsibility, null);
      const attempt = storedAttempts(item.delivery.id);
      const delivery = { ...db.prepare("SELECT * FROM deliveries WHERE id = ?").get(item.delivery.id) };
      await rejectUnchanged("EMPRESA", 400);
      assert.equal(storedOccurrences(item.delivery.id)[0].classifiedByUserId, null);
      assert.equal(storedOccurrences(item.delivery.id)[0].classifiedAt, null);
      assert.equal(storedOccurrences(item.delivery.id)[0].analysisResult, null);

      // Estado returned isolado não substitui evidência terminal íntegra.
      db.prepare("UPDATE deliveries SET return_reported_at = NULL WHERE id = ?").run(item.delivery.id);
      await rejectUnchanged(responsibility, 409);
      db.prepare("UPDATE deliveries SET return_reported_at = ? WHERE id = ?")
        .run(delivery.return_reported_at, item.delivery.id);

      db.exec(`CREATE TRIGGER fail_code_classification BEFORE INSERT ON delivery_events
        WHEN NEW.event_type = 'occurrence_classified'
        BEGIN SELECT RAISE(ABORT, 'forced code classification failure'); END;`);
      try {
        await rejectUnchanged(responsibility, 500);
      } finally {
        db.exec("DROP TRIGGER fail_code_classification");
      }
      assert.deepEqual(db.prepare("SELECT * FROM financial_entries ORDER BY id").all(), ledger);
      assert.equal((await classify(responsibility)).status, 200);
      const classified = storedOccurrences(item.delivery.id)[0];
      assert.equal(classified.responsibility, responsibility);
      assert.equal(classified.classifiedByUserId, companyUser1);
      assert.match(classified.classifiedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      assert.equal(classified.analysisResult, "Análise após recebimento físico.");
      assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM delivery_events
        WHERE delivery_id = ? AND event_type = 'occurrence_classified'`).get(item.delivery.id).total, 1);
      await rejectUnchanged("INDEFINIDO", 409);
      assert.deepEqual(storedAttempts(item.delivery.id), attempt);
      assert.deepEqual({ ...db.prepare("SELECT * FROM deliveries WHERE id = ?").get(item.delivery.id) }, delivery);
      assert.deepEqual({ ...db.prepare(`SELECT confirmation_code_hash, confirmation_code_ciphertext
        FROM deliveries WHERE id = ?`).get(item.delivery.id) }, code);
      const detail = (await (await request(`/api/company/deliveries/${item.delivery.id}`, {
        cookie: cookies.company1,
      })).json()).delivery;
      assert.equal(detail.officialStatus, "NAO_REALIZADA");
      assert.equal(detail.orderOfficialStatus, "ENCERRADO");
      assert.notEqual(detail.orderOfficialStatus, "RECUSADO");
      const after = db.prepare("SELECT * FROM financial_entries ORDER BY id").all();
      assert.deepEqual(after.slice(0, ledger.length), ledger);
      assert.equal(after.length, ledger.length + 1);
      assert.equal(after.at(-1).entry_type, "refund");
      assert.equal(after.at(-1).component, "products");
      assert.equal(after.at(-1).amount_cents, 1000);
      assert.equal(after.at(-1).reason, "confirmation_failed");
    }
  });

  await context.test("projeções legadas de falha de código exigem evidência coerente", async () => {
    const mutations = [
      "UPDATE delivery_attempts SET invalid_code_attempts = 2 WHERE delivery_id = ?",
      "UPDATE delivery_occurrences SET delivery_attempt_id = NULL WHERE delivery_id = ?",
      "DELETE FROM delivery_occurrences WHERE delivery_id = ?",
      "DELETE FROM delivery_attempts WHERE delivery_id = ?",
      "UPDATE deliveries SET return_reported_at = NULL WHERE id = ?",
      "UPDATE delivery_events SET details_json = '{}' WHERE delivery_id = ? AND event_type = 'confirmation_failed'",
      "DELETE FROM delivery_events WHERE delivery_id = ? AND event_type = 'confirmation_code_invalid'",
      "INSERT INTO delivery_events (delivery_id, event_type) VALUES (?, 'recipient_absent')",
    ];
    for (const mutation of mutations) {
      const item = createDelivery(company1, client1, true);
      for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
        assert.equal((await post(cookies.courier1, item.delivery.id, action)).status, 200);
      }
      await failConfirmation(item);
      await post(cookies.courier1, item.delivery.id, "report-return");
      const ledger = db.prepare("SELECT * FROM financial_entries ORDER BY id").all();
      assert.equal((await request(`/api/company/deliveries/${item.delivery.id}/confirm-return`, {
        cookie: cookies.company1, method: "POST", body: {},
      })).status, 200);
      const saved = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND name IN ('delivery_occurrences_report_immutable','delivery_occurrences_delete_forbidden')").all();
      for (const trigger of saved) db.exec(`DROP TRIGGER ${trigger.name}`);
      db.exec("BEGIN IMMEDIATE");
      try {
        if (mutation.startsWith("DELETE FROM delivery_attempts")) {
          db.prepare("DELETE FROM delivery_occurrences WHERE delivery_id = ?").run(item.delivery.id);
        }
        db.prepare(mutation).run(item.delivery.id);
        const detail = (await (await request(`/api/client/deliveries/${item.delivery.id}`, {
          cookie: cookies.client1,
        })).json()).delivery;
        assert.equal(detail.officialStatus, null, mutation);
        assert.equal(detail.orderOfficialStatus, null, mutation);
        const order = (await (await request(`/api/client/orders/confirmed/${item.delivery.orderId}`, {
          cookie: cookies.client1,
        })).json()).order;
        assert.equal(order.officialStatus, null, mutation);
        assert.equal(createDeliveryForEligibleOrderInTransaction(item.delivery.orderId)
          .delivery.officialStatus, null, mutation);
      } finally {
        db.exec("ROLLBACK");
        for (const trigger of saved) db.exec(trigger.sql);
      }
      assert.deepEqual(db.prepare("SELECT * FROM financial_entries ORDER BY id").all(), ledger);
    }
  });

  await context.test("evidências inválidas rejeitam confirm-return sem qualquer mutação", async (cases) => {
    const { hasConfirmationFailureEvidence } = await import("../src/official-statuses.js");
    const snapshots = () => Object.fromEntries([
      "orders", "deliveries", "delivery_attempts", "delivery_occurrences", "delivery_events",
      "delivery_revalidations", "financial_entries",
    ].map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()]));
    // Corrupções legadas são montadas fora da requisição. As proteções do banco
    // são restauradas antes de executar a operação real sob teste.
    const editLegacyFixture = (work) => transaction(() => {
      const triggers = db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger'
        AND name IN ('delivery_occurrences_report_immutable',
          'delivery_occurrences_delete_forbidden', 'delivery_occurrences_attempt_update')`).all();
      for (const trigger of triggers) db.exec(`DROP TRIGGER ${trigger.name}`);
      work();
      for (const trigger of triggers) db.exec(trigger.sql);
    });
    const mutations = [
      ["contador menor que três", (id) => db.prepare("UPDATE delivery_attempts SET invalid_code_attempts=2 WHERE delivery_id=?").run(id)],
      ["ocorrência ausente", (id) => db.prepare("DELETE FROM delivery_occurrences WHERE delivery_id=?").run(id)],
      ["tentativa ausente", (id) => {
        db.prepare("UPDATE delivery_occurrences SET delivery_attempt_id=NULL WHERE delivery_id=?").run(id);
        db.prepare("DELETE FROM delivery_attempts WHERE delivery_id=?").run(id);
      }],
      ["ocorrência ligada a outra tentativa", (id) => {
        const result = db.prepare(`INSERT INTO delivery_attempts
          (delivery_id,attempt_number,courier_id,status,ended_at,end_reason,end_nature)
          VALUES (?,2,?,'closed_unsuccessfully',CURRENT_TIMESTAMP,'courier_failure_after_pickup','recoverable')`).run(id,courier1);
        db.prepare("UPDATE delivery_occurrences SET delivery_attempt_id=? WHERE delivery_id=?").run(result.lastInsertRowid,id);
      }],
      ["ocorrência ligada a outra Entrega", (id, otherId) => db.prepare("UPDATE delivery_occurrences SET delivery_id=? WHERE delivery_id=?").run(otherId,id)],
      ["tentativa incompatível", (id) => db.prepare("UPDATE delivery_attempts SET status='active' WHERE delivery_id=?").run(id)],
      ["retorno reportado no futuro", (id) => db.prepare("UPDATE delivery_events SET occurred_at=datetime('now','+1 day') WHERE delivery_id=? AND event_type='return_reported'").run(id)],
      ["retorno anterior à falha", (id) => db.prepare("UPDATE delivery_events SET occurred_at='2000-01-01 00:00:00' WHERE delivery_id=? AND event_type='return_reported'").run(id)],
      ["chegada posterior às validações", (id) => db.prepare("UPDATE delivery_events SET occurred_at=datetime('now','+1 day') WHERE delivery_id=? AND event_type='courier_arrived_at_destination'").run(id)],
      ["primeiro erro posterior ao segundo", (id) => db.prepare("UPDATE delivery_events SET occurred_at=datetime('now','+1 day') WHERE delivery_id=? AND event_type='confirmation_code_invalid' AND id=(SELECT first_id FROM (SELECT MIN(id) AS first_id FROM delivery_events WHERE delivery_id=? AND event_type='confirmation_code_invalid') first_error)").run(id,id)],
      ["falha anterior aos erros", (id) => db.prepare("UPDATE delivery_events SET occurred_at='2000-01-01 00:00:00' WHERE delivery_id=? AND event_type='confirmation_failed'").run(id)],
      ["timestamp impossível", (id) => db.prepare("UPDATE delivery_events SET occurred_at='2026-02-30 10:00:00' WHERE delivery_id=? AND event_type='return_reported'").run(id)],
      ["histórico contraditório", (id) => db.prepare("INSERT INTO delivery_events(delivery_id,event_type) VALUES (?,'recipient_absent')").run(id)],
      ["evento de falha incompatível", (id) => db.prepare("UPDATE delivery_events SET details_json='{}' WHERE delivery_id=? AND event_type='confirmation_failed'").run(id)],
      ["retorno por outro motoboy", (id) => db.prepare("UPDATE delivery_events SET actor_user_id=? WHERE delivery_id=? AND event_type='return_reported'").run(courier2,id)],
      ["Pedido inelegível", (id) => db.prepare("UPDATE orders SET status='draft' WHERE id=(SELECT order_id FROM deliveries WHERE id=?)").run(id)],
    ];
    for (const [name, mutate] of mutations) await cases.test(name, async () => {
      const item = createDelivery(company1, client1, true);
      const other = createDelivery();
      for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
        assert.equal((await post(cookies.courier1, item.delivery.id, action)).status, 200);
      }
      await failConfirmation(item);
      assert.equal((await post(cookies.courier1, item.delivery.id, "report-return")).status, 200);
      const original = snapshots();
      try {
        editLegacyFixture(() => mutate(item.delivery.id, other.delivery.id));
        const before = snapshots();
        assert.equal(hasConfirmationFailureEvidence(db,item.delivery.id), false);
        const response = await request(`/api/company/deliveries/${item.delivery.id}/confirm-return`, {
          cookie: cookies.company1, method: "POST", body: {},
        });
        assert.equal(response.status, 409);
        assert.deepEqual(snapshots(), before);
        const stored = db.prepare("SELECT status,returned_at FROM deliveries WHERE id=?").get(item.delivery.id);
        assert.equal(stored.status,"awaiting_return_confirmation");
        assert.equal(stored.returned_at,null);
        if (name === "retorno reportado no futuro") {
          const [attempt] = storedAttempts(item.delivery.id);
          assert.equal(attempt.status,"returning");
          assert.equal(attempt.endedAt,null);
          assert.equal(attempt.endNature,null);
          assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM delivery_events
            WHERE delivery_id=? AND event_type='return_confirmed'`).get(item.delivery.id).total,0);
        }
        const detail = (await (await request(`/api/company/deliveries/${item.delivery.id}`, {
          cookie: cookies.company1,
        })).json()).delivery;
        assert.equal(detail.officialStatus,"RETORNO_AO_ESTABELECIMENTO");
        if (name !== "Pedido inelegível") assert.equal(detail.orderOfficialStatus,"CONFIRMADO");
      } finally {
        editLegacyFixture(() => {
          const ids = [item.delivery.id,other.delivery.id];
          for (const table of ["delivery_occurrences","delivery_events","delivery_attempts"]) {
            db.prepare(`DELETE FROM ${table} WHERE delivery_id IN (?,?)`).run(...ids);
          }
          for (const table of ["delivery_attempts","delivery_occurrences","delivery_events"]) {
            for (const row of original[table].filter(row=>ids.includes(row.delivery_id))) {
              const columns=Object.keys(row);
              db.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(()=>'?').join(',')})`).run(...Object.values(row));
            }
          }
          db.prepare("UPDATE orders SET status='confirmed' WHERE id=?").run(item.delivery.orderId);
        });
      }
      assert.equal(hasConfirmationFailureEvidence(db,item.delivery.id), true);
      const closed = await request(`/api/company/deliveries/${item.delivery.id}/confirm-return`, {
        cookie: cookies.company1, method: "POST", body: {},
      });
      assert.equal(closed.status,200);
      const delivery=(await closed.json()).delivery;
      assert.equal(delivery.officialStatus,"NAO_REALIZADA");
      assert.equal(delivery.orderOfficialStatus,"ENCERRADO");
      assert.equal(hasConfirmationFailureEvidence(db,item.delivery.id,true), true);
      assert.deepEqual(db.prepare("SELECT * FROM financial_entries ORDER BY id").all(),original.financial_entries);
    });
  });

  await context.test("histórico terminal ambíguo não produz projeção nem reescreve dados", async () => {
    const item = createDelivery(company1, client1, true);
    db.prepare(`UPDATE deliveries SET status = 'returned', returned_at = CURRENT_TIMESTAMP
      WHERE id = ?`).run(item.delivery.id);
    const insertEvidence = db.prepare(`INSERT INTO delivery_events
      (delivery_id, actor_user_id, event_type) VALUES (?, ?, ?)`);
    insertEvidence.run(item.delivery.id, courier1, "recipient_absent");
    insertEvidence.run(item.delivery.id, courier1, "recipient_refused");
    const eventsBefore = db.prepare(`SELECT id, event_type AS eventType FROM delivery_events
      WHERE delivery_id = ? ORDER BY id`).all(item.delivery.id).map((row) => ({ ...row }));

    const detail = await request(`/api/client/deliveries/${item.delivery.id}`, {
      cookie: cookies.client1,
    });
    assert.equal(detail.status, 200);
    const delivery = (await detail.json()).delivery;
    assert.equal(delivery.status, "returned");
    assert.equal(delivery.officialStatus, null);
    assert.equal(delivery.orderOfficialStatus, null);
    const orderDetail = await request(`/api/client/orders/confirmed/${item.delivery.orderId}`, {
      cookie: cookies.client1,
    });
    assert.equal(orderDetail.status, 200);
    assert.equal((await orderDetail.json()).order.officialStatus, null);
    const repeatedCreation = transaction(() =>
      createDeliveryForEligibleOrderInTransaction(item.delivery.orderId));
    assert.equal(repeatedCreation.delivery.officialStatus, null);
    assert.equal(repeatedCreation.confirmationCode, null);
    assert.deepEqual(db.prepare(`SELECT id, event_type AS eventType FROM delivery_events
      WHERE delivery_id = ? ORDER BY id`).all(item.delivery.id).map((row) => ({ ...row })), eventsBefore);
  });

  await context.test("empresa consulta e classifica ocorrências uma única vez com projeção segura", async () => {
    const responsibilities = ["CLIENTE", "EMPRESA", "MOTOBOY", "SISTEMA", "INDEFINIDO"];
    const created = [];
    for (const responsibility of responsibilities) {
      const item = createDelivery();
      assert.equal((await post(cookies.courier1, item.delivery.id, "accept")).status, 200);
      assert.equal((await post(cookies.courier1, item.delivery.id, "fail", {
        reason: `Falha para ${responsibility}`,
      })).status, 200);
      const occurrence = storedOccurrences(item.delivery.id)[0];
      assert.equal(occurrence.responsibility, null);
      assert.equal(occurrence.classifiedByUserId, null);
      assert.equal(occurrence.classifiedAt, null);
      created.push({ item, occurrence, responsibility });
    }
    const foreignItem = createDelivery(company2, client2);
    assert.equal((await post(cookies.otherCourier, foreignItem.delivery.id, "accept")).status, 200);
    assert.equal((await post(cookies.otherCourier, foreignItem.delivery.id, "fail", {
      reason: "Falha de outra empresa",
    })).status, 200);
    const foreignOccurrence = storedOccurrences(foreignItem.delivery.id)[0];

    assert.equal((await request("/api/company/delivery-occurrences")).status, 401);
    assert.equal((await request("/api/company/delivery-occurrences", { cookie: cookies.client1 })).status, 403);
    assert.equal((await request("/api/company/delivery-occurrences", { cookie: cookies.courier1 })).status, 403);
    const foreignList = await (await request("/api/company/delivery-occurrences", {
      cookie: cookies.company2,
    })).json();
    assert.ok(foreignList.occurrences.some(({ id }) => id === foreignOccurrence.id));
    assert.ok(!foreignList.occurrences.some(({ id }) => created.some(({ occurrence }) => occurrence.id === id)));

    const listResponse = await request("/api/company/delivery-occurrences", { cookie: cookies.company1 });
    assert.equal(listResponse.status, 200);
    const listed = (await listResponse.json()).occurrences;
    assert.ok(!listed.some(({ id }) => id === foreignOccurrence.id));
    const listedIds = listed.map(({ id }) => id);
    assert.deepEqual(listedIds, [...listedIds].sort((left, right) => left - right));
    const listedOccurrence = listed.find(({ id }) => id === created[0].occurrence.id);
    assert.deepEqual(listedOccurrence.reporter, {
      fullName: "motoboy1@ermes.local", role: "courier",
    });
    assert.equal(listedOccurrence.classified, false);
    assert.equal(listedOccurrence.responsibility, null);
    assert.doesNotMatch(JSON.stringify(listedOccurrence),
      /reportedByUserId|classifiedByUserId|evidenceJson|deliveryState|companyId|courierId/i);

    assert.equal((await request(
      `/api/company/delivery-occurrences/${created[0].occurrence.id}/classify`,
      { cookie: cookies.company2, method: "POST", body: { responsibility: "CLIENTE" } },
    )).status, 404);
    assert.equal((await request(
      `/api/company/delivery-occurrences/${created[0].occurrence.id}/classify`,
      { cookie: cookies.client1, method: "POST", body: { responsibility: "CLIENTE" } },
    )).status, 403);
    assert.equal((await request(
      `/api/company/delivery-occurrences/${created[0].occurrence.id}/classify`,
      { cookie: cookies.courier1, method: "POST", body: { responsibility: "CLIENTE" } },
    )).status, 403);
    assert.equal((await request(
      `/api/company/delivery-occurrences/${created[0].occurrence.id}/classify`,
      { cookie: cookies.company1, method: "POST", body: { responsibility: "cliente" } },
    )).status, 400);
    assert.equal((await request(
      `/api/company/delivery-occurrences/${created[0].occurrence.id}/classify`,
      { cookie: cookies.company1, method: "POST",
        body: { responsibility: "CLIENTE", evidence: { forged: true } } },
    )).status, 400);

    for (const [index, { item, occurrence, responsibility }] of created.entries()) {
      const deliveryBefore = { ...db.prepare("SELECT status, courier_id AS courierId FROM deliveries WHERE id = ?")
        .get(item.delivery.id) };
      const financialBefore = db.prepare("SELECT COUNT(*) AS total FROM financial_entries WHERE delivery_id = ?")
        .get(item.delivery.id).total;
      const response = await request(
        `/api/company/delivery-occurrences/${occurrence.id}/classify`,
        { cookie: cookies.company1, method: "POST", body: {
          responsibility,
          ...(index === 0 ? { analysisResult: "Análise documentada" } : {}),
        } },
      );
      assert.equal(response.status, 200);
      const classified = (await response.json()).occurrence;
      assert.equal(classified.classified, true);
      assert.equal(classified.responsibility, responsibility);
      assert.match(classified.classifiedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      assert.deepEqual(classified.classifier, {
        fullName: "empresa1@ermes.local", role: "company",
      });
      assert.equal(classified.analysisResult, index === 0 ? "Análise documentada" : null);
      assert.doesNotMatch(JSON.stringify(classified), /evidenceJson|reportedByUserId|classifiedByUserId/i);
      assert.deepEqual({ ...db.prepare("SELECT status, courier_id AS courierId FROM deliveries WHERE id = ?")
        .get(item.delivery.id) }, deliveryBefore);
      assert.equal(db.prepare("SELECT COUNT(*) AS total FROM financial_entries WHERE delivery_id = ?")
        .get(item.delivery.id).total, financialBefore);
      assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM delivery_events
        WHERE delivery_id = ? AND event_type = 'occurrence_classified'`).get(item.delivery.id).total, 1);
      const classificationEvent = db.prepare(`SELECT details_json AS detailsJson FROM delivery_events
        WHERE delivery_id = ? AND event_type = 'occurrence_classified'`).get(item.delivery.id);
      assert.deepEqual(JSON.parse(classificationEvent.detailsJson), {
        occurrenceId: occurrence.id, responsibility,
      });
      assert.equal((await request(
        `/api/company/delivery-occurrences/${occurrence.id}/classify`,
        { cookie: cookies.company1, method: "POST", body: { responsibility } },
      )).status, 409);
      assert.throws(() => db.prepare(`UPDATE delivery_occurrences SET responsibility = 'SISTEMA',
        classified_by_user_id = ?, classified_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(companyUser1, occurrence.id), /classification is final/);
    }

    const undefinedOccurrence = storedOccurrences(created.at(-1).item.delivery.id)[0];
    assert.equal(undefinedOccurrence.responsibility, "INDEFINIDO");
    assert.notEqual(undefinedOccurrence.responsibility, null);
  });

  await context.test("ocorrência e classificação fazem rollback junto com seus eventos", async () => {
    const destinationFailure = createDelivery();
    for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
      assert.equal((await post(cookies.courier1, destinationFailure.delivery.id, action)).status, 200);
    }
    db.exec(`CREATE TRIGGER fail_recipient_occurrence_event BEFORE INSERT ON delivery_events
      WHEN NEW.event_type = 'recipient_absent'
      BEGIN SELECT RAISE(ABORT, 'forced occurrence event failure'); END;`);
    const failedOccurrence = await post(cookies.courier1, destinationFailure.delivery.id,
      "occurrences", { type: "recipient_absent" });
    db.exec("DROP TRIGGER fail_recipient_occurrence_event");
    assert.equal(failedOccurrence.status, 500);
    assert.equal(storedOccurrences(destinationFailure.delivery.id).length, 0);
    assert.equal(db.prepare("SELECT status FROM deliveries WHERE id = ?")
      .get(destinationFailure.delivery.id).status, "awaiting_confirmation");
    assert.equal(storedAttempts(destinationFailure.delivery.id)[0].status, "active");
    assert.equal((await post(cookies.courier1, destinationFailure.delivery.id, "confirm", {
      code: destinationFailure.confirmationCode,
    })).status, 200);

    const classificationFailure = createDelivery();
    await post(cookies.courier1, classificationFailure.delivery.id, "accept");
    await post(cookies.courier1, classificationFailure.delivery.id, "fail", { reason: "Pane" });
    const occurrence = storedOccurrences(classificationFailure.delivery.id)[0];
    db.exec(`CREATE TRIGGER fail_occurrence_classified_event BEFORE INSERT ON delivery_events
      WHEN NEW.event_type = 'occurrence_classified'
      BEGIN SELECT RAISE(ABORT, 'forced classification event failure'); END;`);
    const failedClassification = await request(
      `/api/company/delivery-occurrences/${occurrence.id}/classify`,
      { cookie: cookies.company1, method: "POST", body: {
        responsibility: "SISTEMA",
        analysisResult: "Falha confirmada durante análise.",
      } },
    );
    db.exec("DROP TRIGGER fail_occurrence_classified_event");
    assert.equal(failedClassification.status, 500);
    const afterFailure = storedOccurrences(classificationFailure.delivery.id)[0];
    assert.equal(afterFailure.responsibility, null);
    assert.equal(afterFailure.classifiedByUserId, null);
    assert.equal(afterFailure.classifiedAt, null);
    assert.equal(afterFailure.analysisResult, null);
    assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM delivery_events
      WHERE delivery_id = ? AND event_type = 'occurrence_classified'`)
      .get(classificationFailure.delivery.id).total, 0);
    assert.equal((await request(
      `/api/company/delivery-occurrences/${occurrence.id}/classify`,
      { cookie: cookies.company1, method: "POST", body: {
        responsibility: "SISTEMA",
        analysisResult: "Falha confirmada durante análise.",
      } },
    )).status, 200);
    const classified = storedOccurrences(classificationFailure.delivery.id)[0];
    assert.equal(classified.responsibility, "SISTEMA");
    assert.equal(classified.analysisResult, "Falha confirmada durante análise.");
  });

  await context.test("ocorrência classificada não pode ser excluída direta ou indiretamente", async () => {
    const item = createDelivery();
    assert.equal((await post(cookies.courier1, item.delivery.id, "accept")).status, 200);
    assert.equal((await post(cookies.courier1, item.delivery.id, "fail", {
      reason: "Falha preservada para auditoria",
    })).status, 200);
    const occurrence = storedOccurrences(item.delivery.id)[0];
    assert.equal((await request(
      `/api/company/delivery-occurrences/${occurrence.id}/classify`,
      { cookie: cookies.company1, method: "POST", body: {
        responsibility: "MOTOBOY",
        analysisResult: "Responsabilidade confirmada pelas evidências.",
      } },
    )).status, 200);
    const before = storedOccurrences(item.delivery.id)[0];

    assert.throws(() => db.prepare("DELETE FROM delivery_occurrences WHERE id = ?")
      .run(occurrence.id), /delivery occurrence cannot be deleted/);
    assert.deepEqual(storedOccurrences(item.delivery.id)[0], before);

    assert.throws(() => db.prepare("DELETE FROM deliveries WHERE id = ?")
      .run(item.delivery.id), /delivery occurrence cannot be deleted/);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM deliveries WHERE id = ?")
      .get(item.delivery.id).total, 1);
    assert.deepEqual(storedOccurrences(item.delivery.id)[0], before);
  });

  await context.test("schema rejeita enums, classificação parcial e tentativa de outra Entrega", async () => {
    const first = createDelivery();
    const second = createDelivery();
    for (const [cookie, item] of [[cookies.courier1, first], [cookies.courier2, second]]) {
      for (const action of ["accept", "arrive-pickup", "collect"]) {
        assert.equal((await post(cookie, item.delivery.id, action)).status, 200);
      }
    }
    const firstAttempt = storedAttempts(first.delivery.id)[0];
    const secondAttempt = storedAttempts(second.delivery.id)[0];
    assert.throws(() => transaction(() => createDeliveryOccurrenceInTransaction(db, {
      deliveryId: first.delivery.id,
      deliveryAttemptId: secondAttempt.id,
      type: "recipient_absent",
      reportedByUserId: courier1,
    })), /não pertence à entrega/i);
    assert.throws(() => db.prepare(`INSERT INTO delivery_occurrences
      (delivery_id, delivery_attempt_id, type, reported_by_user_id)
      VALUES (?, ?, 'recipient_absent', ?)`).run(first.delivery.id, secondAttempt.id, courier1),
    /attempt does not belong to delivery/);
    assert.throws(() => db.prepare(`INSERT INTO delivery_occurrences
      (delivery_id, delivery_attempt_id, type, reported_by_user_id)
      VALUES (?, ?, 'unknown_type', ?)`).run(first.delivery.id, firstAttempt.id, courier1), /CHECK constraint/i);
    assert.throws(() => db.prepare(`INSERT INTO delivery_occurrences
      (delivery_id, delivery_attempt_id, type, reported_by_user_id, analysis_result)
      VALUES (?, ?, 'recipient_absent', ?, 'sem classificação')`)
      .run(first.delivery.id, firstAttempt.id, courier1), /CHECK constraint/i);
    assert.throws(() => db.prepare(`INSERT INTO delivery_occurrences
      (delivery_id, delivery_attempt_id, type, reported_by_user_id,
       responsibility, classified_by_user_id, classified_at)
      VALUES (?, ?, 'recipient_absent', ?, 'OUTRO', ?, CURRENT_TIMESTAMP)`)
      .run(first.delivery.id, firstAttempt.id, courier1, companyUser1), /CHECK constraint/i);
    assert.equal(storedOccurrences(first.delivery.id).length, 0);
    assert.equal(storedOccurrences(second.delivery.id).length, 0);
    for (const [cookie, item] of [[cookies.courier1, first], [cookies.courier2, second]]) {
      await post(cookie, item.delivery.id, "arrive-destination");
      await post(cookie, item.delivery.id, "confirm", { code: item.confirmationCode });
    }
  });

  await context.test("problema de endereço exige corpo válido e preserva estado até classificação", async () => {
    const item = createDelivery();
    for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
      assert.equal((await post(cookies.courier1, item.delivery.id, action)).status, 200);
    }
    const deliveryBefore = { ...db.prepare(`SELECT status, return_reason AS returnReason
      FROM deliveries WHERE id = ?`).get(item.delivery.id) };
    const attemptBefore = storedAttempts(item.delivery.id);
    const eventsBefore = db.prepare("SELECT COUNT(*) AS total FROM delivery_events WHERE delivery_id = ?")
      .get(item.delivery.id).total;
    const financialBefore = db.prepare("SELECT COUNT(*) AS total FROM financial_entries WHERE delivery_id = ?")
      .get(item.delivery.id).total;
    const occurrencesBefore = storedOccurrences(item.delivery.id).length;

    assert.equal((await post(cookies.otherCourier, item.delivery.id, "occurrences", {
      type: "address_problem",
    })).status, 404);
    assert.equal((await post(cookies.courier1, item.delivery.id, "occurrences", {
      type: "recipient_absent", evidence: { arbitrary: true },
    })).status, 400);
    const response = await post(cookies.courier1, item.delivery.id, "occurrences", {
      type: "address_problem",
    });
    assert.equal(response.status, 400);
    assert.deepEqual({ ...db.prepare(`SELECT status, return_reason AS returnReason
      FROM deliveries WHERE id = ?`).get(item.delivery.id) }, deliveryBefore);
    assert.deepEqual(storedAttempts(item.delivery.id), attemptBefore);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM delivery_events WHERE delivery_id = ?")
      .get(item.delivery.id).total, eventsBefore);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM financial_entries WHERE delivery_id = ?")
      .get(item.delivery.id).total, financialBefore);
    assert.equal(storedOccurrences(item.delivery.id).length, occurrencesBefore);

    const created = await post(cookies.courier1, item.delivery.id, "occurrences", {
      type: "address_problem", presentedAddress: JSON.parse(destination),
    });
    assert.equal(created.status, 200);
    assert.equal(storedOccurrences(item.delivery.id)[0].responsibility, null);
    assert.equal(storedAttempts(item.delivery.id)[0].status, "active");
    assert.equal(db.prepare("SELECT status FROM deliveries WHERE id = ?").get(item.delivery.id).status,
      "awaiting_confirmation");
    assert.equal((await post(cookies.courier1, item.delivery.id, "confirm", {
      code: item.confirmationCode,
    })).status, 409);
    const occurrenceId = storedOccurrences(item.delivery.id)[0].id;
    const classified = await request(`/api/company/delivery-occurrences/${occurrenceId}/classify`, {
      cookie: cookies.company1, method: "POST", body: { responsibility: "CLIENTE" },
    });
    assert.equal(classified.status, 200);
    assert.equal(db.prepare("SELECT status FROM deliveries WHERE id = ?").get(item.delivery.id).status, "returning");
    assert.equal((await post(cookies.courier1, item.delivery.id, "report-return")).status, 200);
    const confirmed = await request(`/api/company/deliveries/${item.delivery.id}/confirm-return`, {
      cookie: cookies.company1, method: "POST", body: {},
    });
    assert.equal(confirmed.status, 200);
    assert.equal((await confirmed.json()).delivery.officialStatus, "NAO_REALIZADA");
  });

  await context.test("endereço do cliente preserva evidência, exige retorno e reparte frete", async () => {
    const item = createDelivery(company1, client1, true, 101);
    const id = item.delivery.id;
    for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
      assert.equal((await post(cookies.courier1, id, action)).status, 200);
    }
    const presentedAddress = { ...JSON.parse(destination), postalCode: "01001-000",
      street: "  Praça da Sé  ", complement: "  sala 2 " };
    const invalid = await post(cookies.courier1, id, "occurrences", {
      type: "address_problem", presentedAddress: { ...presentedAddress, state: "XXX" },
    });
    assert.equal(invalid.status, 400);
    assert.equal((await post(cookies.courier1, id, "occurrences", {
      type: "address_problem", presentedAddress, description: " ",
    })).status, 400);
    assert.equal((await post(cookies.courier1, id, "occurrences", {
      type: "address_problem", presentedAddress, evidence: { responsibility: "CLIENTE" },
    })).status, 400);
    assert.equal(storedOccurrences(id).length, 0);
    db.prepare("UPDATE client_default_addresses SET street = 'Rua Atualizada' WHERE client_id = ?")
      .run(client1);
    const recorded = await post(cookies.courier1, id, "occurrences", {
      type: "address_problem", description: "  Número errado  ", presentedAddress,
    });
    db.prepare("UPDATE client_default_addresses SET street = 'Rua Um' WHERE client_id = ?")
      .run(client1);
    assert.equal(recorded.status, 200);
    const [occurrence] = storedOccurrences(id);
    const directEntry = (type, component, party, amount, key) => db.prepare(`INSERT INTO financial_entries
      (order_id, delivery_id, entry_type, component, party_type, party_user_id,
       party_company_id, amount_cents, reason, idempotency_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'address_problem', ?)`).run(
      item.delivery.orderId, id, type, component, party,
      party === "client" ? client1 : party === "courier" ? courier1 : null,
      party === "company" ? company1 : null, amount, key,
    );
    assert.throws(() => directEntry("refund", "products", "client", 1000, `direct:${id}:unclassified`));
    assert.equal(occurrence.description, "Número errado");
    assert.equal(occurrence.responsibility, null);
    assert.throws(() => db.prepare("UPDATE delivery_occurrences SET evidence_json = '{}' WHERE id = ?")
      .run(occurrence.id), /delivery occurrence report is immutable/);
    assert.deepEqual(occurrence.evidence, {
      deliveryState: "awaiting_confirmation", originalAddress: JSON.parse(destination),
      presentedAddress: { ...presentedAddress, postalCode: "01001000",
        street: "Praça da Sé", complement: "sala 2" },
    });
    const companyOccurrences = await (await request("/api/company/delivery-occurrences", {
      cookie: cookies.company1,
    })).json();
    const projected = companyOccurrences.occurrences.find(({ id: occurrenceId }) => occurrenceId === occurrence.id);
    assert.deepEqual(projected.addressEvidence, {
      originalAddress: JSON.parse(destination), presentedAddress: occurrence.evidence.presentedAddress,
    });
    assert.equal(Object.hasOwn(projected, "evidenceJson"), false);
    assert.equal(Object.hasOwn(projected, "snapshotJson"), false);
    assert.equal((await post(cookies.courier1, id, "occurrences", {
      type: "address_problem", presentedAddress,
    })).status, 409);
    assert.equal(storedOccurrences(id).length, 1);
    assert.equal((await post(cookies.courier1, id, "occurrences", { type: "recipient_absent" })).status, 409);
    assert.equal((await post(cookies.courier1, id, "confirm", { code: item.confirmationCode })).status, 409);
    assert.equal(storedAttempts(id)[0].invalidCodeAttempts, 0);
    assert.equal((await request(`/api/company/delivery-occurrences/${occurrence.id}/classify`, {
      cookie: cookies.company2, method: "POST", body: { responsibility: "CLIENTE" },
    })).status, 404);
    assert.equal((await post(cookies.courier1, id, "report-return")).status, 409);
    assert.equal((await request(`/api/company/delivery-occurrences/${occurrence.id}/classify`, {
      cookie: cookies.company1, method: "POST", body: { responsibility: "CLIENTE" },
    })).status, 200);
    assert.equal(storedAttempts(id)[0].status, "returning");
    assert.equal(db.prepare("SELECT return_reason AS reason FROM deliveries WHERE id = ?").get(id).reason,
      "address_problem");
    assert.equal((await request(`/api/company/delivery-occurrences/${occurrence.id}/classify`, {
      cookie: cookies.company1, method: "POST", body: { responsibility: "CLIENTE" },
    })).status, 409);
    assert.throws(() => directEntry("distribution", "freight", "courier", 71, `direct:${id}:before-return`));
    assert.equal((await post(cookies.courier2, id, "report-return")).status, 404);
    assert.equal((await post(cookies.courier1, id, "report-return")).status, 200);
    const reportCount = db.prepare(`SELECT COUNT(*) AS total FROM delivery_events
      WHERE delivery_id = ? AND event_type = 'return_reported'`).get(id).total;
    const reportedAt = db.prepare("SELECT return_reported_at AS value FROM deliveries WHERE id = ?").get(id).value;
    assert.equal(reportCount, 1);
    assert.ok(reportedAt);
    assert.equal(storedAttempts(id)[0].status, "returning");
    assert.equal((await post(cookies.courier1, id, "report-return")).status, 409);
    assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM delivery_events
      WHERE delivery_id = ? AND event_type = 'return_reported'`).get(id).total, reportCount);
    assert.equal(db.prepare("SELECT return_reported_at AS value FROM deliveries WHERE id = ?").get(id).value,
      reportedAt);
    const returned = await request(`/api/company/deliveries/${id}/confirm-return`, {
      cookie: cookies.company1, method: "POST", body: {},
    });
    assert.equal(returned.status, 200);
    const result = (await returned.json()).delivery;
    assert.equal(result.officialStatus, "NAO_REALIZADA");
    assert.equal(result.orderOfficialStatus, "ENCERRADO");
    assert.deepEqual(storedAttempts(id).map(({ status, endNature, endReason }) => (
      { status, endNature, endReason }
    )), [{ status: "closed_unsuccessfully", endNature: "terminal", endReason: "address_problem" }]);
    const entries = db.prepare(`SELECT entry_type AS type, component, party_type AS party,
      amount_cents AS amount, reason FROM financial_entries WHERE delivery_id = ?
      AND reason = 'address_problem' ORDER BY id`).all(id);
    assert.deepEqual(entries.map(({ type, component, party, amount }) => ({ type, component, party, amount })), [
      { type: "refund", component: "products", party: "client", amount: 1000 },
      { type: "distribution", component: "freight", party: "courier", amount: 71 },
      { type: "distribution", component: "freight", party: "company", amount: 25 },
      { type: "distribution", component: "freight", party: "ermes", amount: 5 },
    ]);
    assert.throws(() => directEntry("refund", "freight", "client", 1, `direct:${id}:freight-refund`));
    assert.throws(() => directEntry("distribution", "products", "courier", 1, `direct:${id}:products-distribution`));
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(`INSERT INTO delivery_occurrences
        (delivery_id, delivery_attempt_id, type, reported_by_user_id)
        VALUES (?, ?, 'recipient_absent', ?)`).run(id, storedAttempts(id)[0].id, courier1);
      assert.throws(() => directEntry("refund", "products", "client", 0, `direct:${id}:conflict`),
        /invalid financial entry kind/);
    } finally { db.exec("ROLLBACK"); }
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(`INSERT INTO delivery_attempts
        (delivery_id, attempt_number, courier_id, status, ended_at, end_reason, end_nature)
        VALUES (?, 2, ?, 'closed_unsuccessfully', CURRENT_TIMESTAMP, 'recipient_absent', 'terminal')`)
        .run(id, courier1);
      assert.throws(() => directEntry("refund", "products", "client", 0, `direct:${id}:wrong-attempt`),
        /invalid financial entry kind/);
    } finally { db.exec("ROLLBACK"); }
    const classificationTrigger = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='delivery_occurrences_classification_final'").get().sql;
    db.exec("DROP TRIGGER delivery_occurrences_classification_final");
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("UPDATE delivery_occurrences SET classified_by_user_id = ? WHERE id = ?")
        .run(companyUser2, occurrence.id);
      assert.throws(() => directEntry("refund", "products", "client", 0, `direct:${id}:foreign-classifier`),
        /invalid financial entry kind/);
    } finally {
      db.exec("ROLLBACK");
      db.exec(classificationTrigger);
    }
    assert.equal(db.prepare("SELECT destination_snapshot_json AS snapshot FROM orders WHERE id = ?")
      .get(item.delivery.orderId).snapshot, destination);
    assert.equal((await (await request(`/api/client/orders/confirmed/${item.delivery.orderId}`, {
      cookie: cookies.client1,
    })).json()).order.officialStatus, "ENCERRADO");
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM delivery_revalidations WHERE delivery_id = ?")
      .get(id).total, 0);
    assert.equal((await post(cookies.courier1, id, "confirm", { code: item.confirmationCode })).status, 404);
  });

  await context.test("SQL direto rejeita segundo return_reported do ciclo CLIENTE", async () => {
    const item = createDelivery(company1, client1, true, 101);
    const id = item.delivery.id;
    for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
      assert.equal((await post(cookies.courier1, id, action)).status, 200);
    }
    assert.equal((await post(cookies.courier1, id, "occurrences", {
      type: "address_problem", presentedAddress: JSON.parse(destination),
    })).status, 200);
    const occurrenceId = storedOccurrences(id)[0].id;
    assert.equal((await request(`/api/company/delivery-occurrences/${occurrenceId}/classify`, {
      cookie: cookies.company1, method: "POST", body: { responsibility: "CLIENTE" },
    })).status, 200);
    assert.equal((await post(cookies.courier1, id, "report-return")).status, 200);
    assert.equal((await request(`/api/company/deliveries/${id}/confirm-return`, {
      cookie: cookies.company1, method: "POST", body: {},
    })).status, 200);
    assert.ok(clientAddressEvidence(db, id, "closed"));
    const validLedger = db.prepare("SELECT * FROM financial_entries WHERE delivery_id = ? ORDER BY id")
      .all(id).map((row) => ({ ...row }));
    assert.equal(validLedger.filter((entry) => entry.reason === "address_problem").length, 4);
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(`INSERT INTO delivery_events (delivery_id, actor_user_id, event_type, details_json)
        VALUES (?, ?, 'return_reported', '{}')`).run(id, courier1);
      assert.equal(clientAddressEvidence(db, id, "closed"), null);
      const corrupted = {
        delivery: { ...db.prepare("SELECT * FROM deliveries WHERE id = ?").get(id) },
        attempts: storedAttempts(id), occurrences: storedOccurrences(id),
        events: db.prepare("SELECT * FROM delivery_events WHERE delivery_id = ? ORDER BY id")
          .all(id).map((row) => ({ ...row })),
        ledger: db.prepare("SELECT * FROM financial_entries WHERE delivery_id = ? ORDER BY id")
          .all(id).map((row) => ({ ...row })),
      };
      assert.throws(() => db.prepare(`INSERT INTO financial_entries (order_id, delivery_id,
        entry_type, component, party_type, party_user_id, amount_cents, reason, idempotency_key)
        VALUES (?, ?, 'refund', 'products', 'client', ?, 0, 'address_problem', ?)`)
        .run(item.delivery.orderId, id, client1, `duplicate:${id}:refund`), /invalid financial entry kind/);
      assert.throws(() => db.prepare(`INSERT INTO financial_entries (order_id, delivery_id,
        entry_type, component, party_type, party_company_id, amount_cents, reason, idempotency_key)
        VALUES (?, ?, 'distribution', 'freight', 'company', ?, 0, 'address_problem', ?)`)
        .run(item.delivery.orderId, id, company1, `duplicate:${id}:distribution`), /invalid financial entry kind/);
      assert.deepEqual({ ...db.prepare("SELECT * FROM deliveries WHERE id = ?").get(id) }, corrupted.delivery);
      assert.deepEqual(storedAttempts(id), corrupted.attempts);
      assert.deepEqual(storedOccurrences(id), corrupted.occurrences);
      assert.deepEqual(db.prepare("SELECT * FROM delivery_events WHERE delivery_id = ? ORDER BY id")
        .all(id).map((row) => ({ ...row })), corrupted.events);
      assert.deepEqual(db.prepare("SELECT * FROM financial_entries WHERE delivery_id = ? ORDER BY id")
        .all(id).map((row) => ({ ...row })), corrupted.ledger);
    } finally { db.exec("ROLLBACK"); }
    assert.ok(clientAddressEvidence(db, id, "closed"));
    assert.deepEqual(db.prepare("SELECT * FROM financial_entries WHERE delivery_id = ? ORDER BY id")
      .all(id).map((row) => ({ ...row })), validLedger);
  });

  await context.test("return_reported de tentativa recuperável anterior não bloqueia endereço atual", async () => {
    const item = createDelivery(company1, client1, true, 101);
    const id = item.delivery.id;
    for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
      assert.equal((await post(cookies.courier1, id, action)).status, 200);
    }
    assert.equal((await post(cookies.courier1, id, "fail", { reason: "Pane mecânica" })).status, 200);
    assert.equal((await post(cookies.courier1, id, "report-return")).status, 200);
    assert.equal((await request(`/api/company/deliveries/${id}/confirm-return`, {
      cookie: cookies.company1, method: "POST", body: {},
    })).status, 200);
    for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
      assert.equal((await post(cookies.courier1, id, action)).status, 200);
    }
    assert.equal((await post(cookies.courier1, id, "occurrences", {
      type: "address_problem", presentedAddress: JSON.parse(destination),
    })).status, 200);
    const occurrenceId = storedOccurrences(id).at(-1).id;
    assert.equal((await request(`/api/company/delivery-occurrences/${occurrenceId}/classify`, {
      cookie: cookies.company1, method: "POST", body: { responsibility: "CLIENTE" },
    })).status, 200);
    assert.equal((await post(cookies.courier1, id, "report-return")).status, 200);
    assert.equal((await request(`/api/company/deliveries/${id}/confirm-return`, {
      cookie: cookies.company1, method: "POST", body: {},
    })).status, 200);
    assert.equal(storedAttempts(id).length, 2);
    assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM delivery_events WHERE delivery_id = ?
      AND event_type = 'return_reported'`).get(id).total, 2);
    assert.ok(clientAddressEvidence(db, id, "closed"));
  });

  await context.test("falhas financeiras no retorno de endereço revertem estado, evento e ledger", async () => {
    for (const failure of ["refund", "distribution"]) {
      const item = createDelivery(company1, client1, true, 101);
      const id = item.delivery.id;
      for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
        assert.equal((await post(cookies.courier1, id, action)).status, 200);
      }
      assert.equal((await post(cookies.courier1, id, "occurrences", {
        type: "address_problem", presentedAddress: JSON.parse(destination),
      })).status, 200);
      const occurrenceId = storedOccurrences(id)[0].id;
      assert.equal((await request(`/api/company/delivery-occurrences/${occurrenceId}/classify`, {
        cookie: cookies.company1, method: "POST", body: { responsibility: "CLIENTE" },
      })).status, 200);
      assert.equal((await post(cookies.courier1, id, "report-return")).status, 200);
      const before = {
        delivery: { ...db.prepare("SELECT * FROM deliveries WHERE id = ?").get(id) },
        attempts: storedAttempts(id),
        occurrences: storedOccurrences(id),
        events: db.prepare("SELECT * FROM delivery_events WHERE delivery_id = ? ORDER BY id").all(id)
          .map((row) => ({ ...row })),
        ledger: db.prepare("SELECT * FROM financial_entries WHERE delivery_id = ? ORDER BY id").all(id)
          .map((row) => ({ ...row })),
      };
      db.exec(`CREATE TRIGGER fail_address_finance BEFORE INSERT ON financial_entries
        WHEN NEW.reason = 'address_problem' AND NEW.entry_type = '${failure}'
          AND (NEW.entry_type <> 'distribution' OR NEW.party_type = 'company')
        BEGIN SELECT RAISE(ABORT, 'forced address financial failure'); END;`);
      const failed = await request(`/api/company/deliveries/${id}/confirm-return`, {
        cookie: cookies.company1, method: "POST", body: {},
      });
      db.exec("DROP TRIGGER fail_address_finance");
      assert.equal(failed.status, 500);
      assert.deepEqual({ ...db.prepare("SELECT * FROM deliveries WHERE id = ?").get(id) }, before.delivery);
      assert.deepEqual(storedAttempts(id), before.attempts);
      assert.deepEqual(storedOccurrences(id), before.occurrences);
      assert.deepEqual(db.prepare("SELECT * FROM delivery_events WHERE delivery_id = ? ORDER BY id").all(id)
        .map((row) => ({ ...row })), before.events);
      assert.deepEqual(db.prepare("SELECT * FROM financial_entries WHERE delivery_id = ? ORDER BY id").all(id)
        .map((row) => ({ ...row })), before.ledger);
      assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM financial_entries
        WHERE delivery_id = ? AND reason = 'address_problem' AND entry_type = 'distribution'`)
        .get(id).total, 0);
      assert.equal((await request(`/api/company/deliveries/${id}/confirm-return`, {
        cookie: cookies.company1, method: "POST", body: {},
      })).status, 200);
    }
  });

  await context.test("classificação de endereço faz rollback se evento falha", async () => {
    const item = createDelivery(company1, client1, true, 100);
    const id = item.delivery.id;
    for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
      assert.equal((await post(cookies.courier1, id, action)).status, 200);
    }
    assert.equal((await post(cookies.courier1, id, "occurrences", {
      type: "address_problem", presentedAddress: JSON.parse(destination),
    })).status, 200);
    const occurrenceId = storedOccurrences(id)[0].id;
    db.exec(`CREATE TRIGGER fail_address_classification BEFORE INSERT ON delivery_events
      WHEN NEW.event_type = 'occurrence_classified'
      BEGIN SELECT RAISE(ABORT, 'forced address classification failure'); END;`);
    const failed = await request(`/api/company/delivery-occurrences/${occurrenceId}/classify`, {
      cookie: cookies.company1, method: "POST", body: { responsibility: "CLIENTE" },
    });
    db.exec("DROP TRIGGER fail_address_classification");
    assert.equal(failed.status, 500);
    assert.equal(storedOccurrences(id)[0].responsibility, null);
    assert.equal(storedAttempts(id)[0].status, "active");
    assert.equal(db.prepare("SELECT status FROM deliveries WHERE id = ?").get(id).status,
      "awaiting_confirmation");
    assert.equal((await request(`/api/company/delivery-occurrences/${occurrenceId}/classify`, {
      cookie: cookies.company1, method: "POST", body: { responsibility: "CLIENTE" },
    })).status, 200);
    assert.equal((await post(cookies.courier1, id, "report-return")).status, 200);
    assert.equal((await request(`/api/company/deliveries/${id}/confirm-return`, {
      cookie: cookies.company1, method: "POST", body: {},
    })).status, 200);
  });

  await context.test("falha no evento final desfaz encerramento terminal do retorno", async () => {
    for (const type of ["recipient_absent", "recipient_refused", "confirmation_failed"]) {
      const item = createDelivery();
      for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
        await post(cookies.courier1, item.delivery.id, action);
      }
      if (type === "confirmation_failed") await failConfirmation(item);
      else await post(cookies.courier1, item.delivery.id, "occurrences", { type });
      await post(cookies.courier1, item.delivery.id, "report-return");
      const before = { ...db.prepare(`SELECT status, courier_id AS courierId,
        returned_at AS returnedAt FROM deliveries WHERE id = ?`).get(item.delivery.id) };
      db.exec(`CREATE TRIGGER fail_return_confirmed_event BEFORE INSERT ON delivery_events
        WHEN NEW.event_type = 'return_confirmed'
        BEGIN SELECT RAISE(ABORT, 'forced terminal close event failure'); END;`);
      const failed = await request(`/api/company/deliveries/${item.delivery.id}/confirm-return`, {
        cookie: cookies.company1, method: "POST", body: {},
      });
      db.exec("DROP TRIGGER fail_return_confirmed_event");
      assert.equal(failed.status, 500);
      assert.deepEqual({ ...db.prepare(`SELECT status, courier_id AS courierId,
        returned_at AS returnedAt FROM deliveries WHERE id = ?`).get(item.delivery.id) }, before);
      assert.deepEqual(storedAttempts(item.delivery.id).map(({ status, endedAt, endNature }) => (
        { status, endedAt, endNature }
      )), [{ status: "returning", endedAt: null, endNature: null }]);
      assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM delivery_events
        WHERE delivery_id = ? AND event_type = 'return_confirmed'`).get(item.delivery.id).total, 0);

      const successful = await request(`/api/company/deliveries/${item.delivery.id}/confirm-return`, {
        cookie: cookies.company1, method: "POST", body: {},
      });
      assert.equal(successful.status, 200);
      const projected = (await successful.json()).delivery;
      assert.equal(projected.officialStatus, "NAO_REALIZADA");
      assert.equal(projected.orderOfficialStatus, "ENCERRADO");
    }
  });

  await context.test("cancelamentos e produto indisponível preservam regras antes e depois da coleta", async () => {
    const before = createDelivery(company1, client1, true);
    const cancelled = await request(`/api/client/deliveries/${before.delivery.id}/cancel`,
      { cookie: cookies.client1, method: "POST", body: {} });
    assert.equal(cancelled.status, 200);
    const cancelledDelivery = (await cancelled.json()).delivery;
    assert.equal(cancelledDelivery.status, "cancelled");
    assert.equal(cancelledDelivery.financial.refundedTotalCents, 1000);
    assert.equal(cancelledDelivery.financial.refundStatus, "full");
    const unavailable = createDelivery();
    const unavailableResponse = await request(`/api/company/deliveries/${unavailable.delivery.id}/product-unavailable`,
      { cookie: cookies.company1, method: "POST", body: {} });
    const unavailableDelivery = (await unavailableResponse.json()).delivery;
    assert.equal(unavailableDelivery.status, "cancelled");
    assert.ok(unavailableDelivery.events.some(({ eventType }) => eventType === "product_unavailable"));
    const afterPickup = createDelivery();
    for (const action of ["accept", "arrive-pickup", "collect"]) {
      await post(cookies.courier1, afterPickup.delivery.id, action);
    }
    db.prepare("UPDATE users SET order_blocked_until = '2099-01-01 00:00:00' WHERE id = ?").run(client1);
    const cancelledAfterPickup = await request(`/api/client/deliveries/${afterPickup.delivery.id}/cancel`,
      { cookie: cookies.client1, method: "POST", body: {} });
    const cancelledAfterPickupDelivery = (await cancelledAfterPickup.json()).delivery;
    assert.equal(cancelledAfterPickupDelivery.status, "returning");
    const cancellationEvent = cancelledAfterPickupDelivery.events.find(
      ({ eventType }) => eventType === "client_cancelled_after_pickup",
    );
    assert.deepEqual(cancellationEvent.details, {});
    await post(cookies.courier1, afterPickup.delivery.id, "report-return");
    const confirmedReturn = await request(`/api/company/deliveries/${afterPickup.delivery.id}/confirm-return`,
      { cookie: cookies.company1, method: "POST", body: {} });
    assert.equal(confirmedReturn.status, 200);
    const returnedDelivery = (await confirmedReturn.json()).delivery;
    assert.equal(returnedDelivery.status, "returned");
    assert.equal(returnedDelivery.officialStatus, "CANCELADA");
    assert.equal(returnedDelivery.orderOfficialStatus, "CANCELADO");
    const detail = await request(`/api/client/deliveries/${afterPickup.delivery.id}`,
      { cookie: cookies.client1 });
    assert.equal(detail.status, 200);
    const detailDelivery = (await detail.json()).delivery;
    assert.equal(detailDelivery.status, "returned");
    assert.equal(detailDelivery.officialStatus, "CANCELADA");
    assert.equal(detailDelivery.orderOfficialStatus, "CANCELADO");
    const repeated = transaction(() => createDeliveryForEligibleOrderInTransaction(afterPickup.delivery.orderId));
    assert.equal(repeated.created, false);
    assert.equal(repeated.delivery.id, afterPickup.delivery.id);
    assert.equal(repeated.delivery.status, "returned");
    assert.equal(repeated.delivery.officialStatus, "CANCELADA");
    assert.equal(repeated.confirmationCode, null);
    assert.equal((await request(`/api/client/orders/${afterPickup.delivery.orderId}/pay`,
      { cookie: cookies.client1, method: "POST", body: {} })).status, 409);
    const orderDespiteLegacyValue = await request("/api/client/orders", { cookie: cookies.client1, method: "POST",
      body: { companyId: company1, items: [{ productId: product, quantity: 1 }] } });
    const orderDespiteLegacyBody = await orderDespiteLegacyValue.json();
    assert.equal(orderDespiteLegacyValue.status, 201, orderDespiteLegacyBody.error);
  });

  await context.test("índice trata retornos como ativos e somente estados terminais liberam o motoboy", () => {
    const active = createDelivery().delivery.id;
    const second = createDelivery().delivery.id;
    const third = createDelivery().delivery.id;
    const fourth = createDelivery().delivery.id;
    db.prepare("UPDATE deliveries SET courier_id = ?, status = 'returning' WHERE id = ?")
      .run(indexCourier, active);
    assert.throws(() => db.prepare("UPDATE deliveries SET courier_id = ?, status = 'heading_to_pickup' WHERE id = ?")
      .run(indexCourier, second), /UNIQUE constraint failed|Duplicate entry/);
    db.prepare("UPDATE deliveries SET status = 'awaiting_return_confirmation' WHERE id = ?").run(active);
    assert.throws(() => db.prepare("UPDATE deliveries SET courier_id = ?, status = 'heading_to_pickup' WHERE id = ?")
      .run(indexCourier, second), /UNIQUE constraint failed|Duplicate entry/);
    db.prepare("UPDATE deliveries SET status = 'returned' WHERE id = ?").run(active);
    db.prepare("UPDATE deliveries SET courier_id = ?, status = 'heading_to_pickup' WHERE id = ?")
      .run(indexCourier, second);
    db.prepare("UPDATE deliveries SET status = 'completed' WHERE id = ?").run(second);
    db.prepare("UPDATE deliveries SET courier_id = ?, status = 'heading_to_pickup' WHERE id = ?")
      .run(indexCourier, third);
    db.prepare("UPDATE deliveries SET status = 'cancelled' WHERE id = ?").run(third);
    assert.equal(db.prepare("UPDATE deliveries SET courier_id = ?, status = 'heading_to_pickup' WHERE id = ?")
      .run(indexCourier, fourth).changes, 1);
  });

  await context.test("classificação CLIENTE e confirmação por código concorrentes não concluem juntas", async () => {
    const item = createDelivery(company1, client1, true, 101);
    const id = item.delivery.id;
    for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
      assert.equal((await post(cookies.courier1, id, action)).status, 200);
    }
    assert.equal((await post(cookies.courier1, id, "occurrences", {
      type: "address_problem", presentedAddress: JSON.parse(destination),
    })).status, 200);
    const occurrenceId = storedOccurrences(id)[0].id;
    const [classified, confirmed] = await Promise.all([
      request(`/api/company/delivery-occurrences/${occurrenceId}/classify`, {
        cookie: cookies.company1, method: "POST", body: { responsibility: "CLIENTE" },
      }),
      post(cookies.courier1, id, "confirm", { code: item.confirmationCode }),
    ]);
    assert.equal(classified.status, 200);
    assert.equal(confirmed.status, 409);
    assert.equal(db.prepare("SELECT status FROM deliveries WHERE id = ?").get(id).status, "returning");
    assert.equal(storedAttempts(id)[0].invalidCodeAttempts, 0);
    assert.equal((await post(cookies.courier1, id, "report-return")).status, 200);
    assert.equal((await request(`/api/company/deliveries/${id}/confirm-return`, {
      cookie: cookies.company1, method: "POST", body: {},
    })).status, 200);
  });

  await context.test("SISTEMA permite conclusão segura e demais responsabilidades não inventam desfecho", async () => {
    for (const responsibility of ["SISTEMA", "EMPRESA", "MOTOBOY", "INDEFINIDO"]) {
      const item = createDelivery(company1, client1, true, 100);
      const id = item.delivery.id;
      for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
        assert.equal((await post(cookies.courier1, id, action)).status, 200);
      }
      assert.equal((await post(cookies.courier1, id, "occurrences", {
        type: "address_problem", presentedAddress: JSON.parse(destination),
      })).status, 200);
      const occurrenceId = storedOccurrences(id)[0].id;
      const before = db.prepare("SELECT COUNT(*) AS total FROM financial_entries WHERE delivery_id = ?").get(id).total;
      assert.equal((await request(`/api/company/delivery-occurrences/${occurrenceId}/classify`, {
        cookie: cookies.company1, method: "POST", body: { responsibility },
      })).status, 200);
      assert.equal(db.prepare("SELECT status FROM deliveries WHERE id = ?").get(id).status,
        "awaiting_confirmation");
      assert.equal(storedAttempts(id)[0].status, "active");
      assert.equal(db.prepare("SELECT COUNT(*) AS total FROM financial_entries WHERE delivery_id = ?").get(id).total,
        before);
      assert.throws(() => db.prepare(`INSERT INTO financial_entries
        (order_id, delivery_id, entry_type, component, party_type, party_user_id,
         amount_cents, reason, idempotency_key)
        VALUES (?, ?, 'refund', 'products', 'client', ?, 1, 'address_problem', ?)`)
        .run(item.delivery.orderId, id, client1, `invalid:${id}:${responsibility}`));
      assert.throws(() => db.prepare(`INSERT INTO financial_entries
        (order_id, delivery_id, entry_type, component, party_type, party_user_id,
         amount_cents, reason, idempotency_key)
        VALUES (?, ?, 'distribution', 'freight', 'courier', ?, 1, 'address_problem', ?)`)
        .run(item.delivery.orderId, id, courier1, `invalid:${id}:${responsibility}:courier`));
      const confirmation = await post(cookies.courier1, id, "confirm", { code: item.confirmationCode });
      assert.equal(confirmation.status, responsibility === "SISTEMA" ? 200 : 409);
      if (responsibility === "SISTEMA") {
        assert.equal(db.prepare("SELECT status FROM deliveries WHERE id = ?").get(id).status, "completed");
        assert.equal(storedAttempts(id)[0].status, "completed");
        assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM financial_entries
          WHERE delivery_id = ? AND entry_type = 'distribution' AND reason = 'delivery_completed'`)
          .get(id).total, 3);
      } else {
        db.prepare("UPDATE deliveries SET status = 'returned', courier_id = NULL WHERE id = ?").run(id);
      }
    }
  });

  await context.test("endereço do cliente exige pagamentos e refunds compatíveis", async () => {
    const legacyMutate = (names, mutate) => {
      const saved = names.map((name) => db.prepare(`SELECT sql FROM sqlite_master
        WHERE type = 'trigger' AND name = ?`).get(name).sql);
      try {
        for (const name of names) db.exec(`DROP TRIGGER ${name}`);
        mutate();
      } finally {
        for (const sql of saved) db.exec(sql);
      }
    };
    const cases = [
      { name: "products parcial", freight: 101, priorProducts: 250, expectedRefund: 750 },
      { name: "products integral", freight: 101, priorProducts: 1000, expectedRefund: 0 },
      { name: "freight desconhecido", freight: null, expectedRefund: 1000 },
      { name: "freight conhecido sem payment", freight: 101, removeFreightPayment: true, fails: true },
      { name: "freight NULL com payment", freight: 101, clearFreightSnapshot: true, fails: true },
      { name: "pending pós-coleta", freight: 101, pending: true, fails: true },
      { name: "courier contraditório", freight: 101, courierMismatch: true, fails: true,
        expectedStatus: 409 },
      { name: "refund freight anterior", freight: 101, priorFreight: 1, fails: true },
      { name: "over-refund products", freight: 101, priorProducts: 1001, fails: true },
    ];
    for (const scenario of cases) {
      const item = createDelivery(company1, client1, true, scenario.freight);
      const id = item.delivery.id;
      for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
        assert.equal((await post(cookies.courier1, id, action)).status, 200, scenario.name);
      }
      assert.equal((await post(cookies.courier1, id, "occurrences", {
        type: "address_problem", presentedAddress: JSON.parse(destination),
      })).status, 200, scenario.name);
      const occurrenceId = storedOccurrences(id)[0].id;
      assert.equal((await request(`/api/company/delivery-occurrences/${occurrenceId}/classify`, {
        cookie: cookies.company1, method: "POST", body: { responsibility: "CLIENTE" },
      })).status, 200, scenario.name);
      assert.equal((await post(cookies.courier1, id, "report-return")).status, 200, scenario.name);
      if (scenario.priorProducts) {
        const insertPrior = () => {
          db.prepare(`INSERT INTO financial_entries (order_id, delivery_id, entry_type,
            component, party_type, party_user_id, amount_cents, reason, idempotency_key)
            VALUES (?, ?, 'refund', 'products', 'client', ?, ?, 'product_unavailable', ?)`)
            .run(item.delivery.orderId, id, client1, scenario.priorProducts, `prior:${id}:products`);
        };
        if (scenario.priorProducts > 1000) legacyMutate(["financial_entry_over_refund_insert"], insertPrior);
        else insertPrior();
      }
      if (scenario.priorFreight) db.prepare(`INSERT INTO financial_entries (order_id, delivery_id,
        entry_type, component, party_type, party_user_id, amount_cents, reason, idempotency_key)
        VALUES (?, ?, 'refund', 'freight', 'client', ?, ?, 'product_unavailable', ?)`)
        .run(item.delivery.orderId, id, client1, scenario.priorFreight, `prior:${id}:freight`);
      if (scenario.removeFreightPayment) {
        legacyMutate(["financial_entries_append_only_delete"], () =>
          db.prepare("DELETE FROM financial_entries WHERE order_id = ? AND component = 'freight'")
            .run(item.delivery.orderId));
      }
      if (scenario.clearFreightSnapshot) db.prepare("UPDATE orders SET freight_total_cents = NULL WHERE id = ?")
        .run(item.delivery.orderId);
      if (scenario.pending) legacyMutate(["order_payment_ledger_regression_update"], () =>
        db.prepare("UPDATE orders SET payment_status = 'pending' WHERE id = ?")
          .run(item.delivery.orderId));
      if (scenario.courierMismatch) db.prepare("UPDATE delivery_attempts SET courier_id = ? WHERE delivery_id = ?")
        .run(courier2, id);
      const before = {
        delivery: { ...db.prepare("SELECT * FROM deliveries WHERE id = ?").get(id) },
        attempt: storedAttempts(id),
        entries: db.prepare("SELECT COUNT(*) AS total FROM financial_entries WHERE delivery_id = ?").get(id).total,
      };
      const response = await request(`/api/company/deliveries/${id}/confirm-return`, {
        cookie: cookies.company1, method: "POST", body: {},
      });
      assert.equal(response.status, scenario.expectedStatus ?? (scenario.fails ? 500 : 200), scenario.name);
      if (scenario.fails) {
        assert.deepEqual({ ...db.prepare("SELECT * FROM deliveries WHERE id = ?").get(id) }, before.delivery);
        assert.deepEqual(storedAttempts(id), before.attempt);
        assert.equal(db.prepare("SELECT COUNT(*) AS total FROM financial_entries WHERE delivery_id = ?").get(id).total,
          before.entries);
        db.prepare("UPDATE deliveries SET status = 'returned', courier_id = NULL WHERE id = ?").run(id);
      } else {
        const refunds = db.prepare(`SELECT amount_cents AS amount FROM financial_entries
          WHERE delivery_id = ? AND reason = 'address_problem' AND entry_type = 'refund'`).all(id);
        assert.equal(refunds.reduce((sum, row) => sum + row.amount, 0), scenario.expectedRefund, scenario.name);
        if (scenario.freight === null) {
          const detail = await (await request(`/api/company/deliveries/${id}`, {
            cookie: cookies.company1,
          })).json();
          assert.ok(detail.delivery.financial.pending.includes("freight_amount_unavailable"));
        }
      }
    }
  });

  await context.test("report-return de endereço rejeita tentativa ou responsabilidade incoerente", async () => {
    for (const scenario of [
      { label: "active sem classificação", attemptStatus: "active", responsibility: null },
      { label: "returning sem classificação", attemptStatus: "returning", responsibility: null },
      ...["SISTEMA", "EMPRESA", "MOTOBOY", "INDEFINIDO"].map((responsibility) => ({
        label: responsibility, attemptStatus: "returning", responsibility,
      })),
    ]) {
      const item = createDelivery(company1, client1, true, 101);
      const id = item.delivery.id;
      for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
        assert.equal((await post(cookies.courier1, id, action)).status, 200, scenario.label);
      }
      assert.equal((await post(cookies.courier1, id, "occurrences", {
        type: "address_problem", presentedAddress: JSON.parse(destination),
      })).status, 200, scenario.label);
      if (scenario.responsibility !== null) {
        const occurrenceId = storedOccurrences(id)[0].id;
        assert.equal((await request(`/api/company/delivery-occurrences/${occurrenceId}/classify`, {
          cookie: cookies.company1, method: "POST", body: { responsibility: scenario.responsibility },
        })).status, 200, scenario.label);
      }
      db.prepare("UPDATE delivery_attempts SET status = ? WHERE delivery_id = ?")
        .run(scenario.attemptStatus, id);
      db.prepare("UPDATE deliveries SET status = 'returning', return_reason = 'address_problem' WHERE id = ?")
        .run(id);
      const before = {
        delivery: { ...db.prepare("SELECT * FROM deliveries WHERE id = ?").get(id) },
        attempts: storedAttempts(id), occurrences: storedOccurrences(id),
        events: db.prepare("SELECT * FROM delivery_events WHERE delivery_id = ? ORDER BY id")
          .all(id).map((row) => ({ ...row })),
        ledger: db.prepare("SELECT * FROM financial_entries WHERE delivery_id = ? ORDER BY id")
          .all(id).map((row) => ({ ...row })),
      };
      assert.equal((await post(cookies.courier1, id, "report-return")).status, 409, scenario.label);
      assert.deepEqual({ ...db.prepare("SELECT * FROM deliveries WHERE id = ?").get(id) }, before.delivery);
      assert.deepEqual(storedAttempts(id), before.attempts);
      assert.deepEqual(storedOccurrences(id), before.occurrences);
      assert.deepEqual(db.prepare("SELECT * FROM delivery_events WHERE delivery_id = ? ORDER BY id")
        .all(id).map((row) => ({ ...row })), before.events);
      assert.deepEqual(db.prepare("SELECT * FROM financial_entries WHERE delivery_id = ? ORDER BY id")
        .all(id).map((row) => ({ ...row })), before.ledger);
      assert.equal(before.delivery.status, "returning");
      assert.equal(before.delivery.return_reported_at, null);
      db.prepare("UPDATE deliveries SET status = 'returned', courier_id = NULL WHERE id = ?").run(id);
    }
  });

  let systemAddressSequence = 0;
  async function prepareSystemAddress(item = null, freightCents = 101) {
    systemAddressSequence += 1;
    const uniqueAddress = JSON.stringify({
      ...JSON.parse(destination), number: String(1000 + systemAddressSequence),
    });
    item ??= createDelivery(company1, client1, true, freightCents, uniqueAddress);
    const id = item.delivery.id;
    for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
      assert.equal((await post(cookies.courier1, id, action)).status, 200);
    }
    assert.equal((await post(cookies.courier1, id, "occurrences", {
      type: "address_problem", description: "O ERMES apresentou o endereço incorretamente.",
      presentedAddress: JSON.parse(db.prepare(`SELECT destination_snapshot_json AS value
        FROM orders WHERE id = ?`).get(item.delivery.orderId).value),
    })).status, 200);
    const occurrenceId = storedOccurrences(id).at(-1).id;
    assert.equal((await request(`/api/company/delivery-occurrences/${occurrenceId}/classify`, {
      cookie: cookies.company1, method: "POST",
      body: { responsibility: "SISTEMA", analysisResult: "Falha confirmada no ERMES." },
    })).status, 200);
    return { item, id, occurrenceId };
  }

  async function receiveSystemAddress(prepared) {
    assert.equal((await post(cookies.courier1, prepared.id, "system-address-return")).status, 200);
    assert.equal((await post(cookies.courier1, prepared.id, "report-return")).status, 200);
    assert.equal((await request(`/api/company/deliveries/${prepared.id}/confirm-return`, {
      cookie: cookies.company1, method: "POST", body: {},
    })).status, 200);
    return db.prepare("SELECT * FROM system_address_resolutions WHERE delivery_id = ?")
      .get(prepared.id);
  }

  const resolveSystem = (id, cookie, body) => request(
    `/api/company/deliveries/${id}/system-address-resolution`,
    { cookie, method: "POST", body },
  );

  await context.test("erro SISTEMA corrigido preserva código e só cria tentativa na nova coleta", async () => {
    const prepared = await prepareSystemAddress();
    const codeBefore = db.prepare(`SELECT confirmation_code_hash AS hash,
      confirmation_code_ciphertext AS ciphertext FROM deliveries WHERE id = ?`).get(prepared.id);
    const cycle = await receiveSystemAddress(prepared);
    const attemptBefore = { ...storedAttempts(prepared.id)[0] };
    assert.equal(cycle.resolution, "pending");
    assert.equal(db.prepare("SELECT status FROM deliveries WHERE id = ?").get(prepared.id).status,
      "awaiting_revalidation");
    assert.equal(storedAttempts(prepared.id).length, 1);
    for (const clientAvailable of [undefined, false]) {
      const body = { resolution: "corrected", verificationResult: "Correção comprovada." };
      if (clientAvailable !== undefined) body.clientAvailable = clientAvailable;
      assert.equal((await resolveSystem(prepared.id, cookies.company1, body)).status, 400);
    }
    const corrected = await resolveSystem(prepared.id, cookies.company1, {
      resolution: "corrected", clientAvailable: true,
      verificationResult: "Apresentação corrigida e cliente disponível.",
    });
    assert.equal(corrected.status, 200);
    const correctedBody = await corrected.json();
    assert.equal(correctedBody.delivery.status, "available");
    assert.equal(correctedBody.delivery.officialStatus, "DISPONIVEL");
    assert.equal(correctedBody.delivery.systemAddressResolutions[0].resolution, "corrected");
    assert.equal(correctedBody.delivery.systemAddressResolutions[0].clientAvailable, 1);
    assert.deepEqual(db.prepare(`SELECT confirmation_code_hash AS hash,
      confirmation_code_ciphertext AS ciphertext FROM deliveries WHERE id = ?`).get(prepared.id), codeBefore);
    assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM financial_entries
      WHERE delivery_id = ? AND reason = 'system_address_persistent'`).get(prepared.id).total, 0);
    assert.deepEqual(storedAttempts(prepared.id)[0], attemptBefore);
    assert.equal((await post(cookies.courier1, prepared.id, "accept")).status, 200);
    assert.equal((await post(cookies.courier1, prepared.id, "arrive-pickup")).status, 200);
    assert.equal(storedAttempts(prepared.id).length, 1);
    assert.equal((await post(cookies.courier1, prepared.id, "collect")).status, 200);
    const attempts = storedAttempts(prepared.id);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].attemptNumber, 2);
    assert.equal(attempts[1].invalidCodeAttempts, 0);
    assert.equal(attempts[0].endedAt, attemptBefore.endedAt);
    assert.equal((await post(cookies.courier1, prepared.id, "arrive-destination")).status, 200);
    assert.equal((await post(cookies.courier1, prepared.id, "confirm",
      { code: prepared.item.confirmationCode })).status, 200);
    assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM financial_entries WHERE delivery_id = ?
      AND entry_type = 'distribution' AND reason = 'delivery_completed'`).get(prepared.id).total, 3);
  });

  await context.test("erro SISTEMA persistente encerra, reembolsa integralmente e bloqueia só o endereço canônico", async () => {
    const prepared = await prepareSystemAddress();
    const originalSnapshot = db.prepare("SELECT destination_snapshot_json AS value FROM orders WHERE id = ?")
      .get(prepared.item.delivery.orderId).value;
    const reorderedSnapshot = JSON.stringify(Object.fromEntries(
      Object.entries(JSON.parse(originalSnapshot)).reverse()));
    const presented = storedOccurrences(prepared.id)[0].evidence.presentedAddress;
    const recipient = JSON.stringify({ type: "self", name: "cliente1@ermes.local" });
    const oldDraft = Number(db.prepare(`INSERT INTO orders
      (client_id, company_id, status, version, destination_snapshot_json,
       recipient_snapshot_json, items_total_cents)
      VALUES (?, ?, 'draft', 1, ?, ?, 1000)`)
      .run(client1, company1, reorderedSnapshot, recipient).lastInsertRowid);
    db.prepare(`INSERT INTO order_items
      (order_id, product_id, quantity, unit_price_cents, unit_weight_kg)
      VALUES (?, ?, 1, 1000, 1)`).run(oldDraft, product);
    const oldConfirmed = Number(db.prepare(`INSERT INTO orders
      (client_id, company_id, status, destination_snapshot_json,
       recipient_snapshot_json, items_total_cents, freight_total_cents,
       payment_status, confirmed_at)
      VALUES (?, ?, 'confirmed', ?, ?, 1000, 101, 'pending', CURRENT_TIMESTAMP)`)
      .run(client1, company1, reorderedSnapshot, recipient).lastInsertRowid);
    const oldPaid = Number(db.prepare(`INSERT INTO orders
      (client_id, company_id, status, destination_snapshot_json,
       recipient_snapshot_json, items_total_cents, freight_total_cents,
       payment_status, payment_paid_at, confirmed_at)
      VALUES (?, ?, 'confirmed', ?, ?, 1000, 101, 'paid', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
      .run(client1, company1, reorderedSnapshot, recipient).lastInsertRowid);
    for (const orderId of [oldConfirmed, oldPaid]) {
      db.prepare(`INSERT INTO order_items
        (order_id, product_id, quantity, unit_price_cents, unit_weight_kg)
        VALUES (?, ?, 1, 1000, 1)`).run(orderId, product);
    }
    await receiveSystemAddress(prepared);
    assert.equal((await resolveSystem(prepared.id, cookies.company1, {
      resolution: "persistent",
      verificationResult: "Não existe correção confiável em prazo previsível.",
    })).status, 200);
    const detail = await (await request(`/api/company/deliveries/${prepared.id}`,
      { cookie: cookies.company1 })).json();
    assert.equal(detail.delivery.status, "returned");
    assert.equal(detail.delivery.officialStatus, "NAO_REALIZADA");
    assert.equal(detail.delivery.orderOfficialStatus, "ENCERRADO");
    const persistentEntries = db.prepare(`SELECT entry_type AS entryType, component,
      amount_cents AS amountCents FROM financial_entries
      WHERE delivery_id = ? AND reason = 'system_address_persistent' ORDER BY id`).all(prepared.id);
    assert.deepEqual(persistentEntries.map((entry) => ({ ...entry })), [
      { entryType: "refund", component: "products", amountCents: 1000 },
      { entryType: "refund", component: "freight", amountCents: 101 },
    ]);
    assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM financial_entries
      WHERE delivery_id = ? AND entry_type = 'distribution'
        AND reason = 'system_address_persistent'`).get(prepared.id).total, 0);
    assert.equal(db.prepare("SELECT destination_snapshot_json AS value FROM orders WHERE id = ?")
      .get(prepared.item.delivery.orderId).value, originalSnapshot);
    assert.deepEqual(storedOccurrences(prepared.id)[0].evidence.presentedAddress, presented);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM system_address_blocks WHERE cleared_at IS NULL")
      .get().total, 1);
    const storedBlock = db.prepare(`SELECT canonical_address_json AS value FROM system_address_blocks
      WHERE source_resolution_id = ?`).get(db.prepare(`SELECT id FROM system_address_resolutions
      WHERE delivery_id = ?`).get(prepared.id).id).value;
    assert.equal(storedBlock, canonicalSystemAddress(originalSnapshot));
    assert.equal(canonicalSystemAddress(storedBlock), storedBlock);
    assert.equal(isSystemAddressBlocked(db, reorderedSnapshot), true);
    assert.throws(() => db.prepare("UPDATE orders SET status = 'confirmed' WHERE id = ?")
      .run(oldDraft), /system cannot process blocked address/);
    assert.throws(() => db.prepare("UPDATE orders SET payment_status = 'paid' WHERE id = ?")
      .run(oldConfirmed), /system cannot process blocked address/);
    assert.throws(() => db.prepare("INSERT INTO deliveries(order_id) VALUES (?)")
      .run(oldPaid), /system cannot process blocked address/);
    assert.equal(db.prepare("SELECT status FROM orders WHERE id = ?").get(oldDraft).status, "draft");
    assert.equal(db.prepare("SELECT payment_status FROM orders WHERE id = ?")
      .get(oldConfirmed).payment_status, "pending");
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM deliveries WHERE order_id = ?")
      .get(oldPaid).total, 0);
    for (const [field, value] of [
      ["number", "200"], ["street", "Rua Diferente"],
      ["postalCode", "02002000"], ["complement", "Sala 2"],
    ]) {
      const changed = JSON.stringify({ ...JSON.parse(originalSnapshot), [field]: value });
      assert.equal(isSystemAddressBlocked(db, changed), false, field);
      const differentDraft = Number(db.prepare(`INSERT INTO orders
        (client_id, company_id, status, version, destination_snapshot_json,
         recipient_snapshot_json, items_total_cents)
        VALUES (?, ?, 'draft', 1, ?, ?, 1000)`)
        .run(client1, company1, changed, recipient).lastInsertRowid);
      assert.equal(db.prepare("UPDATE orders SET status = 'confirmed' WHERE id = ?")
        .run(differentDraft).changes, 1, field);
      assert.equal(db.prepare(`UPDATE orders SET payment_status = 'paid',
        payment_paid_at = CURRENT_TIMESTAMP WHERE id = ?`).run(differentDraft).changes, 1, field);
      assert.equal(db.prepare("INSERT INTO deliveries(order_id) VALUES (?)")
        .run(differentDraft).changes, 1, field);
    }
    assert.equal(isSystemAddressBlocked(db, "{invalid"), false);
    assert.equal((await request(`/api/company/orders/${oldDraft}/confirm`, {
      cookie: cookies.company1, method: "POST", body: { version: 1 },
    })).status, 409);
    assert.equal((await request(`/api/client/orders/${oldConfirmed}/pay`, {
      cookie: cookies.client1, method: "POST", body: {},
    })).status, 409);
    assert.equal(db.prepare("SELECT payment_status AS value FROM orders WHERE id = ?")
      .get(oldConfirmed).value, "pending");
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM deliveries WHERE order_id = ?")
      .get(oldConfirmed).total, 0);
    assert.throws(() => transaction(() => createDeliveryForEligibleOrderInTransaction(oldPaid)),
      /ainda não pode processar este endereço/);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM deliveries WHERE order_id = ?")
      .get(oldPaid).total, 0);

    const otherAddress = JSON.stringify({
      postalCode: "01001000", state: "SP", city: "São Paulo", neighborhood: "Centro",
      street: "Rua Dois", number: "10", complement: "",
    });
    const otherDraft = Number(db.prepare(`INSERT INTO orders
      (client_id, company_id, status, version, destination_snapshot_json,
       recipient_snapshot_json, items_total_cents)
      VALUES (?, ?, 'draft', 1, ?, ?, 1000)`)
      .run(client1, company1, otherAddress, recipient).lastInsertRowid);
    db.prepare(`INSERT INTO order_items
      (order_id, product_id, quantity, unit_price_cents, unit_weight_kg)
      VALUES (?, ?, 1, 1000, 1)`).run(otherDraft, product);
    assert.equal((await request(`/api/client/orders/${otherDraft}/submit`, {
      cookie: cookies.client1, method: 'POST', body: { version: 1 },
    })).status, 200);
    assert.equal((await request(`/api/company/orders/${otherDraft}/confirm`, {
      cookie: cookies.company1, method: "POST", body: { version: 1 },
    })).status, 200);
    assert.equal((await post(cookies.courier1, prepared.id, "accept")).status, 409);
  });

  await context.test("snapshot reordenado da própria entrega permite resolução persistente", async () => {
    const reordered = JSON.stringify(Object.fromEntries(Object.entries({
      ...JSON.parse(destination), number: "900001",
    }).reverse()));
    const prepared = await prepareSystemAddress(createDelivery(company1, client1, true, 101, reordered));
    await receiveSystemAddress(prepared);
    assert.equal((await resolveSystem(prepared.id, cookies.company1, {
      resolution: "persistent", verificationResult: "Persistência comprovada.",
    })).status, 200);
    assert.ok(systemAddressEvidence(db, prepared.id, "persistent"));
    assert.equal(db.prepare(`SELECT EXISTS(${SYSTEM_ADDRESS_PERSISTENT_SQL}
      AND d.id = ?) AS valid`).get(prepared.id).valid, 1);
    assert.equal(isSystemAddressBlocked(db, reordered), true);
  });

  await context.test("SQL persistente rejeita chegada duplicada somente no ciclo atual", async () => {
    const prepared = await prepareSystemAddress();
    await receiveSystemAddress(prepared);
    assert.equal((await resolveSystem(prepared.id, cookies.company1, {
      resolution: "persistent", verificationResult: "Erro persistente.",
    })).status, 200);
    const validSql = () => Boolean(db.prepare(`SELECT EXISTS(${SYSTEM_ADDRESS_PERSISTENT_SQL}
      AND d.id = ?) AS valid`).get(prepared.id).valid);
    assert.ok(systemAddressEvidence(db, prepared.id, "persistent"));
    assert.equal(validSql(), true);
    const ledgerBefore = db.prepare("SELECT * FROM financial_entries WHERE delivery_id = ? ORDER BY id")
      .all(prepared.id);
    db.prepare(`INSERT INTO delivery_events(delivery_id, event_type, actor_user_id)
      VALUES (?, 'courier_arrived_at_destination', ?)`).run(prepared.id, courier1);
    assert.equal(systemAddressEvidence(db, prepared.id, "persistent"), null);
    assert.equal(validSql(), false);
    for (const component of ["products", "freight"]) {
      assert.throws(() => db.prepare(`INSERT INTO financial_entries
        (order_id, delivery_id, entry_type, component, party_type, party_user_id,
         amount_cents, reason, idempotency_key)
        VALUES (?, ?, 'refund', ?, 'client', ?, 0, 'system_address_persistent', ?)`)
        .run(prepared.item.delivery.orderId, prepared.id, component, client1,
          `duplicate-arrival:${component}:${prepared.id}`), /invalid financial entry kind/);
    }
    assert.deepEqual(db.prepare("SELECT * FROM financial_entries WHERE delivery_id = ? ORDER BY id")
      .all(prepared.id), ledgerBefore);
  });

  await context.test("chegada da tentativa recuperável anterior não invalida o ciclo persistente", async () => {
    const first = await prepareSystemAddress();
    await receiveSystemAddress(first);
    assert.equal((await resolveSystem(first.id, cookies.company1, {
      resolution: "corrected", clientAvailable: true, verificationResult: "Corrigido.",
    })).status, 200);
    const second = await prepareSystemAddress(first.item);
    await receiveSystemAddress(second);
    assert.equal((await resolveSystem(second.id, cookies.company1, {
      resolution: "persistent", verificationResult: "Erro persistente na nova tentativa.",
    })).status, 200);
    assert.equal(storedAttempts(second.id).length, 2);
    assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM delivery_events
      WHERE delivery_id = ? AND event_type = 'courier_arrived_at_destination'`).get(second.id).total, 2);
    assert.ok(systemAddressEvidence(db, second.id, "persistent"));
    assert.equal(db.prepare(`SELECT EXISTS(${SYSTEM_ADDRESS_PERSISTENT_SQL}
      AND d.id = ?) AS valid`).get(second.id).valid, 1);
  });

  await context.test("falha no segundo refund reverte resolução, terminalidade, evento e primeiro refund", async () => {
    const prepared = await prepareSystemAddress();
    const cycle = await receiveSystemAddress(prepared);
    const before = {
      delivery: { ...db.prepare("SELECT * FROM deliveries WHERE id = ?").get(prepared.id) },
      resolution: { ...cycle },
      events: db.prepare("SELECT * FROM delivery_events WHERE delivery_id = ? ORDER BY id")
        .all(prepared.id).map((row) => ({ ...row })),
      ledger: db.prepare("SELECT * FROM financial_entries WHERE delivery_id = ? ORDER BY id")
        .all(prepared.id).map((row) => ({ ...row })),
    };
    assert.throws(() => db.prepare(`INSERT INTO financial_entries
      (order_id, delivery_id, entry_type, component, party_type, party_user_id,
       amount_cents, reason, idempotency_key)
      VALUES (?, ?, 'refund', 'products', 'client', ?, 1, 'system_address_persistent', ?)`)
      .run(prepared.item.delivery.orderId, prepared.id, client1, `premature:${prepared.id}`),
    /invalid financial entry kind/);
    db.exec(`CREATE TRIGGER fail_system_address_freight_refund
      BEFORE INSERT ON financial_entries
      WHEN NEW.reason = 'system_address_persistent' AND NEW.entry_type = 'refund'
        AND NEW.component = 'freight'
      BEGIN SELECT RAISE(ABORT, 'forced freight refund failure'); END;`);
    const failed = await resolveSystem(prepared.id, cookies.company1, {
      resolution: "persistent", verificationResult: "Falha persistente comprovada.",
    });
    db.exec("DROP TRIGGER fail_system_address_freight_refund");
    assert.equal(failed.status, 500);
    assert.deepEqual({ ...db.prepare("SELECT * FROM deliveries WHERE id = ?").get(prepared.id) },
      before.delivery);
    assert.deepEqual({ ...db.prepare("SELECT * FROM system_address_resolutions WHERE id = ?")
      .get(cycle.id) }, before.resolution);
    assert.deepEqual(db.prepare("SELECT * FROM delivery_events WHERE delivery_id = ? ORDER BY id")
      .all(prepared.id).map((row) => ({ ...row })), before.events);
    assert.deepEqual(db.prepare("SELECT * FROM financial_entries WHERE delivery_id = ? ORDER BY id")
      .all(prepared.id).map((row) => ({ ...row })), before.ledger);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM system_address_blocks WHERE source_resolution_id = ?")
      .get(cycle.id).total, 0);
    assert.equal((await resolveSystem(prepared.id, cookies.company1, {
      resolution: "persistent", verificationResult: "Falha persistente comprovada.",
    })).status, 200);
    assert.throws(() => db.prepare(`INSERT INTO financial_entries
      (order_id, delivery_id, entry_type, component, party_type, party_company_id,
       amount_cents, reason, idempotency_key)
      VALUES (?, ?, 'distribution', 'freight', 'company', ?, 0,
        'system_address_persistent', ?)`)
      .run(prepared.item.delivery.orderId, prepared.id, company1, `distribution:${prepared.id}`),
    /invalid financial entry kind/);
  });

  await context.test("rotas SISTEMA preservam autorização, ordem e idempotência operacional", async () => {
    const item = createDelivery(company1, client1, true, 101);
    const id = item.delivery.id;
    for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
      assert.equal((await post(cookies.courier1, id, action)).status, 200);
    }
    assert.equal((await post(cookies.courier1, id, "occurrences", {
      type: "address_problem", presentedAddress: JSON.parse(destination),
    })).status, 200);
    assert.equal((await post(cookies.courier1, id, "system-address-return")).status, 409);
    const occurrenceId = storedOccurrences(id)[0].id;
    assert.equal((await request(`/api/company/delivery-occurrences/${occurrenceId}/classify`, {
      cookie: cookies.company1, method: "POST", body: { responsibility: "SISTEMA" },
    })).status, 200);
    const path = `/api/courier/deliveries/${id}/system-address-return`;
    assert.equal((await request(path, { method: "POST", body: {} })).status, 401);
    assert.equal((await request(path, { cookie: cookies.company1, method: "POST", body: {} })).status, 403);
    assert.equal((await request(path, { cookie: cookies.otherCourier, method: "POST", body: {} })).status, 404);
    assert.equal((await request(path, { cookie: cookies.courier2, method: "POST", body: {} })).status, 404);
    assert.equal((await request(path, { cookie: cookies.courier1, method: "POST", body: {} })).status, 200);
    assert.equal((await request(path, { cookie: cookies.courier1, method: "POST", body: {} })).status, 409);
    assert.equal((await post(cookies.courier1, id, "report-return")).status, 200);
    assert.equal((await request(`/api/company/deliveries/${id}/confirm-return`, {
      cookie: cookies.company1, method: "POST", body: {},
    })).status, 200);
    const resolutionPath = `/api/company/deliveries/${id}/system-address-resolution`;
    const body = { resolution: "corrected", clientAvailable: true, verificationResult: "Corrigido." };
    assert.equal((await request(resolutionPath, { method: "POST", body })).status, 401);
    assert.equal((await request(resolutionPath, { cookie: cookies.courier1, method: "POST", body })).status, 403);
    assert.equal((await request(resolutionPath, { cookie: cookies.company2, method: "POST", body })).status, 404);
    assert.equal((await request(resolutionPath, { cookie: cookies.company1, method: "POST", body })).status, 200);
  });

  await context.test("SQL direto persistente rejeita responsabilidades e estados sem cadeia completa", async () => {
    const attemptInsert = (item, suffix, entryType = "refund") => db.prepare(`INSERT INTO financial_entries
      (order_id, delivery_id, entry_type, component, party_type, party_user_id,
       party_company_id, amount_cents, reason, idempotency_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'system_address_persistent', ?)`)
      .run(item.delivery.orderId, item.delivery.id, entryType,
        entryType === "refund" ? "products" : "freight",
        entryType === "refund" ? "client" : "company",
        entryType === "refund" ? client1 : null,
        entryType === "distribution" ? company1 : null, suffix);
    for (const responsibility of [null, "CLIENTE", "SISTEMA", "EMPRESA", "MOTOBOY", "INDEFINIDO"]) {
      const item = createDelivery(company1, client1, true, 101);
      const id = item.delivery.id;
      for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
        assert.equal((await post(cookies.courier1, id, action)).status, 200);
      }
      assert.equal((await post(cookies.courier1, id, "occurrences", {
        type: "address_problem", presentedAddress: JSON.parse(destination),
      })).status, 200);
      if (responsibility !== null) {
        const occurrenceId = storedOccurrences(id)[0].id;
        assert.equal((await request(`/api/company/delivery-occurrences/${occurrenceId}/classify`, {
          cookie: cookies.company1, method: "POST", body: { responsibility },
        })).status, 200);
      }
      assert.throws(() => attemptInsert(item, `sql-refund:${id}`), /invalid financial entry kind/);
      assert.throws(() => attemptInsert(item, `sql-distribution:${id}`, "distribution"),
        /invalid financial entry kind/);
      assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM financial_entries WHERE delivery_id = ?
        AND reason = 'system_address_persistent'`).get(id).total, 0);
      db.prepare("UPDATE deliveries SET status = 'returned', courier_id = NULL WHERE id = ?").run(id);
    }

    const pending = await prepareSystemAddress();
    await receiveSystemAddress(pending);
    assert.throws(() => attemptInsert(pending.item, `sql-pending:${pending.id}`),
      /invalid financial entry kind/);
    assert.equal((await resolveSystem(pending.id, cookies.company1, {
      resolution: "corrected", clientAvailable: true, verificationResult: "Corrigido.",
    })).status, 200);
    assert.throws(() => attemptInsert(pending.item, `sql-corrected:${pending.id}`),
      /invalid financial entry kind/);
  });

  await context.test("persistente reconcilia frete nulo, pagamentos e refunds acumulados", async () => {
    const mutateWithoutTriggers = (names, mutate) => {
      const sql = names.map((name) => db.prepare(`SELECT sql FROM sqlite_master
        WHERE type = 'trigger' AND name = ?`).get(name).sql);
      try {
        for (const name of names) db.exec(`DROP TRIGGER ${name}`);
        mutate();
      } finally {
        for (const statement of sql) db.exec(statement);
      }
    };
    const cases = [
      { name: "freight NULL sem payment", freight: null, expected: { products: 1000 } },
      { name: "refunds parciais", freight: 101, priorProducts: 250, priorFreight: 20,
        expected: { products: 750, freight: 81 } },
      { name: "refunds integrais", freight: 101, priorProducts: 1000, priorFreight: 101,
        expected: {} },
      { name: "freight NULL com payment", freight: null, addFreightPayment: 1, fails: true },
      { name: "freight conhecido sem payment", freight: 101, removeFreightPayment: true, fails: true },
      { name: "payment divergente", freight: 101, divergentFreightPayment: 100, fails: true },
      { name: "over-refund", freight: 101, priorProducts: 1001, fails: true },
    ];
    for (const scenario of cases) {
      const prepared = await prepareSystemAddress(null, scenario.freight);
      await receiveSystemAddress(prepared);
      const orderId = prepared.item.delivery.orderId;
      const insertPrior = (component, amount) => db.prepare(`INSERT INTO financial_entries
        (order_id, delivery_id, entry_type, component, party_type, party_user_id,
         amount_cents, reason, idempotency_key)
        VALUES (?, ?, 'refund', ?, 'client', ?, ?, 'product_unavailable', ?)`)
        .run(orderId, prepared.id, component, client1, amount,
          `prior-system:${prepared.id}:${component}`);
      if (scenario.priorProducts) {
        if (scenario.priorProducts > 1000) {
          mutateWithoutTriggers(["financial_entry_over_refund_insert"], () =>
            insertPrior("products", scenario.priorProducts));
        } else insertPrior("products", scenario.priorProducts);
      }
      if (scenario.priorFreight) insertPrior("freight", scenario.priorFreight);
      if (scenario.addFreightPayment) {
        mutateWithoutTriggers(["financial_entry_payment_owner_insert"], () =>
          db.prepare(`INSERT INTO financial_entries
            (order_id, delivery_id, entry_type, component, party_type, party_user_id,
             amount_cents, reason, idempotency_key)
            VALUES (?, ?, 'payment', 'freight', 'client', ?, ?, 'simulated_payment', ?)`)
            .run(orderId, prepared.id, client1, scenario.addFreightPayment,
              `extra-payment:${prepared.id}:freight`));
      }
      if (scenario.removeFreightPayment) {
        mutateWithoutTriggers(["financial_entries_append_only_delete"], () =>
          db.prepare(`DELETE FROM financial_entries WHERE order_id = ? AND entry_type = 'payment'
            AND component = 'freight'`).run(orderId));
      }
      if (scenario.divergentFreightPayment) {
        mutateWithoutTriggers(["financial_entries_append_only_update"], () =>
          db.prepare(`UPDATE financial_entries SET amount_cents = ? WHERE order_id = ?
            AND entry_type = 'payment' AND component = 'freight'`)
            .run(scenario.divergentFreightPayment, orderId));
      }
      const response = await resolveSystem(prepared.id, cookies.company1, {
        resolution: "persistent", verificationResult: "Persistência comprovada.",
      });
      assert.equal(response.status, scenario.fails ? 500 : 200, scenario.name);
      if (scenario.fails) {
        assert.equal(db.prepare(`SELECT resolution FROM system_address_resolutions
          WHERE delivery_id = ?`).get(prepared.id).resolution, "pending", scenario.name);
        assert.equal(db.prepare("SELECT status FROM deliveries WHERE id = ?")
          .get(prepared.id).status, "awaiting_revalidation", scenario.name);
      } else {
        const refunds = Object.fromEntries(db.prepare(`SELECT component, amount_cents AS amount
          FROM financial_entries WHERE delivery_id = ?
            AND reason = 'system_address_persistent' ORDER BY component`).all(prepared.id)
          .map(({ component, amount }) => [component, amount]));
        assert.deepEqual(refunds, scenario.expected, scenario.name);
      }
    }
  });

  await context.test("conclusão e retorno SISTEMA concorrentes têm um vencedor", async () => {
    const prepared = await prepareSystemAddress();
    const responses = await Promise.all([
      post(cookies.courier1, prepared.id, "confirm", { code: prepared.item.confirmationCode }),
      post(cookies.courier1, prepared.id, "system-address-return"),
    ]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
    const delivery = db.prepare("SELECT status FROM deliveries WHERE id = ?").get(prepared.id);
    assert.ok(["completed", "returning"].includes(delivery.status));
    const events = db.prepare(`SELECT event_type AS type FROM delivery_events WHERE delivery_id = ?
      AND event_type IN ('delivery_completed', 'system_address_return_started')`).all(prepared.id);
    assert.equal(events.length, 1);
    if (delivery.status === "returning") {
      assert.equal((await post(cookies.courier1, prepared.id, "report-return")).status, 200);
      assert.equal((await request(`/api/company/deliveries/${prepared.id}/confirm-return`, {
        cookie: cookies.company1, method: "POST", body: {},
      })).status, 200);
      assert.equal((await resolveSystem(prepared.id, cookies.company1, {
        resolution: "corrected", clientAvailable: true, verificationResult: "Correção comprovada.",
      })).status, 200);
      db.prepare("UPDATE deliveries SET status = 'returned' WHERE id = ?").run(prepared.id);
    }
  });

  await context.test("resoluções corrected e persistent concorrentes são mutuamente exclusivas", async () => {
    const prepared = await prepareSystemAddress();
    await receiveSystemAddress(prepared);
    const responses = await Promise.all([
      resolveSystem(prepared.id, cookies.company1, {
        resolution: "corrected", clientAvailable: true, verificationResult: "Corrigido.",
      }),
      resolveSystem(prepared.id, cookies.company1, {
        resolution: "persistent", verificationResult: "Persistente.",
      }),
    ]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
    const resolution = db.prepare(`SELECT resolution FROM system_address_resolutions
      WHERE delivery_id = ?`).get(prepared.id).resolution;
    assert.ok(["corrected", "persistent"].includes(resolution));
    const events = db.prepare(`SELECT event_type AS type FROM delivery_events WHERE delivery_id = ?
      AND event_type IN ('system_address_corrected', 'system_address_persistent')`).all(prepared.id);
    assert.equal(events.length, 1);
    if (resolution === "corrected") {
      assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM financial_entries
        WHERE delivery_id = ? AND reason = 'system_address_persistent'`).get(prepared.id).total, 0);
      db.prepare("UPDATE deliveries SET status = 'returned' WHERE id = ?").run(prepared.id);
    }
  });

  await context.test("três códigos inválidos substituem o caminho seguro sem duplo fechamento", async () => {
    const prepared = await prepareSystemAddress();
    const wrong = prepared.item.confirmationCode === "111111" ? "222222" : "111111";
    for (let index = 0; index < 3; index += 1) {
      assert.equal((await post(cookies.courier1, prepared.id, "confirm", { code: wrong })).status, 422);
    }
    assert.equal(db.prepare("SELECT return_reason AS value FROM deliveries WHERE id = ?")
      .get(prepared.id).value, "confirmation_failed");
    assert.equal((await post(cookies.courier1, prepared.id, "report-return")).status, 200);
    assert.equal((await request(`/api/company/deliveries/${prepared.id}/confirm-return`, {
      cookie: cookies.company1, method: "POST", body: {},
    })).status, 200);
    const failure = storedOccurrences(prepared.id).find(({ type }) => type === "confirmation_failed");
    assert.ok(failure);
    assert.equal((await request(`/api/company/delivery-occurrences/${failure.id}/classify`, {
      cookie: cookies.company1, method: "POST", body: { responsibility: "SISTEMA" },
    })).status, 200);
    assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM financial_entries
      WHERE delivery_id = ? AND entry_type = 'refund' AND reason = 'confirmation_failed'`)
      .get(prepared.id).total, 2);
    assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM financial_entries
      WHERE delivery_id = ? AND reason IN ('address_problem', 'system_address_persistent')`)
      .get(prepared.id).total, 0);
  });
});
