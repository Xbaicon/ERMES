import {
  adjustmentAvailability, adjustmentBlocksDelivery, adjustmentDetails,
  cancelOpenAdjustmentInTransaction, closeUnavailableDelivery,
  productUnavailability, requireAdjustmentUnblocked,
} from "./order-adjustments.js";
import { db, transaction } from "./database.js";
import { requireCancellationEvidence } from "./cancellation-evidence.js";
import { normalizeAddress } from "./address.js";
import { clientAddressEvidence, validAddressEvidence } from "./client-address-evidence.js";
import {
  canonicalSystemAddress, systemAddressEvidence,
} from "./system-address-evidence.js";
import {
  closeDeliveryAttemptWithoutSuccessInTransaction,
  completeDeliveryAttemptInTransaction,
  createDeliveryAttemptInTransaction,
  DELIVERY_ATTEMPT_END_NATURES,
  findOpenDeliveryAttempt,
  incrementInvalidCodeAttemptsInTransaction,
  listDeliveryAttempts,
  markOpenDeliveryAttemptReturningInTransaction,
} from "./delivery-attempts.js";
import { DELIVERY_EVENT_TYPES, DELIVERY_STATES } from "./deliveries.js";
import {
  officialDeliveryStatus, officialOrderStatus, terminalDeliveryEvent, hasConfirmationFailureEvidence,
} from "./official-statuses.js";
import {
  createDeliveryOccurrenceInTransaction,
  DELIVERY_OCCURRENCE_TYPES,
} from "./delivery-occurrences.js";
import { decryptConfirmationCode, verifyConfirmationCode } from "./security.js";
import {
  clientFinancialSummary, companyFinancialSummary, courierFinancialSummary,
  sumFinancialAmounts,
  recordClientCancellationBeforePickupInTransaction,
  recordClientCancellationAfterPickupInTransaction, recordNormalCompletionInTransaction,
  recordRecipientTerminalFailureInTransaction,
  recordClientAddressFailureInTransaction,
  externalObstructionCycle, recordClientCancellationAfterExternalObstructionInTransaction,
  recordPersistentSystemAddressFailureInTransaction,
} from "./finance.js";

const TERMINAL_STATES = Object.freeze([
  DELIVERY_STATES.COMPLETED, DELIVERY_STATES.CANCELLED, DELIVERY_STATES.RETURNED,
]);
const BEFORE_PICKUP = new Set([
  DELIVERY_STATES.AVAILABLE, DELIVERY_STATES.HEADING_TO_PICKUP, DELIVERY_STATES.AWAITING_PICKUP,
]);

function deliveryError(message, statusCode = 409) {
  return Object.assign(new Error(message), { statusCode });
}

export function parseDeliveryId(value) {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    throw deliveryError("Identificador de entrega inválido.", 400);
  }
  const id = Number(value);
  if (!Number.isSafeInteger(id)) throw deliveryError("Identificador de entrega inválido.", 400);
  return id;
}

function requireObject(body, allowed = []) {
  if (body === null || Array.isArray(body) || typeof body !== "object") {
    throw deliveryError("O corpo deve ser um objeto JSON.", 400);
  }
  const unexpected = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unexpected.length) throw deliveryError(`Campos não permitidos: ${unexpected.join(", ")}.`, 400);
  return body;
}

export function requireEmptyDeliveryBody(body) {
  requireObject(body);
}

function findDelivery(id) {
  const delivery = db.prepare(`SELECT d.id, d.order_id AS orderId, d.courier_id AS courierId, d.status,
                            COALESCE((SELECT attempt.invalid_code_attempts
                              FROM delivery_attempts attempt
                              WHERE attempt.delivery_id = d.id
                              ORDER BY attempt.attempt_number DESC LIMIT 1), 0)
                              AS invalidCodeAttempts,
                            d.accepted_at AS acceptedAt, d.collected_at AS collectedAt,
                            d.completed_at AS completedAt, d.cancelled_at AS cancelledAt,
                            d.return_reason AS returnReason, d.return_reported_at AS returnReportedAt,
                            d.returned_at AS returnedAt, d.created_at AS createdAt,
                            d.confirmation_code_hash AS confirmationCodeHash,
                            d.confirmation_code_ciphertext AS confirmationCodeCiphertext,
                            o.client_id AS clientId, o.company_id AS companyId,
                            o.items_total_cents AS itemsTotalCents,
                            o.freight_total_cents AS freightTotalCents,
                            o.status AS orderStatus, o.version AS orderVersion, o.payment_status AS paymentStatus,
                            o.payment_paid_at AS paymentPaidAt,
                            o.destination_snapshot_json AS destinationSnapshotJson,
                            o.recipient_snapshot_json AS recipientSnapshotJson,
                            c.name AS companyName, c.address_json AS pickupAddressJson,
                            client.full_name AS clientName, client.phone AS clientPhone,
                            courier.full_name AS courierName,
                            profile.vehicle_type AS courierVehicleType,
                            profile.vehicle_identifier AS courierVehicleIdentifier,
                            profile.plate AS courierPlate
                     FROM deliveries d
                     JOIN orders o ON o.id = d.order_id
                     JOIN companies c ON c.id = o.company_id
                     JOIN users client ON client.id = o.client_id
                     LEFT JOIN users courier ON courier.id = d.courier_id
                     LEFT JOIN couriers profile ON profile.user_id = d.courier_id
                     WHERE d.id = ?`).get(id) || null;
  return delivery ? { ...delivery, terminalEvent: terminalDeliveryEvent(db, id) } : null;
}

function parseJson(value) {
  try { return JSON.parse(value || "{}"); } catch { return {}; }
}

function parseRecipientSnapshot(value) {
  let snapshot;
  try {
    snapshot = JSON.parse(value);
  } catch {
    throw deliveryError("O destinatário preservado do pedido é inválido.", 500);
  }
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)
    || !["self", "other"].includes(snapshot.type)
    || typeof snapshot.name !== "string" || !snapshot.name.trim()
    || Object.keys(snapshot).some((field) => !["type", "name"].includes(field))) {
    throw deliveryError("O destinatário preservado do pedido é inválido.", 500);
  }
  return { type: snapshot.type, name: snapshot.name.trim() };
}

function publicDelivery(row, {
  includeAmounts = false, includeClient = false, includeCourier = false,
  includeDestination = false, includePickupAddress = false, includeRecipient = false,
} = {}) {
  const delivery = {
    id: row.id, orderId: row.orderId, status: row.status,
    collectionBlocked: adjustmentBlocksDelivery(row.id),
    officialStatus: officialDeliveryStatus(row.status, row.terminalEvent),
    orderOfficialStatus: officialOrderStatus(row.orderStatus, row.status, row.terminalEvent),
    company: { id: row.companyId, name: row.companyName },
    invalidCodeAttempts: row.invalidCodeAttempts,
    acceptedAt: row.acceptedAt, collectedAt: row.collectedAt, completedAt: row.completedAt,
    cancelledAt: row.cancelledAt, returnReason: row.returnReason,
    returnReportedAt: row.returnReportedAt, returnedAt: row.returnedAt, createdAt: row.createdAt,
  };
  if (includeAmounts) {
    delivery.itemsTotalCents = row.itemsTotalCents;
    delivery.freightTotalCents = row.freightTotalCents;
  }
  if (includeDestination) delivery.destination = parseJson(row.destinationSnapshotJson);
  if (includeRecipient) {
    delivery.recipient = parseRecipientSnapshot(row.recipientSnapshotJson);
  }
  if (includePickupAddress) delivery.pickupAddress = parseJson(row.pickupAddressJson);
  if (includeClient) delivery.client = { fullName: row.clientName, phone: row.clientPhone || null };
  if (includeCourier) delivery.courier = row.courierId ? {
    fullName: row.courierName,
    vehicleType: row.courierVehicleType,
    vehicleIdentifier: row.courierVehicleIdentifier || null,
    plate: row.courierPlate || null,
  } : null;
  return delivery;
}

