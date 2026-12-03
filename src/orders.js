import { isDeepStrictEqual } from "node:util";
import { adjustmentDetails } from "./order-adjustments.js";
import { commercialEvidence } from "./order-commercial-schema.js";
import { officialOrderStatus, terminalDeliveryEvent } from "./official-statuses.js";
import { db, recordCompanyAuditInTransaction, transaction } from "./database.js";
import { MAX_ORDER_WEIGHT_KG, calculateFreightFromRoute } from "./freight.js";
import { createDeliveryForEligibleOrderInTransaction } from "./delivery-creation.js";
import { isUsableFreightLocation } from "./freight-providers.js";
import { normalizeAddress, sameStoredAddress } from "./address.js";
import { orderRefundSummary, recordPaymentInTransaction } from "./finance.js";
import { isSystemAddressBlocked } from "./system-address-evidence.js";

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function projectedOfficialOrderStatus(order) {
  if (db.prepare("SELECT 1 FROM draft_cancellations WHERE order_id = ?").get(order.id)) return "CANCELADO";
  const delivery = db.prepare("SELECT id, status FROM deliveries WHERE order_id = ?").get(order.id);
  return officialOrderStatus(order.status, delivery?.status,
    delivery ? terminalDeliveryEvent(db, delivery.id) : null, commercialEvidence(db, order.id));
}

function orderError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function allowOnly(value, fields) {
  const unexpected = Object.keys(value).filter((key) => !fields.includes(key));
  if (unexpected.length) throw orderError(`Campos não permitidos: ${unexpected.join(", ")}.`);
}

function requireOwn(value, field) {
  if (!Object.hasOwn(value, field)) throw orderError(`O campo ${field} é obrigatório.`);
  return value[field];
}

function positiveSafeInteger(value, field) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw orderError(`O campo ${field} deve ser um inteiro positivo e seguro.`);
  }
  return value;
}

export function parseDraftOrder(body) {
  if (!isObject(body)) throw orderError("O corpo deve ser um objeto JSON de pedido.");
  allowOnly(body, ["companyId", "items", "destination", "recipient"]);
  const companyId = positiveSafeInteger(requireOwn(body, "companyId"), "companyId");
  const items = parseItems(requireOwn(body, "items"));
  const destination = parseDestinationChoice(body.destination);
  const recipient = parseRecipientChoice(body.recipient);
  return { companyId, items, destination, recipient };
}

function parseDestinationChoice(value) {
  if (value === undefined) return { type: "default" };
  if (!isObject(value)) throw orderError("O campo destination deve ser um objeto JSON.");
  const type = requireOwn(value, "type");
  if (type === "default") {
    allowOnly(value, ["type"]);
    return { type };
  }
  if (type === "manual") {
    allowOnly(value, ["type", "address"]);
    return { type, address: normalizeAddress(requireOwn(value, "address")) };
  }
  throw orderError("O campo destination.type deve ser default ou manual.");
}

function parseRecipientChoice(value) {
  if (value === undefined) return { type: "self" };
  if (!isObject(value)) throw orderError("O campo recipient deve ser um objeto JSON.");
  const type = requireOwn(value, "type");
  if (type === "self") {
    allowOnly(value, ["type"]);
    return { type };
  }
  if (type === "other") {
    allowOnly(value, ["type", "name"]);
    const name = requireOwn(value, "name");
    if (typeof name !== "string" || !name.trim()) {
      throw orderError("O campo recipient.name é obrigatório para outro destinatário.");
    }
    return { type, name: name.trim() };
  }
  throw orderError("O campo recipient.type deve ser self ou other.");
}

function parseItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw orderError("O pedido deve conter ao menos um produto.");
  }
  const seen = new Set();
  return items.map((item) => {
    if (!isObject(item)) throw orderError("Cada item deve ser um objeto JSON.");
    allowOnly(item, ["productId", "quantity"]);
    const productId = positiveSafeInteger(requireOwn(item, "productId"), "productId");
    const quantity = positiveSafeInteger(requireOwn(item, "quantity"), "quantity");
    if (seen.has(productId)) throw orderError("Produto repetido no pedido. Ajuste a quantidade de um único item.");
    seen.add(productId);
    return { productId, quantity };
  });
}

export function parseDraftItemsUpdate(body) {
  if (!isObject(body)) throw orderError("O corpo deve ser um objeto JSON de pedido.");
  allowOnly(body, ["items"]);
  return { items: parseItems(requireOwn(body, "items")) };
}

export function parseOrderConfirmation(body) {
  if (!isObject(body)) throw orderError("O corpo deve ser um objeto JSON de confirma\u00e7\u00e3o.");
  allowOnly(body, ["version"]);
  return { version: positiveSafeInteger(requireOwn(body, "version"), "version") };
}

function parseSimulatedPayment(body) {
  if (!isObject(body)) throw orderError("O corpo deve ser um objeto JSON de pagamento.");
  allowOnly(body, []);
}

export function parseOrderId(value) {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    throw orderError("Identificador de pedido inválido.");
  }
  const orderId = Number(value);
  if (!Number.isSafeInteger(orderId)) throw orderError("Identificador de pedido inválido.");
  return orderId;
}

function decimalWeight(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw orderError("O peso cadastrado do produto é inválido.", 409);
  }
  const match = String(value).match(/^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i);
  if (!match) throw orderError("O peso cadastrado do produto é inválido.", 409);
  const fraction = match[2] || "";
  const exponent = Number(match[3] || 0);
  const places = fraction.length - exponent;
  const digits = BigInt(match[1] + fraction);
  return places > 0
    ? { numerator: digits, places }
    : { numerator: digits * 10n ** BigInt(-places), places: 0 };
}

