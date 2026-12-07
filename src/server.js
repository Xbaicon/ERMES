import { reverseClientAddress, limitExternalUse } from "./freight-providers.js";
import { deliveryChat } from "./delivery-chat.js";
import { editProduct } from "./products.js";
import { changeDraftDestination, cancelDraft, listCancelledDraftOrders, getCancelledDraftOrder } from "./orders.js";
import { assertBirthDate } from "./validation.js";
import { decideAdjustment, getAdjustment, proposeAdjustment } from "./order-adjustments.js";
import { createServer } from "node:http";
import { isIP } from "node:net";
import packageInfo from "../package.json" with { type: "json" };
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeAddress } from "./address.js";
import { db, recordCompanyAuditInTransaction, seedDevelopmentData, transaction } from "./database.js";
import { calculateFreight, splitNormalFreight } from "./freight.js";
import { FreightServiceError, geoapifyAvailable, lookupPostalCode } from "./freight-providers.js";
import { offerLocations, simulateFreight, quoteDraft, confirmedCompanyLocation, confirmCompanyLocation, companiesWithFreightOrigin, saveCompanyAddress } from "./operational-freight.js";
import { listCourierFinancialEntries } from "./finance.js";
import { getOrderChat, listOrderChats, sendOrderChatMessage } from "./order-chat.js";
import { submitClientOrder, rejectCompanyOrder, confirmCompanyDraftOrder, confirmSimulatedPayment, createDraftOrder, getClientConfirmedOrder, getCompanyDraftOrder, getDraftOrder, listClientConfirmedOrders, listCompanyDraftOrders, listDraftOrders, parseOrderId, updateDraftOrderItems } from "./orders.js";
import { hashPassword, hashToken, newSessionToken, verifyPassword } from "./security.js";
import { getCourierTrackingState, getTrackingForParticipant, recordTrackingPosition } from "./delivery-tracking.js";
import {
  classifyDeliveryOccurrence, listCompanyDeliveryOccurrences, parseDeliveryOccurrenceId,
} from "./delivery-occurrences.js";
import { assertPassword, isEmail, isValidCnpj, isValidCpf, normalizeEmail, onlyDigits, requireFields } from "./validation.js";
import {
  acceptDelivery, arriveAtDestination, arriveAtPickup, cancelClientDelivery,
  cancelForUnavailableProduct, collectDelivery, confirmDelivery, confirmReturn,
  getClientDelivery, getCompanyDelivery, getCourierCurrentDelivery, listAvailableDeliveries,
  listCourierOperationalHistory,
  listClientDeliveries, listCompanyDeliveries, parseDeliveryId, reportCourierFailure,
  reportDeliveryOccurrence, reportReturn, reportExternalObstruction, revalidateDelivery,
  requireEmptyDeliveryBody, resolveSystemAddress, startSystemAddressReturn,
} from "./delivery-operations.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const publicDirectory = join(root, "public");
const port = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === "production";

if (!isProduction) seedDevelopmentData();

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function json(response, status, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(payload), ...extraHeaders });
  response.end(payload);
}

function parseCookies(request) {
  return Object.fromEntries(String(request.headers.cookie || "").split(";").filter(Boolean).map((item) => {
    const index = item.indexOf("=");
    return [decodeURIComponent(item.slice(0, index).trim()), decodeURIComponent(item.slice(index + 1).trim())];
  }));
}

async function readJson(request) {
  let raw = "";
  for await (const chunk of request) {
    raw += chunk;
    if (raw.length > 1_000_000) {
      const error = new Error("Corpo da requisição muito grande.");
      error.statusCode = 413;
      throw error;
    }
  }
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    const error = new Error("JSON inválido.");
    error.statusCode = 400;
    throw error;
  }
}

function sessionUser(request) {
  const token = parseCookies(request).ermes_session;
  if (!token) return null;
  return db.prepare(`SELECT u.id, u.company_id AS companyId, u.role, u.full_name AS fullName,
                            u.email, u.status, u.company_profile AS companyProfile
                     FROM sessions s JOIN users u ON u.id = s.user_id
                     WHERE s.token_hash = ? AND s.expires_at > CURRENT_TIMESTAMP`)
    .get(hashToken(token)) || null;
}

function requireUser(request, roles = []) {
  const user = sessionUser(request);
  if (!user) {
    const error = new Error("Autenticação necessária.");
    error.statusCode = 401;
    throw error;
  }
  if (roles.length && !roles.includes(user.role)) {
    const error = new Error("Você não possui permissão para esta ação.");
    error.statusCode = 403;
    throw error;
  }
  if (user.role === "company" && (!Number.isSafeInteger(user.companyId) || user.companyId < 1
    || !["RESPONSAVEL", "ATENDENTE"].includes(user.companyProfile)
    || !db.prepare("SELECT 1 FROM companies WHERE id = ?").get(user.companyId))) {
    throw Object.assign(new Error("Perfil empresarial inválido."), { statusCode: 403 });
  }
  return user;
}

function requireCompanyProfile(request, allowedProfiles = ["RESPONSAVEL", "ATENDENTE"]) {
  const user = requireUser(request, ["company"]);
  if (!allowedProfiles.includes(user.companyProfile)) {
    throw Object.assign(new Error("Você não possui permissão para esta ação."), { statusCode: 403 });
  }
  return user;
}

export function clientIp(request) {
  const value = process.env.ERMES_HOSTED === "vercel"
    ? request.headers?.["x-vercel-forwarded-for"] : request.socket?.remoteAddress;
  const address = typeof value === "string" ? value.trim() : "";
  return isIP(address) ? address : "unidentified-client";
}

const freightBinding = (request, resource) => JSON.stringify([resource,
  resource === "public" ? clientIp(request) : hashToken(parseCookies(request).ermes_session)]);

const requireCompanyResponsible = (request) => requireCompanyProfile(request, ["RESPONSAVEL"]);

function mapProduct(row) {
  return { ...row, isAvailable: Boolean(row.isAvailable) };
}

const defaultAddressSelect = `SELECT postal_code AS postalCode, state, city, neighborhood,
                                      street, number, complement
                               FROM client_default_addresses WHERE client_id = ?`;