function history(deliveryId) {
  return db.prepare(`SELECT e.event_type AS eventType, e.details_json AS detailsJson,
                            e.occurred_at AS occurredAt, u.full_name AS actorName, u.role AS actorRole
                     FROM delivery_events e LEFT JOIN users u ON u.id = e.actor_user_id
                     WHERE e.delivery_id = ? ORDER BY e.id`).all(deliveryId)
    .map(({ detailsJson, actorName, actorRole, ...eventData }) => {
      const { courierId, ...details } = parseJson(detailsJson);
      return { ...eventData, actor: actorName ? { fullName: actorName, role: actorRole } : null, details };
    });
}

function commercialComposition(row, adjustment) {
  const adjustedNames = new Map(adjustment?.appliedAt
    ? adjustment.proposed.items.map((item) => [item.productId, item.name]) : []);
  const items = db.prepare(`SELECT oi.product_id AS productId,
      oi.name_snapshot AS nameSnapshot, p.name AS catalogName,
      oi.quantity, oi.unit_price_cents AS unitPriceCents
    FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
    WHERE oi.order_id = ? ORDER BY oi.id`).all(row.orderId).map((item) => {
    const historicalName = adjustedNames.get(item.productId) || item.nameSnapshot;
    return {
      name: historicalName || item.catalogName || null,
      nameSource: historicalName ? "historical" : item.catalogName ? "catalog_reference" : "unavailable",
      quantity: item.quantity, unitPriceCents: item.unitPriceCents,
      subtotalCents: item.quantity * item.unitPriceCents,
    };
  });
  return { items, productsTotalCents: row.itemsTotalCents,
    freightTotalCents: row.freightTotalCents };
}

function withHistory(row, options, courier = false) {
  const attempts = listDeliveryAttempts(db, row.id).map(({
    deliveryId, courierId, courierName, ...attempt
  }) => ({
    ...attempt,
    courier: { fullName: courierName },
  }));
  const events = history(row.id).filter(({ eventType }) => !courier
    || (!eventType.startsWith("order_adjustment_") && eventType !== "product_unavailable"));
  return { ...publicDelivery(row, options), attempts, events };
}

const courierView = (row) => ({
  ...withHistory(row, {
    includeClient: true, includeCourier: true, includeDestination: true,
    includePickupAddress: true, includeRecipient: true,
  }, true),
  pickupVersion: pickupVersion(row),
  financial: courierFinancialSummary(db, row),
});
const clientView = (row) => ({
  ...withHistory(row, {
    includeAmounts: true, includeCourier: true, includeDestination: true, includeRecipient: true,
  }),
  adjustment: adjustmentDetails(row.id),
  commercial: commercialComposition(row, adjustmentDetails(row.id)),
  unavailability: productUnavailability(row.id),
  financial: clientFinancialSummary(db, row),
});
const companyView = (row) => ({
  ...withHistory(row, {
    includeAmounts: true, includeClient: true, includeCourier: true,
    includeDestination: true, includePickupAddress: true, includeRecipient: true,
  }),
  orderVersion: row.orderVersion,
  ...adjustmentAvailability(row),
  adjustment: adjustmentDetails(row.id),
  commercial: commercialComposition(row, adjustmentDetails(row.id)),
  unavailability: productUnavailability(row.id),
  financial: companyFinancialSummary(db, row),
  revalidations: db.prepare(`SELECT r.id, r.delivery_attempt_id AS deliveryAttemptId,
    r.occurrence_id AS occurrenceId, oc.type, oc.description,
    r.received_at AS receivedAt, receiver.full_name AS receiverName,
    r.verified_at AS verifiedAt, verifier.full_name AS verifierName,
    r.verification_result AS verificationResult
    FROM delivery_revalidations r
    JOIN delivery_occurrences oc ON oc.id = r.occurrence_id
    JOIN users receiver ON receiver.id = r.received_by_user_id
    LEFT JOIN users verifier ON verifier.id = r.verified_by_user_id
    WHERE r.delivery_id = ? ORDER BY r.id`).all(row.id),
  systemAddressResolutions: db.prepare(`SELECT r.id,
    r.delivery_attempt_id AS deliveryAttemptId, r.occurrence_id AS occurrenceId,
    r.received_at AS receivedAt, receiver.full_name AS receiverName,
    r.resolution, r.resolved_at AS resolvedAt, resolver.full_name AS resolverName,
    r.verification_result AS verificationResult,
    CASE WHEN r.client_available IS NULL THEN NULL ELSE 1 END AS clientAvailable
    FROM system_address_resolutions r
    JOIN users receiver ON receiver.id = r.received_by_user_id
    LEFT JOIN users resolver ON resolver.id = r.resolved_by_user_id
    WHERE r.delivery_id = ? ORDER BY r.id`).all(row.id),
});

function event(deliveryId, actorUserId, eventType, details = {}) {
  const result = db.prepare(`INSERT INTO delivery_events
                               (delivery_id, actor_user_id, event_type, details_json)
                             VALUES (?, ?, ?, ?)`)
    .run(deliveryId, actorUserId ?? null, eventType, JSON.stringify(details));
  if (Number(result.changes) !== 1) throw deliveryError("Não foi possível registrar o evento da entrega.", 500);
}

function requireDelivery(id) {
  const delivery = findDelivery(id);
  if (!delivery) throw deliveryError("Entrega não encontrada.", 404);
  return delivery;
}

function requireCourierDelivery(id, courierId, companyId) {
  const delivery = requireDelivery(id);
  if (delivery.companyId !== companyId || delivery.courierId !== courierId) {
    throw deliveryError("Entrega não encontrada.", 404);
  }
  return delivery;
}

export function listAvailableDeliveries(companyId) {
  return db.prepare(`SELECT d.id FROM deliveries d JOIN orders o ON o.id = d.order_id
                     WHERE o.company_id = ? AND d.status = 'available' AND d.courier_id IS NULL
                     ORDER BY d.created_at, d.id`).all(companyId)
    .map(({ id }) => publicDelivery(requireDelivery(id), { includePickupAddress: true }));
}

export function getCourierCurrentDelivery(courierId, companyId) {
  const row = db.prepare(`SELECT d.id FROM deliveries d JOIN orders o ON o.id = d.order_id
                          WHERE d.courier_id = ? AND o.company_id = ?
                            AND d.status NOT IN ('completed', 'cancelled', 'returned')
                          ORDER BY d.id LIMIT 1`).get(courierId, companyId);
  return row ? courierView(requireDelivery(row.id)) : null;
}