export function calculateDraftTotals(items, { includeExactWeight = false } = {}) {
  let subtotal = 0n;
  let weightNumerator = 0n;
  let weightPlaces = 0;
  for (const item of items) {
    const quantity = positiveSafeInteger(item.quantity, "quantity");
    const price = item.unitPriceCents;
    if (typeof price !== "bigint" || price < 0n || price > MAX_SAFE) {
      throw orderError("O preço cadastrado do produto excede o limite seguro.", 409);
    }
    subtotal += price * BigInt(quantity);
    if (subtotal > MAX_SAFE) throw orderError("O subtotal excede o limite seguro. Reduza as quantidades.");

    const weight = decimalWeight(item.unitWeightKg);
    const places = Math.max(weightPlaces, weight.places);
    weightNumerator = weightNumerator * 10n ** BigInt(places - weightPlaces)
      + weight.numerator * BigInt(quantity) * 10n ** BigInt(places - weight.places);
    weightPlaces = places;
    if (weightNumerator > BigInt(MAX_ORDER_WEIGHT_KG) * 10n ** BigInt(weightPlaces)) {
      throw orderError("O pedido excede 12 kg. Reduza a quantidade ou remova itens.");
    }
  }
  if (weightNumerator <= 0n) throw orderError("O peso total deve ser maior que zero.");
  while (weightPlaces > 0 && weightNumerator % 10n === 0n) {
    weightNumerator /= 10n;
    weightPlaces--;
  }
  const exactWeight = `${weightNumerator}e-${weightPlaces}`;
  return {
    itemsTotalCents: Number(subtotal),
    weightKg: Number(exactWeight),
    ...(includeExactWeight && { exactWeight }),
  };
}

function priceSnapshot(value) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw orderError("O preço cadastrado do produto é inválido.", 409);
  }
  return BigInt(value);
}

function findOwnedOrder(clientId, orderId, allowRejected = false) {
  const order = db.prepare(`SELECT o.id, o.client_id AS clientId, o.company_id AS companyId,
                                   o.status, CAST(o.items_total_cents AS TEXT) AS itemsTotalCents,
                                   o.destination_snapshot_json AS destinationSnapshotJson,
                                   o.recipient_snapshot_json AS recipientSnapshotJson,
                                   o.version, o.freight_quote_required AS freightQuoteRequired,
                                   o.freight_quote_generation AS freightQuoteGeneration,
                                   o.route_snapshot_json AS routeSnapshotJson,
                                   o.freight_total_cents AS freightTotalCents,
                                   o.created_at AS createdAt, o.updated_at AS updatedAt,
                                   c.name AS companyName
                            FROM orders o
                            JOIN companies c ON c.id = o.company_id
                            WHERE o.id = ? AND o.client_id = ?`).get(orderId, clientId);
  if (!order) throw orderError("Pedido não encontrado.", 404);
  if (db.prepare("SELECT 1 FROM draft_cancellations WHERE order_id = ?").get(orderId)) throw orderError("Pedido cancelado.", 409);
  if (order.status !== "draft" && !(allowRejected && order.status === "rejected")) {
    throw orderError("Este pedido não está mais em estado draft.", 409);
  }
  return order;
}

export function loadStoredItems(orderId) {
  return db.prepare(`SELECT oi.product_id AS productId,
                            COALESCE(oi.name_snapshot, p.name) AS name, oi.quantity,
                            CAST(oi.unit_price_cents AS TEXT) AS unitPriceCents,
                            oi.unit_weight_kg AS unitWeightKg
                     FROM order_items oi
                     JOIN products p ON p.id = oi.product_id
                     WHERE oi.order_id = ?
                     ORDER BY oi.id`).all(orderId).map((item) => ({
    ...item,
    unitPriceCents: priceSnapshot(item.unitPriceCents),
  }));
}

function destinationSnapshot(value) {
  try {
    return JSON.parse(value);
  } catch {
    throw orderError("O endereço preservado do pedido é inválido.", 500);
  }
}

function requireProcessableSystemAddress(snapshot) {
  if (isSystemAddressBlocked(db, snapshot)) {
    throw orderError("O ERMES ainda não pode processar este endereço com segurança.", 409);
  }
}

function recipientSnapshot(value) {
  let snapshot;
  try {
    snapshot = JSON.parse(value);
  } catch {
    throw orderError("O destinatário preservado do pedido é inválido.", 500);
  }
  if (!isObject(snapshot)
    || !["self", "other"].includes(snapshot.type)
    || typeof snapshot.name !== "string" || !snapshot.name.trim()
    || Object.keys(snapshot).some((field) => !["type", "name"].includes(field))) {
    throw orderError("O destinatário preservado do pedido é inválido.", 500);
  }
  return { type: snapshot.type, name: snapshot.name.trim() };
}

function mapDraftOrder(order, items) {
  const totals = calculateDraftTotals(items);
  return {
    id: order.id,
    version: order.version,
    ...commercialEvidence(db, order.id),
    status: order.status,
    officialStatus: projectedOfficialOrderStatus(order),
    company: { id: order.companyId, name: order.companyName },
    items: items.map(({ productId, name, quantity, unitPriceCents, unitWeightKg }) => ({
      productId, name, quantity, unitPriceCents: Number(unitPriceCents), unitWeightKg,
    })),
    ...totals,
    freightTotalCents: order.freightTotalCents ?? null,
    routeSnapshot: order.routeSnapshotJson ? JSON.parse(order.routeSnapshotJson) : null,
    destinationSnapshot: destinationSnapshot(order.destinationSnapshotJson),
    recipientSnapshot: recipientSnapshot(order.recipientSnapshotJson),
  };
}

