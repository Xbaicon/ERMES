import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("frete operacional usa endereço confirmado, rota autoritativa e componentes financeiros", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ermes-operational-freight-"));
  const oldPath = process.env.ERMES_DB_PATH;
  const oldKey = process.env.GEOAPIFY_API_KEY;
  const oldEnv = process.env.NODE_ENV;
  const nativeFetch = globalThis.fetch;
  process.env.ERMES_DB_PATH = join(directory, "test.sqlite");
  process.env.GEOAPIFY_API_KEY = "test-placeholder";
  process.env.NODE_ENV = "production";
  const address = { postalCode: "01001000", state: "SP", city: "São Paulo",
    neighborhood: "Sé", street: "Rua Fictícia das Entregas", number: "10", complement: "" };
  const hit = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    hit.push(parsed.pathname);
    if (parsed.pathname.includes("99999999")) return { ok: true, json: async () => ({ erro: "true" }) };
    if (parsed.hostname === "viacep.com.br") return { ok: true, json: async () => ({
      cep: "01001-000", logradouro: "Rua Fictícia das Entregas", bairro: "Sé", localidade: "São Paulo", uf: "SP",
    }) };
    if (parsed.pathname.endsWith("/geocode/search")) return { ok: true, json: async () => ({ results: [{
      place_id: "place-test", lat: -23.55, lon: -46.63, result_type: "building",
      postcode: "01001-000", street: "Rua Fictícia das Entregas", housenumber: "10", city: "São Paulo",
      suburb: "Sé", state_code: "SP", country_code: "br",
      rank: { confidence: 1, match_type: "full_match" },
    }, {
      place_id: "approximate", lat: -23.55, lon: -46.63, result_type: "street",
      bbox: { lat1: -23.551, lon1: -46.631, lat2: -23.549, lon2: -46.629 },
      postcode: "99999-999", street: "Rua Fictícia das Entregas", city: "São Paulo",
      suburb: "Sé", state_code: "SP", country_code: "br",
      rank: { confidence: 1, match_type: "full_match" },
    }, {
      place_id: "homonym", lat: -23.6, lon: -46.7, result_type: "street",
      postcode: "99999-999", street: address.street, city: "Santos",
      suburb: "Sé", state_code: "SP", country_code: "br",
      rank: { confidence: 0.8, match_type: "match_by_street" },
    }] }) };
    if (parsed.pathname.endsWith("/geocode/reverse")) {
      assert.equal(parsed.searchParams.get("format"), "json");
      assert.equal(parsed.searchParams.get("limit"), "1");
      const lat = Number(parsed.searchParams.get("lat"));
      const lon = Number(parsed.searchParams.get("lon"));
      return { ok: true, json: async () => ({ results: [{ place_id: "reverse-test", lat, lon,
        result_type: "street", street: lat === -23.9 ? "Rua Incompatível" : address.street,
        city: address.city, suburb: address.neighborhood, state_code: "SP", country_code: "br" }] }) };
    }
    if (parsed.pathname.endsWith("/routing")) {
      assert.equal(parsed.searchParams.get("mode"), "motorcycle");
      assert.equal(parsed.searchParams.get("units"), "metric");
      assert.match(parsed.searchParams.get("waypoints"), /^-23\.55,-46\.63\|(?:-23\.55,-46\.63|-23\.5499,-46\.63)$/);
      return { ok: true, json: async () => ({ results: [{ distance: 6394, distance_units: "meters", time: 458.825 }] }) };
    }
    throw new Error("Unexpected remote request");
  };
  const { db } = await import("./fixtures/database.js");
  const { startServer, server, handleRequest, clientIp } = await import("../src/server.js");
  const { hashToken } = await import("../src/security.js");
  const { calculateFreightFromRoute, splitNormalFreight } = await import("../src/freight.js");
  await startServer(0);
  const oldHosted = process.env.ERMES_HOSTED;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    rmSync(directory, { recursive: true, force: true });
    globalThis.fetch = nativeFetch;
    if (oldPath === undefined) delete process.env.ERMES_DB_PATH; else process.env.ERMES_DB_PATH = oldPath;
    if (oldKey === undefined) delete process.env.GEOAPIFY_API_KEY; else process.env.GEOAPIFY_API_KEY = oldKey;
    if (oldEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = oldEnv;
    if (oldHosted === undefined) delete process.env.ERMES_HOSTED; else process.env.ERMES_HOSTED = oldHosted;
  });
  process.env.ERMES_HOSTED = "vercel";
  const vercelRequest = (headers = {}) => ({ headers: { host: "test.local", ...headers }, socket: null });
  assert.equal(clientIp(vercelRequest({ "x-vercel-forwarded-for": "198.51.100.42", "x-forwarded-for": "203.0.113.9" })), "198.51.100.42");
  assert.equal(clientIp(vercelRequest({ "x-vercel-forwarded-for": "2001:db8::42" })), "2001:db8::42");
  for (const headers of [{ "x-forwarded-for": "203.0.113.9" }, { "x-vercel-forwarded-for": "not-an-ip" },
    { "x-vercel-forwarded-for": ["198.51.100.42", "203.0.113.9"] }]) {
    assert.equal(clientIp(vercelRequest(headers)), "unidentified-client");
  }
  const invokeVercel = async (path, method = "GET", body, headers = { "x-vercel-forwarded-for": "198.51.100.42" }) => {
    const request = { ...vercelRequest(headers), method, url: path,
      async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); } };
    let status;
    const response = { setHeader() {}, writeHead(code) { status = code; }, end() {} };
    await handleRequest(request, response);
    return status;
  };
  assert.equal(await invokeVercel("/api/addresses/postal/01001000"), 200);
  assert.equal(await invokeVercel("/api/public/freight/locations", "POST", { address: null }), 400);
  assert.equal(await invokeVercel("/api/public/freight/estimate", "POST", {}), 400);
  for (let i = 0; i < 9; i++) {
    assert.equal(await invokeVercel("/api/public/freight/estimate", "POST", {},
      { "x-forwarded-for": `198.51.100.${i + 1}` }), i === 8 ? 429 : 400);
  }
  process.env.ERMES_HOSTED = oldHosted ?? "";
  assert.equal(clientIp({ socket: { remoteAddress: "::1" }, headers: { "x-vercel-forwarded-for": "198.51.100.42" } }), "::1");
  assert.equal(clientIp({ socket: null, headers: { "x-forwarded-for": "198.51.100.42" } }), "unidentified-client");
  const insert = (sql, ...args) => Number(db.prepare(sql).run(...args).lastInsertRowid);
  const company = insert("INSERT INTO companies(name,cnpj,email,address_json) VALUES ('Fictícia','12345678900000','f@local.test',?)", JSON.stringify(address));
  db.prepare("INSERT INTO freight_configs(company_id) VALUES (?)").run(company);
  const user = (role, name, companyId = null) => {
    const id = insert(`INSERT INTO users(role,company_profile,full_name,email,company_id,password_hash)
      VALUES (?,?,?,?,?,'unused')`, role, role === "company" ? "RESPONSAVEL" : null, name, `${name}@local.test`, companyId);
    db.prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES (?,?,datetime('now','+1 day'))")
      .run(hashToken(name), id);
    return { id, cookie: `ermes_session=${name}` };
  };
  const responsible = user("company", "responsavel", company);
  const client = user("client", "cliente");
  const other = user("client", "outro");
  const courier = user("courier", "motoboy", company);
  db.prepare("INSERT INTO couriers(user_id,vehicle_type,is_online) VALUES (?,'motorcycle',1)").run(courier.id);
  const original = insert("INSERT INTO products(company_id,name,price_cents,unit_weight_kg) VALUES (?,'Original',1000,0.5)", company);
  const substitute = insert("INSERT INTO products(company_id,name,price_cents,unit_weight_kg) VALUES (?,'Substituto',900,1.5)", company);
  const expensive = insert("INSERT INTO products(company_id,name,price_cents,unit_weight_kg) VALUES (?,'Expensive',1100,1.5)", company);
  const balanced = insert("INSERT INTO products(company_id,name,price_cents,unit_weight_kg) VALUES (?,'Balanced',800,1.5)", company);
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(path, actor, body, method = "POST") {
    const response = await nativeFetch(base + path, { method,
      headers: { "Content-Type": "application/json", ...(actor ? { Cookie: actor.cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  const postal = await request("/api/addresses/postal/01001000", null, undefined, "GET");
  assert.equal(postal.status, 200);
  assert.equal(postal.body.address.street, address.street);
  assert.equal((await request("/api/addresses/postal/123", null, undefined, "GET")).status, 400);
  const offer = await request("/api/company/freight-location/candidates", responsible, {});
  assert.equal(offer.status, 200, JSON.stringify(offer.body));
  assert.equal(offer.body.locations[0].eligible, true);
  assert.equal(offer.body.locations[1].eligible, false);
  assert.equal(offer.body.locations[1].kind, "approximate");
  assert.ok(offer.body.locations[1].mismatch.includes("CEP"));
  assert.ok(offer.body.locations[1].mismatch.includes("número"));
  assert.equal(offer.body.locations[2].kind, "incompatible");
  assert.equal(offer.body.locations[2].token, null);
  const adjust = (path, actor, token, point = {}, extra = {}) => request(path, actor, {
    ...extra, selection: { token, confirmed: true, latitude: -23.5499, longitude: -46.63, ...point },
  });
  const originCandidates = "/api/company/freight-location/candidates";
  const approximate = offer.body.locations[1].token;
  assert.equal((await request("/api/company/freight-location", responsible, { token: approximate })).status, 409);
  assert.equal((await adjust(originCandidates, responsible, approximate, { confirmed: false })).status, 400);
  assert.equal((await adjust(originCandidates, responsible, approximate, { latitude: 100 })).status, 400);
  assert.equal((await adjust(originCandidates, responsible, approximate, { latitude: -23.9 })).status, 422);
  const adjustedOrigin = await adjust(originCandidates, responsible, approximate);
  assert.equal(adjustedOrigin.status, 200, JSON.stringify(adjustedOrigin.body));
  const originConfirmation = await request("/api/company/freight-location", responsible, { token: adjustedOrigin.body.token });
  assert.equal(originConfirmation.body.location.confirmationMethod, "manual_reverse");
  assert.equal(originConfirmation.body.location.latitude, -23.5499);
  assert.equal(originConfirmation.body.location.reverseEvidence.street, address.street);
  const originToken = offer.body.locations[0].token;
  assert.equal((await request("/api/company/freight-location", other, { token: originToken })).status, 403);
  assert.equal((await request("/api/company/freight-location", responsible, { token: originToken })).status, 200);
  const companyAddressVariant = { ...Object.fromEntries(Object.entries(address).reverse()), postalCode: "01001-000",
    city: "SÃO PAULO", complement: undefined };
  db.prepare("UPDATE companies SET address_json = ? WHERE id = ?").run(JSON.stringify(companyAddressVariant), company);
  const eligibleCompanies = await request("/api/public/freight/companies", null, undefined, "GET");
  assert.ok(eligibleCompanies.body.companies.some(({ id }) => id === company));
  assert.equal((await request("/api/company/freight-location", responsible, undefined, "GET")).body.confirmed, true);
  const draft = await request("/api/client/orders", client,
    { companyId: company, items: [{ productId: original, quantity: 1 }], destination: { type: "manual", address } });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const orderId = draft.body.order.id;
  assert.equal((await request(`/api/client/orders/${orderId}/submit`, client, { version: 1 })).status, 409);
  assert.equal((await request(`/api/client/orders/${orderId}/freight-locations`, other, {})).status, 400);
  const destination = await request(`/api/client/orders/${orderId}/freight-locations`, client, {});
  assert.equal(destination.status, 200, JSON.stringify(destination.body));
  assert.equal((await request(`/api/client/orders/${orderId}/freight-quote`, client,
    { token: "00000000-0000-0000-0000-000000000000", latitude: 0 })).status, 409);
  const quote = await request(`/api/client/orders/${orderId}/freight-quote`, client,
    { token: destination.body.locations[0].token, latitude: 0, longitude: 0 });
  assert.equal(quote.status, 200, JSON.stringify(quote.body));
  const expected = calculateFreightFromRoute({ weightKg: 0.5, distanceMeters: 6394,
    durationSeconds: 458.825 });
  assert.equal(quote.body.quote.freightTotalCents, expected.totalCents);
  assert.equal((await request(`/api/client/orders/${orderId}/submit`, client, { version: 1 })).status, 200);
  assert.equal((await request("/api/company/freight-config", responsible, { perKm: "0.60" }, "PATCH")).status, 200);
  assert.equal((await request(`/api/company/orders/${orderId}/confirm`, responsible, { version: 1 })).status, 409);
  const repriced = await request(`/api/client/orders/${orderId}/freight-quote`, client,
    { token: destination.body.locations[0].token });
  assert.equal(repriced.status, 200, JSON.stringify(repriced.body));
  assert.equal((await request(`/api/company/orders/${orderId}/confirm`, responsible, { version: 1 })).status, 409);
  assert.equal((await request(`/api/client/orders/${orderId}/submit`, client, { version: 1 })).status, 200);
  const acceptedFreight = calculateFreightFromRoute({ weightKg: 0.5, distanceMeters: 6394,
    durationSeconds: 458.825, config: { ...repriced.body.quote.tariffs } }).totalCents;
  const baseline = repriced.body.quote;
  const altered = { ...baseline, distanceMeters: 1000 };
  altered.calculation = calculateFreightFromRoute({ ...altered, config: baseline.tariffs });
  altered.freightTotalCents = altered.calculation.totalCents;
  const setSnapshot = (snapshot) => db.prepare("UPDATE orders SET route_snapshot_json=?, freight_total_cents=? WHERE id=?")
    .run(JSON.stringify(snapshot), snapshot.freightTotalCents, orderId);
  const reordered = Object.fromEntries(Object.entries(baseline).reverse());
  reordered.tariffs = Object.fromEntries(Object.entries(baseline.tariffs).reverse());
  setSnapshot(altered);
  assert.equal((await request(`/api/company/orders/${orderId}/confirm`, responsible, { version: 1 })).status, 409);
  assert.equal(db.prepare("SELECT status FROM orders WHERE id=?").get(orderId).status, "draft");
  setSnapshot(reordered);
  assert.equal((await request(`/api/company/orders/${orderId}/confirm`, responsible, { version: 1 })).status, 200);
  setSnapshot(altered);
  assert.equal((await request(`/api/client/orders/${orderId}/pay`, client, {})).status, 409);
  for (const table of ["deliveries", "financial_entries"]) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE order_id=?`).get(orderId).n, 0);
  }
  assert.equal(db.prepare("SELECT payment_status FROM orders WHERE id=?").get(orderId).payment_status, "pending");
  setSnapshot(reordered);
  const paid = await request(`/api/client/orders/${orderId}/pay`, client, {});
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  const deliveryId = paid.body.delivery.id;
  const components = db.prepare("SELECT component, amount_cents FROM financial_entries WHERE order_id = ? AND entry_type = 'payment' ORDER BY id")
    .all(orderId);
  assert.deepEqual(components.map(({ component, amount_cents }) => [component, amount_cents]),
    [["products", 1000], ["freight", acceptedFreight]]);
  const proposal = await request(`/api/company/deliveries/${deliveryId}/adjustment`, responsible,
    { version: 1, items: [{ productId: substitute, quantity: 1 }] });
  assert.equal(proposal.status, 200, JSON.stringify(proposal.body));
  const adjustment = proposal.body.adjustment;
  assert.equal(adjustment.proposed.freightTotalCents - adjustment.original.freightTotalCents, 200);
  const accepted = await request(`/api/client/deliveries/${deliveryId}/adjustment/${adjustment.id}/accept`, client, {});
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const settled = await request(`/api/client/deliveries/${deliveryId}/adjustment/${adjustment.id}/pay`, client, {});
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  const adjustmentEntries = db.prepare("SELECT entry_type,component,amount_cents FROM financial_entries WHERE order_id = ? AND reason = 'order_adjustment' ORDER BY id")
    .all(orderId).map((row) => [row.entry_type, row.component, row.amount_cents]);
  assert.deepEqual(adjustmentEntries, [["refund", "products", 100], ["payment", "freight", 200]]);
  async function adjustTo(productId, version, expectedDeltas) {
    const proposalResponse = await request(`/api/company/deliveries/${deliveryId}/adjustment`, responsible,
      { version, items: [{ productId, quantity: 1 }] });
    assert.equal(proposalResponse.status, 200, JSON.stringify(proposalResponse.body));
    const next = proposalResponse.body.adjustment;
    assert.deepEqual([
      next.proposed.subtotalCents - next.original.subtotalCents,
      next.proposed.freightTotalCents - next.original.freightTotalCents,
    ], expectedDeltas);
    const acceptResponse = await request(`/api/client/deliveries/${deliveryId}/adjustment/${next.id}/accept`, client, {});
    assert.equal(acceptResponse.status, 200, JSON.stringify(acceptResponse.body));
    if (expectedDeltas.some((delta) => delta > 0)) {
      const payResponse = await request(`/api/client/deliveries/${deliveryId}/adjustment/${next.id}/pay`, client, {});
      assert.equal(payResponse.status, 200, JSON.stringify(payResponse.body));
    }
    assert.equal(db.prepare("SELECT version FROM orders WHERE id = ?").get(orderId).version, version + 1);
  }
  await adjustTo(original, 2, [100, -200]);
  await adjustTo(expensive, 3, [100, 200]);
  await adjustTo(original, 4, [-100, -200]);
  await adjustTo(balanced, 5, [-200, 200]); // total líquido idêntico, componentes diferentes
  await adjustTo(original, 6, [200, -200]);
  assert.equal(db.prepare("SELECT freight_total_cents AS value FROM orders WHERE id = ?").get(orderId).value,
    acceptedFreight);
  for (const action of ["accept", "arrive-pickup", "collect", "arrive-destination"]) {
    const step = await request(`/api/courier/deliveries/${deliveryId}/${action}`, courier,
      action === "collect" ? { pickupVersion: 7 } : {});
    assert.equal(step.status, 200, `${action}: ${JSON.stringify(step.body)}`);
  }
  const completion = await request(`/api/courier/deliveries/${deliveryId}/confirm`, courier,
    { code: paid.body.confirmationCode });
  assert.equal(completion.status, 200, JSON.stringify(completion.body));
  const distributed = db.prepare("SELECT party_type,amount_cents FROM financial_entries WHERE order_id = ? AND entry_type = 'distribution' ORDER BY id")
    .all(orderId).map(({ party_type, amount_cents }) => [party_type, amount_cents]);
  const split = splitNormalFreight(acceptedFreight);
  assert.deepEqual(distributed, [["courier", split.courierCents], ["company", split.companyCents], ["ermes", split.ermesCents]]);
  const second = await request("/api/client/orders", client,
    { companyId: company, items: [{ productId: original, quantity: 1 }], destination: { type: "manual", address } });
  assert.equal(second.status, 201);
  const secondId = second.body.order.id;
  const secondPath = `/api/client/orders/${secondId}/freight-locations`;
  assert.equal((await adjust(secondPath, client, destination.body.locations[1].token)).status, 409);
  const secondOffer = await request(secondPath, client, {});
  const secondSelection = await adjust(secondPath, client, secondOffer.body.locations[1].token);
  assert.equal(secondSelection.status, 200, JSON.stringify(secondSelection.body));
  const secondToken = secondSelection.body.token;
  let releaseRoute;
  const { quoteDraft } = await import("../src/operational-freight.js");
  const { updateDraftOrderItems } = await import("../src/orders.js");
  const delayed = quoteDraft(client.id, secondId, secondToken, {
    binding: JSON.stringify([`order:${secondId}`, hashToken("cliente")]),
    fetchImpl: async () => new Promise((resolve) => { releaseRoute = resolve; }),
  });
  for (let i = 0; i < 10 && !releaseRoute; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof releaseRoute, "function");
  updateDraftOrderItems(client.id, secondId, { items: [{ productId: original, quantity: 2 }] });
  releaseRoute({ ok: true, json: async () => ({ results: [{ distance: 6394,
    distance_units: "meters", time: 458.825 }] }) });
  await assert.rejects(delayed, /mudaram durante o cálculo/);
  assert.deepEqual({ ...db.prepare("SELECT route_snapshot_json AS route, freight_total_cents AS freight FROM orders WHERE id = ?")
    .get(secondId) }, { route: null, freight: null });
  assert.equal((await request(`/api/client/orders/${secondId}/freight-quote`, client,
    { token: secondToken })).status, 200);
  delete process.env.GEOAPIFY_API_KEY;
  const unavailable = await request("/api/public/freight/locations", null, { address });
  assert.equal(unavailable.status, 503);
  assert.match(unavailable.body.error, /indisponível/);
  assert.doesNotMatch(unavailable.body.error, /apiKey|https:|test-placeholder/);
  assert.equal((await request(`/api/client/orders/${secondId}/freight-quote`, client,
    { token: secondToken })).status, 503);
  assert.equal((await request(`/api/client/orders/${secondId}/submit`, client, { version: 2 })).status, 409);
  process.env.GEOAPIFY_API_KEY = "test-placeholder";
  const beforePublic = db.prepare("SELECT COUNT(*) AS n FROM orders").get().n;
  const beforeEntries = db.prepare("SELECT COUNT(*) AS n FROM financial_entries").get().n;
  const publicOffer = await request("/api/public/freight/locations", null, { address });
  const publicPath = "/api/public/freight/locations";
  assert.equal((await adjust(publicPath, null, approximate, {}, { address })).status, 409);
  const publicSelection = await adjust(publicPath, null, publicOffer.body.locations[1].token, {}, { address });
  assert.equal(publicSelection.status, 200);
  const estimate = await request("/api/public/freight/estimate", null, {
    companyId: company, address, weightKg: 2, token: publicSelection.body.token,
  });
  assert.deepEqual(Object.keys(estimate.body).sort(), ["company", "estimate", "note"]);
  assert.deepEqual(Object.keys(estimate.body.company).sort(), ["id", "name"]);
  assert.deepEqual(Object.keys(estimate.body.estimate).sort(), ["distanceMeters", "durationSeconds", "freightTotalCents", "weightKg"]);
  assert.equal(estimate.status, 200, JSON.stringify(estimate.body));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM orders").get().n, beforePublic);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM financial_entries").get().n, beforeEntries);
  assert.equal(JSON.stringify(estimate.body).includes(process.env.GEOAPIFY_API_KEY), false);
  assert.equal((await request("/api/addresses/postal/99999999", null, undefined, "GET")).status, 404);
  const companyPath = "/api/company/freight-location";
  const legacyId = insert("INSERT INTO companies(name,cnpj,email) VALUES ('Legado','12345678900001','legacy@local.test')");
  const legacy = user("company", "legacy", legacyId);
  const attendant = user("company", "atendente", company);
  db.prepare("UPDATE users SET company_profile = 'ATENDENTE' WHERE id = ?").run(attendant.id);
  assert.equal((await request(companyPath, legacy, undefined, "GET")).body.confirmed, false);
  assert.equal((await request(originCandidates, legacy, {})).status, 400);
  assert.equal((await request(companyPath, attendant, { address }, "PATCH")).status, 403);
  assert.equal((await request(companyPath, other, { address }, "PATCH")).status, 403);
  const archived = db.prepare("SELECT route_snapshot_json FROM orders WHERE id = ?").get(orderId).route_snapshot_json;
  assert.equal((await request(companyPath, legacy, { address, companyId: company }, "PATCH")).status, 200);
  assert.equal((await request(companyPath, responsible, undefined, "GET")).body.confirmed, true);
  const registered = await request("/api/auth/register/company", null, {
    companyName: "Empresa recém-cadastrada", cnpj: "00000000000272", companyEmail: "nova@local.test",
    responsibleName: "Pessoa responsável", cpf: "123.456.789-09", accessEmail: "nova.responsavel@local.test",
    password: "Senha123!", address,
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  const login = await nativeFetch(base + "/api/auth/login", { method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "nova.responsavel@local.test", password: "Senha123!" }) });
  const newCompany = { cookie: login.headers.get("set-cookie").split(";")[0] };
  assert.equal((await request(companyPath, newCompany, undefined, "GET")).body.address.street, address.street);
  assert.equal((await request(companyPath, newCompany, { token: originToken })).status, 409);
  const newOffer = await request(originCandidates, newCompany, {});
  assert.equal((await request(companyPath, newCompany, { token: newOffer.body.locations[0].token })).status, 200);
  assert.equal((await request(companyPath, responsible, { address: { ...address, number: "11" } }, "PATCH")).body.confirmed, false);
  assert.equal(db.prepare("SELECT route_snapshot_json FROM orders WHERE id = ?").get(orderId).route_snapshot_json, archived);
  const registeredId = registered.body.companyId;
  const refreshed = await request("/api/public/freight/companies", null, undefined, "GET");
  assert.ok(refreshed.body.companies.some(({ id }) => id === registeredId));
  assert.ok(!refreshed.body.companies.some(({ id }) => id === company || id === legacyId));
  db.prepare("UPDATE companies SET status = 'blocked' WHERE id = ?").run(registeredId);
  const listing = await request("/api/public/freight/companies", null, undefined, "GET");
  assert.equal(listing.status, 200);
  assert.equal(listing.body.companies.some(({ id }) => id === registeredId), false);
  assert.ok(hit.some((path) => path.endsWith("/routing")));
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});