export function listCourierOperationalHistory(courierId, companyId) {
  const rows = db.prepare(`SELECT d.id, d.order_id AS orderId, d.status, c.name AS companyName
    FROM deliveries d JOIN orders o ON o.id = d.order_id
    JOIN companies c ON c.id = o.company_id
    WHERE o.company_id = ?
      AND (d.courier_id IS NULL OR d.courier_id <> ?
        OR d.status IN ('completed', 'cancelled', 'returned'))
      AND (EXISTS (SELECT 1 FROM delivery_attempts a
        WHERE a.delivery_id = d.id AND a.courier_id = ?)
        OR EXISTS (SELECT 1 FROM delivery_events e
          WHERE e.delivery_id = d.id AND e.actor_user_id = ?
            AND e.event_type = 'delivery_accepted'))
    ORDER BY d.id DESC`).all(companyId, courierId, courierId, courierId);
  const events = db.prepare(`SELECT event_type AS eventType, occurred_at AS occurredAt
    FROM delivery_events WHERE delivery_id = ? AND actor_user_id = ?
    ORDER BY id`);
  const attempts = db.prepare(`SELECT attempt_number AS attemptNumber, status,
    started_at AS startedAt, ended_at AS endedAt, end_reason AS endReason,
    end_nature AS endNature FROM delivery_attempts
    WHERE delivery_id = ? AND courier_id = ? ORDER BY attempt_number`);
  const earnings = db.prepare(`SELECT amount_cents AS amountCents, reason,
    occurred_at AS occurredAt FROM financial_entries
    WHERE delivery_id = ? AND entry_type = 'distribution'
      AND party_type = 'courier' AND party_user_id = ? ORDER BY id`);
  return rows.map((row) => {
    const financialEntries = earnings.all(row.id, courierId);
    const ownEvents = events.all(row.id, courierId);
    const ownAttempts = attempts.all(row.id, courierId);
    const lastAttempt = ownAttempts.at(-1);
    const participationResult = lastAttempt?.status === "completed" ? "completed"
      : lastAttempt?.status === "closed_unsuccessfully" ? "unsuccessful"
        : ownEvents.some(({ eventType }) => eventType === "courier_failed_before_pickup")
          ? "failed_before_pickup" : row.status === "cancelled" ? "cancelled_before_pickup"
            : "participated";
    return { deliveryId: row.id, orderId: row.orderId, companyName: row.companyName,
      participationResult, events: ownEvents, attempts: ownAttempts,
      financial: { entries: financialEntries,
        totalReceivedCents: sumFinancialAmounts(financialEntries.map((entry) => entry.amountCents)),
        status: financialEntries.length ? "registered" : "none" } };
  });
}

export function listClientDeliveries(clientId) {
  return db.prepare(`SELECT d.id FROM deliveries d JOIN orders o ON o.id = d.order_id
                     WHERE o.client_id = ? ORDER BY d.created_at DESC, d.id DESC`).all(clientId)
    .map(({ id }) => publicDelivery(requireDelivery(id), { includeAmounts: true, includeCourier: true }));
}

export function getClientDelivery(clientId, id) {
  const row = requireDelivery(id);
  if (row.clientId !== clientId) throw deliveryError("Entrega não encontrada.", 404);
  const delivery = clientView(row);
  if ([DELIVERY_STATES.AVAILABLE, DELIVERY_STATES.HEADING_TO_PICKUP,
    DELIVERY_STATES.AWAITING_PICKUP, DELIVERY_STATES.IN_TRANSIT,
    DELIVERY_STATES.AWAITING_CONFIRMATION].includes(row.status)) {
    if (!row.confirmationCodeCiphertext) throw deliveryError("O código da entrega não está disponível.", 500);
    delivery.confirmationCode = decryptConfirmationCode(row.confirmationCodeCiphertext);
  }
  return delivery;
}

export function listCompanyDeliveries(companyId) {
  return db.prepare(`SELECT d.id FROM deliveries d JOIN orders o ON o.id = d.order_id
                     WHERE o.company_id = ? ORDER BY d.created_at DESC, d.id DESC`).all(companyId)
    .map(({ id }) => publicDelivery(requireDelivery(id), { includeAmounts: true, includeCourier: true }));
}

export function getCompanyDelivery(companyId, id) {
  const row = requireDelivery(id);
  if (row.companyId !== companyId) throw deliveryError("Entrega não encontrada.", 404);
  return companyView(row);
}

export function acceptDelivery(id, courierId, companyId, body) {
  requireEmptyDeliveryBody(body);
  return transaction(() => {
    const courier = db.prepare(`SELECT c.is_online AS isOnline
                                FROM couriers c JOIN users u ON u.id = c.user_id
                                WHERE c.user_id = ? AND u.company_id = ? AND u.status = 'active'`)
      .get(courierId, companyId);
    if (!courier) throw deliveryError("Motoboy não encontrado.", 404);
    if (!courier.isOnline) throw deliveryError("O motoboy precisa estar online para aceitar uma entrega.");
    const active = db.prepare(`SELECT id FROM deliveries WHERE courier_id = ?
                               AND status NOT IN ('completed', 'cancelled', 'returned') LIMIT 1`).get(courierId);
    if (active) throw deliveryError("O motoboy já possui uma entrega ativa.");
    const delivery = requireDelivery(id);
    if (delivery.companyId !== companyId) throw deliveryError("Entrega não encontrada.", 404);
    requireAdjustmentUnblocked(id);
    const update = db.prepare(`UPDATE deliveries SET courier_id = ?, status = ?, accepted_at = CURRENT_TIMESTAMP
                               WHERE id = ? AND status = ? AND courier_id IS NULL`)
      .run(courierId, DELIVERY_STATES.HEADING_TO_PICKUP, id, DELIVERY_STATES.AVAILABLE);
    if (Number(update.changes) !== 1) throw deliveryError("Esta entrega não está mais disponível.");
    event(id, courierId, DELIVERY_EVENT_TYPES.ACCEPTED);
    return courierView(requireDelivery(id));
  });
}

function courierTransition(id, courierId, companyId, body, from, to, eventType, timestampColumn, validate = null) {
  requireEmptyDeliveryBody(body);
  return transaction(() => {
    const delivery = requireCourierDelivery(id, courierId, companyId);
    requireAdjustmentUnblocked(id);
    if (delivery.status !== from) throw deliveryError(`A entrega não pode avançar a partir de ${delivery.status}.`);
    if (validate) validate(delivery);
    const timestamp = timestampColumn ? `, ${timestampColumn} = CURRENT_TIMESTAMP` : "";
    const update = db.prepare(`UPDATE deliveries SET status = ?${timestamp} WHERE id = ? AND status = ? AND courier_id = ?`)
      .run(to, id, from, courierId);
    if (Number(update.changes) !== 1) throw deliveryError("A entrega foi alterada. Recarregue o estado atual.");
    event(id, courierId, eventType);
    return courierView(requireDelivery(id));
  });
}

export const arriveAtPickup = (id, courierId, companyId, body) => courierTransition(
  id, courierId, companyId, body, DELIVERY_STATES.HEADING_TO_PICKUP,
  DELIVERY_STATES.AWAITING_PICKUP, DELIVERY_EVENT_TYPES.ARRIVED_AT_PICKUP,
);
function pickupVersion(delivery) {
  const adjusted = db.prepare("SELECT 1 FROM order_adjustments WHERE delivery_id = ? AND state = 'applied'")
    .get(delivery.id);
  return adjusted ? delivery.orderVersion : null;
}