export function listDraftOrders(clientId) {
  return db.prepare(`SELECT o.id, o.company_id AS companyId, o.status,
                            o.destination_snapshot_json AS destinationSnapshotJson,
                            o.created_at AS createdAt, o.updated_at AS updatedAt,
                            c.name AS companyName
                     FROM orders o
                     JOIN companies c ON c.id = o.company_id
                     WHERE o.client_id = ? AND o.status IN ('draft', 'rejected') AND NOT EXISTS (SELECT 1 FROM draft_cancellations x WHERE x.order_id=o.id)
                     ORDER BY o.updated_at DESC, o.id DESC`).all(clientId).map((order) => {
    const items = loadStoredItems(order.id);
    const totals = calculateDraftTotals(items);
    return {
      id: order.id,
      status: order.status,
      ...commercialEvidence(db, order.id),
      officialStatus: projectedOfficialOrderStatus(order),
      company: { id: order.companyId, name: order.companyName },
      itemCount: items.length,
      ...totals,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };
  });
}

export function getDraftOrder(clientId, orderId) {
  const order = findOwnedOrder(clientId, orderId, true);
  return mapDraftOrder(order, loadStoredItems(order.id));
}

// Consulta histórica separada: as verificações de findOwnedOrder continuam
// protegendo todas as operações que exigem um Pedido editável.
export function listCancelledDraftOrders(clientId) {
  return db.prepare(`SELECT o.id, o.version, c.name AS companyName,
      x.cancelled_at AS cancelledAt
    FROM draft_cancellations x JOIN orders o ON o.id = x.order_id
    JOIN companies c ON c.id = o.company_id
    WHERE x.client_id = ? AND o.client_id = ?
    ORDER BY x.cancelled_at DESC, o.id DESC`).all(clientId, clientId).map((row) => ({
      id: row.id, version: row.version, companyName: row.companyName,
      cancelledAt: row.cancelledAt, officialStatus: "CANCELADO",
    }));
}

export function getCancelledDraftOrder(clientId, orderId) {
  const order = db.prepare(`SELECT o.id, o.client_id AS clientId,
      o.company_id AS companyId, o.status,
      CAST(o.items_total_cents AS TEXT) AS itemsTotalCents,
      o.destination_snapshot_json AS destinationSnapshotJson,
      o.recipient_snapshot_json AS recipientSnapshotJson,
      o.version, o.freight_quote_required AS freightQuoteRequired,
      o.freight_quote_generation AS freightQuoteGeneration,
      o.route_snapshot_json AS routeSnapshotJson,
      o.freight_total_cents AS freightTotalCents,
      o.created_at AS createdAt, o.updated_at AS updatedAt,
      c.name AS companyName, x.cancelled_at AS cancelledAt,
      x.version AS cancelledVersion
    FROM draft_cancellations x JOIN orders o ON o.id = x.order_id
    JOIN companies c ON c.id = o.company_id
    WHERE x.order_id = ? AND x.client_id = ? AND o.client_id = ?`)
    .get(orderId, clientId, clientId);
  if (!order) throw orderError("Pedido cancelado não encontrado.", 404);
  const mapped = mapDraftOrder(order, loadStoredItems(order.id));
  return { ...mapped, status: "cancelled", officialStatus: "CANCELADO",
    cancellation: { cancelledAt: order.cancelledAt, version: order.cancelledVersion },
    readOnly: true };
}

function findCompanyDraftOrder(companyId, orderId) {
  const order = db.prepare(`SELECT o.id, o.status, o.version,
                                   o.freight_total_cents AS freightTotalCents,
                                   o.route_snapshot_json AS routeSnapshotJson,
                                   o.destination_snapshot_json AS destinationSnapshotJson,
                                   o.recipient_snapshot_json AS recipientSnapshotJson
                            FROM orders o
                            WHERE o.id = ? AND o.company_id = ?`).get(orderId, companyId);
  if (!order) throw orderError("Pedido não encontrado.", 404);
  if (db.prepare("SELECT 1 FROM draft_cancellations WHERE order_id = ?").get(orderId)) throw orderError("Pedido cancelado.", 409);
  if (order.status !== "draft") throw orderError("Este pedido não está mais em estado draft.", 409);
  return order;
}

function mapCompanyDraftOrder(order, items) {
  const totals = calculateDraftTotals(items);
  return {
    id: order.id,
    status: order.status,
    officialStatus: projectedOfficialOrderStatus(order),
    version: order.version,
    items: items.map(({ productId, name, quantity, unitPriceCents, unitWeightKg }) => ({
      productId, name, quantity, unitPriceCents: Number(unitPriceCents), unitWeightKg,
    })),
    ...totals,
    freightTotalCents: order.freightTotalCents ?? null,
    routeSnapshot: order.routeSnapshotJson ? JSON.parse(order.routeSnapshotJson) : null,
    destinationSnapshot: destinationSnapshot(order.destinationSnapshotJson),
    recipientSnapshot: recipientSnapshot(order.recipientSnapshotJson),
  };
}

export function listCompanyDraftOrders(companyId) {
  return db.prepare(`SELECT o.id, o.status, o.version
                     FROM orders o
                     WHERE o.company_id = ? AND o.status = 'draft'
                       AND EXISTS (SELECT 1 FROM order_submissions s
                         WHERE s.order_id = o.id AND s.version = o.version)
                       AND (o.freight_quote_required = 0 OR EXISTS
                         (SELECT 1 FROM order_freight_acceptances a WHERE a.order_id = o.id
                           AND a.quote_generation = o.freight_quote_generation AND a.version = o.version))
                     ORDER BY o.updated_at DESC, o.id DESC`).all(companyId).map((order) => {
    const items = loadStoredItems(order.id);
    const totals = calculateDraftTotals(items);
    return {
      id: order.id,
      status: order.status,
      officialStatus: projectedOfficialOrderStatus(order),
      version: order.version,
      itemCount: items.length,
      ...totals,
    };
  });
}