const freightConfigFields = Object.freeze({
  under1Kg: "under_1kg_cents",
  from1To3Kg: "from_1_to_3kg_cents",
  from3To8Kg: "from_3_to_8kg_cents",
  from8To12Kg: "from_8_to_12kg_cents",
  perKm: "per_km_cents",
  perMinute: "per_minute_cents",
});

const freightConfigSelect = `SELECT under_1kg_cents AS under1KgCents,
                                    from_1_to_3kg_cents AS from1To3KgCents,
                                    from_3_to_8kg_cents AS from3To8KgCents,
                                    from_8_to_12kg_cents AS from8To12KgCents,
                                    per_km_cents AS perKmCents,
                                    per_minute_cents AS perMinuteCents
                             FROM freight_configs WHERE company_id = ?`;

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function parseCompanyId(value) {
  if (!/^[1-9]\d*$/.test(value)) throw badRequest("Identificador de empresa inválido.");
  const companyId = Number(value);
  if (!Number.isSafeInteger(companyId)) throw badRequest("Identificador de empresa inválido.");
  return companyId;
}

function centsToReais(cents) {
  return (Number(cents) / 100).toFixed(2);
}

function mapFreightConfig(row) {
  return {
    under1Kg: centsToReais(row.under1KgCents),
    from1To3Kg: centsToReais(row.from1To3KgCents),
    from3To8Kg: centsToReais(row.from3To8KgCents),
    from8To12Kg: centsToReais(row.from8To12KgCents),
    perKm: centsToReais(row.perKmCents),
    perMinute: centsToReais(row.perMinuteCents),
  };
}

function reaisToCents(value, field) {
  if (typeof value !== "string" && typeof value !== "number") {
    throw badRequest(`O campo ${field} deve ser um valor monetário em reais.`);
  }
  const decimal = String(value).trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(decimal)) {
    throw badRequest(`O campo ${field} deve ser um valor não negativo com no máximo duas casas decimais.`);
  }
  const [integer, fraction = ""] = decimal.split(".");
  const cents = BigInt(integer) * 100n + BigInt((fraction + "00").slice(0, 2));
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw badRequest(`O campo ${field} excede o valor máximo permitido.`);
  }
  return Number(cents);
}

function parseFreightConfigPatch(body) {
  if (!body || Array.isArray(body) || typeof body !== "object") {
    throw badRequest("O corpo da requisição deve ser um objeto com parâmetros tarifários.");
  }
  const keys = Object.keys(body);
  const unexpected = keys.filter((key) => !Object.hasOwn(freightConfigFields, key));
  if (unexpected.length) throw badRequest(`Campos não permitidos: ${unexpected.join(", ")}.`);
  if (!keys.length) throw badRequest("Informe ao menos um parâmetro tarifário válido.");
  return keys.map((key) => ({ column: freightConfigFields[key], value: reaisToCents(body[key], key) }));
}

const duplicateEmailMessage = "Este e-mail já está cadastrado. Use outro e-mail ou faça login.";