export function collectDelivery(id, courierId, companyId, body) {
  requireObject(body, ["pickupVersion"]);
  if (body.pickupVersion !== undefined && (!Number.isSafeInteger(body.pickupVersion) || body.pickupVersion < 1)) {
    throw deliveryError("Versão da coleta inválida.", 400);
  }
  return transaction(() => {
    const delivery = requireCourierDelivery(id, courierId, companyId);
    requireAdjustmentUnblocked(id);
    if (pickupVersion(delivery) !== (body.pickupVersion ?? null)) {
      throw deliveryError("A composição da coleta mudou. Recarregue a entrega.");
    }
    if (delivery.status !== DELIVERY_STATES.AWAITING_PICKUP) {
      throw deliveryError(`A entrega não pode avançar a partir de ${delivery.status}.`);
    }
    if (findOpenDeliveryAttempt(db, id)) {
      throw deliveryError("A entrega já possui uma tentativa ativa.");
    }
    createDeliveryAttemptInTransaction(db, id, courierId);
    const update = db.prepare(`UPDATE deliveries
      SET status = ?, collected_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = ? AND courier_id = ?`)
      .run(DELIVERY_STATES.IN_TRANSIT, id, DELIVERY_STATES.AWAITING_PICKUP, courierId);
    if (Number(update.changes) !== 1) {
      throw deliveryError("A entrega foi alterada. Recarregue o estado atual.");
    }
    event(id, courierId, DELIVERY_EVENT_TYPES.COLLECTED);
    return courierView(requireDelivery(id));
  });
}
export const arriveAtDestination = (id, courierId, companyId, body) => courierTransition(
  id, courierId, companyId, body, DELIVERY_STATES.IN_TRANSIT,
  DELIVERY_STATES.AWAITING_CONFIRMATION, DELIVERY_EVENT_TYPES.ARRIVED_AT_DESTINATION,
);

export function confirmDelivery(id, courierId, companyId, body) {
  requireObject(body, ["code"]);
  if (typeof body.code !== "string" || !/^\d{6}$/.test(body.code)) {
    throw deliveryError("Informe o código de confirmação com seis dígitos.", 400);
  }
  return transaction(() => {
    const delivery = requireCourierDelivery(id, courierId, companyId);
    requireAdjustmentUnblocked(id);
    if (delivery.status !== DELIVERY_STATES.AWAITING_CONFIRMATION) {
      throw deliveryError("A entrega não está aguardando confirmação.");
    }
    const activeAttempt = findOpenDeliveryAttempt(db, id);
    if (!activeAttempt || activeAttempt.status !== "active") {
      throw deliveryError(
        "A Entrega não possui TentativaEntrega ativa; é necessária reconciliação dos dados legados.",
      );
    }
    if (db.prepare(`SELECT 1 FROM delivery_occurrences WHERE delivery_attempt_id = ?
      AND type = 'address_problem' LIMIT 1`).get(activeAttempt.id)
      && !systemAddressEvidence(db, id, "classified")) {
      throw deliveryError("O problema de endereço exige classificação SISTEMA coerente antes da confirmação.");
    }
    if (activeAttempt.invalidCodeAttempts >= 3) {
      throw deliveryError("O limite de três validações inválidas foi atingido.");
    }
    if (!delivery.confirmationCodeHash) throw deliveryError("A entrega não possui código de confirmação válido.");
    if (verifyConfirmationCode(body.code, delivery.confirmationCodeHash)) {
      completeDeliveryAttemptInTransaction(db, id);
      db.prepare(`UPDATE deliveries SET status = ?, completed_at = CURRENT_TIMESTAMP
                  WHERE id = ? AND status = ?`).run(DELIVERY_STATES.COMPLETED, id, delivery.status);
      event(id, courierId, DELIVERY_EVENT_TYPES.COMPLETED);
      recordNormalCompletionInTransaction(db, delivery);
      return { valid: true, delivery: courierView(requireDelivery(id)) };
    }
    const attempt = incrementInvalidCodeAttemptsInTransaction(db, id);
    if (attempt < 3) {
      event(id, courierId, DELIVERY_EVENT_TYPES.CONFIRMATION_CODE_INVALID,
        { attempt, remainingAttempts: 3 - attempt });
    } else {
      markOpenDeliveryAttemptReturningInTransaction(db, id);
      db.prepare(`UPDATE deliveries SET status = ?, return_reason = ?
                  WHERE id = ?`).run(DELIVERY_STATES.RETURNING, "confirmation_failed", id);
      const occurrenceId = createDeliveryOccurrenceInTransaction(db, {
        deliveryId: id,
        deliveryAttemptId: activeAttempt.id,
        type: DELIVERY_OCCURRENCE_TYPES.CONFIRMATION_FAILED,
        reportedByUserId: courierId,
        evidence: { invalidCodeAttempts: 3 },
      });
      event(id, courierId, DELIVERY_EVENT_TYPES.CONFIRMATION_FAILED,
        { attempt: 3, remainingAttempts: 0, occurrenceId });
    }
    return { valid: false, delivery: courierView(requireDelivery(id)) };
  });
}

export function reportCourierFailure(id, courierId, companyId, body) {
  requireObject(body, ["reason"]);
  if (typeof body.reason !== "string" || !body.reason.trim() || body.reason.trim().length > 500) {
    throw deliveryError("Informe um motivo com até 500 caracteres.", 400);
  }
  return transaction(() => {
    const delivery = requireCourierDelivery(id, courierId, companyId);
    requireAdjustmentUnblocked(id);
    const details = { reason: body.reason.trim() };
    if ([DELIVERY_STATES.HEADING_TO_PICKUP, DELIVERY_STATES.AWAITING_PICKUP].includes(delivery.status)) {
      const occurrenceId = createDeliveryOccurrenceInTransaction(db, {
        deliveryId: id,
        type: DELIVERY_OCCURRENCE_TYPES.COURIER_FAILURE_BEFORE_PICKUP,
        description: details.reason,
        reportedByUserId: courierId,
        evidence: { deliveryState: delivery.status },
      });
      db.prepare(`UPDATE deliveries SET status = ?, courier_id = NULL, accepted_at = NULL
                  WHERE id = ?`).run(DELIVERY_STATES.AVAILABLE, id);
      event(id, courierId, DELIVERY_EVENT_TYPES.COURIER_FAILED_BEFORE_PICKUP,
        { ...details, occurrenceId });
    } else if ([DELIVERY_STATES.IN_TRANSIT, DELIVERY_STATES.AWAITING_CONFIRMATION].includes(delivery.status)) {
      if (db.prepare(`SELECT 1 FROM delivery_occurrences oc
        JOIN delivery_attempts a ON a.id = oc.delivery_attempt_id
        WHERE a.delivery_id = ? AND a.status = 'active' AND oc.type = 'address_problem' LIMIT 1`).get(id)) {
        throw deliveryError("O problema de endereço exige decisão empresarial antes de outra ocorrência.");
      }
      const activeAttempt = findOpenDeliveryAttempt(db, id);
      if (!activeAttempt) throw deliveryError("A Entrega não possui TentativaEntrega ativa.");
      const occurrenceId = createDeliveryOccurrenceInTransaction(db, {
        deliveryId: id,
        deliveryAttemptId: activeAttempt.id,
        type: DELIVERY_OCCURRENCE_TYPES.COURIER_FAILURE_AFTER_PICKUP,
        description: details.reason,
        reportedByUserId: courierId,
        evidence: { deliveryState: delivery.status },
      });
      markOpenDeliveryAttemptReturningInTransaction(db, id);
      db.prepare("UPDATE deliveries SET status = ?, return_reason = ? WHERE id = ?")
        .run(DELIVERY_STATES.RETURNING, "courier_failure_after_pickup", id);
      event(id, courierId, DELIVERY_EVENT_TYPES.COURIER_FAILED_AFTER_PICKUP,
        { ...details, occurrenceId });
    } else {
      throw deliveryError("Não é possível registrar falha do motoboy no estado atual.");
    }
    return courierView(requireDelivery(id));
  });
}