export function getCompanyDraftOrder(companyId, orderId) {
  const order = findCompanyDraftOrder(companyId, orderId);
  return mapCompanyDraftOrder(order, loadStoredItems(order.id));
}

export function updateDraftOrderItems(clientId, orderId, body) {
  const input = parseDraftItemsUpdate(body);
  return transaction(() => {
    const order = findOwnedOrder(clientId, orderId);
    const storedItems = new Map(loadStoredItems(order.id).map((item) => [item.productId, item]));
    const resultingItems = input.items.map(({ productId, quantity }) => {
      const stored = storedItems.get(productId);
      if (stored) return { ...stored, quantity };

      const product = db.prepare(`SELECT id AS productId, company_id AS companyId, name,
                                         CAST(price_cents AS TEXT) AS unitPriceCents,
                                         unit_weight_kg AS unitWeightKg,
                                         is_available AS isAvailable
                                  FROM products WHERE id = ?`).get(productId);
      if (!product) throw orderError(`Produto ${productId} não encontrado.`, 404);
      if (product.companyId !== order.companyId) {
        throw orderError("O pedido não pode receber produtos de outra empresa.", 409);
      }
      if (!product.isAvailable) {
        throw orderError(`O produto ${productId} não está disponível. Remova-o da edição.`, 409);
      }
      return { ...product, quantity, unitPriceCents: priceSnapshot(product.unitPriceCents) };
    });
    const totals = calculateDraftTotals(resultingItems);
    const hasCommercialChange = resultingItems.length !== storedItems.size
      || resultingItems.some(({ productId, quantity }) => storedItems.get(productId)?.quantity !== quantity);
    if (!hasCommercialChange) return mapDraftOrder(order, resultingItems);

    const deletion = db.prepare("DELETE FROM order_items WHERE order_id = ?").run(order.id);
    if (Number(deletion.changes) !== storedItems.size) {
      throw orderError("Não foi possível substituir integralmente os itens do pedido.", 500);
    }
    const insertItem = db.prepare(`INSERT INTO order_items
      (order_id, product_id, quantity, unit_price_cents, unit_weight_kg, name_snapshot)
      VALUES (?, ?, ?, ?, ?, ?)`);
    for (const item of resultingItems) {
      const insertion = insertItem.run(order.id, item.productId, item.quantity,
        Number(item.unitPriceCents), item.unitWeightKg, item.name);
      if (Number(insertion.changes) !== 1) {
        throw orderError("Não foi possível gravar todos os itens do pedido.", 500);
      }
    }
    const update = db.prepare(`UPDATE orders
                               SET items_total_cents = ?, version = version + 1,
                                   route_snapshot_json = NULL, freight_total_cents = NULL,
                                   freight_quote_generation = freight_quote_generation + 1,
                                   updated_at = CURRENT_TIMESTAMP
                               WHERE id = ? AND client_id = ? AND status = 'draft'`)
      .run(totals.itemsTotalCents, order.id, clientId);
    if (Number(update.changes) !== 1) {
      throw orderError("Este pedido não está mais em estado draft.", 409);
    }

    return mapDraftOrder({ ...order, version: order.version + 1,
      routeSnapshotJson: null, freightTotalCents: null,
      updatedAt: new Date().toISOString() }, resultingItems);
  });
}

function findCompanyOrderForConfirmation(companyId, orderId) {
  const order = db.prepare(`SELECT o.id, o.company_id AS companyId, o.status, o.version,
                                   CAST(o.items_total_cents AS TEXT) AS itemsTotalCents,
                                   o.destination_snapshot_json AS destinationSnapshotJson,
                                   o.recipient_snapshot_json AS recipientSnapshotJson,
                                   o.confirmed_at AS confirmedAt,
                                   o.freight_quote_required AS freightQuoteRequired,
                                   o.freight_quote_generation AS freightQuoteGeneration,
                                   o.freight_total_cents AS freightTotalCents,
                                   o.route_snapshot_json AS routeSnapshotJson
                            FROM orders o
                            WHERE o.id = ? AND o.company_id = ?`).get(orderId, companyId);
  if (!order) throw orderError("Pedido n\u00e3o encontrado.", 404);
  return order;
}