async function api(request, response, url) {
  const { pathname } = url;
  if (request.method === "GET" && pathname === "/api/health") {
    return json(response, 200, { status: "ok", baseline: packageInfo.version.match(/^\d+\.\d+/)[0] });
  }
  if (request.method === "GET" && pathname === "/api/auth/me") {
    return json(response, 200, { user: sessionUser(request) });
  }
  const postalLookup = pathname.match(/^\/api\/addresses\/postal\/([^/]+)$/);
  if (request.method === "GET" && postalLookup) {
    return json(response, 200, { address: await lookupPostalCode(postalLookup[1], { identity: clientIp(request) }) });
  }
  if (request.method === "GET" && pathname === "/api/public/freight/companies") {
    return json(response, 200, { available: geoapifyAvailable(), companies: companiesWithFreightOrigin() });
  }
  if (request.method === "POST" && pathname === "/api/public/freight/locations") {
    const { address, selection } = await readJson(request);
    return json(response, 200, await offerLocations(address, { scope: "public", identity: clientIp(request),
      binding: freightBinding(request, "public"), selection }));
  }
  if (request.method === "POST" && pathname === "/api/public/freight/estimate") {
    const body = await readJson(request);
    return json(response, 200, await simulateFreight(body, { identity: clientIp(request),
      binding: freightBinding(request, "public") }));
  }
  if (request.method === "GET" && pathname === "/api/company/freight-location") {
    const user = requireCompanyResponsible(request);
    return json(response, 200, confirmedCompanyLocation(user.companyId));
  }
  if (request.method === "PATCH" && pathname === "/api/company/freight-location") {
    const user = requireCompanyResponsible(request);
    const { address } = await readJson(request);
    return json(response, 200, saveCompanyAddress(user.companyId, address, () => {
      if (requireCompanyResponsible(request).companyId !== user.companyId) throw badRequest("Empresa da sessão alterada.");
    }));
  }
  if (request.method === "POST" && pathname === "/api/company/freight-location/candidates") {
    const user = requireCompanyResponsible(request);
    const { selection } = await readJson(request);
    const address = db.prepare("SELECT address_json FROM companies WHERE id = ? AND status = 'active'");
    const row = address.get(user.companyId);
    if (!row) throw badRequest("Empresa indisponível.");
    return json(response, 200, await offerLocations(JSON.parse(row.address_json), {
      scope: "company", identity: user.id, binding: freightBinding(request, `company:${user.companyId}`), selection,
      authorize: () => {
        const current = requireCompanyResponsible(request);
        if (current.id !== user.id || current.companyId !== user.companyId) throw badRequest("Sessão alterada.");
        if (address.get(user.companyId)?.address_json !== row.address_json) throw badRequest("Endereço alterado. Consulte novamente.");
      } }));
  }
  if (request.method === "POST" && pathname === "/api/company/freight-location") {
    const user = requireCompanyResponsible(request);
    const { token } = await readJson(request);
    const location = confirmCompanyLocation(user.companyId, user.id, token,
      freightBinding(request, `company:${user.companyId}`), () => {
        const current = requireCompanyResponsible(request);
        if (current.id !== user.id || current.companyId !== user.companyId) throw badRequest("Sessão alterada.");
      });
    return json(response, 200, location);
  }
  if (request.method === "POST" && pathname === "/api/auth/register/client") {
    const body = await readJson(request);
    requireFields(body, ["fullName", "email", "birthDate", "password"]);
    assertBirthDate(body.birthDate);
    assertPassword(body.password);
    if (!isEmail(body.email)) throw Object.assign(new Error("Informe um e-mail válido."), { statusCode: 400 });
    const result = db.prepare(`INSERT INTO users (role, full_name, email, birth_date, password_hash)
                               VALUES ('client', ?, ?, ?, ?)`)
      .run(String(body.fullName).trim(), normalizeEmail(body.email), body.birthDate, hashPassword(body.password));
    return json(response, 201, { id: Number(result.lastInsertRowid), message: "Conta de cliente criada." });
  }
  if (request.method === "POST" && pathname === "/api/auth/register/company") {
    const body = await readJson(request);
    requireFields(body, ["companyName", "cnpj", "companyEmail", "responsibleName", "cpf", "accessEmail", "password"]);
    requireFields(body.address || {}, ["postalCode", "state", "city", "neighborhood", "street", "number"]);
    assertPassword(body.password);
    if (!isValidCnpj(body.cnpj)) throw Object.assign(new Error("CNPJ inválido."), { statusCode: 400 });
    if (!isValidCpf(body.cpf)) throw Object.assign(new Error("CPF inválido."), { statusCode: 400 });
    if (!isEmail(body.companyEmail) || !isEmail(body.accessEmail)) throw Object.assign(new Error("Informe e-mails válidos."), { statusCode: 400 });
    const ids = transaction(() => {
      const companyResult = db.prepare(`INSERT INTO companies (name, cnpj, email, phone, address_json)
                                        VALUES (?, ?, ?, ?, ?)`)
        .run(String(body.companyName).trim(), onlyDigits(body.cnpj), normalizeEmail(body.companyEmail), onlyDigits(body.phone), JSON.stringify(body.address || {}));
      const companyId = Number(companyResult.lastInsertRowid);
      db.prepare("INSERT INTO freight_configs (company_id) VALUES (?)").run(companyId);
      const userResult = db.prepare(`INSERT INTO users (company_id, role, company_profile, full_name, email, cpf, phone, password_hash)
                                     VALUES (?, 'company', 'RESPONSAVEL', ?, ?, ?, ?, ?)`)
        .run(companyId, String(body.responsibleName).trim(), normalizeEmail(body.accessEmail), onlyDigits(body.cpf), onlyDigits(body.phone), hashPassword(body.password));
      const userId = Number(userResult.lastInsertRowid);
      recordCompanyAuditInTransaction(companyId, userId, "company_user_created", "user", userId);
      return { companyId, userId };
    });
    return json(response, 201, { ...ids, message: "Empresa e usuário responsável cadastrados." });
  }
  if (request.method === "POST" && pathname === "/api/auth/login") {
    const body = await readJson(request);
    requireFields(body, ["email", "password"]);
    const user = db.prepare("SELECT * FROM users WHERE email = ? AND status = 'active'").get(normalizeEmail(body.email));
    if (!user || !verifyPassword(body.password, user.password_hash)) {
      throw Object.assign(new Error("E-mail ou senha incorretos."), { statusCode: 401 });
    }
    const token = newSessionToken();
    const days = body.rememberMe ? 30 : 1;
    transaction(() => {
      db.prepare("DELETE FROM sessions WHERE expires_at <= CURRENT_TIMESTAMP").run();
      db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', ?))")
        .run(hashToken(token), user.id, `+${days} days`);
    });
    const cookie = `ermes_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${days * 86400}${isProduction ? "; Secure" : ""}`;
    return json(response, 200, { user: { id: user.id, companyId: user.company_id, role: user.role,
      companyProfile: user.company_profile, fullName: user.full_name, email: user.email } }, { "Set-Cookie": cookie });
  }
  if (request.method === "POST" && pathname === "/api/auth/logout") {
    const token = parseCookies(request).ermes_session;
    if (token) transaction(() => db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token)));
    return json(response, 200, { message: "Sessão encerrada." }, { "Set-Cookie": "ermes_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0" });
  }
  if (request.method === "GET" && pathname === "/api/client/companies") {
    requireUser(request, ["client"]);
    const rows = db.prepare("SELECT id, name FROM companies WHERE status = 'active' ORDER BY name").all();
    return json(response, 200, { companies: rows });
  }
  const clientCompanyProducts = pathname.match(/^\/api\/client\/companies\/([^/]+)\/products$/);
  if (request.method === "GET" && clientCompanyProducts) {
    requireUser(request, ["client"]);
    const companyId = parseCompanyId(clientCompanyProducts[1]);
    const company = db.prepare("SELECT id, name FROM companies WHERE id = ? AND status = 'active'").get(companyId);
    if (!company) throw Object.assign(new Error("Empresa não encontrada."), { statusCode: 404 });
    const rows = db.prepare(`SELECT id, name, description, price_cents AS priceCents,
                                    unit_weight_kg AS unitWeightKg
                             FROM products
                             WHERE company_id = ? AND is_available = 1
                             ORDER BY name, id`)
      .all(companyId);
    return json(response, 200, { company, products: rows });
  }
  if (request.method === "GET" && pathname === "/api/client/default-address") {
    const user = requireUser(request, ["client"]);
    const defaultAddress = db.prepare(defaultAddressSelect).get(user.id) || null;
    return json(response, 200, { defaultAddress });
  }
  if (request.method === "PUT" && pathname === "/api/client/default-address") {
    const user = requireUser(request, ["client"]);
    const address = normalizeAddress(await readJson(request));
    db.prepare(`INSERT INTO client_default_addresses
                  (client_id, postal_code, state, city, neighborhood, street, number, complement)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(client_id) DO UPDATE SET
                  postal_code = excluded.postal_code,
                  state = excluded.state,
                  city = excluded.city,
                  neighborhood = excluded.neighborhood,
                  street = excluded.street,
                  number = excluded.number,
                  complement = excluded.complement,
                  updated_at = CURRENT_TIMESTAMP`)
      .run(user.id, address.postalCode, address.state, address.city, address.neighborhood,
        address.street, address.number, address.complement);
    const defaultAddress = db.prepare(defaultAddressSelect).get(user.id);
    return json(response, 200, { defaultAddress });
  }
  if (request.method === "POST" && pathname === "/api/client/orders") {
    const user = requireUser(request, ["client"]);
    const order = createDraftOrder(user.id, await readJson(request));
    return json(response, 201, { order });
  }
  if (request.method === "GET" && pathname === "/api/client/orders/drafts") {
    const user = requireUser(request, ["client"]);
    return json(response, 200, { drafts: listDraftOrders(user.id) });
  }
  if (request.method === "GET" && pathname === "/api/client/orders/cancelled") {
    const user = requireUser(request, ["client"]);
    return json(response, 200, { orders: listCancelledDraftOrders(user.id) });
  }
  const cancelledDraftDetail = pathname.match(/^\/api\/client\/orders\/cancelled\/([^/]+)$/);
  if (request.method === "GET" && cancelledDraftDetail) {
    const user = requireUser(request, ["client"]);
    return json(response, 200, { order: getCancelledDraftOrder(user.id, parseOrderId(cancelledDraftDetail[1])) });
  }
  if (request.method === "GET" && pathname === "/api/client/orders/confirmed") {
    const user = requireUser(request, ["client"]);
    return json(response, 200, { orders: listClientConfirmedOrders(user.id) });
  }
  if (request.method === "GET" && pathname === "/api/client/order-chats") {
    const user = requireUser(request, ["client"]);
    return json(response, 200, { orders: listOrderChats(user) });
  }
  const clientOrderChatMatch = pathname.match(/^\/api\/client\/orders\/([^/]+)\/chat$/);
  if (request.method === "GET" && clientOrderChatMatch) {
    const user = requireUser(request, ["client"]);
    const chat = getOrderChat(user, parseOrderId(clientOrderChatMatch[1]));
    return json(response, 200, { chat });
  }
  if (request.method === "POST" && clientOrderChatMatch) {
    const user = requireUser(request, ["client"]);
    const message = sendOrderChatMessage(user, parseOrderId(clientOrderChatMatch[1]),
      await readJson(request));
    return json(response, 201, { message });
  }
  const clientConfirmedOrderMatch = pathname.match(/^\/api\/client\/orders\/confirmed\/([^/]+)$/);
  if (request.method === "GET" && clientConfirmedOrderMatch) {
    const user = requireUser(request, ["client"]);
    const order = getClientConfirmedOrder(user.id, parseOrderId(clientConfirmedOrderMatch[1]));
    return json(response, 200, { order });
  }
  const submitOrderMatch = pathname.match(/^\/api\/client\/orders\/([^/]+)\/submit$/);
  if (request.method === "POST" && submitOrderMatch) {
    const user = requireUser(request, ["client"]);
    return json(response, 200, { order: submitClientOrder(user.id,
      parseOrderId(submitOrderMatch[1]), await readJson(request)) });
  }
  const orderLocations = pathname.match(/^\/api\/client\/orders\/([^/]+)\/freight-locations$/);
  if (request.method === "POST" && orderLocations) {
    const user = requireUser(request, ["client"]);
    const { selection } = await readJson(request);
    const orderId = parseOrderId(orderLocations[1]);
    const row = db.prepare("SELECT destination_snapshot_json FROM orders WHERE id = ? AND client_id = ? AND status = 'draft'")
      .get(orderId, user.id);
    if (!row) throw badRequest("Pedido indisponível para cotação.");
    return json(response, 200, await offerLocations(JSON.parse(row.destination_snapshot_json),
      { scope: "client", identity: user.id, binding: freightBinding(request, `order:${orderId}`), selection, authorize: () => {
        if (requireUser(request, ["client"]).id !== user.id) throw badRequest("Sessão alterada.");
        const current = db.prepare("SELECT destination_snapshot_json AS address FROM orders WHERE id = ? AND client_id = ? AND status = 'draft'")
          .get(orderId, user.id);
        if (!current || current.address !== row.destination_snapshot_json) throw badRequest("Destino alterado. Consulte novamente.");
      } }));
  }
  const orderFreightQuote = pathname.match(/^\/api\/client\/orders\/([^/]+)\/freight-quote$/);
  if (request.method === "POST" && orderFreightQuote) {
    const user = requireUser(request, ["client"]);
    const orderId = parseOrderId(orderFreightQuote[1]);
    const { token } = await readJson(request);
    return json(response, 200, { quote: await quoteDraft(user.id, orderId, token, { binding: freightBinding(request, `order:${orderId}`), authorize: () => {
      if (requireUser(request, ["client"]).id !== user.id) throw badRequest("Sessão alterada.");
    } }) });
  }
  const clientOrderMatch = pathname.match(/^\/api\/client\/orders\/([^/]+)$/);
  if (request.method === "GET" && clientOrderMatch) {
    const user = requireUser(request, ["client"]);
    const order = getDraftOrder(user.id, parseOrderId(clientOrderMatch[1]));
    return json(response, 200, { order });
  }
  const draftAction = pathname.match(/^\/api\/client\/orders\/([^/]+)\/(destination|cancel-draft)$/);
  if (draftAction && request.method === "POST") {
    const user = requireUser(request, ["client"]);
    const body = await readJson(request);
    requireUser(request, ["client"]);
    const order = (draftAction[2] === "destination" ? changeDraftDestination : cancelDraft)(user.id,parseOrderId(draftAction[1]),body);
    return json(response,200,{order});
  }
  const operationalChat=pathname.match(/^\/api\/(client|courier)\/deliveries\/([^/]+)\/chat$/);
  if (operationalChat && ["GET","POST"].includes(request.method)) {
    const actor=requireUser(request,[operationalChat[1]]);
    const body=request.method==="POST"?await readJson(request):undefined;
    const current=requireUser(request,[operationalChat[1]]);
    if(current.id!==actor.id) throw badRequest("Sessão alterada.");
    return json(response,200,{chat:deliveryChat(current,parseDeliveryId(operationalChat[2]),body)});
  }
  if (pathname === "/api/client/location-address" && request.method === "POST") {
    const user=requireUser(request,["client"]);
    const body=await readJson(request);
    limitExternalUse("client-reverse",String(user.id));
    if(!body || Object.keys(body).some(key=>!["latitude","longitude"].includes(key))) throw badRequest("Coordenadas inválidas.");
    const address=await reverseClientAddress(body.latitude,body.longitude);
    if(requireUser(request,["client"]).id!==user.id) throw badRequest("Sessão alterada.");
    return json(response,200,{address});
  }
  const clientOrderItemsMatch = pathname.match(/^\/api\/client\/orders\/([^/]+)\/items$/);
  if (request.method === "PUT" && clientOrderItemsMatch) {
    const user = requireUser(request, ["client"]);
    const orderId = parseOrderId(clientOrderItemsMatch[1]);
    const order = updateDraftOrderItems(user.id, orderId, await readJson(request));
    return json(response, 200, { order });
  }
  const clientOrderPaymentMatch = pathname.match(/^\/api\/client\/orders\/([^/]+)\/pay$/);
  if (request.method === "POST" && clientOrderPaymentMatch) {
    const user = requireUser(request, ["client"]);
    const orderId = parseOrderId(clientOrderPaymentMatch[1]);
    const result = confirmSimulatedPayment(user.id, orderId, await readJson(request));
    return json(response, 200, result);
  }
  if (request.method === "GET" && pathname === "/api/client/deliveries") {
    const user = requireUser(request, ["client"]);
    return json(response, 200, { deliveries: listClientDeliveries(user.id) });
  }
  const clientDeliveryMatch = pathname.match(/^\/api\/client\/deliveries\/([^/]+)$/);
  if (request.method === "GET" && clientDeliveryMatch) {
    const user = requireUser(request, ["client"]);
    return json(response, 200, { delivery: getClientDelivery(user.id, parseDeliveryId(clientDeliveryMatch[1])) });
  }
  const clientTrackingMatch = pathname.match(/^\/api\/client\/deliveries\/([^/]+)\/tracking$/);
  if (request.method === "GET" && clientTrackingMatch) {
    const user = requireUser(request, ["client"]);
    return json(response, 200, { tracking: getTrackingForParticipant(parseDeliveryId(clientTrackingMatch[1]), user) });
  }
  const clientDeliveryCancelMatch = pathname.match(/^\/api\/client\/deliveries\/([^/]+)\/cancel$/);
  if (request.method === "POST" && clientDeliveryCancelMatch) {
    const user = requireUser(request, ["client"]);
    const delivery = cancelClientDelivery(parseDeliveryId(clientDeliveryCancelMatch[1]), user.id, await readJson(request));
    return json(response, 200, { delivery });
  }
  if (request.method === "GET" && pathname === "/api/company/users") {
    const user = requireCompanyResponsible(request);
    const users = db.prepare(`SELECT id, full_name AS fullName, email,
      company_profile AS companyProfile, status, created_at AS createdAt
      FROM users WHERE role = 'company' AND company_id = ? ORDER BY id`).all(user.companyId);
    return json(response, 200, { users });
  }
  if (request.method === "POST" && pathname === "/api/company/users") {
    const user = requireCompanyResponsible(request);
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)
      || Object.keys(body).some((key) => !["fullName", "email", "password", "companyProfile"].includes(key))) {
      throw badRequest("Informe somente nome, e-mail, senha e perfil empresarial.");
    }
    requireFields(body, ["fullName", "email", "password", "companyProfile"]);
    if (typeof body.fullName !== "string" || typeof body.email !== "string"
      || typeof body.password !== "string" || typeof body.companyProfile !== "string") {
      throw badRequest("Nome, e-mail, senha e perfil devem ser textos válidos.");
    }
    assertPassword(body.password);
    if (!isEmail(body.email)) throw badRequest("E-mail inválido.");
    if (!["RESPONSAVEL", "ATENDENTE"].includes(body.companyProfile)) throw badRequest("Perfil empresarial inválido.");
    const id = transaction(() => {
      const result = db.prepare(`INSERT INTO users
        (company_id, role, company_profile, full_name, email, password_hash)
        VALUES (?, 'company', ?, ?, ?, ?)`).run(user.companyId, body.companyProfile,
        String(body.fullName).trim(), normalizeEmail(body.email), hashPassword(body.password));
      const userId = Number(result.lastInsertRowid);
      recordCompanyAuditInTransaction(user.companyId, user.id, "company_user_created", "user", userId);
      return userId;
    });
    return json(response, 201, { id, message: "Usuário da empresa cadastrado." });
  }
  if (request.method === "GET" && pathname === "/api/company/orders/drafts") {
    const user = requireUser(request, ["company"]);
    return json(response, 200, { drafts: listCompanyDraftOrders(user.companyId) });
  }
  if (request.method === "GET" && pathname === "/api/company/order-chats") {
    const user = requireUser(request, ["company"]);
    return json(response, 200, { orders: listOrderChats(user) });
  }
  const companyOrderChatMatch = pathname.match(/^\/api\/company\/orders\/([^/]+)\/chat$/);
  if (request.method === "GET" && companyOrderChatMatch) {
    const user = requireUser(request, ["company"]);
    const chat = getOrderChat(user, parseOrderId(companyOrderChatMatch[1]));
    return json(response, 200, { chat });
  }
  if (request.method === "POST" && companyOrderChatMatch) {
    const user = requireUser(request, ["company"]);
    const message = sendOrderChatMessage(user, parseOrderId(companyOrderChatMatch[1]),
      await readJson(request));
    return json(response, 201, { message });
  }
  const rejectOrderMatch = pathname.match(/^\/api\/company\/orders\/([^/]+)\/reject$/);
  if (request.method === "POST" && rejectOrderMatch) {
    const user = requireUser(request, ["company"]);
    return json(response, 200, { order: rejectCompanyOrder(user.companyId,
      parseOrderId(rejectOrderMatch[1]), user.id, await readJson(request)) });
  }
  const companyOrderConfirmationMatch = pathname.match(/^\/api\/company\/orders\/([^/]+)\/confirm$/);
  if (request.method === "POST" && companyOrderConfirmationMatch) {
    const user = requireUser(request, ["company"]);
    const orderId = parseOrderId(companyOrderConfirmationMatch[1]);
    const order = confirmCompanyDraftOrder(user.companyId, orderId, user.id, await readJson(request));
    return json(response, 200, { order });
  }
  const companyOrderMatch = pathname.match(/^\/api\/company\/orders\/([^/]+)$/);
  if (request.method === "GET" && companyOrderMatch) {
    const user = requireUser(request, ["company"]);
    const order = getCompanyDraftOrder(user.companyId, parseOrderId(companyOrderMatch[1]));
    return json(response, 200, { order });
  }
  if (request.method === "GET" && pathname === "/api/company/deliveries") {
    const user = requireUser(request, ["company"]);
    return json(response, 200, { deliveries: listCompanyDeliveries(user.companyId) });
  }
  if (request.method === "GET" && pathname === "/api/company/delivery-occurrences") {
    const user = requireUser(request, ["company"]);
    return json(response, 200, { occurrences: listCompanyDeliveryOccurrences(user.companyId) });
  }
  const companyOccurrenceClassificationMatch = pathname.match(
    /^\/api\/company\/delivery-occurrences\/([^/]+)\/classify$/,
  );
  if (request.method === "POST" && companyOccurrenceClassificationMatch) {
    const user = requireUser(request, ["company"]);
    const occurrence = classifyDeliveryOccurrence(
      parseDeliveryOccurrenceId(companyOccurrenceClassificationMatch[1]),
      user.id,
      user.companyId,
      await readJson(request),
    );
    return json(response, 200, { occurrence });
  }
  const companyDeliveryMatch = pathname.match(/^\/api\/company\/deliveries\/([^/]+)$/);
  if (request.method === "GET" && companyDeliveryMatch) {
    const user = requireUser(request, ["company"]);
    return json(response, 200, { delivery: getCompanyDelivery(user.companyId, parseDeliveryId(companyDeliveryMatch[1])) });
  }
  const companyTrackingMatch = pathname.match(/^\/api\/company\/deliveries\/([^/]+)\/tracking$/);
  if (request.method === "GET" && companyTrackingMatch) {
    const user = requireUser(request, ["company"]);
    return json(response, 200, { tracking: getTrackingForParticipant(parseDeliveryId(companyTrackingMatch[1]), user) });
  }
  const adjustmentMatch = pathname.match(/^\/api\/(company|client)\/deliveries\/([^/]+)\/adjustment$/);
  if (adjustmentMatch && request.method === "GET") {
    const [, role, deliveryId] = adjustmentMatch;
    const user = requireUser(request, [role]);
    return json(response, 200, getAdjustment(parseDeliveryId(deliveryId),
      role === "company" ? user.companyId : user.id, role));
  }
  if (adjustmentMatch?.[1] === "company" && request.method === "POST") {
    const user = requireUser(request, ["company"]);
    const adjustment = proposeAdjustment(parseDeliveryId(adjustmentMatch[2]),
      user.companyId, user.id, await readJson(request));
    return json(response, 200, { adjustment });
  }
  const adjustmentAction = pathname.match(/^\/api\/client\/deliveries\/([^/]+)\/adjustment\/([^/]+)\/(accept|reject|pay)$/);
  if (adjustmentAction && request.method === "POST") {
    const user = requireUser(request, ["client"]);
    requireEmptyDeliveryBody(await readJson(request));
    const adjustment = decideAdjustment(parseDeliveryId(adjustmentAction[1]),
      parseDeliveryId(adjustmentAction[2]), user.id, adjustmentAction[3]);
    return json(response, 200, { adjustment });
  }
  const companyUnavailableMatch = pathname.match(/^\/api\/company\/deliveries\/([^/]+)\/product-unavailable$/);
  if (request.method === "POST" && companyUnavailableMatch) {
    const user = requireUser(request, ["company"]);
    const delivery = cancelForUnavailableProduct(parseDeliveryId(companyUnavailableMatch[1]),
      user.id, user.companyId, await readJson(request));
    return json(response, 200, { delivery });
  }
  const companyRevalidateMatch = pathname.match(/^\/api\/company\/deliveries\/([^/]+)\/revalidate$/);
  if (request.method === "POST" && companyRevalidateMatch) {
    const user = requireUser(request, ["company"]);
    const delivery = revalidateDelivery(parseDeliveryId(companyRevalidateMatch[1]),
      user.id, user.companyId, await readJson(request));
    return json(response, 200, { delivery });
  }
  const companySystemAddressResolutionMatch = pathname.match(
    /^\/api\/company\/deliveries\/([^/]+)\/system-address-resolution$/,
  );
  if (request.method === "POST" && companySystemAddressResolutionMatch) {
    const user = requireUser(request, ["company"]);
    const delivery = resolveSystemAddress(parseDeliveryId(companySystemAddressResolutionMatch[1]),
      user.id, user.companyId, await readJson(request));
    return json(response, 200, { delivery });
  }
  const companyReturnMatch = pathname.match(/^\/api\/company\/deliveries\/([^/]+)\/confirm-return$/);
  if (request.method === "POST" && companyReturnMatch) {
    const user = requireUser(request, ["company"]);
    const delivery = confirmReturn(parseDeliveryId(companyReturnMatch[1]),
      user.id, user.companyId, await readJson(request));
    return json(response, 200, { delivery });
  }
  if (request.method === "GET" && pathname === "/api/company/products") {
    const user = requireUser(request, ["company"]);
    const rows = db.prepare(`SELECT id, name, description, price_cents AS priceCents,
                                    unit_weight_kg AS unitWeightKg, is_available AS isAvailable, archived_at AS archivedAt, description
                             FROM products WHERE company_id = ? ORDER BY id DESC`)
      .all(user.companyId).map(mapProduct);
    return json(response, 200, { products: rows });
  }
  if (request.method === "GET" && pathname === "/api/company/freight-config") {
    const user = requireCompanyResponsible(request);
    const config = db.prepare(freightConfigSelect).get(user.companyId);
    if (!config) throw Object.assign(new Error("Configuração tarifária não encontrada."), { statusCode: 404 });
    return json(response, 200, { freightConfig: mapFreightConfig(config) });
  }
  if (request.method === "PATCH" && pathname === "/api/company/freight-config") {
    const user = requireCompanyResponsible(request);
    const updates = parseFreightConfigPatch(await readJson(request));
    const setClause = updates.map(({ column }) => `${column} = ?`).join(", ");
    transaction(() => {
      const result = db.prepare(`UPDATE freight_configs SET ${setClause}, updated_at = CURRENT_TIMESTAMP WHERE company_id = ?`)
        .run(...updates.map(({ value }) => value), user.companyId);
      if (!result.changes) throw Object.assign(new Error("Configuração tarifária não encontrada."), { statusCode: 404 });
      recordCompanyAuditInTransaction(user.companyId, user.id, "freight_config_changed",
        "freight_config", user.companyId, { fields: updates.map(({ column }) => column) });
    });
    const config = db.prepare(freightConfigSelect).get(user.companyId);
    return json(response, 200, { freightConfig: mapFreightConfig(config) });
  }
  if (request.method === "POST" && pathname === "/api/company/products") {
    const user = requireCompanyResponsible(request);
    const body = await readJson(request);
    if (!body || Array.isArray(body) || typeof body !== "object") throw badRequest("Informe um produto válido.");
    requireFields(body, ["name", "priceCents", "unitWeightKg"]);
    if (!Number.isSafeInteger(body.priceCents) || body.priceCents < 0
      || typeof body.unitWeightKg !== "number" || !Number.isFinite(body.unitWeightKg)
      || body.unitWeightKg <= 0) throw badRequest("Preço e peso devem ser válidos: centavos inteiros seguros e peso positivo finito.");
    const id = transaction(() => {
      const result = db.prepare(`INSERT INTO products (company_id, name, description, price_cents, unit_weight_kg)
                                 VALUES (?, ?, ?, ?, ?)`)
        .run(user.companyId, String(body.name).trim(), String(body.description || "").trim(), body.priceCents, body.unitWeightKg);
      const productId = Number(result.lastInsertRowid);
      recordCompanyAuditInTransaction(user.companyId, user.id, "product_created", "product", productId);
      return productId;
    });
    return json(response, 201, { id, message: "Produto cadastrado." });
  }
  const productPatch = pathname.match(/^\/api\/company\/products\/(\d+)$/);
  if (request.method === "PATCH" && productPatch) {
    const user = requireCompanyResponsible(request);
    const body = await readJson(request);

    return json(response,200,editProduct(user.companyId,Number(productPatch[1]),body,user.id));
  }

  if (request.method === "GET" && pathname === "/api/company/couriers") {
    const user = requireCompanyResponsible(request);
    const rows = db.prepare(`SELECT u.id, u.full_name AS fullName, u.email, u.cpf, u.phone, u.status,
                                    c.vehicle_type AS vehicleType, c.vehicle_identifier AS vehicleIdentifier,
                                    c.plate, c.cnh, c.is_online AS isOnline
                             FROM users u JOIN couriers c ON c.user_id = u.id
                             WHERE u.company_id = ? ORDER BY u.full_name`).all(user.companyId)
      .map((row) => ({ ...row, isOnline: Boolean(row.isOnline) }));
    return json(response, 200, { couriers: rows });
  }
  const courierVehicle=pathname.match(/^\/api\/company\/couriers\/(\d+)\/vehicle$/);
  if (courierVehicle && request.method === "PATCH") {
    const user=requireCompanyResponsible(request); const body=await readJson(request);
    if(!body || body.vehicleType!=="motorcycle" || Object.keys(body).some(k=>!["vehicleType","vehicleIdentifier","plate","cnh"].includes(k))) throw badRequest("Informe uma motocicleta.");
    for(const key of ["vehicleIdentifier","plate","cnh"]) if(body[key]!==undefined && (typeof body[key]!=="string" || body[key].length>100)) throw badRequest("Dados do veículo inválidos.");
    const result=db.prepare(`UPDATE couriers SET vehicle_type='motorcycle',vehicle_identifier=COALESCE(?,vehicle_identifier),plate=COALESCE(?,plate),cnh=COALESCE(?,cnh)
      WHERE user_id=? AND EXISTS(SELECT 1 FROM users u WHERE u.id=user_id AND u.company_id=?)`).run(body.vehicleIdentifier?.trim()??null,body.plate?.trim().toUpperCase()??null,body.cnh===undefined?null:onlyDigits(body.cnh),Number(courierVehicle[1]),user.companyId);
    if(!result.changes) throw Object.assign(new Error("Motoboy não encontrado."),{statusCode:404});
    return json(response,200,{message:"Veículo atualizado."});
  }
  if (request.method === "POST" && pathname === "/api/company/couriers") {
    const user = requireCompanyResponsible(request);
    const body = await readJson(request);
    requireFields(body, ["fullName", "email", "cpf", "phone", "vehicleType", "password"]);
    if (body.vehicleType !== "motorcycle") throw badRequest("O veículo deve ser uma motocicleta.");
    assertPassword(body.password);
    if (!isValidCpf(body.cpf)) throw Object.assign(new Error("CPF inválido."), { statusCode: 400 });
    if (!isEmail(body.email)) throw Object.assign(new Error("E-mail inválido."), { statusCode: 400 });
    const userId = transaction(() => {
      const result = db.prepare(`INSERT INTO users (company_id, role, full_name, email, cpf, phone, password_hash)
                                 VALUES (?, 'courier', ?, ?, ?, ?, ?)`)
        .run(user.companyId, String(body.fullName).trim(), normalizeEmail(body.email), onlyDigits(body.cpf), onlyDigits(body.phone), hashPassword(body.password));
      const id = Number(result.lastInsertRowid);
      db.prepare(`INSERT INTO couriers (user_id, vehicle_type, vehicle_identifier, plate, cnh)
                  VALUES (?, ?, ?, ?, ?)`)
        .run(id, body.vehicleType, String(body.vehicleIdentifier || "").trim(), String(body.plate || "").trim().toUpperCase(), onlyDigits(body.cnh));
      recordCompanyAuditInTransaction(user.companyId, user.id, "courier_created", "user", id);
      return id;
    });
    return json(response, 201, { id: userId, message: "Motoboy vinculado à empresa." });
  }
  if (request.method === "PATCH" && pathname === "/api/courier/availability") {
    const user = requireUser(request, ["courier"]);
    const body = await readJson(request);
    if (!body || Array.isArray(body) || typeof body !== "object"
      || Object.keys(body).length !== 1 || typeof body.isOnline !== "boolean") {
      throw badRequest("Informe somente isOnline como valor booleano.");
    }
    db.prepare("UPDATE couriers SET is_online = ? WHERE user_id = ?").run(body.isOnline ? 1 : 0, user.id);
    return json(response, 200, { isOnline: body.isOnline });
  }
  if (request.method === "GET" && pathname === "/api/courier/availability") {
    const user = requireUser(request, ["courier"]);
    const row = db.prepare("SELECT is_online AS isOnline FROM couriers WHERE user_id = ?").get(user.id);
    return json(response, 200, { isOnline: Boolean(row?.isOnline) });
  }
  if (request.method === "GET" && pathname === "/api/courier/deliveries/available") {
    const user = requireUser(request, ["courier"]);
    return json(response, 200, { deliveries: listAvailableDeliveries(user.companyId) });
  }
  if (request.method === "GET" && pathname === "/api/courier/deliveries/current") {
    const user = requireUser(request, ["courier"]);
    return json(response, 200, { delivery: getCourierCurrentDelivery(user.id, user.companyId) });
  }
  if (request.method === "GET" && pathname === "/api/courier/deliveries/history") {
    const user = requireUser(request, ["courier"]);
    return json(response, 200, { deliveries: listCourierOperationalHistory(user.id, user.companyId) });
  }
  const courierTrackingStateMatch = pathname.match(/^\/api\/courier\/deliveries\/([^/]+)\/tracking-state$/);
  if (request.method === "GET" && courierTrackingStateMatch) {
    const user = requireUser(request, ["courier"]);
    return json(response, 200, { tracking: getCourierTrackingState(
      parseDeliveryId(courierTrackingStateMatch[1]), user.id, user.companyId,
    ) });
  }
  const courierPositionMatch = pathname.match(/^\/api\/courier\/deliveries\/([^/]+)\/positions$/);
  if (request.method === "POST" && courierPositionMatch) {
    const user = requireUser(request, ["courier"]);
    const result = recordTrackingPosition(parseDeliveryId(courierPositionMatch[1]),
      user.id, user.companyId, await readJson(request), () => sessionUser(request),
      request.headers["x-ermes-tracking-period"]);
    return json(response, result.duplicate ? 200 : 201, result);
  }
  if (request.method === "GET" && pathname === "/api/courier/financial-entries") {
    const user = requireUser(request, ["courier"]);
    return json(response, 200, listCourierFinancialEntries(db, user.id, user.companyId));
  }
  const courierActionMatch = pathname.match(/^\/api\/courier\/deliveries\/([^/]+)\/(accept|arrive-pickup|collect|arrive-destination|confirm|fail|occurrences|report-return|external-obstruction|system-address-return)$/);
  if (request.method === "POST" && courierActionMatch) {
    const user = requireUser(request, ["courier"]);
    const id = parseDeliveryId(courierActionMatch[1]);
    const body = await readJson(request);
    const actions = {
      accept: acceptDelivery,
      "arrive-pickup": arriveAtPickup,
      collect: collectDelivery,
      "arrive-destination": arriveAtDestination,
      fail: reportCourierFailure,
      occurrences: reportDeliveryOccurrence,
      "report-return": reportReturn,
      "external-obstruction": reportExternalObstruction,
      "system-address-return": startSystemAddressReturn,
    };
    if (courierActionMatch[2] === "confirm") {
      const result = confirmDelivery(id, user.id, user.companyId, body);
      return json(response, result.valid ? 200 : 422,
        result.valid ? result : { error: "Código inválido.", ...result });
    }
    const delivery = actions[courierActionMatch[2]](id, user.id, user.companyId, body);
    return json(response, 200, { delivery });
  }
  if (request.method === "POST" && pathname === "/api/freight/quote") {
    const user = requireUser(request, ["company"]);
    const body = await readJson(request);
    requireFields(body, ["weightKg", "distanceKm", "estimatedMinutes"]);
    const configRow = db.prepare(freightConfigSelect).get(user.companyId);
    let quote;
    try {
      quote = calculateFreight({ ...body, config: configRow });
    } catch (error) {
      if (error instanceof RangeError) error.statusCode = 400;
      throw error;
    }
    return json(response, 200, { quote, split: splitNormalFreight(quote.totalCents), note: "A fonte operacional de distância e tempo permanece pendente de definição na Baseline 0.1." });
  }
  return false;
}