const occurrenceEvents = Object.freeze({
  recipient_absent: DELIVERY_EVENT_TYPES.RECIPIENT_ABSENT,
  recipient_refused: DELIVERY_EVENT_TYPES.RECIPIENT_REFUSED,
  address_problem: DELIVERY_EVENT_TYPES.ADDRESS_PROBLEM,
});

const occurrenceTypes = Object.freeze({
  recipient_absent: DELIVERY_OCCURRENCE_TYPES.RECIPIENT_ABSENT,
  recipient_refused: DELIVERY_OCCURRENCE_TYPES.RECIPIENT_REFUSED,
  address_problem: DELIVERY_OCCURRENCE_TYPES.ADDRESS_PROBLEM,
});

export function reportDeliveryOccurrence(id, courierId, companyId, body) {
  if (body === null || Array.isArray(body) || typeof body !== "object") {
    throw deliveryError("O corpo deve ser um objeto JSON.", 400);
  }
  const addressProblem = body.type === "address_problem";
  requireObject(body, addressProblem ? ["type", "description", "presentedAddress"] : ["type"]);
  if (!Object.hasOwn(occurrenceEvents, body.type)) {
    throw deliveryError("Tipo de ocorrência inválido.", 400);
  }
  const description = addressProblem && body.description !== undefined
    ? (typeof body.description === "string" ? body.description.trim() : "") : null;
  if (addressProblem && body.description !== undefined && (!description || description.length > 500)) {
    throw deliveryError("A descrição deve ser texto não vazio de até 500 caracteres.", 400);
  }
  return transaction(() => {
    const delivery = requireCourierDelivery(id, courierId, companyId);
    const presentedAddress = addressProblem ? normalizeAddress(body.presentedAddress) : null;
    if (delivery.status !== DELIVERY_STATES.AWAITING_CONFIRMATION) {
      throw deliveryError("A ocorrência só pode ser registrada no destino.");
    }
    const activeAttempt = findOpenDeliveryAttempt(db, id);
    if (!activeAttempt || activeAttempt.status !== "active" || activeAttempt.courierId !== courierId
      || delivery.orderStatus !== "confirmed") throw deliveryError("A Entrega não possui tentativa ativa coerente.");
    if (db.prepare(`SELECT 1 FROM delivery_occurrences WHERE delivery_attempt_id = ? LIMIT 1`)
      .get(activeAttempt.id)) throw deliveryError("A tentativa já possui ocorrência terminal.");
    if (addressProblem && db.prepare(`SELECT 1 FROM delivery_events conflict
      WHERE conflict.delivery_id = ? AND conflict.id > (
        SELECT MAX(collected.id) FROM delivery_events collected
        WHERE collected.delivery_id = ? AND collected.event_type = 'order_collected')
        AND conflict.event_type IN ('recipient_absent', 'recipient_refused',
          'confirmation_failed', 'delivery_completed', 'client_cancelled_after_pickup',
          'temporary_external_obstruction', 'courier_failed_after_pickup') LIMIT 1`)
      .get(id, id)) throw deliveryError("A tentativa possui histórico terminal contraditório.");
    let originalAddress;
    if (addressProblem) {
      try {
        originalAddress = normalizeAddress(JSON.parse(delivery.destinationSnapshotJson));
        if (!validAddressEvidence(delivery.destinationSnapshotJson, JSON.stringify({
          deliveryState: delivery.status, originalAddress, presentedAddress,
        }))) throw new Error("Snapshot não canônico.");
      } catch {
        throw deliveryError("O snapshot de destino do Pedido exige reconciliação.");
      }
    }
    const occurrenceId = createDeliveryOccurrenceInTransaction(db, {
      deliveryId: id,
      deliveryAttemptId: activeAttempt.id,
      type: occurrenceTypes[body.type],
      description,
      reportedByUserId: courierId,
      evidence: addressProblem ? { deliveryState: delivery.status, originalAddress, presentedAddress }
        : { deliveryState: delivery.status },
    });
    if (!addressProblem) {
      markOpenDeliveryAttemptReturningInTransaction(db, id);
      db.prepare("UPDATE deliveries SET status = ?, return_reason = ? WHERE id = ?")
        .run(DELIVERY_STATES.RETURNING, body.type, id);
    }
    event(id, courierId, occurrenceEvents[body.type], { occurrenceId });
    if (addressProblem && !clientAddressEvidence(db, id, "unclassified")) {
      throw deliveryError("A ocorrência exige reconciliação do ciclo de coleta e chegada.");
    }
    return courierView(requireDelivery(id));
  });
}

export function startSystemAddressReturn(id, courierId, companyId, body) {
  requireEmptyDeliveryBody(body);
  return transaction(() => {
    const delivery = requireCourierDelivery(id, courierId, companyId);
    if (delivery.status !== DELIVERY_STATES.AWAITING_CONFIRMATION) {
      throw deliveryError("A entrega não está aguardando decisão no destino.");
    }
    const evidence = systemAddressEvidence(db, id, "classified");
    if (!evidence || evidence.courierId !== courierId) {
      throw deliveryError("O retorno exige endereço classificado como SISTEMA e ciclo coerente.");
    }
    markOpenDeliveryAttemptReturningInTransaction(db, id);
    const update = db.prepare(`UPDATE deliveries SET status = ?, return_reason = ?,
      return_reported_at = NULL, returned_at = NULL WHERE id = ? AND status = ? AND courier_id = ?`)
      .run(DELIVERY_STATES.RETURNING, DELIVERY_OCCURRENCE_TYPES.ADDRESS_PROBLEM,
        id, DELIVERY_STATES.AWAITING_CONFIRMATION, courierId);
    if (Number(update.changes) !== 1) throw deliveryError("A entrega foi alterada.");
    event(id, courierId, DELIVERY_EVENT_TYPES.SYSTEM_ADDRESS_RETURN_STARTED,
      { occurrenceId: evidence.occurrenceId });
    if (!systemAddressEvidence(db, id, "returning")) {
      throw deliveryError("Não foi possível reconciliar o início do retorno por erro do sistema.");
    }
    return courierView(requireDelivery(id));
  });
}

export function reportReturn(id, courierId, companyId, body) {
  return courierTransition(id, courierId, companyId, body, DELIVERY_STATES.RETURNING,
    DELIVERY_STATES.AWAITING_RETURN_CONFIRMATION, DELIVERY_EVENT_TYPES.RETURN_REPORTED,
    "return_reported_at", (delivery) => {
      if (delivery.returnReason === 'client_cancelled_after_pickup') {
        requireCancellationEvidence(db, id, 'returning');
      }
      if (delivery.returnReason === DELIVERY_OCCURRENCE_TYPES.ADDRESS_PROBLEM) {
        const clientEvidence = clientAddressEvidence(db, id, "returning");
        const systemEvidence = systemAddressEvidence(db, id, "returning");
        const evidence = clientEvidence || systemEvidence;
        if (!evidence || evidence.courierId !== courierId || Boolean(clientEvidence) === Boolean(systemEvidence)) {
          throw deliveryError("O retorno de endereço exige responsabilidade e tentativa coerentes.");
        }
      }
    });
}