function requireCurrentFreightQuote(order, totals, { live = true } = {}) {
  if (!order.freightQuoteRequired) return;
  let route;
  try { route = JSON.parse(order.routeSnapshotJson); } catch { throw orderError("Calcule o frete antes de enviar o Pedido.", 409); }
  if (!route || route.provider !== "geoapify" || route.mode !== "motorcycle") {
    throw orderError("A cotação preservada é inválida. Recalcule o frete.", 409);
  }
  const freightCents = typeof order.freightTotalCents === "string"
    ? Number(order.freightTotalCents) : order.freightTotalCents;
  if (!live && route?.version !== order.version) {
    if (!db.prepare(`SELECT 1 FROM order_adjustments WHERE order_id = ? AND state = 'applied'
      AND base_version >= ? AND base_version < ?`).get(order.id, route.version, order.version)) {
      throw orderError("O histórico comercial da cotação exige reconciliação.", 409);
    }
    return;
  }
  if (route.version !== order.version || route.generation !== order.freightQuoteGeneration
    || route.weightKg !== totals.weightKg
    || !isDeepStrictEqual(route.destination?.address, destinationSnapshot(order.destinationSnapshotJson))
    || !Number.isSafeInteger(freightCents)
    || calculateFreightFromRoute({ weightKg: totals.weightKg,
      distanceMeters: route.distanceMeters, durationSeconds: route.durationSeconds,
      config: route.tariffs }).totalCents !== freightCents) {
    throw orderError("A cotação do frete está ausente ou desatualizada. Recalcule antes de continuar.", 409);
  }
  if (live) {
    const company = db.prepare("SELECT address_json AS addressJson FROM companies WHERE id = ?").get(order.companyId);
    const origin = db.prepare("SELECT address_json AS addressJson, location_json AS locationJson FROM company_freight_locations WHERE company_id = ?").get(order.companyId);
    const config = db.prepare(`SELECT under_1kg_cents AS under1KgCents, from_1_to_3kg_cents AS from1To3KgCents,
      from_3_to_8kg_cents AS from3To8KgCents, from_8_to_12kg_cents AS from8To12KgCents,
      per_km_cents AS perKmCents, per_minute_cents AS perMinuteCents FROM freight_configs WHERE company_id = ?`).get(order.companyId);
    if (!origin || !isUsableFreightLocation(route.destination?.location)
      || !isUsableFreightLocation(JSON.parse(origin.locationJson))
      || !sameStoredAddress(origin.addressJson, company.addressJson)
      || !isDeepStrictEqual(route.origin, { address: JSON.parse(origin.addressJson), location: JSON.parse(origin.locationJson) })
      || !isDeepStrictEqual(route.tariffs, { ...config })) {
      throw orderError("Origem ou tarifas alteradas. Recalcule o frete e confirme o novo valor.", 409);
    }
  }
}

function requireAcceptedQuote(order) {
  if (!order.freightQuoteRequired) return;
  const accepted = db.prepare(`SELECT version, route_snapshot_json AS snapshot FROM order_freight_acceptances
    WHERE order_id = ? AND quote_generation = ?`).get(order.id, order.freightQuoteGeneration);
  if (accepted) {
    try {
      const current = JSON.parse(order.routeSnapshotJson);
      if (accepted.version === current.version && isDeepStrictEqual(current, JSON.parse(accepted.snapshot))) return;
    } catch { /* invalid stored evidence */ }
  }
  throw orderError("O frete diverge da cotação aceita pelo cliente.", 409);
}

function confirmationSnapshot(order) {
  const items = loadStoredItems(order.id);
  if (!items.length) throw orderError("O pedido n\u00e3o possui itens para confirma\u00e7\u00e3o.", 409);
  let totals;
  try {
    totals = calculateDraftTotals(items);
  } catch (error) {
    if (Number(error.statusCode || 500) < 500) error.statusCode = 409;
    throw error;
  }
  if (!/^\d+$/.test(order.itemsTotalCents)
    || BigInt(order.itemsTotalCents) !== BigInt(totals.itemsTotalCents)) {
    throw orderError("Os dados comerciais do pedido est\u00e3o inconsistentes.", 409);
  }
  const snapshot = destinationSnapshot(order.destinationSnapshotJson);
  const recipient = recipientSnapshot(order.recipientSnapshotJson);
  const requiredAddressFields = ["postalCode", "state", "city", "neighborhood", "street", "number"];
  if (!isObject(snapshot)
    || requiredAddressFields.some((field) => typeof snapshot[field] !== "string" || !snapshot[field].trim())) {
    throw orderError("O pedido n\u00e3o possui um destino preservado v\u00e1lido.", 409);
  }
  requireCurrentFreightQuote(order, totals, { live: order.status === "draft" });
  return { items, totals, snapshot, recipient };
}

function mapConfirmedCompanyOrder(order, confirmation) {
  return {
    id: order.id,
    status: order.status,
    officialStatus: projectedOfficialOrderStatus(order),
    version: order.version,
    confirmedAt: order.confirmedAt,
    items: confirmation.items.map(({ productId, name, quantity, unitPriceCents, unitWeightKg }) => ({
      productId, name, quantity, unitPriceCents: Number(unitPriceCents), unitWeightKg,
    })),
    ...confirmation.totals,
    destinationSnapshot: confirmation.snapshot,
    recipientSnapshot: confirmation.recipient,
  };
}

function findOwnedOrderForPayment(clientId, orderId) {
  const order = db.prepare(`SELECT o.id, o.client_id AS clientId, o.company_id AS companyId,
                                   o.status, CAST(o.items_total_cents AS TEXT) AS itemsTotalCents,
                                   CAST(o.freight_total_cents AS TEXT) AS freightTotalCents,
                                   o.destination_snapshot_json AS destinationSnapshotJson,
                                   o.recipient_snapshot_json AS recipientSnapshotJson,
                                   o.payment_status AS paymentStatus,
                                   o.version, o.freight_quote_required AS freightQuoteRequired,
                                   o.freight_quote_generation AS freightQuoteGeneration,
                                   o.route_snapshot_json AS routeSnapshotJson,
                                   o.payment_paid_at AS paymentPaidAt,
                                   o.confirmed_at AS confirmedAt,
                                   o.created_at AS createdAt, o.updated_at AS updatedAt,
                                   c.name AS companyName
                            FROM orders o
                            JOIN companies c ON c.id = o.company_id
                            WHERE o.id = ? AND o.client_id = ?`).get(orderId, clientId);
  if (!order) throw orderError("Pedido n\u00e3o encontrado.", 404);
  return order;
}

