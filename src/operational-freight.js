import { randomUUID } from "node:crypto";
import { db, transaction } from "./database.js";
import { normalizeAddress, sameStoredAddress } from "./address.js";
import { calculateFreightFromRoute } from "./freight.js";
import { calculateDraftTotals, loadStoredItems } from "./orders.js";
import { geocodeAddress, limitExternalUse, motorcycleRoute, verifyAdjustedLocation, isUsableFreightLocation } from "./freight-providers.js";

const error = (message, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const configQuery = `SELECT under_1kg_cents AS under1KgCents, from_1_to_3kg_cents AS from1To3KgCents,
  from_3_to_8kg_cents AS from3To8KgCents, from_8_to_12kg_cents AS from8To12KgCents,
  per_km_cents AS perKmCents, per_minute_cents AS perMinuteCents FROM freight_configs WHERE company_id = ?`;

function candidate(token, address, binding) {
  if (typeof token !== "string" || !/^[0-9a-f-]{36}$/.test(token)) throw error("Opção de localização inválida.", 400);
  const row = db.prepare("SELECT address_json AS addressJson, location_json AS locationJson FROM freight_location_candidates WHERE token = ? AND expires_at > CURRENT_TIMESTAMP")
    .get(token);
  const stored = row && JSON.parse(row.locationJson);
  if (!binding || !stored || stored.binding !== binding || !sameStoredAddress(row.addressJson, JSON.stringify(address))) {
    throw error("Localização expirada ou incompatível com o endereço ou com esta consulta.");
  }
  return stored.location;
}

function confirmedCandidate(token, address, binding) {
  const location = candidate(token, address, binding);
  if (!location.eligible || !isUsableFreightLocation(location)) throw error("A localização exige ajuste e confirmação no mapa.");
  return location;
}

function storeCandidate(address, location, binding) {
  const token = randomUUID();
  db.prepare(`INSERT INTO freight_location_candidates
    (token, address_json, location_json, expires_at) VALUES (?, ?, ?, datetime('now', '+10 minutes'))`)
    .run(token, JSON.stringify(address), JSON.stringify({ binding, location }));
  return token;
}

export async function offerLocations(rawAddress, { scope, identity, binding, fetchImpl, authorize, selection } = {}) {
  limitExternalUse(scope, identity);
  if (!binding) throw error("Contexto de localização indisponível.", 400);
  let address;
  try { address = normalizeAddress(rawAddress); }
  catch (cause) {
    if (scope !== "company") throw cause;
    throw error("Cadastre e salve o endereço completo da empresa antes de localizar no mapa.", 400);
  }
  if (selection !== undefined) {
    if (selection?.confirmed !== true) throw error("Confirme explicitamente o ponto selecionado.", 400);
    const initial = candidate(selection.token, address, binding);
    if (initial.kind !== "approximate" || initial.eligible) throw error("Esta opção não permite ajuste manual.", 400);
    const location = await verifyAdjustedLocation(address, initial, selection, { fetchImpl });
    return transaction(() => {
      authorize?.();
      candidate(selection.token, address, binding);
      return { token: storeCandidate(address, location, binding) };
    });
  }
  const results = await geocodeAddress(address, { fetchImpl });
  return transaction(() => {
    authorize?.();
    db.prepare("DELETE FROM freight_location_candidates WHERE expires_at <= CURRENT_TIMESTAMP").run();
    return { locations: results.map((location) => ({
      ...location,
      token: location.eligible || location.kind === "approximate" ? storeCandidate(address, location, binding) : null,
    })) };
  });
}

const companyLocations = `SELECT c.id, c.name, c.address_json AS addressJson,
  l.address_json AS confirmedAddressJson, l.location_json AS locationJson
  FROM companies c LEFT JOIN company_freight_locations l ON l.company_id = c.id`;

const hasConfirmedLocation = (row) => Boolean(row?.locationJson
  && sameStoredAddress(row.addressJson, row.confirmedAddressJson)
  && isUsableFreightLocation(JSON.parse(row.locationJson)));

export function companiesWithFreightOrigin() {
  return db.prepare(`${companyLocations} WHERE c.status = 'active' AND l.company_id IS NOT NULL ORDER BY c.name`)
    .all().filter(hasConfirmedLocation).map(({ id, name }) => ({ id, name }));
}

export function saveCompanyAddress(companyId, rawAddress, authorize) {
  const address = normalizeAddress(rawAddress);
  return transaction(() => {
    authorize();
    const before = db.prepare("SELECT address_json AS addressJson FROM companies WHERE id = ? AND status = 'active'").get(companyId);
    if (!before) throw error("Empresa indisponível.", 404);
    const addressJson = JSON.stringify(address);
    db.prepare("UPDATE companies SET address_json = ? WHERE id = ?").run(addressJson, companyId);
    if (!sameStoredAddress(before.addressJson, addressJson)) {
      db.prepare("DELETE FROM company_freight_locations WHERE company_id = ?").run(companyId);
    }
    return confirmedCompanyLocation(companyId);
  });
}

function companyOrigin(companyId) {
  const company = db.prepare(`${companyLocations} WHERE c.id = ? AND c.status = 'active'`).get(companyId);
  if (!company) throw error("Empresa indisponível.", 404);
  if (!hasConfirmedLocation(company)) {
    throw error("A empresa precisa confirmar a localização do estabelecimento.");
  }
  return { company: { id: company.id, name: company.name },
    origin: { address: JSON.parse(company.confirmedAddressJson), location: JSON.parse(company.locationJson) } };
}

export function confirmedCompanyLocation(companyId) {
  const row = db.prepare(`${companyLocations} WHERE c.id = ?`).get(companyId);
  const confirmed = hasConfirmedLocation(row);
  return { address: row ? JSON.parse(row.addressJson) : null, confirmed,
    location: confirmed ? JSON.parse(row.locationJson) : null };
}

export function confirmCompanyLocation(companyId, actorId, token, binding, authorize) {
  return transaction(() => {
    authorize?.();
    const row = db.prepare("SELECT address_json AS addressJson FROM companies WHERE id = ? AND status = 'active'").get(companyId);
    if (!row) throw error("Empresa indisponível.", 404);
    const address = normalizeAddress(JSON.parse(row.addressJson));
    const location = confirmedCandidate(token, address, binding);
    db.prepare(`INSERT INTO company_freight_locations (company_id, address_json, location_json, confirmed_by)
      VALUES (?, ?, ?, ?) ON CONFLICT(company_id) DO UPDATE SET address_json = excluded.address_json,
        location_json = excluded.location_json, confirmed_by = excluded.confirmed_by,
        confirmed_at = CURRENT_TIMESTAMP`).run(companyId, JSON.stringify(address), JSON.stringify(location), actorId);
    return confirmedCompanyLocation(companyId);
  });
}

function routeQuote({ origin, destination, weightKg, tariffs, route, version = null, generation = null }) {
  const calculation = calculateFreightFromRoute({ weightKg, distanceMeters: route.distanceMeters,
    durationSeconds: route.durationSeconds, config: tariffs });
  return { provider: "geoapify", mode: "motorcycle", origin, destination, version, generation,
    distanceMeters: route.distanceMeters, durationSeconds: route.durationSeconds,
    weightKg, tariffs, calculation, calculatedAt: new Date().toISOString(),
    freightTotalCents: calculation.totalCents };
}

export async function simulateFreight({ companyId, address, token, weightKg }, { identity, binding, fetchImpl } = {}) {
  limitExternalUse("public", identity);
  if (!Number.isSafeInteger(companyId) || companyId <= 0) throw error("Empresa inválida.", 400);
  if (typeof weightKg !== "number") throw error("Peso inválido.", 400);
  const destinationAddress = normalizeAddress(address);
  const destination = { address: destinationAddress, location: confirmedCandidate(token, destinationAddress, binding) };
  const { company, origin } = companyOrigin(companyId);
  const tariffs = db.prepare(configQuery).get(companyId);
  if (!tariffs) throw error("Tarifa indisponível.");
  // Validação de peso ocorre antes de consumir uma consulta de rota.
  calculateFreightFromRoute({ weightKg, distanceMeters: 0, durationSeconds: 0, config: tariffs });
  const route = await motorcycleRoute(origin.location, destination.location, { fetchImpl });
  const current = companyOrigin(companyId);
  if (JSON.stringify(current.origin) !== JSON.stringify(origin)
    || JSON.stringify(db.prepare(configQuery).get(companyId)) !== JSON.stringify(tariffs)) {
    throw error("Origem ou tarifas alteradas durante a simulação. Consulte novamente.");
  }
  const { totalCents } = calculateFreightFromRoute({ weightKg, ...route, config: tariffs });
  return { company, estimate: { weightKg, distanceMeters: route.distanceMeters, durationSeconds: route.durationSeconds, freightTotalCents: totalCents },
    note: "Estimativa de frete sujeita à confirmação do Pedido." };
}

function draft(clientId, orderId) {
  const order = db.prepare(`SELECT id, client_id AS clientId, company_id AS companyId, status, version,
    destination_snapshot_json AS destinationJson, items_total_cents AS itemsTotalCents,
    route_snapshot_json AS routeJson, freight_total_cents AS freightTotalCents,
    freight_quote_generation AS generation FROM orders WHERE id = ? AND client_id = ?`).get(orderId, clientId);
  if (!order) throw error("Pedido não encontrado.", 404);
  if (order.status !== "draft") throw error("O Pedido não está em rascunho.");
  const weightKg = calculateDraftTotals(loadStoredItems(orderId)).weightKg;
  return { ...order, weightKg, address: normalizeAddress(JSON.parse(order.destinationJson)) };
}

export async function quoteDraft(clientId, orderId, token, { authorize, binding, fetchImpl } = {}) {
  limitExternalUse("client", clientId);
  const before = transaction(() => {
    authorize?.();
    const order = draft(clientId, orderId);
    const destination = { address: order.address, location: confirmedCandidate(token, order.address, binding) };
    const { origin } = companyOrigin(order.companyId);
    const tariffs = db.prepare(configQuery).get(order.companyId);
    if (!tariffs) throw error("Tarifa indisponível.");
    const generation = order.generation + 1;
    db.prepare(`UPDATE orders SET freight_quote_generation = ?, route_snapshot_json = NULL,
      freight_total_cents = NULL WHERE id = ?`).run(generation, orderId);
    return { order, destination, origin, tariffs, generation };
  });
  const route = await motorcycleRoute(before.origin.location, before.destination.location, { fetchImpl });
  const quote = routeQuote({ origin: before.origin, destination: before.destination,
    weightKg: before.order.weightKg, tariffs: before.tariffs, route, version: before.order.version,
    generation: before.generation });
  return transaction(() => {
    authorize?.();
    const current = draft(clientId, orderId);
    const { origin } = companyOrigin(current.companyId);
    const tariffs = db.prepare(configQuery).get(current.companyId);
    if (current.version !== before.order.version || current.generation !== before.generation
      || current.weightKg !== before.order.weightKg
      || JSON.stringify(current.address) !== JSON.stringify(before.destination.address)
      || JSON.stringify(origin) !== JSON.stringify(before.origin)
      || JSON.stringify(tariffs) !== JSON.stringify(before.tariffs)) {
      throw error("O Pedido, a origem ou as tarifas mudaram durante o cálculo. Recalcule o frete.");
    }
    db.prepare("UPDATE orders SET route_snapshot_json = ?, freight_total_cents = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(JSON.stringify(quote), quote.freightTotalCents, orderId);
    return quote;
  });
}