export function reportExternalObstruction(id, courierId, companyId, body) {
  requireObject(body, ["description"]);
  if (typeof body.description !== "string" || !body.description.trim()
    || body.description.trim().length > 500) {
    throw deliveryError("Descreva o impedimento externo em até 500 caracteres.", 400);
  }
  return transaction(() => {
    const delivery = requireCourierDelivery(id, courierId, companyId);
    if (delivery.status !== DELIVERY_STATES.AWAITING_CONFIRMATION) {
      throw deliveryError("O impedimento externo só pode ser registrado no destino.");
    }
    const attempt = findOpenDeliveryAttempt(db, id);
    if (!attempt || attempt.status !== "active" || attempt.courierId !== courierId) {
      throw deliveryError("A tentativa ativa exige reconciliação dos dados legados.");
    }
    if (db.prepare(`SELECT 1 FROM delivery_occurrences WHERE delivery_attempt_id = ?
      AND type = 'address_problem' LIMIT 1`).get(attempt.id)) {
      throw deliveryError("O problema de endereço exige decisão empresarial antes de outra ocorrência.");
    }
    const occurrenceId = createDeliveryOccurrenceInTransaction(db, {
      deliveryId: id, deliveryAttemptId: attempt.id,
      type: DELIVERY_OCCURRENCE_TYPES.EXTERNAL_OBSTRUCTION,
      description: body.description, reportedByUserId: courierId,
      evidence: { deliveryState: delivery.status },
    });
    markOpenDeliveryAttemptReturningInTransaction(db, id);
    db.prepare("UPDATE deliveries SET status = ?, return_reason = ?, return_reported_at = NULL, returned_at = NULL WHERE id = ?")
      .run(DELIVERY_STATES.RETURNING, DELIVERY_OCCURRENCE_TYPES.EXTERNAL_OBSTRUCTION, id);
    event(id, courierId, DELIVERY_EVENT_TYPES.EXTERNAL_OBSTRUCTION, { occurrenceId });
    return courierView(requireDelivery(id));
  });
}

function requireCompanyParticipant(userId, companyId) {
  if (!db.prepare("SELECT id FROM users WHERE id = ? AND role = 'company' AND company_id = ? AND status = 'active'")
    .get(userId, companyId)) throw deliveryError("Usuário da empresa não autorizado.", 403);
}

export function revalidateDelivery(id, companyUserId, companyId, body) {
  requireObject(body, ["revalidationId", "release", "verificationResult"]);
  if (!Number.isSafeInteger(body.revalidationId) || body.revalidationId <= 0 || body.release !== true
    || typeof body.verificationResult !== "string" || !body.verificationResult.trim()
    || body.verificationResult.trim().length > 2000) {
    throw deliveryError("Informe revalidationId, release: true e o resultado da verificação em até 2000 caracteres.", 400);
  }
  return transaction(() => {
    const delivery = requireDelivery(id);
    if (delivery.companyId !== companyId) throw deliveryError("Entrega não encontrada.", 404);
    requireCompanyParticipant(companyUserId, companyId);
    const cycle = db.prepare(`SELECT r.*,
      (SELECT latest.id FROM delivery_attempts latest WHERE latest.delivery_id = r.delivery_id
        ORDER BY latest.attempt_number DESC LIMIT 1) AS latestAttemptId
      FROM delivery_revalidations r
      JOIN delivery_attempts a ON a.id = r.delivery_attempt_id AND a.delivery_id = r.delivery_id
      JOIN delivery_occurrences oc ON oc.id = r.occurrence_id AND oc.delivery_id = r.delivery_id
        AND oc.delivery_attempt_id = a.id AND oc.type = 'temporary_external_obstruction'
      WHERE r.id = ? AND r.delivery_id = ? AND a.status = 'closed_unsuccessfully'
        AND a.end_nature = 'recoverable' AND a.end_reason = 'temporary_external_obstruction'`)
      .get(body.revalidationId, id);
    if (!cycle) throw deliveryError("Ciclo de revalidação não encontrado.", 404);
    if (delivery.status !== DELIVERY_STATES.AWAITING_REVALIDATION || cycle.verified_at !== null
      || cycle.latestAttemptId !== cycle.delivery_attempt_id
      || !delivery.returnedAt || !delivery.returnReportedAt || delivery.courierId !== null
      || delivery.returnReason !== DELIVERY_OCCURRENCE_TYPES.EXTERNAL_OBSTRUCTION
      || findOpenDeliveryAttempt(db, id) || delivery.orderStatus !== "confirmed") {
      throw deliveryError("A entrega não está apta à revalidação; verifique o retorno e os dados legados.");
    }
    const verification = db.prepare(`UPDATE delivery_revalidations SET verified_by_user_id = ?,
      verified_at = CURRENT_TIMESTAMP, verification_result = ? WHERE id = ? AND verified_at IS NULL`)
      .run(companyUserId, body.verificationResult.trim(), cycle.id);
    if (Number(verification.changes) !== 1) throw deliveryError("A revalidação já foi realizada.");
    const update = db.prepare(`UPDATE deliveries SET status = ?, accepted_at = NULL, collected_at = NULL,
      return_reason = NULL, return_reported_at = NULL, returned_at = NULL
      WHERE id = ? AND status = ? AND courier_id IS NULL`)
      .run(DELIVERY_STATES.AVAILABLE, id, DELIVERY_STATES.AWAITING_REVALIDATION);
    if (Number(update.changes) !== 1) throw deliveryError("A entrega foi alterada.");
    event(id, companyUserId, DELIVERY_EVENT_TYPES.REVALIDATED, {
      revalidationId: cycle.id, occurrenceId: cycle.occurrence_id,
    });
    return companyView(requireDelivery(id));
  });
}