function validatePaymentState(order) {
  if (typeof order.confirmedAt !== "string" || !order.confirmedAt.trim()) {
    throw orderError("Os dados de confirma\u00e7\u00e3o comercial do pedido est\u00e3o inconsistentes.", 409);
  }
  if (!["pending", "paid"].includes(order.paymentStatus)) {
    throw orderError("A situa\u00e7\u00e3o de pagamento do pedido \u00e9 incompat\u00edvel.", 409);
  }
  if (order.paymentStatus === "pending" && order.paymentPaidAt !== null) {
    throw orderError("Os dados de pagamento do pedido est\u00e3o inconsistentes.", 409);
  }
  if (order.paymentStatus === "paid" && order.paymentPaidAt === null) {
    throw orderError("Os dados de pagamento do pedido est\u00e3o inconsistentes.", 409);
  }
}

function paymentSnapshot(order) {
  requireAcceptedQuote(order);
  let confirmation;
  try {
    confirmation = confirmationSnapshot(order);
  } catch (error) {
    error.statusCode = 409;
    throw error;
  }
  if (order.freightTotalCents !== null
    && (!/^\d+$/.test(order.freightTotalCents) || BigInt(order.freightTotalCents) > MAX_SAFE)) {
    throw orderError("O valor de frete preservado no pedido \u00e9 inv\u00e1lido.", 409);
  }
  validatePaymentState(order);
  return {
    ...confirmation,
    freightTotalCents: order.freightTotalCents === null ? null : Number(order.freightTotalCents),
  };
}

function mapClientConfirmedOrder(order, snapshot, summary = false) {
  const refund = orderRefundSummary(db, order.id, order.clientId);
  const common = {
    id: order.id,
    status: order.status,
    officialStatus: projectedOfficialOrderStatus(order),
    company: { id: order.companyId, name: order.companyName },
    paymentStatus: order.paymentStatus,
    refundStatus: refund.refundStatus,
    refundedTotalCents: refund.refundedTotalCents,
    paymentPaidAt: order.paymentPaidAt,
    confirmedAt: order.confirmedAt,
    itemsTotalCents: snapshot.totals.itemsTotalCents,
    freightTotalCents: snapshot.freightTotalCents,
  };
  if (summary) {
    return {
      ...common,
      itemCount: snapshot.items.length,
      weightKg: snapshot.totals.weightKg,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };
  }
  const delivery = db.prepare("SELECT id FROM deliveries WHERE order_id = ?").get(order.id);
  return {
    ...common,
    adjustment: delivery ? adjustmentDetails(delivery.id) : null,
    items: snapshot.items.map(({ productId, name, quantity, unitPriceCents, unitWeightKg }) => ({
      productId, name, quantity, unitPriceCents: Number(unitPriceCents), unitWeightKg,
    })),
    weightKg: snapshot.totals.weightKg,
    destinationSnapshot: snapshot.snapshot,
    recipientSnapshot: snapshot.recipient,
  };
}

export function listClientConfirmedOrders(clientId) {
  return db.prepare(`SELECT o.id, o.client_id AS clientId, o.company_id AS companyId,
                            o.version, o.freight_quote_required AS freightQuoteRequired,
                            o.freight_quote_generation AS freightQuoteGeneration,
                            o.route_snapshot_json AS routeSnapshotJson,
                            o.status, CAST(o.items_total_cents AS TEXT) AS itemsTotalCents,
                            CAST(o.freight_total_cents AS TEXT) AS freightTotalCents,
                            o.destination_snapshot_json AS destinationSnapshotJson,
                            o.recipient_snapshot_json AS recipientSnapshotJson,
                            o.payment_status AS paymentStatus,
                            o.payment_paid_at AS paymentPaidAt,
                            o.confirmed_at AS confirmedAt,
                            o.created_at AS createdAt, o.updated_at AS updatedAt,
                            c.name AS companyName
                     FROM orders o
                     JOIN companies c ON c.id = o.company_id
                     WHERE o.client_id = ? AND o.status = 'confirmed'
                     ORDER BY o.confirmed_at DESC, o.id DESC`).all(clientId)
    .map((order) => mapClientConfirmedOrder(order, paymentSnapshot(order), true));
}

export function getClientConfirmedOrder(clientId, orderId) {
  const order = findOwnedOrderForPayment(clientId, orderId);
  if (order.status !== "confirmed") {
    throw orderError("Este pedido n\u00e3o est\u00e1 confirmado comercialmente.", 409);
  }
  return mapClientConfirmedOrder(order, paymentSnapshot(order));
}

export function confirmSimulatedPayment(clientId, orderId, body) {
  parseSimulatedPayment(body);
  return transaction(() => {
    const order = findOwnedOrderForPayment(clientId, orderId);
    if (order.status !== "confirmed") {
      throw orderError("Este pedido n\u00e3o est\u00e1 confirmado comercialmente.", 409);
    }
    const snapshot = paymentSnapshot(order);
    requireProcessableSystemAddress(snapshot.snapshot);
    if (order.paymentStatus === "paid") {
      const ensured = createDeliveryForEligibleOrderInTransaction(order.id);
      if (!["completed", "cancelled", "returned", "returning", "awaiting_return_confirmation",
        "awaiting_revalidation"].includes(ensured.delivery.status)) {
        recordPaymentInTransaction(db, {
          ...order,
          itemsTotalCents: snapshot.totals.itemsTotalCents,
          freightTotalCents: snapshot.freightTotalCents,
        }, ensured.delivery.id);
      }
      return { order: mapClientConfirmedOrder(order, snapshot), ...ensured };
    }

    if (db.prepare("SELECT 1 FROM draft_cancellations WHERE order_id = ?").get(order.id)) return "CANCELADO";
  const delivery = db.prepare("SELECT id, status FROM deliveries WHERE order_id = ?").get(order.id);
    if (delivery && ["completed", "cancelled", "returned"].includes(delivery.status)) {
      throw orderError("O pedido já foi encerrado.", 409);
    }
    const update = db.prepare(`UPDATE orders
                               SET payment_status = 'paid', payment_paid_at = CURRENT_TIMESTAMP,
                                   updated_at = CURRENT_TIMESTAMP
                               WHERE id = ? AND client_id = ? AND status = 'confirmed'
                                 AND payment_status = 'pending' AND payment_paid_at IS NULL`)
      .run(order.id, clientId);
    if (Number(update.changes) !== 1) {
      throw orderError("O pagamento do pedido foi alterado. Recarregue a situa\u00e7\u00e3o atual.", 409);
    }
    const paid = findOwnedOrderForPayment(clientId, order.id);
    const ensured = createDeliveryForEligibleOrderInTransaction(paid.id);
    const paidSnapshot = paymentSnapshot(paid);
    recordPaymentInTransaction(db, {
      ...paid,
      itemsTotalCents: paidSnapshot.totals.itemsTotalCents,
      freightTotalCents: paidSnapshot.freightTotalCents,
    }, ensured.delivery.id);
    return { order: mapClientConfirmedOrder(paid, paidSnapshot), ...ensured };
  });
}

