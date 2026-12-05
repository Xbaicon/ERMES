import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("confirmação geográfica protege origem, Pedido e simulador", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ermes-location-r2-"));
  const prior = { path: process.env.ERMES_DB_PATH, key: process.env.GEOAPIFY_API_KEY, mode: process.env.NODE_ENV };
  const nativeFetch = globalThis.fetch;
  process.env.ERMES_DB_PATH = join(directory, "test.sqlite");
  process.env.GEOAPIFY_API_KEY = "test-placeholder";
  process.env.NODE_ENV = "production";
  const address = { postalCode: "01001000", state: "SP", city: "São Paulo", neighborhood: "Bairro Fictício",
    street: "Avenida Fictícia de Revisão", number: "9000", complement: "" };
  const origin = { latitude: -23.55, longitude: -46.63 };
  const anchor = { latitude: -23.55, longitude: -46.60 };
  let reverseNumber;
  let routeCalls = 0;
  globalThis.fetch = async (rawUrl) => {
    const url = new URL(rawUrl);
    const params = url.searchParams;
    const base = { street: address.street, city: address.city, suburb: address.neighborhood,
      country_code: "br", state: "São Paulo", postcode: address.postalCode };
    if (url.pathname.endsWith("/search")) {
      const precise = params.get("housenumber") === "10";
      const point = precise ? origin : anchor;
      return { ok: true, json: async () => ({ results: [{ ...base, lat: point.latitude, lon: point.longitude,
        result_type: precise ? "building" : "street", housenumber: precise ? "10" : undefined,
        bbox: { lat1: point.latitude - 0.001, lat2: point.latitude + 0.001,
          lon1: point.longitude - 0.001, lon2: point.longitude + 0.001 },
        rank: { confidence: 0.95, match_type: precise ? "full_match" : "match_by_street" } }] }) };
    }
    if (url.pathname.endsWith("/reverse")) return { ok: true, json: async () => ({ results: [{ ...base,
      lat: Number(params.get("lat")), lon: Number(params.get("lon")),
      result_type: "building", housenumber: reverseNumber }] }) };
    assert.equal(url.pathname, "/v1/routing");
    assert.equal(params.get("mode"), "motorcycle");
    assert.equal(params.get("units"), "metric");
    routeCalls++;
    const [from, to] = params.get("waypoints").split("|");
    const distance = from === to ? 0 : Math.abs(Number(from.split(",")[1]) - Number(to.split(",")[1])) > 0.02 ? 4000 : 250;
    return { ok: true, json: async () => ({ results: [{ distance, distance_units: "meters", time: distance * 0.15 }] }) };
  };
  const { db } = await import("./fixtures/database.js");
  const { hashToken } = await import("../src/security.js");
  const { server, startServer } = await import("../src/server.js");
  await startServer(0);
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    globalThis.fetch = nativeFetch;
    for (const [key, value] of [["ERMES_DB_PATH", prior.path], ["GEOAPIFY_API_KEY", prior.key], ["NODE_ENV", prior.mode]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  async function request(path, body, actor, method = "POST") {
    const response = await nativeFetch(baseUrl + path, { method,
      headers: { "Content-Type": "application/json", ...(actor ? { Cookie: `ermes_session=${actor}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  const insert = (sql, ...args) => Number(db.prepare(sql).run(...args).lastInsertRowid);
  const company = insert("INSERT INTO companies(name,cnpj,email,address_json) VALUES ('Empresa fictícia','00000000000000','company@local.test',?)",
    JSON.stringify({ ...address, number: "10" }));
  db.prepare("INSERT INTO freight_configs(company_id) VALUES (?)").run(company);
  const owner = insert("INSERT INTO users(role,company_id,company_profile,full_name,email,password_hash) VALUES ('company',?,'RESPONSAVEL','Responsável','owner@local.test','unused')", company);
  const client = insert("INSERT INTO users(role,full_name,email,password_hash) VALUES ('client','Cliente','client@local.test','unused')");
  for (const [id, token] of [[owner, "owner"], [client, "client"], [client, "other-session"]]) {
    db.prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES (?,?,datetime('now','+1 day'))").run(hashToken(token), id);
  }
  const product = insert("INSERT INTO products(company_id,name,price_cents,unit_weight_kg) VALUES (?,'Produto teste',1000,1)", company);
  const companyPath = "/api/company/freight-location";
  const candidatesPath = companyPath + "/candidates";
  const selection = (token, point = anchor) => ({ token, confirmed: true, ...point });
  const preciseOffer = await request(candidatesPath, {}, "owner");
  const preciseToken = preciseOffer.body.locations[0].token;
  assert.equal((await request(companyPath, { token: preciseToken }, "owner")).status, 200);

  await t.test("origem rejeita número 10 para cadastro 9000 e deslocamento excessivo", async () => {
    await request(companyPath, { address }, "owner", "PATCH");
    const offer = await request(candidatesPath, {}, "owner");
    const token = offer.body.locations[0].token;
    reverseNumber = "10";
    assert.equal((await request(candidatesPath, { selection: selection(token) }, "owner")).status, 422);
    assert.equal((await request(candidatesPath, { selection: selection(token, origin) }, "owner")).status, 422);
    assert.equal((await request(companyPath, { token }, "owner")).status, 409);
    reverseNumber = undefined;
    const accepted = await request(candidatesPath, { selection: selection(token) }, "owner");
    assert.equal(accepted.status, 200, JSON.stringify(accepted));
    assert.equal((await request(candidatesPath, { selection: selection(accepted.body.token) }, "owner")).status, 400);
    const confirmed = await request(companyPath, { token: accepted.body.token }, "owner");
    assert.equal(confirmed.body.location.numberMatch, "unknown");
    assert.equal(confirmed.body.address.number, "9000");
    const legacy = { ...confirmed.body.location };
    delete legacy.validationVersion;
    db.prepare("UPDATE company_freight_locations SET location_json=? WHERE company_id=?").run(JSON.stringify(legacy), company);
    assert.equal((await request(companyPath, undefined, "owner", "GET")).body.confirmed, false);
    assert.equal((await request("/api/public/freight/companies", undefined, undefined, "GET")).body.companies.length, 0);
    // Restore the original company origin for the destination tests.
    await request(companyPath, { address: { ...address, number: "10" } }, "owner", "PATCH");
    assert.equal((await request(companyPath, { token: preciseToken }, "owner")).status, 200);
  });

  await t.test("destino adulterado não recebe cotação, confirmação nem pagamento", async () => {
    const created = await request("/api/client/orders", { companyId: company,
      items: [{ productId: product, quantity: 1 }], destination: { type: "manual", address } }, "client");
    const id = created.body.order.id;
    const path = `/api/client/orders/${id}`;
    const offered = await request(path + "/freight-locations", {}, "client");
    const token = offered.body.locations[0].token;
    const routesBefore = routeCalls;
    reverseNumber = "10";
    for (const point of [origin, anchor]) {
      assert.equal((await request(path + "/freight-locations", { selection: selection(token, point) }, "client")).status, 422);
    }
    assert.equal((await request(path + "/freight-quote", { token, ...origin }, "client")).status, 409);
    assert.equal((await request(path + "/submit", { version: 1 }, "client")).status, 409);
    assert.equal((await request(`/api/company/orders/${id}/confirm`, { version: 1 }, "owner")).status, 409);
    assert.equal((await request(path + "/pay", {}, "client")).status, 409);
    assert.equal(routeCalls, routesBefore);
    assert.equal(db.prepare("SELECT route_snapshot_json FROM orders WHERE id=?").get(id).route_snapshot_json, null);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM financial_entries WHERE order_id=?").get(id).n, 0);
    assert.equal((await request(path + "/freight-locations", { selection: selection(token) }, "other-session")).status, 409);
    reverseNumber = "09000";
    const selected = await request(path + "/freight-locations", { selection: selection(token,
      { ...anchor, latitude: anchor.latitude + 0.0001 }) }, "client");
    assert.equal(selected.status, 200, JSON.stringify(selected));
    const quote = await request(path + "/freight-quote", { token: selected.body.token }, "client");
    assert.equal(quote.body.quote.distanceMeters, 4000);
    assert.equal(quote.body.quote.freightTotalCents, 1000);
    assert.equal(quote.body.quote.destination.address.number, "9000");
    assert.equal((await request(path + "/submit", { version: 1 }, "client")).status, 200);
    const stored = db.prepare("SELECT location_json FROM freight_location_candidates WHERE token=?").get(selected.body.token);
    const old = JSON.parse(stored.location_json);
    delete old.location.validationVersion;
    db.prepare("UPDATE freight_location_candidates SET location_json=? WHERE token=?").run(JSON.stringify(old), selected.body.token);
    assert.equal((await request(path + "/freight-quote", { token: selected.body.token }, "client")).status, 409);
    db.prepare("UPDATE freight_location_candidates SET expires_at=datetime('now','-1 second') WHERE token=?").run(token);
    assert.equal((await request(path + "/freight-locations", { selection: selection(token) }, "client")).status, 409);
  });

  await t.test("simulador bloqueia aproximação à origem e preserva rota zero legítima", async () => {
    const path = "/api/public/freight/locations";
    const offer = await request(path, { address });
    const token = offer.body.locations[0].token;
    reverseNumber = "10";
    assert.equal((await request(path, { address, selection: selection(token, origin) })).status, 422);
    assert.equal((await request(path, { address, selection: selection(token) })).status, 422);
    assert.equal((await request("/api/public/freight/estimate", { companyId: company, address, weightKg: 1, token })).status, 409);
    const local = { ...address, number: "10" };
    const precise = await request(path, { address: local });
    const estimate = await request("/api/public/freight/estimate", { companyId: company, address: local,
      weightKg: 1, token: precise.body.locations[0].token });
    assert.equal(estimate.status, 200, JSON.stringify(estimate));
    assert.equal(estimate.body.estimate.distanceMeters, 0);
    assert.equal(estimate.body.estimate.freightTotalCents, 500);
  });
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});