export function resolveSystemAddress(id, companyUserId, companyId, body) {
  requireObject(body, ["resolution", "clientAvailable", "verificationResult"]);
  if (!["corrected", "persistent"].includes(body.resolution)
    || typeof body.verificationResult !== "string" || !body.verificationResult.trim()
    || body.verificationResult.trim().length > 2000
    || (body.resolution === "corrected" && body.clientAvailable !== true)
    || (body.resolution === "persistent" && Object.hasOwn(body, "clientAvailable"))) {
    throw deliveryError("Informe resolução válida, resultado da verificação e disponibilidade literal do cliente quando corrigido.", 400);
  }
  return transaction(() => {
    const delivery = requireDelivery(id);
    if (delivery.companyId !== companyId) throw deliveryError("Entrega não encontrada.", 404);
    requireCompanyParticipant(companyUserId, companyId);
    const evidence = systemAddressEvidence(db, id, "received");
    if (!evidence) {
      throw deliveryError("O erro de endereço não possui retorno físico e ciclo pendente coerentes.");
    }
    const resolution = db.prepare(`UPDATE system_address_resolutions
      SET resolution = ?, resolved_by_user_id = ?, resolved_at = CURRENT_TIMESTAMP,
        verification_result = ?, client_available = ?
      WHERE id = ? AND resolution = 'pending'`).run(
      body.resolution, companyUserId, body.verificationResult.trim(),
      body.resolution === "corrected" ? 1 : null, evidence.resolution.id,
    );
    if (Number(resolution.changes) !== 1) throw deliveryError("A resolução já foi registrada.");

    if (body.resolution === "corrected") {
      const update = db.prepare(`UPDATE deliveries SET status = ?, courier_id = NULL,
        accepted_at = NULL, collected_at = NULL, return_reason = NULL,
        return_reported_at = NULL, returned_at = NULL
        WHERE id = ? AND status = ? AND courier_id IS NULL`)
        .run(DELIVERY_STATES.AVAILABLE, id, DELIVERY_STATES.AWAITING_REVALIDATION);
      if (Number(update.changes) !== 1) throw deliveryError("A entrega foi alterada.");
      event(id, companyUserId, DELIVERY_EVENT_TYPES.SYSTEM_ADDRESS_CORRECTED,
        { resolutionId: evidence.resolution.id, occurrenceId: evidence.occurrenceId,
          clientAvailable: true });
      if (!systemAddressEvidence(db, id, "corrected")) {
        throw deliveryError("A correção do erro de endereço exige reconciliação.");
      }
    } else {
      const update = db.prepare(`UPDATE deliveries SET status = ?, courier_id = NULL
        WHERE id = ? AND status = ? AND courier_id IS NULL`)
        .run(DELIVERY_STATES.RETURNED, id, DELIVERY_STATES.AWAITING_REVALIDATION);
      if (Number(update.changes) !== 1) throw deliveryError("A entrega foi alterada.");
      event(id, companyUserId, DELIVERY_EVENT_TYPES.SYSTEM_ADDRESS_PERSISTENT,
        { resolutionId: evidence.resolution.id, occurrenceId: evidence.occurrenceId });
      const canonicalAddress = canonicalSystemAddress(delivery.destinationSnapshotJson);
      if (!canonicalAddress) throw deliveryError("O endereço canônico exige reconciliação.");
      db.prepare(`INSERT INTO system_address_blocks
        (source_resolution_id, canonical_address_json) VALUES (?, ?)`)
        .run(evidence.resolution.id, canonicalAddress);
      recordPersistentSystemAddressFailureInTransaction(db, delivery, evidence.resolution.id);
    }
    return companyView(requireDelivery(id));
  });
}

export function confirmReturn(id, companyUserId, companyId, body) {
  requireEmptyDeliveryBody(body);
  return transaction(() => {
    const delivery = requireDelivery(id);
    if (delivery.companyId !== companyId) throw deliveryError("Entrega não encontrada.", 404);
    if (delivery.status !== DELIVERY_STATES.AWAITING_RETURN_CONFIRMATION) {
      throw deliveryError("A entrega não está aguardando confirmação de retorno.");
    }
    if (delivery.returnReason === 'client_cancelled_after_pickup') {
      requireCompanyParticipant(companyUserId, companyId);
      requireCancellationEvidence(db, id, 'reported');
    }
    if (delivery.returnReason === DELIVERY_OCCURRENCE_TYPES.CONFIRMATION_FAILED) {
      requireCompanyParticipant(companyUserId, companyId);
      if (!hasConfirmationFailureEvidence(db, id)) {
        throw deliveryError("O retorno exige reconciliação de tentativa, contador, ocorrência e histórico.");
      }
    }
    if (delivery.returnReason === DELIVERY_OCCURRENCE_TYPES.ADDRESS_PROBLEM) {
      requireCompanyParticipant(companyUserId, companyId);
      const clientEvidence = clientAddressEvidence(db, id, "reported");
      const systemEvidence = systemAddressEvidence(db, id, "reported");
      if (!clientEvidence && !systemEvidence) {
        throw deliveryError("O retorno de endereço exige reconciliação de classificação e evidências.");
      }
      if (clientEvidence && systemEvidence) {
        throw deliveryError("O retorno de endereço possui responsabilidade ambígua.");
      }
      if (systemEvidence) {
        closeDeliveryAttemptWithoutSuccessInTransaction(db, id, delivery.returnReason,
          DELIVERY_ATTEMPT_END_NATURES.RECOVERABLE);
        const update = db.prepare(`UPDATE deliveries SET status = ?, courier_id = NULL,
          returned_at = CURRENT_TIMESTAMP WHERE id = ? AND status = ?`)
          .run(DELIVERY_STATES.AWAITING_REVALIDATION, id,
            DELIVERY_STATES.AWAITING_RETURN_CONFIRMATION);
        if (Number(update.changes) !== 1) throw deliveryError("A entrega foi alterada.");
        event(id, companyUserId, DELIVERY_EVENT_TYPES.RETURN_CONFIRMED,
          { reason: "address_problem", responsibility: "SISTEMA" });
        const cycle = db.prepare(`INSERT INTO system_address_resolutions
          (delivery_id, delivery_attempt_id, occurrence_id, received_by_user_id)
          VALUES (?, ?, ?, ?)`).run(id, systemEvidence.attemptId,
          systemEvidence.occurrenceId, companyUserId);
        const resolutionId = Number(cycle.lastInsertRowid);
        event(id, companyUserId, DELIVERY_EVENT_TYPES.SYSTEM_ADDRESS_AWAITING_RESOLUTION,
          { resolutionId, occurrenceId: systemEvidence.occurrenceId });
        if (!systemAddressEvidence(db, id, "received")) {
          throw deliveryError("O recebimento do retorno por erro do sistema exige reconciliação.");
        }
        return companyView(requireDelivery(id));
      }
    }
    if (delivery.returnReason === DELIVERY_OCCURRENCE_TYPES.EXTERNAL_OBSTRUCTION) {
      requireCompanyParticipant(companyUserId, companyId);
      const attempt = findOpenDeliveryAttempt(db, id);
      const occurrences = attempt ? db.prepare(`SELECT id FROM delivery_occurrences
        WHERE delivery_id = ? AND delivery_attempt_id = ? AND type = ?`)
        .all(id, attempt.id, DELIVERY_OCCURRENCE_TYPES.EXTERNAL_OBSTRUCTION) : [];
      if (!attempt || attempt.status !== "returning" || attempt.courierId !== delivery.courierId
        || !delivery.returnReportedAt || occurrences.length !== 1 || delivery.orderStatus !== "confirmed") {
        throw deliveryError("O retorno exige reconciliação de tentativa, ocorrência e recebimento físico.");
      }
      closeDeliveryAttemptWithoutSuccessInTransaction(db, id, delivery.returnReason,
        DELIVERY_ATTEMPT_END_NATURES.RECOVERABLE);
      db.prepare(`UPDATE deliveries SET status = ?, courier_id = NULL, returned_at = CURRENT_TIMESTAMP
        WHERE id = ?`).run(DELIVERY_STATES.AWAITING_REVALIDATION, id);
      const cycle = db.prepare(`INSERT INTO delivery_revalidations
        (delivery_id, delivery_attempt_id, occurrence_id, received_by_user_id) VALUES (?, ?, ?, ?)`)
        .run(id, attempt.id, occurrences[0].id, companyUserId);
      event(id, companyUserId, DELIVERY_EVENT_TYPES.AWAITING_REVALIDATION, {
        revalidationId: Number(cycle.lastInsertRowid), occurrenceId: occurrences[0].id,
      });
    } else if (delivery.returnReason === "courier_failure_after_pickup") {
      closeDeliveryAttemptWithoutSuccessInTransaction(db, id, delivery.returnReason,
        DELIVERY_ATTEMPT_END_NATURES.RECOVERABLE);
      db.prepare(`UPDATE deliveries SET status = ?, courier_id = NULL, accepted_at = NULL,
                    collected_at = NULL, return_reason = NULL, return_reported_at = NULL
                  WHERE id = ?`).run(DELIVERY_STATES.AVAILABLE, id);
      event(id, companyUserId, DELIVERY_EVENT_TYPES.REAVAILABLE, { previousReason: delivery.returnReason });
    } else {
      const recipientTerminal = [DELIVERY_OCCURRENCE_TYPES.RECIPIENT_ABSENT,
        DELIVERY_OCCURRENCE_TYPES.RECIPIENT_REFUSED].includes(delivery.returnReason);
      const attempt = recipientTerminal ? findOpenDeliveryAttempt(db, id) : null;
      if (recipientTerminal && (!attempt || attempt.status !== "returning"
        || attempt.deliveryId !== id || !delivery.returnReportedAt
        || db.prepare(`SELECT COUNT(*) AS total FROM delivery_occurrences
          WHERE delivery_id = ? AND delivery_attempt_id = ? AND type = ?`)
          .get(id, attempt.id, delivery.returnReason).total !== 1)) {
        throw deliveryError("O retorno exige reconciliação da tentativa e ocorrência terminal.");
      }
      closeDeliveryAttemptWithoutSuccessInTransaction(db, id, delivery.returnReason,
        DELIVERY_ATTEMPT_END_NATURES.TERMINAL);
      db.prepare(`UPDATE deliveries SET status = ?, courier_id = NULL, returned_at = CURRENT_TIMESTAMP
                  WHERE id = ?`).run(DELIVERY_STATES.RETURNED, id);
      event(id, companyUserId, DELIVERY_EVENT_TYPES.RETURN_CONFIRMED, { reason: delivery.returnReason });
      if (delivery.returnReason === 'client_cancelled_after_pickup') {
        recordClientCancellationAfterPickupInTransaction(db, delivery);
      }
      if (recipientTerminal) {
        recordRecipientTerminalFailureInTransaction(db, delivery, attempt.id, delivery.returnReason);
      }
      if (delivery.returnReason === DELIVERY_OCCURRENCE_TYPES.ADDRESS_PROBLEM) {
        if (!clientAddressEvidence(db, id, "closed")) {
          throw deliveryError("O fechamento exige evidência terminal de endereço íntegra.");
        }
        recordClientAddressFailureInTransaction(db, delivery);
      }
      if (delivery.returnReason === DELIVERY_OCCURRENCE_TYPES.CONFIRMATION_FAILED
        && !hasConfirmationFailureEvidence(db, id, true)) {
        throw deliveryError("O fechamento exige reconciliação da evidência terminal.");
      }
    }
    return companyView(requireDelivery(id));
  });
}