export function confirmCompanyDraftOrder(companyId, orderId, actorUserId, body) {
  const input = parseOrderConfirmation(body);
  return transaction(() => {
    const order = findCompanyOrderForConfirmation(companyId, orderId);
    requireAcceptedQuote(order);
    if (order.status === "confirmed") {
      if (order.version !== input.version) {
        throw orderError("A vers\u00e3o analisada n\u00e3o corresponde \u00e0 vers\u00e3o confirmada do pedido.", 409);
      }
      const confirmation = confirmationSnapshot(order);
      requireProcessableSystemAddress(confirmation.snapshot);
      return mapConfirmedCompanyOrder(order, confirmation);
    }
    if (order.status !== "draft") {
      throw orderError("Este pedido n\u00e3o pode ser confirmado no estado atual.", 409);
    }
    if (order.version !== input.version) {
      throw orderError("O pedido foi alterado pelo cliente. Recarregue a vers\u00e3o atual antes de confirmar.", 409);
    }
    if (commercialEvidence(db, order.id).submittedVersion !== order.version) {
      throw orderError("O pedido precisa ser submetido pelo cliente na versão atual.", 409);
    }
    if (db.prepare(`SELECT 1 FROM order_items i JOIN products p ON p.id = i.product_id
      WHERE i.order_id = ? AND (p.is_available <> 1 OR p.archived_at IS NOT NULL)
      LIMIT 1`).get(order.id)) {
      throw orderError("Há produto arquivado ou indisponível. Avalie o ajuste comercial ou recuse o Pedido.", 409);
    }
    const confirmation = confirmationSnapshot(order);
    requireProcessableSystemAddress(confirmation.snapshot);
    const update = db.prepare(`UPDATE orders
                               SET status = 'confirmed', confirmed_at = CURRENT_TIMESTAMP,
                                   updated_at = CURRENT_TIMESTAMP
                               WHERE id = ? AND company_id = ? AND status = 'draft' AND version = ?`)
      .run(order.id, companyId, input.version);
    if (Number(update.changes) !== 1) {
      throw orderError("O pedido foi alterado. Recarregue a vers\u00e3o atual antes de confirmar.", 409);
    }
    recordCompanyAuditInTransaction(companyId, actorUserId, "order_confirmed", "order", order.id);
    const confirmed = findCompanyOrderForConfirmation(companyId, order.id);
    return mapConfirmedCompanyOrder(confirmed, confirmation);
  });
}

export function submitClientOrder(clientId, orderId, body) {
  const { version } = parseOrderConfirmation(body);
  return transaction(() => {
    const order = findOwnedOrder(clientId, orderId);
    if (order.version !== version) throw orderError("A versão do pedido foi alterada.", 409);
    if(db.prepare('SELECT 1 FROM order_items i JOIN products p ON p.id=i.product_id WHERE i.order_id=? AND (p.archived_at IS NOT NULL OR p.is_available=0)').get(orderId)) throw orderError("Há produtos indisponíveis ou arquivados. Revise os itens antes de enviar.",409);
    const snapshot = confirmationSnapshot(order);
    requireProcessableSystemAddress(snapshot.snapshot);
    if (order.freightQuoteRequired) db.prepare(`INSERT INTO order_freight_acceptances
      (order_id, quote_generation, version, client_id, route_snapshot_json)
      SELECT id, freight_quote_generation, version, client_id, route_snapshot_json
      FROM orders WHERE id = ? ON CONFLICT(order_id, quote_generation) DO NOTHING`).run(order.id);
    db.prepare(`INSERT INTO order_submissions (order_id, version, submitted_by_user_id)
      VALUES (?, ?, ?) ON CONFLICT(order_id, version) DO NOTHING`).run(order.id, version, clientId);
    return mapDraftOrder(order, loadStoredItems(order.id));
  });
}