async function serveStatic(response, pathname) {
  const decoded = decodeURIComponent(pathname);
  const requested = decoded === "/" ? "/index.html" : decoded;
  const safePath = normalize(requested).replace(/^(\.\.[/\\])+/, "");
  const filePath = resolve(publicDirectory, `.${safePath}`);
  if (!filePath.startsWith(publicDirectory)) return json(response, 403, { error: "Acesso negado." });
  try {
    const info = await stat(filePath);
    const finalPath = info.isDirectory() ? join(filePath, "index.html") : filePath;
    const content = await readFile(finalPath);
    response.writeHead(200, { "Content-Type": mimeTypes[extname(finalPath)] || "application/octet-stream", "Content-Length": content.length });
    response.end(content);
  } catch {
    json(response, 404, { error: "Página não encontrada." });
  }
}

export async function handleRequest(request, response) {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "same-origin");
  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  try {
    if (url.pathname.startsWith("/api/")) {
      response.setHeader("Cache-Control", "no-store");
      const handled = await api(request, response, url);
      if (handled === false) json(response, 404, { error: "Rota de API não encontrada." });
      return;
    }
    await serveStatic(response, url.pathname);
  } catch (error) {
    const sqliteCode = String(error.code || "");
    const sqliteError = sqliteCode === "ERR_SQLITE_ERROR" || sqliteCode.startsWith("SQLITE_");
    const sqliteConflict = sqliteError && /constraint failed/i.test(String(error.message || ""));
    const mysqlConflict = ["ER_DUP_ENTRY", "ER_NO_REFERENCED_ROW_2", "ER_ROW_IS_REFERENCED_2",
      "ER_CHECK_CONSTRAINT_VIOLATED"].includes(error.code);
    const duplicateEmail = (sqliteConflict && error.message === "UNIQUE constraint failed: users.email")
      || (error.code === "ER_DUP_ENTRY" && error.message.endsWith("users.email'"));
    const status = sqliteConflict || mysqlConflict ? 409 : Number(error.statusCode || 500);
    if (status >= 500 && !(error instanceof FreightServiceError)) console.error(error);
    const message = error instanceof FreightServiceError ? error.message : status >= 500 ? "Erro interno."
      : duplicateEmail ? duplicateEmailMessage
        : sqliteConflict || mysqlConflict ? "Já existe um cadastro com esses dados."
          : error.message || "Erro interno.";
    json(response, status, { error: message });
  }
}

const server = createServer(handleRequest);

export function startServer(listenPort = port) {
  return new Promise((resolveStart, rejectStart) => {
    server.once("error", rejectStart);
    server.listen(listenPort, () => {
      server.off("error", rejectStart);
      const address = server.address();
      console.log(`ERMES disponível em http://localhost:${address.port}`);
      resolveStart(server);
    });
  });
}

export { server };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer();
}