export function cancelClientDelivery(id, clientId, body) {
  requireEmptyDeliveryBody(body);
  return transaction(() => {
    const delivery = requireDelivery(id);
    if (delivery.clientId !== clientId) throw deliveryError("Entrega não encontrada.", 404);
    if (!BEFORE_PICKUP.has(delivery.status)) requireAdjustmentUnblocked(id);
    if (BEFORE_PICKUP.has(delivery.status)) {
      if (db.prepare("SELECT 1 FROM delivery_revalidations WHERE delivery_id = ? LIMIT 1").get(id)) {
        const cycle = externalObstructionCycle(db, id, delivery.status);
        db.prepare(`UPDATE deliveries SET status = ?, courier_id = NULL,
          cancelled_at = CURRENT_TIMESTAMP WHERE id = ?`).run(DELIVERY_STATES.CANCELLED, id);
        event(id, clientId, DELIVERY_EVENT_TYPES.CLIENT_CANCELLED_AFTER_EXTERNAL_OBSTRUCTION,
          { revalidationId: cycle.revalidationId, occurrenceId: cycle.occurrenceId });
        recordClientCancellationAfterExternalObstructionInTransaction(db, delivery);
        return clientView(requireDelivery(id));
      }
      cancelOpenAdjustmentInTransaction(delivery, clientId);
      db.prepare(`UPDATE deliveries SET status = ?, courier_id = NULL, cancelled_at = CURRENT_TIMESTAMP
                  WHERE id = ?`).run(DELIVERY_STATES.CANCELLED, id);
      event(id, clientId, DELIVERY_EVENT_TYPES.CLIENT_CANCELLED_BEFORE_PICKUP);
      recordClientCancellationBeforePickupInTransaction(db, delivery);
    } else if ([DELIVERY_STATES.IN_TRANSIT, DELIVERY_STATES.AWAITING_CONFIRMATION].includes(delivery.status)) {
      if (db.prepare(`SELECT 1 FROM delivery_occurrences oc JOIN delivery_attempts a
        ON a.id = oc.delivery_attempt_id WHERE a.delivery_id = ?
        AND a.status = 'active' AND oc.type = 'address_problem' LIMIT 1`).get(id)) {
        throw deliveryError("O problema de endereço exige decisão empresarial antes do cancelamento.");
      }
      markOpenDeliveryAttemptReturningInTransaction(db, id);
      db.prepare("UPDATE deliveries SET status = ?, return_reason = ? WHERE id = ?")
        .run(DELIVERY_STATES.RETURNING, "client_cancelled_after_pickup", id);
      event(id, clientId, DELIVERY_EVENT_TYPES.CLIENT_CANCELLED_AFTER_PICKUP);
      requireCancellationEvidence(db, id, 'returning');
    } else if (delivery.status === DELIVERY_STATES.AWAITING_REVALIDATION) {
      if (db.prepare(`SELECT 1 FROM system_address_resolutions
        WHERE delivery_id = ? AND resolution = 'pending'`).get(id)) {
        throw deliveryError("O erro do sistema aguarda resolução empresarial específica.");
      }
      const cycle = externalObstructionCycle(db, id);
      const update = db.prepare(`UPDATE deliveries SET status = ?, courier_id = NULL,
        cancelled_at = CURRENT_TIMESTAMP WHERE id = ? AND status = ? AND courier_id IS NULL`)
        .run(DELIVERY_STATES.CANCELLED, id, DELIVERY_STATES.AWAITING_REVALIDATION);
      if (Number(update.changes) !== 1) throw deliveryError("A entrega foi alterada.");
      event(id, clientId, DELIVERY_EVENT_TYPES.CLIENT_CANCELLED_AFTER_EXTERNAL_OBSTRUCTION, {
        revalidationId: cycle.revalidationId, occurrenceId: cycle.occurrenceId,
      });
      recordClientCancellationAfterExternalObstructionInTransaction(db, delivery);
    } else {
      throw deliveryError("A entrega não pode ser cancelada pelo cliente no estado atual.");
    }
    return clientView(requireDelivery(id));
  });
}

export function cancelForUnavailableProduct(id, companyUserId, companyId, body) {
  requireObject(body, ["version"]);
  if (body.version !== undefined && (!Number.isSafeInteger(body.version) || body.version < 1)) {
    throw deliveryError("Versão comercial inválida.", 400);
  }
  closeUnavailableDelivery(id, companyId, companyUserId, body.version);
  return companyView(requireDelivery(id));
}

export { TERMINAL_STATES };