export function rejectCompanyOrder(companyId, orderId, actorUserId, body) {
  if (!isObject(body)) throw orderError("Informe versão e motivo da recusa.");
  allowOnly(body, ["version", "reason"]);
  const version = positiveSafeInteger(body.version, "version");
  if (typeof body.reason !== "string" || !body.reason.trim() || body.reason.trim().length > 500) {
    throw orderError("Informe um motivo textual de recusa com até 500 caracteres.");
  }
  return transaction(() => {
    const order = findCompanyOrderForConfirmation(companyId, orderId);
    const evidence = commercialEvidence(db, order.id);
    if (order.status === "rejected" && evidence.rejection?.version === version) {
      return { id: order.id, status: order.status, officialStatus: "RECUSADO", ...evidence };
    }
    if (order.status !== "draft" || order.version !== version || evidence.submittedVersion !== version) {
      throw orderError("Somente a versão atualmente submetida pode ser recusada.", 409);
    }
    db.prepare(`INSERT INTO order_rejections (order_id, version, company_id, actor_user_id, reason)
      VALUES (?, ?, ?, ?, ?)`).run(order.id, version, companyId, actorUserId, body.reason.trim());
    db.prepare("UPDATE orders SET status = 'rejected', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(order.id);
    return { id: order.id, status: "rejected", officialStatus: "RECUSADO", ...commercialEvidence(db, order.id) };
  });
}

export function createDraftOrder(clientId, body) {
  const input = parseDraftOrder(body);
  return transaction(() => {
    const client = db.prepare(`SELECT id, full_name AS fullName
      FROM users WHERE id = ? AND role = 'client'`).get(clientId);
    if (!client) throw orderError("Cliente não encontrado.", 404);
    const company = db.prepare("SELECT id, name FROM companies WHERE id = ? AND status = 'active'")
      .get(input.companyId);
    if (!company) throw orderError("Empresa não encontrada ou indisponível.", 404);

    let address;
    if (input.destination.type === "manual") {
      address = input.destination.address;
    } else {
      address = db.prepare(`SELECT postal_code AS postalCode, state, city, neighborhood,
                                   street, number, complement
                            FROM client_default_addresses WHERE client_id = ?`)
        .get(clientId);
      if (!address) throw orderError("Cadastre seu endereço padrão antes de criar o pedido.", 409);
      address = normalizeAddress(address);
    }
    const clientName = typeof client.fullName === "string" ? client.fullName.trim() : "";
    if (input.recipient.type === "self" && !clientName) {
      throw orderError("O cadastro do cliente não possui nome válido para o destinatário.", 409);
    }
    const recipient = input.recipient.type === "other"
      ? { type: "other", name: input.recipient.name }
      : { type: "self", name: clientName };

    const products = input.items.map(({ productId, quantity }) => {
      const product = db.prepare(`SELECT id, company_id AS companyId, name,
                                        CAST(price_cents AS TEXT) AS priceCents,
                                        unit_weight_kg AS unitWeightKg,
                                        is_available AS isAvailable
                                 FROM products WHERE id = ?`).get(productId);
      if (!product) throw orderError(`Produto ${productId} não encontrado.`, 404);
      if (product.companyId !== company.id) {
        throw orderError("O carrinho contém produto de outra empresa. Esvazie-o antes de trocar de empresa.", 409);
      }
      if (!product.isAvailable) throw orderError(`O produto ${productId} não está disponível. Remova-o do carrinho.`, 409);
      return { productId, name: product.name, quantity,
        unitPriceCents: priceSnapshot(product.priceCents), unitWeightKg: product.unitWeightKg };
    });
    const totals = calculateDraftTotals(products);

    const orderId = Number(db.prepare(`INSERT INTO orders
      (client_id, company_id, status, destination_snapshot_json, recipient_snapshot_json,
       items_total_cents, freight_quote_required)
      VALUES (?, ?, 'draft', ?, ?, ?, 1)`).run(clientId, company.id, JSON.stringify(address),
      JSON.stringify(recipient), totals.itemsTotalCents).lastInsertRowid);
    const insertItem = db.prepare(`INSERT INTO order_items
      (order_id, product_id, quantity, unit_price_cents, unit_weight_kg, name_snapshot)
      VALUES (?, ?, ?, ?, ?, ?)`);
    for (const product of products) {
      insertItem.run(orderId, product.productId, product.quantity,
        Number(product.unitPriceCents), product.unitWeightKg, product.name);
    }
    return {
      id: orderId,
      status: "draft",
      officialStatus: "EM_MONTAGEM",
      company: { id: company.id, name: company.name },
      items: products.map(({ productId, name, quantity, unitPriceCents, unitWeightKg }) => ({
        productId, name, quantity, unitPriceCents: Number(unitPriceCents), unitWeightKg,
      })),
      ...totals,
      destinationSnapshot: { ...address },
      recipientSnapshot: { ...recipient },
    };
  });
}

export function changeDraftDestination(clientId, orderId, body) {
  if (!isObject(body)) throw orderError("Informe destino e versão.");
  allowOnly(body, ["version", "address"]);
  const version = positiveSafeInteger(body.version, "version");
  const address = normalizeAddress(body.address);
  return transaction(() => {
    const order = findOwnedOrder(clientId, orderId);
    if (order.version !== version || commercialEvidence(db, orderId).submittedVersion === version) throw orderError("O Pedido não está mais em montagem nesta versão.", 409);
    requireProcessableSystemAddress(address);
    if (!sameStoredAddress(order.destinationSnapshotJson, JSON.stringify(address))) {
      db.prepare(`UPDATE orders SET destination_snapshot_json=?, version=version+1,
        route_snapshot_json=NULL, freight_total_cents=NULL,
        freight_quote_generation=freight_quote_generation+1, updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(JSON.stringify(address),orderId);
    }
    return getDraftOrder(clientId, orderId);
  });
}
export function cancelDraft(clientId, orderId, body) {
  if (!isObject(body) || body.confirm !== true) throw orderError("Confirme explicitamente o cancelamento.");
  allowOnly(body, ["version", "confirm"]);
  const version = positiveSafeInteger(body.version, "version");
  return transaction(() => {
    const order = findOwnedOrder(clientId, orderId);
    if (order.version !== version || commercialEvidence(db, orderId).submittedVersion === version) throw orderError("O Pedido não está mais em montagem nesta versão.", 409);
    db.prepare('INSERT INTO draft_cancellations(order_id,client_id,version) VALUES(?,?,?)').run(orderId,clientId,version);
    return {id:orderId,officialStatus:"CANCELADO"};
  });
}
