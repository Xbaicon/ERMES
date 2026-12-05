DELIMITER $$

CREATE TRIGGER order_chat_message_participant_insert
BEFORE INSERT ON order_chat_messages FOR EACH ROW
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM orders o JOIN users sender ON sender.id = NEW.sender_user_id
      WHERE o.id = NEW.order_id AND (
        (NEW.sender_role = 'client' AND sender.role = 'client'
          AND sender.id = o.client_id)
        OR (NEW.sender_role = 'company' AND sender.role = 'company'
          AND sender.company_id = o.company_id)
      )
    ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'chat sender does not belong to order';
  END IF;
END$$

CREATE TRIGGER order_chat_message_open_order_insert
BEFORE INSERT ON order_chat_messages FOR EACH ROW
BEGIN
  IF EXISTS (
      SELECT 1 FROM orders o LEFT JOIN deliveries d ON d.order_id = o.id
      WHERE o.id = NEW.order_id AND (
        o.status NOT IN ('draft', 'confirmed')
        OR d.status IN ('completed', 'cancelled', 'returned')
      )
    ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'order chat is read-only';
  END IF;
END$$

CREATE TRIGGER order_chat_messages_append_only_update
BEFORE UPDATE ON order_chat_messages FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'chat messages are append-only';
END$$

CREATE TRIGGER order_chat_messages_append_only_delete
BEFORE DELETE ON order_chat_messages FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'chat messages are append-only';
END$$

CREATE TRIGGER order_payment_status_insert
BEFORE INSERT ON orders FOR EACH ROW
BEGIN
  IF NEW.payment_status NOT IN ('pending', 'paid') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid payment status';
  END IF;
END$$

CREATE TRIGGER order_payment_status_update
BEFORE UPDATE ON orders FOR EACH ROW
BEGIN
  IF (NOT (NEW.payment_status <=> OLD.payment_status)) AND (NEW.payment_status NOT IN ('pending', 'paid')) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid payment status';
  END IF;
END$$

CREATE TRIGGER order_payment_ledger_regression_update
BEFORE UPDATE ON orders FOR EACH ROW
BEGIN
  IF (NOT (NEW.payment_status <=> OLD.payment_status)) AND (OLD.payment_status = 'paid' AND NEW.payment_status = 'pending'
      AND EXISTS (
        SELECT 1 FROM financial_entries payment
        WHERE payment.order_id = OLD.id AND payment.entry_type = 'payment'
      )) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'paid order with financial evidence cannot return to pending';
  END IF;
END$$

CREATE TRIGGER financial_entry_valid_kind_insert
BEFORE INSERT ON financial_entries FOR EACH ROW
BEGIN
  IF NOT (
      (NEW.entry_type = 'payment' AND NEW.party_type = 'client'
        AND NEW.reason = 'simulated_payment')
      OR EXISTS (
  SELECT 1 FROM order_adjustments a
  JOIN orders o ON o.id = a.order_id
  WHERE a.state = 'applied' AND a.decided_by = o.client_id
    AND a.order_id = NEW.order_id AND a.delivery_id = NEW.delivery_id
    AND NEW.party_type = 'client' AND NEW.party_user_id = o.client_id
    AND NEW.component IN ('products', 'freight') AND NEW.reason = 'order_adjustment'
    AND NEW.occurred_at = a.applied_at
    AND EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = a.delivery_id
      AND e.actor_user_id = a.decided_by AND e.event_type = 'order_adjustment_accepted'
      AND (JSON_UNQUOTE(JSON_EXTRACT(e.details_json, '$.adjustmentId')) COLLATE utf8mb4_0900_bin) = a.id AND e.occurred_at = a.decided_at)
    AND NEW.idempotency_key = CONCAT('order-adjustment:', a.id, ':', NEW.entry_type, '-', NEW.component)
    AND EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = a.delivery_id
      AND e.actor_user_id = a.decided_by AND e.event_type = 'order_adjustment_applied'
      AND (JSON_UNQUOTE(JSON_EXTRACT(e.details_json, '$.adjustmentId')) COLLATE utf8mb4_0900_bin) = a.id AND e.occurred_at = a.applied_at)
    AND ((NEW.entry_type = 'payment'
          AND ((NEW.component = 'products' AND a.paid_at = a.applied_at)
            OR (NEW.component = 'freight' AND a.freight_payment_at = a.applied_at))
          AND EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = a.delivery_id
            AND e.actor_user_id = a.decided_by AND e.event_type = 'order_adjustment_paid'
            AND (JSON_UNQUOTE(JSON_EXTRACT(e.details_json, '$.adjustmentId')) COLLATE utf8mb4_0900_bin) = a.id AND e.occurred_at = a.applied_at)
          AND NEW.amount_cents = CASE NEW.component WHEN 'products'
            THEN a.proposed_subtotal - a.original_subtotal ELSE a.proposed_freight - a.original_freight END)
      OR (NEW.entry_type = 'refund'
          AND NEW.amount_cents = CASE NEW.component WHEN 'products'
            THEN a.original_subtotal - a.proposed_subtotal ELSE a.original_freight - a.proposed_freight END))
    AND NEW.amount_cents > 0
)
      OR (NEW.entry_type = 'refund' AND NEW.party_type = 'client'
        AND NEW.delivery_id IS NOT NULL
        AND (NEW.reason = 'product_unavailable'
          OR (NEW.reason = 'client_cancelled_after_pickup' AND EXISTS (SELECT d.id, a.id AS attemptId, a.courier_id AS courierId,
    d.returned_at AS returnedAt
    FROM deliveries d JOIN orders o ON o.id = d.order_id
    JOIN delivery_attempts a ON a.delivery_id = d.id
    JOIN delivery_events collected ON collected.delivery_id = d.id
      AND collected.event_type = 'order_collected' AND collected.occurred_at = a.started_at
      AND collected.actor_user_id = a.courier_id
    JOIN delivery_events cancelled ON cancelled.delivery_id = d.id
      AND cancelled.event_type = 'client_cancelled_after_pickup'
      AND cancelled.actor_user_id = o.client_id AND cancelled.id > collected.id
    WHERE d.status = 'returned'
      AND d.return_reason = 'client_cancelled_after_pickup' AND o.status = 'confirmed'
      AND d.completed_at IS NULL AND d.cancelled_at IS NULL
      AND d.collected_at = a.started_at
      AND a.id = (SELECT id FROM delivery_attempts WHERE delivery_id = d.id ORDER BY attempt_number DESC LIMIT 1)
      AND collected.id = (SELECT MAX(id) FROM delivery_events WHERE delivery_id = d.id AND event_type = 'order_collected')
      AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
        AND e.event_type = 'order_collected' AND e.id > COALESCE(
          (SELECT MAX(boundary.id) FROM delivery_events boundary
            WHERE boundary.delivery_id = d.id AND boundary.event_type IN
              ('return_confirmed', 'delivery_awaiting_revalidation')
              AND boundary.id < collected.id), 0)) = 1
      AND a.status = 'closed_unsuccessfully'
      AND a.end_reason = d.return_reason AND a.end_nature = 'terminal' AND a.ended_at = d.returned_at AND d.courier_id IS NULL
      AND is_canonical_timestamp(a.started_at) = 1
      AND a.started_at <= cancelled.occurred_at AND cancelled.occurred_at <= CAST(CURRENT_TIMESTAMP AS CHAR)
      AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
        AND e.event_type = 'client_cancelled_after_pickup' AND e.id > collected.id) = 1
      AND NOT EXISTS (SELECT 1 FROM delivery_occurrences oc WHERE oc.delivery_attempt_id = a.id)
      AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
        AND e.event_type = 'return_reported' AND e.id > collected.id) = 1
      AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
        AND e.event_type = 'return_confirmed' AND e.id > collected.id) = 1
      AND EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = d.id
        AND e.event_type = 'return_reported' AND e.id > cancelled.id AND e.actor_user_id = a.courier_id
        AND e.occurred_at = d.return_reported_at AND e.occurred_at >= cancelled.occurred_at
        AND is_canonical_timestamp(e.occurred_at) = 1 AND e.occurred_at <= CAST(CURRENT_TIMESTAMP AS CHAR))
      AND EXISTS (SELECT 1 FROM delivery_events e JOIN users u ON u.id = e.actor_user_id
        WHERE e.delivery_id = d.id AND e.event_type = 'return_confirmed'
        AND e.id > (SELECT MAX(id) FROM delivery_events WHERE delivery_id = d.id AND event_type = 'return_reported')
        AND u.role = 'company' AND u.company_id = o.company_id
        AND e.occurred_at = d.returned_at AND d.returned_at >= d.return_reported_at
        AND is_canonical_timestamp(d.returned_at) = 1 AND d.returned_at <= CAST(CURRENT_TIMESTAMP AS CHAR)
        AND json_valid(e.details_json) AND (JSON_UNQUOTE(JSON_EXTRACT(e.details_json, '$.reason')) COLLATE utf8mb4_0900_bin) = d.return_reason)

            AND d.id = NEW.delivery_id AND o.id = NEW.order_id))
          OR (NEW.reason = 'client_cancelled_before_pickup'
            AND NEW.component IN ('products', 'freight')
            AND EXISTS (
  SELECT d.id, d.order_id AS orderId, o.client_id AS clientId,
    o.items_total_cents AS itemsTotalCents, o.freight_total_cents AS freightTotalCents,
    o.payment_status AS paymentStatus, o.payment_paid_at AS paymentPaidAt,
    d.cancelled_at AS cancelledAt
  FROM deliveries d JOIN orders o ON o.id = d.order_id
  JOIN users client ON client.id = o.client_id AND client.role = 'client'
  WHERE d.status = 'cancelled' AND o.status = 'confirmed'
    AND d.courier_id IS NULL AND d.collected_at IS NULL AND d.completed_at IS NULL
    AND d.return_reason IS NULL AND d.return_reported_at IS NULL AND d.returned_at IS NULL
    AND is_canonical_timestamp(d.cancelled_at) = 1 AND d.cancelled_at <= CAST(CURRENT_TIMESTAMP AS CHAR)
    AND NOT EXISTS (SELECT 1 FROM delivery_attempts a WHERE a.delivery_id = d.id)
    AND NOT EXISTS (SELECT 1 FROM delivery_occurrences oc WHERE oc.delivery_id = d.id
      AND (oc.delivery_attempt_id IS NOT NULL OR oc.type <> 'courier_failure_before_pickup'))
    AND NOT EXISTS (SELECT 1 FROM delivery_events conflict WHERE conflict.delivery_id = d.id
      AND conflict.event_type NOT IN ('delivery_created', 'delivery_accepted',
        'courier_arrived_at_pickup', 'courier_failed_before_pickup',
        'occurrence_classified', 'client_cancelled_before_pickup', 'order_adjustment_proposed',
        'order_adjustment_accepted', 'order_adjustment_paid', 'order_adjustment_applied',
        'order_adjustment_cancelled'))
    AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
      AND e.event_type = 'client_cancelled_before_pickup') = 1
    AND EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = d.id
      AND e.event_type = 'client_cancelled_before_pickup' AND e.actor_user_id = o.client_id
      AND e.occurred_at = d.cancelled_at)

              AND d.id = NEW.delivery_id AND o.id = NEW.order_id
              AND o.payment_status = 'paid'))
          OR (NEW.reason = 'client_cancelled_after_external_obstruction'
            AND NEW.component IN ('products', 'freight')
            AND EXISTS (
  SELECT r.id AS revalidationId, oc.id AS occurrenceId,
    d.id AS deliveryId, d.order_id AS orderId, d.cancelled_at AS cancelledAt,
    r.received_at AS receivedAt
  FROM deliveries d JOIN orders o ON o.id = d.order_id
  JOIN users client ON client.id = o.client_id AND client.role = 'client'
  JOIN delivery_revalidations r ON r.delivery_id = d.id
  JOIN delivery_attempts a ON a.id = r.delivery_attempt_id AND a.delivery_id = d.id
  JOIN users courier ON courier.id = a.courier_id AND courier.role = 'courier'
    AND courier.company_id = o.company_id
  JOIN users receiver ON receiver.id = r.received_by_user_id AND receiver.role = 'company'
    AND receiver.company_id = o.company_id
  JOIN delivery_occurrences oc ON oc.id = r.occurrence_id AND oc.delivery_id = d.id
    AND oc.delivery_attempt_id = a.id
  WHERE d.status = 'cancelled' AND o.status = 'confirmed' AND r.verified_at IS NULL
    AND (d.status <> 'awaiting_revalidation' OR d.cancelled_at IS NULL)
    AND r.verified_by_user_id IS NULL AND r.verification_result IS NULL
    AND d.return_reason = 'temporary_external_obstruction'
    AND d.courier_id IS NULL AND d.completed_at IS NULL
    AND is_canonical_timestamp(d.collected_at) = 1
    AND is_canonical_timestamp(d.return_reported_at) = 1
    AND is_canonical_timestamp(d.returned_at) = 1
    AND d.collected_at <= d.return_reported_at AND d.return_reported_at <= d.returned_at
    AND a.status = 'closed_unsuccessfully' AND a.end_nature = 'recoverable'
    AND a.end_reason = 'temporary_external_obstruction'
    AND is_canonical_timestamp(a.started_at) = 1 AND is_canonical_timestamp(a.ended_at) = 1
    AND a.started_at <= a.ended_at AND a.ended_at <= d.returned_at
    AND a.id = (SELECT latest.id FROM delivery_attempts latest
      WHERE latest.delivery_id = d.id ORDER BY latest.attempt_number DESC LIMIT 1)
    AND oc.type = 'temporary_external_obstruction'
    AND is_canonical_timestamp(oc.reported_at) = 1
    AND a.started_at <= oc.reported_at AND oc.reported_at <= d.returned_at
    AND is_canonical_timestamp(r.received_at) = 1
    AND d.returned_at <= r.received_at AND r.received_at <= CAST(CURRENT_TIMESTAMP AS CHAR)
    AND NOT EXISTS (SELECT 1 FROM delivery_attempts open WHERE open.delivery_id = d.id
      AND open.status IN ('active', 'returning'))
    AND (SELECT COUNT(*) FROM delivery_revalidations pending
      WHERE pending.delivery_id = d.id AND pending.verified_at IS NULL) = 1
    AND (SELECT COUNT(*) FROM delivery_occurrences evidence
      WHERE evidence.delivery_id = d.id AND evidence.delivery_attempt_id = a.id
        AND evidence.type = 'temporary_external_obstruction') = 1
    AND (SELECT COUNT(*) FROM delivery_occurrences same_attempt
      WHERE same_attempt.delivery_id = d.id AND same_attempt.delivery_attempt_id = a.id) = 1
    AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
      AND e.event_type = 'temporary_external_obstruction'
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected')) = 1
    AND EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = d.id
      AND e.event_type = 'temporary_external_obstruction' AND e.actor_user_id = a.courier_id
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected')
      AND json_valid(e.details_json) = 1
      AND (JSON_UNQUOTE(JSON_EXTRACT(e.details_json, '$.occurrenceId')) COLLATE utf8mb4_0900_bin) = oc.id
      AND e.occurred_at >= d.collected_at AND e.occurred_at <= d.return_reported_at)
    AND EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = d.id
      AND e.event_type = 'return_reported' AND e.actor_user_id = a.courier_id
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected')
      AND e.occurred_at = d.return_reported_at)
    AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
      AND e.event_type = 'return_reported'
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected')) = 1
    AND EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = d.id
      AND e.event_type = 'delivery_awaiting_revalidation' AND e.actor_user_id = r.received_by_user_id
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected')
      AND json_valid(e.details_json) = 1
      AND (JSON_UNQUOTE(JSON_EXTRACT(e.details_json, '$.revalidationId')) COLLATE utf8mb4_0900_bin) = r.id
      AND (JSON_UNQUOTE(JSON_EXTRACT(e.details_json, '$.occurrenceId')) COLLATE utf8mb4_0900_bin) = oc.id
      AND e.occurred_at = r.received_at)
    AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
      AND e.event_type = 'delivery_awaiting_revalidation'
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected')) = 1
    AND NOT EXISTS (SELECT 1 FROM delivery_events conflict WHERE conflict.delivery_id = d.id
      AND conflict.event_type IN ('delivery_completed', 'client_cancelled_before_pickup',
        'client_cancelled_after_pickup', 'recipient_absent', 'recipient_refused',
        'confirmation_failed', 'product_unavailable'))
    AND NOT EXISTS (SELECT 1 FROM delivery_events verified WHERE verified.delivery_id = d.id
      AND verified.event_type = 'delivery_revalidated'
      AND verified.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected'))

              AND d.id = NEW.delivery_id AND o.id = NEW.order_id
              AND o.payment_status = 'paid'
              AND is_canonical_timestamp(d.cancelled_at) = 1
              AND d.cancelled_at >= d.returned_at AND d.cancelled_at <= CAST(CURRENT_TIMESTAMP AS CHAR)
              AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
                AND e.event_type = 'client_cancelled_after_external_obstruction') = 1
              AND EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = d.id
                AND e.event_type = 'client_cancelled_after_external_obstruction'
                AND e.actor_user_id = o.client_id AND e.occurred_at = d.cancelled_at)))
          OR (NEW.reason = 'client_cancelled_after_external_obstruction'
            AND NEW.component IN ('products', 'freight')
            AND EXISTS (
  SELECT r.id AS revalidationId, oc.id AS occurrenceId,
    d.id AS deliveryId, d.order_id AS orderId, d.cancelled_at AS cancelledAt,
    r.received_at AS receivedAt
  FROM deliveries d JOIN orders o ON o.id = d.order_id
  JOIN users client ON client.id = o.client_id AND client.role = 'client'
  JOIN delivery_revalidations r ON r.delivery_id = d.id
  JOIN delivery_attempts a ON a.id = r.delivery_attempt_id AND a.delivery_id = d.id
  JOIN users courier ON courier.id = a.courier_id AND courier.role = 'courier'
    AND courier.company_id = o.company_id
  JOIN users receiver ON receiver.id = r.received_by_user_id AND receiver.role = 'company'
    AND receiver.company_id = o.company_id
  JOIN delivery_occurrences oc ON oc.id = r.occurrence_id AND oc.delivery_id = d.id
    AND oc.delivery_attempt_id = a.id
  WHERE d.status = 'cancelled' AND o.status = 'confirmed' AND r.verified_at IS NOT NULL
    AND (d.status <> 'awaiting_revalidation' OR d.cancelled_at IS NULL)
    AND
    is_canonical_timestamp(r.verified_at) = 1 AND r.verified_at >= r.received_at
    AND r.verified_at <= CAST(CURRENT_TIMESTAMP AS CHAR) AND CHAR_LENGTH(trim(r.verification_result)) > 0
    AND EXISTS (SELECT 1 FROM users verifier WHERE verifier.id = r.verified_by_user_id
      AND verifier.role = 'company' AND verifier.company_id = o.company_id)
    AND d.collected_at IS NULL AND d.return_reason IS NULL
    AND d.return_reported_at IS NULL AND d.returned_at IS NULL

    AND (d.courier_id IS NULL
    OR (d.status IN ('heading_to_pickup', 'awaiting_pickup') AND EXISTS (
      SELECT 1 FROM users assigned WHERE assigned.id = d.courier_id
        AND assigned.role = 'courier' AND assigned.company_id = o.company_id)))
    AND d.completed_at IS NULL
    AND is_canonical_timestamp(a.started_at) = 1
    AND is_canonical_timestamp((SELECT e.occurred_at FROM delivery_events e
    WHERE e.delivery_id = d.id AND e.event_type = 'return_reported'
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected') LIMIT 1)) = 1
    AND is_canonical_timestamp(r.received_at) = 1
    AND a.started_at <= (SELECT e.occurred_at FROM delivery_events e
    WHERE e.delivery_id = d.id AND e.event_type = 'return_reported'
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected') LIMIT 1) AND (SELECT e.occurred_at FROM delivery_events e
    WHERE e.delivery_id = d.id AND e.event_type = 'return_reported'
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected') LIMIT 1) <= r.received_at
    AND a.status = 'closed_unsuccessfully' AND a.end_nature = 'recoverable'
    AND a.end_reason = 'temporary_external_obstruction'
    AND is_canonical_timestamp(a.started_at) = 1 AND is_canonical_timestamp(a.ended_at) = 1
    AND a.started_at <= a.ended_at AND a.ended_at <= r.received_at
    AND a.id = (SELECT latest.id FROM delivery_attempts latest
      WHERE latest.delivery_id = d.id ORDER BY latest.attempt_number DESC LIMIT 1)
    AND oc.type = 'temporary_external_obstruction'
    AND is_canonical_timestamp(oc.reported_at) = 1
    AND a.started_at <= oc.reported_at AND oc.reported_at <= r.received_at
    AND is_canonical_timestamp(r.received_at) = 1
    AND r.received_at <= r.received_at AND r.received_at <= CAST(CURRENT_TIMESTAMP AS CHAR)
    AND NOT EXISTS (SELECT 1 FROM delivery_attempts open WHERE open.delivery_id = d.id
      AND open.status IN ('active', 'returning'))
    AND (SELECT COUNT(*) FROM delivery_revalidations pending
      WHERE pending.delivery_id = d.id AND pending.verified_at IS NULL) = 0
    AND (SELECT COUNT(*) FROM delivery_occurrences evidence
      WHERE evidence.delivery_id = d.id AND evidence.delivery_attempt_id = a.id
        AND evidence.type = 'temporary_external_obstruction') = 1
    AND (SELECT COUNT(*) FROM delivery_occurrences same_attempt
      WHERE same_attempt.delivery_id = d.id AND same_attempt.delivery_attempt_id = a.id) = 1
    AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
      AND e.event_type = 'temporary_external_obstruction'
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected')) = 1
    AND EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = d.id
      AND e.event_type = 'temporary_external_obstruction' AND e.actor_user_id = a.courier_id
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected')
      AND json_valid(e.details_json) = 1
      AND (JSON_UNQUOTE(JSON_EXTRACT(e.details_json, '$.occurrenceId')) COLLATE utf8mb4_0900_bin) = oc.id
      AND e.occurred_at >= a.started_at AND e.occurred_at <= (SELECT e.occurred_at FROM delivery_events e
    WHERE e.delivery_id = d.id AND e.event_type = 'return_reported'
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected') LIMIT 1))
    AND EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = d.id
      AND e.event_type = 'return_reported' AND e.actor_user_id = a.courier_id
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected')
      AND e.occurred_at = (SELECT e.occurred_at FROM delivery_events e
    WHERE e.delivery_id = d.id AND e.event_type = 'return_reported'
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected') LIMIT 1))
    AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
      AND e.event_type = 'return_reported'
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected')) = 1
    AND EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = d.id
      AND e.event_type = 'delivery_awaiting_revalidation' AND e.actor_user_id = r.received_by_user_id
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected')
      AND json_valid(e.details_json) = 1
      AND (JSON_UNQUOTE(JSON_EXTRACT(e.details_json, '$.revalidationId')) COLLATE utf8mb4_0900_bin) = r.id
      AND (JSON_UNQUOTE(JSON_EXTRACT(e.details_json, '$.occurrenceId')) COLLATE utf8mb4_0900_bin) = oc.id
      AND e.occurred_at = r.received_at)
    AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
      AND e.event_type = 'delivery_awaiting_revalidation'
      AND e.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected')) = 1
    AND NOT EXISTS (SELECT 1 FROM delivery_events conflict WHERE conflict.delivery_id = d.id
      AND conflict.event_type IN ('delivery_completed', 'client_cancelled_before_pickup',
        'client_cancelled_after_pickup', 'recipient_absent', 'recipient_refused',
        'confirmation_failed', 'product_unavailable'))

    AND (SELECT COUNT(*) FROM delivery_events verified WHERE verified.delivery_id = d.id
      AND verified.event_type = 'delivery_revalidated'
      AND verified.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected')) = 1
    AND EXISTS (SELECT 1 FROM delivery_events verified WHERE verified.delivery_id = d.id
      AND verified.event_type = 'delivery_revalidated' AND verified.id > (SELECT MAX(collected.id) FROM delivery_events collected
  WHERE collected.delivery_id = d.id AND collected.event_type = 'order_collected')
      AND verified.actor_user_id = r.verified_by_user_id AND verified.occurred_at = r.verified_at
      AND json_valid(verified.details_json)
      AND (JSON_UNQUOTE(JSON_EXTRACT(verified.details_json, '$.revalidationId')) COLLATE utf8mb4_0900_bin) = r.id
      AND (JSON_UNQUOTE(JSON_EXTRACT(verified.details_json, '$.occurrenceId')) COLLATE utf8mb4_0900_bin) = oc.id)

              AND d.id = NEW.delivery_id AND o.id = NEW.order_id AND o.payment_status = 'paid'
              AND is_canonical_timestamp(d.cancelled_at) = 1
              AND d.cancelled_at >= r.verified_at AND d.cancelled_at <= CAST(CURRENT_TIMESTAMP AS CHAR)
              AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
                AND e.event_type = 'client_cancelled_after_external_obstruction') = 1
              AND EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = d.id
                AND e.event_type = 'client_cancelled_after_external_obstruction'
                AND e.actor_user_id = o.client_id AND e.occurred_at = d.cancelled_at)))
          OR (NEW.component = 'products'
            AND NEW.reason IN ('recipient_absent', 'recipient_refused')
            AND EXISTS (SELECT 1 FROM deliveries d WHERE d.id = NEW.delivery_id
              AND d.status = 'returned' AND d.return_reason = NEW.reason
              AND d.returned_at IS NOT NULL))
          OR (NEW.reason = 'address_problem' AND NEW.component = 'products'
            AND EXISTS (SELECT 1 FROM deliveries d
  JOIN orders o ON o.id = d.order_id AND o.status = 'confirmed'
  JOIN delivery_attempts a ON a.delivery_id = d.id
    AND a.id = (SELECT latest.id FROM delivery_attempts latest WHERE latest.delivery_id = d.id
      ORDER BY latest.attempt_number DESC LIMIT 1)
    AND a.status = 'closed_unsuccessfully' AND a.end_nature = 'terminal'
    AND a.end_reason = 'address_problem' AND a.courier_id IS NOT NULL
  JOIN delivery_occurrences oc ON oc.delivery_id = d.id AND oc.delivery_attempt_id = a.id
    AND oc.type = 'address_problem' AND oc.responsibility = 'CLIENTE'
    AND oc.reported_by_user_id = a.courier_id
  JOIN users courier ON courier.id = a.courier_id AND courier.role = 'courier'
    AND courier.company_id = o.company_id
  JOIN users classifier ON classifier.id = oc.classified_by_user_id
    AND classifier.role = 'company' AND classifier.company_id = o.company_id
  JOIN delivery_events collected ON collected.delivery_id = d.id
    AND collected.event_type = 'order_collected' AND collected.actor_user_id = a.courier_id
    AND collected.occurred_at = d.collected_at
  JOIN delivery_events arrived ON arrived.delivery_id = d.id
    AND arrived.event_type = 'courier_arrived_at_destination' AND arrived.actor_user_id = a.courier_id
  JOIN delivery_events problem ON problem.delivery_id = d.id
    AND problem.event_type = 'address_problem' AND problem.actor_user_id = a.courier_id
    AND (JSON_UNQUOTE(JSON_EXTRACT(problem.details_json, '$.occurrenceId')) COLLATE utf8mb4_0900_bin) = oc.id
    AND problem.occurred_at = oc.reported_at
  JOIN delivery_events classified ON classified.delivery_id = d.id
    AND classified.event_type = 'occurrence_classified' AND classified.actor_user_id = classifier.id
    AND (JSON_UNQUOTE(JSON_EXTRACT(classified.details_json, '$.occurrenceId')) COLLATE utf8mb4_0900_bin) = oc.id
    AND (JSON_UNQUOTE(JSON_EXTRACT(classified.details_json, '$.responsibility')) COLLATE utf8mb4_0900_bin) = 'CLIENTE'
    AND classified.occurred_at = oc.classified_at
  JOIN delivery_events reported ON reported.delivery_id = d.id
    AND reported.event_type = 'return_reported' AND reported.actor_user_id = a.courier_id
    AND reported.occurred_at = d.return_reported_at
  JOIN delivery_events confirmed ON confirmed.delivery_id = d.id
    AND confirmed.event_type = 'return_confirmed' AND (JSON_UNQUOTE(JSON_EXTRACT(confirmed.details_json, '$.reason')) COLLATE utf8mb4_0900_bin) = 'address_problem'
    AND confirmed.occurred_at = d.returned_at
  JOIN users receiver ON receiver.id = confirmed.actor_user_id
    AND receiver.role = 'company' AND receiver.company_id = o.company_id
  WHERE d.status = 'returned' AND d.courier_id IS NULL AND d.return_reason = 'address_problem'
    AND a.ended_at = d.returned_at AND (CASE WHEN json_valid(o.destination_snapshot_json) = 1
  AND json_valid(oc.evidence_json) = 1 THEN
  (json_type(o.destination_snapshot_json) COLLATE utf8mb4_0900_bin) = 'OBJECT'
  AND JSON_LENGTH(o.destination_snapshot_json) = 7
  AND JSON_LENGTH(oc.evidence_json) = 3
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.deliveryState')) COLLATE utf8mb4_0900_bin) = 'awaiting_confirmation'
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress')) COLLATE utf8mb4_0900_bin) = 'OBJECT'
  AND JSON_LENGTH(oc.evidence_json, '$.originalAddress') = 7
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.postalCode')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.postalCode')) COLLATE utf8mb4_0900_bin)) = 8
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.postalCode')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^0-9]'
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin)) = 2
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin) = upper((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin))
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^A-Z]'
  AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.city')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.city')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.city')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.city')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.neighborhood')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.neighborhood')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.neighborhood')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.neighborhood')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.street')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.street')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.street')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.street')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.number')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.number')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.number')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.number')) COLLATE utf8mb4_0900_bin))
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.complement')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.complement')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.complement')) COLLATE utf8mb4_0900_bin))
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress')) COLLATE utf8mb4_0900_bin) = 'OBJECT'
  AND JSON_LENGTH(oc.evidence_json, '$.presentedAddress') = 7
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.postalCode')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.postalCode')) COLLATE utf8mb4_0900_bin)) = 8
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.postalCode')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^0-9]'
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.state')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.state')) COLLATE utf8mb4_0900_bin)) = 2
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.state')) COLLATE utf8mb4_0900_bin) = upper((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.state')) COLLATE utf8mb4_0900_bin))
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.state')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^A-Z]'
  AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.city')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.city')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.city')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.city')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.neighborhood')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.neighborhood')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.neighborhood')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.neighborhood')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.street')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.street')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.street')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.street')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.number')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.number')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.number')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.number')) COLLATE utf8mb4_0900_bin))
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.complement')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.complement')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.complement')) COLLATE utf8mb4_0900_bin))
  AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.postalCode')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.city')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.neighborhood')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.street')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.number')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.complement')) COLLATE utf8mb4_0900_bin) ELSE 0 END) = 1
    AND is_canonical_timestamp(a.started_at) = 1
    AND is_canonical_timestamp(d.returned_at) = 1
    AND is_canonical_timestamp(oc.classified_at) = 1
    AND oc.classified_at <= CAST(CURRENT_TIMESTAMP AS CHAR)
    AND (SELECT COUNT(*) FROM delivery_occurrences same
      WHERE same.delivery_attempt_id = a.id AND same.type = 'address_problem') = 1
    AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.event_type = 'order_collected') = a.attempt_number
    AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.id > collected.id
        AND same.event_type = 'address_problem') = 1
    AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.id > collected.id
        AND same.event_type = 'occurrence_classified') = 1
    AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.id > collected.id
        AND same.event_type = 'return_reported') = 1
    AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.id > collected.id
        AND same.event_type = 'return_confirmed') = 1
    AND a.started_at <= collected.occurred_at AND collected.id < arrived.id
    AND collected.occurred_at <= arrived.occurred_at AND arrived.id < problem.id
    AND arrived.occurred_at <= problem.occurred_at AND problem.id < classified.id
    AND problem.occurred_at <= classified.occurred_at AND classified.id < reported.id
    AND classified.occurred_at <= reported.occurred_at AND reported.id < confirmed.id
    AND reported.occurred_at <= confirmed.occurred_at
    AND NOT EXISTS (SELECT 1 FROM delivery_occurrences conflict
      WHERE conflict.delivery_attempt_id = a.id AND conflict.id <> oc.id)
    AND NOT EXISTS (SELECT 1 FROM delivery_events conflict
      WHERE conflict.delivery_id = d.id AND conflict.id > collected.id
        AND conflict.event_type IN ('recipient_absent', 'recipient_refused', 'confirmation_failed',
          'delivery_completed', 'client_cancelled_after_pickup', 'temporary_external_obstruction',
          'courier_failed_after_pickup', 'courier_failed_before_pickup'))
              AND d.id = NEW.delivery_id AND o.id = NEW.order_id AND o.payment_status = 'paid'))
          OR (NEW.reason = 'system_address_persistent'
            AND NEW.component IN ('products', 'freight')
            AND EXISTS (SELECT 1
  FROM system_address_resolutions r
  JOIN deliveries d ON d.id = r.delivery_id
  JOIN orders o ON o.id = d.order_id AND o.status = 'confirmed'
  JOIN delivery_attempts a ON a.id = r.delivery_attempt_id AND a.delivery_id = d.id
    AND a.status = 'closed_unsuccessfully' AND a.end_nature = 'recoverable'
    AND a.end_reason = 'address_problem'
    AND a.id = (SELECT latest.id FROM delivery_attempts latest
      WHERE latest.delivery_id = d.id ORDER BY latest.attempt_number DESC LIMIT 1)
  JOIN delivery_occurrences oc ON oc.id = r.occurrence_id AND oc.delivery_id = d.id
    AND oc.delivery_attempt_id = a.id AND oc.type = 'address_problem'
    AND oc.responsibility = 'SISTEMA' AND oc.reported_by_user_id = a.courier_id
  JOIN users classifier ON classifier.id = oc.classified_by_user_id
    AND classifier.role = 'company' AND classifier.company_id = o.company_id
  JOIN users courier ON courier.id = a.courier_id
    AND courier.role = 'courier' AND courier.company_id = o.company_id
  JOIN users receiver ON receiver.id = r.received_by_user_id
    AND receiver.role = 'company' AND receiver.company_id = o.company_id
  JOIN users resolver ON resolver.id = r.resolved_by_user_id
    AND resolver.role = 'company' AND resolver.company_id = o.company_id
  JOIN delivery_events collected ON collected.delivery_id = d.id
    AND collected.event_type = 'order_collected' AND collected.actor_user_id = a.courier_id
    AND collected.occurred_at = a.started_at
  JOIN delivery_events arrived ON arrived.delivery_id = d.id
    AND arrived.event_type = 'courier_arrived_at_destination'
    AND arrived.actor_user_id = a.courier_id
  JOIN delivery_events problem ON problem.delivery_id = d.id
    AND problem.event_type = 'address_problem' AND problem.actor_user_id = a.courier_id
    AND (JSON_UNQUOTE(JSON_EXTRACT(problem.details_json, '$.occurrenceId')) COLLATE utf8mb4_0900_bin) = oc.id
    AND problem.occurred_at = oc.reported_at
  JOIN delivery_events classified ON classified.delivery_id = d.id
    AND classified.event_type = 'occurrence_classified'
    AND classified.actor_user_id = oc.classified_by_user_id
    AND (JSON_UNQUOTE(JSON_EXTRACT(classified.details_json, '$.occurrenceId')) COLLATE utf8mb4_0900_bin) = oc.id
    AND (JSON_UNQUOTE(JSON_EXTRACT(classified.details_json, '$.responsibility')) COLLATE utf8mb4_0900_bin) = 'SISTEMA'
    AND classified.occurred_at = oc.classified_at
  JOIN delivery_events started ON started.delivery_id = d.id
    AND started.event_type = 'system_address_return_started'
    AND started.actor_user_id = a.courier_id
    AND (JSON_UNQUOTE(JSON_EXTRACT(started.details_json, '$.occurrenceId')) COLLATE utf8mb4_0900_bin) = oc.id
  JOIN delivery_events reported ON reported.delivery_id = d.id
    AND reported.event_type = 'return_reported' AND reported.actor_user_id = a.courier_id
    AND reported.occurred_at = d.return_reported_at
  JOIN delivery_events confirmed ON confirmed.delivery_id = d.id
    AND confirmed.event_type = 'return_confirmed'
    AND confirmed.actor_user_id = r.received_by_user_id
    AND confirmed.occurred_at = r.received_at
    AND (JSON_UNQUOTE(JSON_EXTRACT(confirmed.details_json, '$.reason')) COLLATE utf8mb4_0900_bin) = 'address_problem'
    AND (JSON_UNQUOTE(JSON_EXTRACT(confirmed.details_json, '$.responsibility')) COLLATE utf8mb4_0900_bin) = 'SISTEMA'
  JOIN delivery_events awaiting ON awaiting.delivery_id = d.id
    AND awaiting.event_type = 'system_address_awaiting_resolution'
    AND awaiting.actor_user_id = r.received_by_user_id
    AND awaiting.occurred_at = r.received_at
    AND (JSON_UNQUOTE(JSON_EXTRACT(awaiting.details_json, '$.resolutionId')) COLLATE utf8mb4_0900_bin) = r.id
    AND (JSON_UNQUOTE(JSON_EXTRACT(awaiting.details_json, '$.occurrenceId')) COLLATE utf8mb4_0900_bin) = oc.id
  JOIN delivery_events terminal ON terminal.delivery_id = d.id
    AND terminal.event_type = 'system_address_persistent'
    AND terminal.actor_user_id = r.resolved_by_user_id
    AND terminal.occurred_at = r.resolved_at
    AND (JSON_UNQUOTE(JSON_EXTRACT(terminal.details_json, '$.resolutionId')) COLLATE utf8mb4_0900_bin) = r.id
    AND (JSON_UNQUOTE(JSON_EXTRACT(terminal.details_json, '$.occurrenceId')) COLLATE utf8mb4_0900_bin) = oc.id
  JOIN system_address_blocks block ON block.source_resolution_id = r.id
    AND (CASE WHEN json_valid(block.canonical_address_json) = 1 AND json_valid(o.destination_snapshot_json) = 1 THEN
    ((json_type(block.canonical_address_json) COLLATE utf8mb4_0900_bin) = 'OBJECT'
    AND JSON_LENGTH(block.canonical_address_json) = 7
    AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin))
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) = 8
    AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^0-9]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin)) = 2
    AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^A-Z]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin)) > 0 AND (json_type(o.destination_snapshot_json) COLLATE utf8mb4_0900_bin) = 'OBJECT'
    AND JSON_LENGTH(o.destination_snapshot_json) = 7
    AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin))
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) = 8
    AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^0-9]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin)) = 2
    AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^A-Z]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin)) > 0
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin))
    ELSE 0 END) = 1
    AND block.cleared_at IS NULL
  WHERE r.resolution = 'persistent' AND r.client_available IS NULL
    AND is_canonical_timestamp(r.received_at) = 1 AND is_canonical_timestamp(r.resolved_at) = 1
    AND r.received_at <= r.resolved_at AND r.resolved_at <= CAST(CURRENT_TIMESTAMP AS CHAR)
    AND d.status = 'returned' AND d.courier_id IS NULL AND d.return_reason = 'address_problem'
    AND d.return_reported_at IS NOT NULL AND d.returned_at = r.received_at
    AND a.ended_at = r.received_at AND (CASE WHEN json_valid(o.destination_snapshot_json) = 1
  AND json_valid(oc.evidence_json) = 1 THEN
  (json_type(o.destination_snapshot_json) COLLATE utf8mb4_0900_bin) = 'OBJECT'
  AND JSON_LENGTH(o.destination_snapshot_json) = 7
  AND JSON_LENGTH(oc.evidence_json) = 3
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.deliveryState')) COLLATE utf8mb4_0900_bin) = 'awaiting_confirmation'
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress')) COLLATE utf8mb4_0900_bin) = 'OBJECT'
  AND JSON_LENGTH(oc.evidence_json, '$.originalAddress') = 7
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.postalCode')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.postalCode')) COLLATE utf8mb4_0900_bin)) = 8
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.postalCode')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^0-9]'
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin)) = 2
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin) = upper((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin))
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^A-Z]'
  AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.city')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.city')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.city')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.city')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.neighborhood')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.neighborhood')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.neighborhood')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.neighborhood')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.street')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.street')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.street')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.street')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.number')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.number')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.number')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.number')) COLLATE utf8mb4_0900_bin))
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.complement')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.complement')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.complement')) COLLATE utf8mb4_0900_bin))
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress')) COLLATE utf8mb4_0900_bin) = 'OBJECT'
  AND JSON_LENGTH(oc.evidence_json, '$.presentedAddress') = 7
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.postalCode')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.postalCode')) COLLATE utf8mb4_0900_bin)) = 8
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.postalCode')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^0-9]'
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.state')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.state')) COLLATE utf8mb4_0900_bin)) = 2
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.state')) COLLATE utf8mb4_0900_bin) = upper((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.state')) COLLATE utf8mb4_0900_bin))
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.state')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^A-Z]'
  AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.city')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.city')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.city')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.city')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.neighborhood')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.neighborhood')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.neighborhood')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.neighborhood')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.street')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.street')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.street')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.street')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.number')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.number')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.number')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.number')) COLLATE utf8mb4_0900_bin))
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.complement')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.complement')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.complement')) COLLATE utf8mb4_0900_bin))
  AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.postalCode')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.city')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.neighborhood')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.street')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.number')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.complement')) COLLATE utf8mb4_0900_bin) ELSE 0 END) = 1
    AND (SELECT COUNT(*) FROM delivery_events same WHERE same.delivery_id = d.id
      AND same.event_type = 'order_collected') = a.attempt_number
    AND (SELECT COUNT(*) FROM delivery_occurrences same
      WHERE same.delivery_attempt_id = a.id) = 1
    AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.id > collected.id
        AND same.event_type = 'courier_arrived_at_destination') = 1 AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.id > collected.id
        AND same.event_type = 'address_problem') = 1 AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.id > collected.id
        AND same.event_type = 'occurrence_classified') = 1 AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.id > collected.id
        AND same.event_type = 'system_address_return_started') = 1 AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.id > collected.id
        AND same.event_type = 'return_reported') = 1 AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.id > collected.id
        AND same.event_type = 'return_confirmed') = 1 AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.id > collected.id
        AND same.event_type = 'system_address_awaiting_resolution') = 1 AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.id > collected.id
        AND same.event_type = 'system_address_persistent') = 1
    AND collected.id < arrived.id AND arrived.id < problem.id AND problem.id < classified.id
    AND classified.id < started.id AND started.id < reported.id AND reported.id < confirmed.id
    AND confirmed.id < awaiting.id AND awaiting.id < terminal.id
    AND collected.occurred_at <= arrived.occurred_at
    AND arrived.occurred_at <= problem.occurred_at
    AND problem.occurred_at <= classified.occurred_at
    AND classified.occurred_at <= started.occurred_at
    AND started.occurred_at <= reported.occurred_at
    AND reported.occurred_at <= confirmed.occurred_at
    AND confirmed.occurred_at <= awaiting.occurred_at
    AND awaiting.occurred_at <= terminal.occurred_at
    AND NOT EXISTS (SELECT 1 FROM delivery_events conflict
      WHERE conflict.delivery_id = d.id AND conflict.id > collected.id
        AND conflict.event_type IN ('recipient_absent', 'recipient_refused', 'confirmation_failed',
          'delivery_completed', 'client_cancelled_after_pickup', 'temporary_external_obstruction',
          'courier_failed_after_pickup', 'courier_failed_before_pickup'))
              AND d.id = NEW.delivery_id AND o.id = NEW.order_id AND o.payment_status = 'paid'))
          OR (NEW.reason = 'confirmation_failed' AND EXISTS (
            SELECT 1 FROM deliveries d
            JOIN delivery_attempts a ON a.delivery_id = d.id
              AND a.status = 'closed_unsuccessfully' AND a.end_nature = 'terminal'
              AND a.end_reason = 'confirmation_failed'
            JOIN orders owner ON owner.id = d.order_id
            JOIN delivery_occurrences oc ON oc.delivery_id = d.id
              AND oc.delivery_attempt_id = a.id AND oc.type = 'confirmation_failed'
            JOIN users classifier ON classifier.id = oc.classified_by_user_id
              AND classifier.role = 'company' AND classifier.company_id = owner.company_id
            WHERE d.id = NEW.delivery_id AND d.status = 'returned'
              AND d.return_reason = 'confirmation_failed' AND d.returned_at IS NOT NULL
              AND (SELECT COUNT(*) FROM delivery_occurrences evidence
                WHERE evidence.delivery_id = d.id AND evidence.type = 'confirmation_failed') = 1
              AND NOT EXISTS (SELECT 1 FROM delivery_occurrences conflict
                WHERE conflict.delivery_attempt_id = a.id
                  AND (conflict.type IN ('recipient_absent', 'recipient_refused')
                    OR (conflict.type = 'address_problem' AND NOT (
                      conflict.responsibility = 'SISTEMA'
                      AND EXISTS (SELECT 1 FROM users address_classifier
                        WHERE address_classifier.id = conflict.classified_by_user_id
                          AND address_classifier.role = 'company'
                          AND address_classifier.company_id = owner.company_id)))))
              AND a.attempt_number = (SELECT MAX(latest.attempt_number)
                FROM delivery_attempts latest WHERE latest.delivery_id = d.id)
              AND is_canonical_timestamp(oc.classified_at) = 1
              AND oc.classified_at >= oc.reported_at AND oc.classified_at >= d.returned_at
              AND oc.classified_at <= CAST(CURRENT_TIMESTAMP AS CHAR)
              AND oc.responsibility IN ('CLIENTE', 'MOTOBOY', 'SISTEMA', 'INDEFINIDO')
              AND (NEW.component = 'products' OR (NEW.component = 'freight'
                AND oc.responsibility IN ('MOTOBOY', 'SISTEMA', 'INDEFINIDO')))))))
      OR (NEW.entry_type = 'distribution' AND NEW.component = 'freight'
        AND NEW.delivery_id IS NOT NULL
        AND ((NEW.reason = 'delivery_completed'
              AND NEW.party_type IN ('courier', 'company', 'ermes'))
          OR (NEW.reason = 'client_cancelled_after_pickup' AND NEW.party_type = 'courier'
            AND EXISTS (SELECT d.id, a.id AS attemptId, a.courier_id AS courierId,
    d.returned_at AS returnedAt
    FROM deliveries d JOIN orders o ON o.id = d.order_id
    JOIN delivery_attempts a ON a.delivery_id = d.id
    JOIN delivery_events collected ON collected.delivery_id = d.id
      AND collected.event_type = 'order_collected' AND collected.occurred_at = a.started_at
      AND collected.actor_user_id = a.courier_id
    JOIN delivery_events cancelled ON cancelled.delivery_id = d.id
      AND cancelled.event_type = 'client_cancelled_after_pickup'
      AND cancelled.actor_user_id = o.client_id AND cancelled.id > collected.id
    WHERE d.status = 'returned'
      AND d.return_reason = 'client_cancelled_after_pickup' AND o.status = 'confirmed'
      AND d.completed_at IS NULL AND d.cancelled_at IS NULL
      AND d.collected_at = a.started_at
      AND a.id = (SELECT id FROM delivery_attempts WHERE delivery_id = d.id ORDER BY attempt_number DESC LIMIT 1)
      AND collected.id = (SELECT MAX(id) FROM delivery_events WHERE delivery_id = d.id AND event_type = 'order_collected')
      AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
        AND e.event_type = 'order_collected' AND e.id > COALESCE(
          (SELECT MAX(boundary.id) FROM delivery_events boundary
            WHERE boundary.delivery_id = d.id AND boundary.event_type IN
              ('return_confirmed', 'delivery_awaiting_revalidation')
              AND boundary.id < collected.id), 0)) = 1
      AND a.status = 'closed_unsuccessfully'
      AND a.end_reason = d.return_reason AND a.end_nature = 'terminal' AND a.ended_at = d.returned_at AND d.courier_id IS NULL
      AND is_canonical_timestamp(a.started_at) = 1
      AND a.started_at <= cancelled.occurred_at AND cancelled.occurred_at <= CAST(CURRENT_TIMESTAMP AS CHAR)
      AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
        AND e.event_type = 'client_cancelled_after_pickup' AND e.id > collected.id) = 1
      AND NOT EXISTS (SELECT 1 FROM delivery_occurrences oc WHERE oc.delivery_attempt_id = a.id)
      AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
        AND e.event_type = 'return_reported' AND e.id > collected.id) = 1
      AND (SELECT COUNT(*) FROM delivery_events e WHERE e.delivery_id = d.id
        AND e.event_type = 'return_confirmed' AND e.id > collected.id) = 1
      AND EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = d.id
        AND e.event_type = 'return_reported' AND e.id > cancelled.id AND e.actor_user_id = a.courier_id
        AND e.occurred_at = d.return_reported_at AND e.occurred_at >= cancelled.occurred_at
        AND is_canonical_timestamp(e.occurred_at) = 1 AND e.occurred_at <= CAST(CURRENT_TIMESTAMP AS CHAR))
      AND EXISTS (SELECT 1 FROM delivery_events e JOIN users u ON u.id = e.actor_user_id
        WHERE e.delivery_id = d.id AND e.event_type = 'return_confirmed'
        AND e.id > (SELECT MAX(id) FROM delivery_events WHERE delivery_id = d.id AND event_type = 'return_reported')
        AND u.role = 'company' AND u.company_id = o.company_id
        AND e.occurred_at = d.returned_at AND d.returned_at >= d.return_reported_at
        AND is_canonical_timestamp(d.returned_at) = 1 AND d.returned_at <= CAST(CURRENT_TIMESTAMP AS CHAR)
        AND json_valid(e.details_json) AND (JSON_UNQUOTE(JSON_EXTRACT(e.details_json, '$.reason')) COLLATE utf8mb4_0900_bin) = d.return_reason)
   AND d.id = NEW.delivery_id
              AND o.id = NEW.order_id AND a.courier_id = NEW.party_user_id))
          OR (NEW.reason IN ('recipient_absent', 'recipient_refused')
            AND NEW.party_type IN ('courier', 'company', 'ermes'))
          OR (NEW.reason = 'address_problem'
            AND NEW.party_type IN ('courier', 'company', 'ermes')
            AND EXISTS (SELECT 1 FROM deliveries d
  JOIN orders o ON o.id = d.order_id AND o.status = 'confirmed'
  JOIN delivery_attempts a ON a.delivery_id = d.id
    AND a.id = (SELECT latest.id FROM delivery_attempts latest WHERE latest.delivery_id = d.id
      ORDER BY latest.attempt_number DESC LIMIT 1)
    AND a.status = 'closed_unsuccessfully' AND a.end_nature = 'terminal'
    AND a.end_reason = 'address_problem' AND a.courier_id IS NOT NULL
  JOIN delivery_occurrences oc ON oc.delivery_id = d.id AND oc.delivery_attempt_id = a.id
    AND oc.type = 'address_problem' AND oc.responsibility = 'CLIENTE'
    AND oc.reported_by_user_id = a.courier_id
  JOIN users courier ON courier.id = a.courier_id AND courier.role = 'courier'
    AND courier.company_id = o.company_id
  JOIN users classifier ON classifier.id = oc.classified_by_user_id
    AND classifier.role = 'company' AND classifier.company_id = o.company_id
  JOIN delivery_events collected ON collected.delivery_id = d.id
    AND collected.event_type = 'order_collected' AND collected.actor_user_id = a.courier_id
    AND collected.occurred_at = d.collected_at
  JOIN delivery_events arrived ON arrived.delivery_id = d.id
    AND arrived.event_type = 'courier_arrived_at_destination' AND arrived.actor_user_id = a.courier_id
  JOIN delivery_events problem ON problem.delivery_id = d.id
    AND problem.event_type = 'address_problem' AND problem.actor_user_id = a.courier_id
    AND (JSON_UNQUOTE(JSON_EXTRACT(problem.details_json, '$.occurrenceId')) COLLATE utf8mb4_0900_bin) = oc.id
    AND problem.occurred_at = oc.reported_at
  JOIN delivery_events classified ON classified.delivery_id = d.id
    AND classified.event_type = 'occurrence_classified' AND classified.actor_user_id = classifier.id
    AND (JSON_UNQUOTE(JSON_EXTRACT(classified.details_json, '$.occurrenceId')) COLLATE utf8mb4_0900_bin) = oc.id
    AND (JSON_UNQUOTE(JSON_EXTRACT(classified.details_json, '$.responsibility')) COLLATE utf8mb4_0900_bin) = 'CLIENTE'
    AND classified.occurred_at = oc.classified_at
  JOIN delivery_events reported ON reported.delivery_id = d.id
    AND reported.event_type = 'return_reported' AND reported.actor_user_id = a.courier_id
    AND reported.occurred_at = d.return_reported_at
  JOIN delivery_events confirmed ON confirmed.delivery_id = d.id
    AND confirmed.event_type = 'return_confirmed' AND (JSON_UNQUOTE(JSON_EXTRACT(confirmed.details_json, '$.reason')) COLLATE utf8mb4_0900_bin) = 'address_problem'
    AND confirmed.occurred_at = d.returned_at
  JOIN users receiver ON receiver.id = confirmed.actor_user_id
    AND receiver.role = 'company' AND receiver.company_id = o.company_id
  WHERE d.status = 'returned' AND d.courier_id IS NULL AND d.return_reason = 'address_problem'
    AND a.ended_at = d.returned_at AND (CASE WHEN json_valid(o.destination_snapshot_json) = 1
  AND json_valid(oc.evidence_json) = 1 THEN
  (json_type(o.destination_snapshot_json) COLLATE utf8mb4_0900_bin) = 'OBJECT'
  AND JSON_LENGTH(o.destination_snapshot_json) = 7
  AND JSON_LENGTH(oc.evidence_json) = 3
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.deliveryState')) COLLATE utf8mb4_0900_bin) = 'awaiting_confirmation'
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress')) COLLATE utf8mb4_0900_bin) = 'OBJECT'
  AND JSON_LENGTH(oc.evidence_json, '$.originalAddress') = 7
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.postalCode')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.postalCode')) COLLATE utf8mb4_0900_bin)) = 8
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.postalCode')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^0-9]'
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin)) = 2
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin) = upper((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin))
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^A-Z]'
  AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.city')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.city')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.city')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.city')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.neighborhood')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.neighborhood')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.neighborhood')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.neighborhood')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.street')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.street')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.street')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.street')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.number')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.number')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.number')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.number')) COLLATE utf8mb4_0900_bin))
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.complement')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.complement')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.complement')) COLLATE utf8mb4_0900_bin))
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress')) COLLATE utf8mb4_0900_bin) = 'OBJECT'
  AND JSON_LENGTH(oc.evidence_json, '$.presentedAddress') = 7
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.postalCode')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.postalCode')) COLLATE utf8mb4_0900_bin)) = 8
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.postalCode')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^0-9]'
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.state')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.state')) COLLATE utf8mb4_0900_bin)) = 2
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.state')) COLLATE utf8mb4_0900_bin) = upper((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.state')) COLLATE utf8mb4_0900_bin))
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.state')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^A-Z]'
  AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.city')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.city')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.city')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.city')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.neighborhood')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.neighborhood')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.neighborhood')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.neighborhood')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.street')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.street')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.street')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.street')) COLLATE utf8mb4_0900_bin)) AND
    (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.number')) COLLATE utf8mb4_0900_bin) = 'STRING'
    AND CHAR_LENGTH(trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.number')) COLLATE utf8mb4_0900_bin))) > 0
    AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.number')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.number')) COLLATE utf8mb4_0900_bin))
  AND (JSON_TYPE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.complement')) COLLATE utf8mb4_0900_bin) = 'STRING'
  AND (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.complement')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.presentedAddress.complement')) COLLATE utf8mb4_0900_bin))
  AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.postalCode')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.state')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.city')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.neighborhood')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.street')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.number')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin)
  = (JSON_UNQUOTE(JSON_EXTRACT(oc.evidence_json, '$.originalAddress.complement')) COLLATE utf8mb4_0900_bin) ELSE 0 END) = 1
    AND is_canonical_timestamp(a.started_at) = 1
    AND is_canonical_timestamp(d.returned_at) = 1
    AND is_canonical_timestamp(oc.classified_at) = 1
    AND oc.classified_at <= CAST(CURRENT_TIMESTAMP AS CHAR)
    AND (SELECT COUNT(*) FROM delivery_occurrences same
      WHERE same.delivery_attempt_id = a.id AND same.type = 'address_problem') = 1
    AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.event_type = 'order_collected') = a.attempt_number
    AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.id > collected.id
        AND same.event_type = 'address_problem') = 1
    AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.id > collected.id
        AND same.event_type = 'occurrence_classified') = 1
    AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.id > collected.id
        AND same.event_type = 'return_reported') = 1
    AND (SELECT COUNT(*) FROM delivery_events same
      WHERE same.delivery_id = d.id AND same.id > collected.id
        AND same.event_type = 'return_confirmed') = 1
    AND a.started_at <= collected.occurred_at AND collected.id < arrived.id
    AND collected.occurred_at <= arrived.occurred_at AND arrived.id < problem.id
    AND arrived.occurred_at <= problem.occurred_at AND problem.id < classified.id
    AND problem.occurred_at <= classified.occurred_at AND classified.id < reported.id
    AND classified.occurred_at <= reported.occurred_at AND reported.id < confirmed.id
    AND reported.occurred_at <= confirmed.occurred_at
    AND NOT EXISTS (SELECT 1 FROM delivery_occurrences conflict
      WHERE conflict.delivery_attempt_id = a.id AND conflict.id <> oc.id)
    AND NOT EXISTS (SELECT 1 FROM delivery_events conflict
      WHERE conflict.delivery_id = d.id AND conflict.id > collected.id
        AND conflict.event_type IN ('recipient_absent', 'recipient_refused', 'confirmation_failed',
          'delivery_completed', 'client_cancelled_after_pickup', 'temporary_external_obstruction',
          'courier_failed_after_pickup', 'courier_failed_before_pickup'))
              AND d.id = NEW.delivery_id AND o.id = NEW.order_id AND o.payment_status = 'paid'))))
    ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid financial entry kind';
  END IF;
END$$

CREATE TRIGGER financial_entry_delivery_order_insert
BEFORE INSERT ON financial_entries FOR EACH ROW
BEGIN
  IF NEW.delivery_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM deliveries d WHERE d.id = NEW.delivery_id AND d.order_id = NEW.order_id
    ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'financial entry delivery does not belong to order';
  END IF;
END$$

CREATE TRIGGER financial_entry_valid_amount_insert
BEFORE INSERT ON financial_entries FOR EACH ROW
BEGIN
  IF NEW.amount_cents <> FLOOR(NEW.amount_cents)
      OR NEW.amount_cents < 0 OR NEW.amount_cents > 9007199254740991 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'financial amount must be safe integer cents';
  END IF;
END$$

CREATE TRIGGER financial_entry_payment_owner_insert
BEFORE INSERT ON financial_entries FOR EACH ROW
BEGIN
  IF NEW.entry_type = 'payment' AND NEW.reason <> 'order_adjustment' AND NOT EXISTS (
      SELECT 1 FROM orders o JOIN users client ON client.id = o.client_id
      WHERE o.id = NEW.order_id AND client.role = 'client'
        AND NEW.party_user_id = o.client_id AND NEW.party_company_id IS NULL
        AND ((NEW.component = 'products' AND NEW.amount_cents = o.items_total_cents)
          OR (NEW.component = 'freight' AND o.freight_total_cents IS NOT NULL
              AND NEW.amount_cents = o.freight_total_cents))
    ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'payment does not match order and client';
  END IF;
END$$

CREATE TRIGGER financial_entry_payment_state_insert
BEFORE INSERT ON financial_entries FOR EACH ROW
BEGIN
  IF NEW.entry_type = 'payment' AND NOT EXISTS (
      SELECT 1 FROM orders o
      WHERE o.id = NEW.order_id AND o.payment_status = 'paid'
        AND is_canonical_timestamp(o.payment_paid_at) = 1
    ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'payment requires paid order with valid timestamp';
  END IF;
END$$

CREATE TRIGGER financial_entry_one_payment_component_insert
BEFORE INSERT ON financial_entries FOR EACH ROW
BEGIN
  IF NEW.entry_type = 'payment' AND NEW.reason <> 'order_adjustment' AND EXISTS (
      SELECT 1 FROM financial_entries existing
      WHERE existing.order_id = NEW.order_id AND existing.entry_type = 'payment'
        AND existing.component = NEW.component
    ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'payment component already recorded';
  END IF;
END$$

CREATE TRIGGER financial_entry_refund_owner_insert
BEFORE INSERT ON financial_entries FOR EACH ROW
BEGIN
  IF NEW.entry_type = 'refund' AND NOT EXISTS (
      SELECT 1 FROM orders o JOIN users client ON client.id = o.client_id
      JOIN financial_entries payment ON payment.order_id = o.id
        AND payment.entry_type = 'payment' AND payment.component = NEW.component
      WHERE o.id = NEW.order_id AND client.role = 'client'
        AND NEW.party_user_id = o.client_id AND NEW.party_company_id IS NULL
    ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'refund does not match paid order component and client';
  END IF;
END$$

CREATE TRIGGER financial_entry_over_refund_insert
BEFORE INSERT ON financial_entries FOR EACH ROW
BEGIN
  IF NEW.entry_type = 'refund' AND (
      COALESCE((SELECT SUM(amount_cents) FROM financial_entries
        WHERE order_id = NEW.order_id AND entry_type = 'refund'
          AND component = NEW.component), 0) + NEW.amount_cents
    ) > COALESCE((SELECT SUM(amount_cents) FROM financial_entries
      WHERE order_id = NEW.order_id AND entry_type = 'payment'
        AND component = NEW.component), 0) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'refund exceeds effectively paid component';
  END IF;
END$$

CREATE TRIGGER financial_entry_distribution_owner_insert
BEFORE INSERT ON financial_entries FOR EACH ROW
BEGIN
  IF NEW.entry_type = 'distribution' AND NOT EXISTS (
      SELECT 1 FROM deliveries d JOIN orders o ON o.id = d.order_id
      WHERE d.id = NEW.delivery_id AND o.id = NEW.order_id
        AND EXISTS (SELECT 1 FROM financial_entries payment
          WHERE payment.order_id = o.id AND payment.entry_type = 'payment'
            AND payment.component = 'freight')
        AND (
          (NEW.party_type = 'company' AND NEW.reason = 'delivery_completed'
            AND d.status = 'completed' AND NEW.party_company_id = o.company_id)
          OR (NEW.party_type = 'ermes' AND NEW.reason = 'delivery_completed'
            AND d.status = 'completed')
          OR (NEW.reason IN ('recipient_absent', 'recipient_refused', 'address_problem')
            AND d.status = 'returned' AND d.return_reason = NEW.reason
            AND d.returned_at IS NOT NULL
            AND ((NEW.party_type = 'company' AND NEW.party_company_id = o.company_id)
              OR (NEW.party_type = 'ermes')
              OR (NEW.party_type = 'courier' AND EXISTS (
                SELECT 1 FROM delivery_attempts a
                JOIN users courier ON courier.id = a.courier_id
                  AND courier.role = 'courier' AND courier.company_id = o.company_id
                JOIN couriers profile ON profile.user_id = courier.id
                WHERE a.delivery_id = d.id AND a.courier_id = NEW.party_user_id
                  AND a.status = 'closed_unsuccessfully' AND a.end_nature = 'terminal'
                  AND a.end_reason = NEW.reason
                  AND a.id = (SELECT latest.id FROM delivery_attempts latest
                    WHERE latest.delivery_id = d.id ORDER BY latest.attempt_number DESC LIMIT 1)))))
          OR (NEW.party_type = 'courier' AND EXISTS (
            SELECT 1 FROM users courier
            WHERE courier.id = NEW.party_user_id AND courier.role = 'courier'
              AND courier.company_id = o.company_id
              AND (
                (NEW.reason = 'delivery_completed' AND d.status = 'completed'
                  AND (d.courier_id = courier.id OR EXISTS (
                    SELECT 1 FROM delivery_events completed
                    WHERE completed.delivery_id = d.id
                      AND completed.event_type = 'delivery_completed'
                      AND completed.actor_user_id = courier.id)))
                OR (NEW.reason = 'client_cancelled_after_pickup'
                  AND d.status IN ('returning', 'awaiting_return_confirmation', 'returned')
                  AND (d.courier_id = courier.id OR EXISTS (
                    SELECT 1 FROM delivery_events operated
                    WHERE operated.delivery_id = d.id AND operated.actor_user_id = courier.id
                      AND operated.event_type IN ('order_collected', 'return_reported'))))
              )
          ))
        )
    ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'distribution beneficiary does not match delivery';
  END IF;
END$$

CREATE TRIGGER financial_entry_one_distribution_party_insert
BEFORE INSERT ON financial_entries FOR EACH ROW
BEGIN
  IF NEW.entry_type = 'distribution' AND EXISTS (
      SELECT 1 FROM financial_entries existing
      WHERE existing.delivery_id = NEW.delivery_id AND existing.entry_type = 'distribution'
        AND existing.reason = NEW.reason AND existing.party_type = NEW.party_type
        AND COALESCE(existing.party_user_id, -1) = COALESCE(NEW.party_user_id, -1)
        AND COALESCE(existing.party_company_id, -1) = COALESCE(NEW.party_company_id, -1)
    ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'distribution for beneficiary already recorded';
  END IF;
END$$

CREATE TRIGGER financial_entry_distribution_limit_insert
BEFORE INSERT ON financial_entries FOR EACH ROW
BEGIN
  IF NEW.entry_type = 'distribution' AND (
      COALESCE((SELECT SUM(amount_cents) FROM financial_entries
        WHERE delivery_id = NEW.delivery_id AND entry_type = 'distribution'
          AND reason = NEW.reason), 0) + NEW.amount_cents
    ) > COALESCE((SELECT SUM(amount_cents) FROM financial_entries
      WHERE order_id = NEW.order_id AND entry_type = 'payment'
        AND component = 'freight'), 0) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'distribution exceeds effectively paid freight';
  END IF;
END$$

CREATE TRIGGER financial_entries_append_only_update
BEFORE UPDATE ON financial_entries FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'financial entries are append-only';
END$$

CREATE TRIGGER financial_entries_append_only_delete
BEFORE DELETE ON financial_entries FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'financial entries are append-only';
END$$

CREATE TRIGGER users_company_profile_insert
BEFORE INSERT ON users FOR EACH ROW
BEGIN
  IF NOT COALESCE(((NEW.role = 'company' AND NEW.company_id IS NOT NULL
        AND NEW.company_profile IN ('RESPONSAVEL', 'ATENDENTE'))
        OR (NEW.role <> 'company' AND NEW.company_profile IS NULL)), 0) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid company profile';
  END IF;
END$$

CREATE TRIGGER users_company_profile_update
BEFORE UPDATE ON users FOR EACH ROW
BEGIN
  IF (NOT (NEW.role <=> OLD.role) OR NOT (NEW.company_id <=> OLD.company_id) OR NOT (NEW.company_profile <=> OLD.company_profile)) AND (NOT COALESCE(((NEW.role = 'company' AND NEW.company_id IS NOT NULL
        AND NEW.company_profile IN ('RESPONSAVEL', 'ATENDENTE'))
        OR (NEW.role <> 'company' AND NEW.company_profile IS NULL)), 0)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid company profile';
  END IF;
END$$

CREATE TRIGGER company_audit_events_actor_insert
BEFORE INSERT ON company_audit_events FOR EACH ROW
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users actor WHERE actor.id = NEW.actor_user_id
        AND actor.role = 'company' AND actor.company_id = NEW.company_id
        AND actor.company_profile IN ('RESPONSAVEL', 'ATENDENTE')
        AND (NEW.action = 'order_confirmed' OR actor.company_profile = 'RESPONSAVEL')) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid company audit actor';
  END IF;
END$$

CREATE TRIGGER company_audit_events_entity_insert
BEFORE INSERT ON company_audit_events FOR EACH ROW
BEGIN
  IF NOT (
        (NEW.action = 'company_user_created' AND NEW.entity_type = 'user'
          AND EXISTS (SELECT 1 FROM users target WHERE target.id = NEW.entity_id
            AND target.role = 'company' AND target.company_id = NEW.company_id))
        OR (NEW.action = 'courier_created' AND NEW.entity_type = 'user'
          AND EXISTS (SELECT 1 FROM users target JOIN couriers c ON c.user_id = target.id
            WHERE target.id = NEW.entity_id AND target.role = 'courier'
              AND target.company_id = NEW.company_id))
        OR (NEW.action = 'order_confirmed' AND NEW.entity_type = 'order'
          AND EXISTS (SELECT 1 FROM orders target WHERE target.id = NEW.entity_id
            AND target.company_id = NEW.company_id AND target.status = 'confirmed'))
        OR (NEW.action IN ('product_created', 'product_availability_changed')
          AND NEW.entity_type = 'product'
          AND EXISTS (SELECT 1 FROM products target WHERE target.id = NEW.entity_id
            AND target.company_id = NEW.company_id))
        OR (NEW.action = 'freight_config_changed' AND NEW.entity_type = 'freight_config'
          AND NEW.entity_id = NEW.company_id AND EXISTS
            (SELECT 1 FROM freight_configs target WHERE target.company_id = NEW.company_id))
      ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid company audit entity';
  END IF;
END$$

CREATE TRIGGER company_audit_events_append_only_update
BEFORE UPDATE ON company_audit_events FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'company audit events are append-only';
END$$

CREATE TRIGGER company_audit_events_append_only_delete
BEFORE DELETE ON company_audit_events FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'company audit events are append-only';
END$$

CREATE TRIGGER company_audit_actor_identity_update
BEFORE UPDATE ON users FOR EACH ROW
BEGIN
  IF (NOT (NEW.role <=> OLD.role) OR NOT (NEW.company_id <=> OLD.company_id)) AND (EXISTS (SELECT 1 FROM company_audit_events audit
        WHERE audit.actor_user_id = OLD.id
          AND (NEW.role <> 'company' OR NOT (NEW.company_id <=> audit.company_id)))) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'company audit actor identity is immutable';
  END IF;
END$$

CREATE TRIGGER delivery_occurrences_attempt_insert
BEFORE INSERT ON delivery_occurrences FOR EACH ROW
BEGIN
  IF NEW.delivery_attempt_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM delivery_attempts attempt
      WHERE attempt.id = NEW.delivery_attempt_id AND attempt.delivery_id = NEW.delivery_id
    ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'delivery occurrence attempt does not belong to delivery';
  END IF;
END$$

CREATE TRIGGER delivery_occurrences_attempt_update
BEFORE UPDATE ON delivery_occurrences FOR EACH ROW
BEGIN
  IF NEW.delivery_attempt_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM delivery_attempts attempt
      WHERE attempt.id = NEW.delivery_attempt_id AND attempt.delivery_id = NEW.delivery_id
    ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'delivery occurrence attempt does not belong to delivery';
  END IF;
END$$

CREATE TRIGGER delivery_occurrences_report_immutable
BEFORE UPDATE ON delivery_occurrences FOR EACH ROW
BEGIN
  IF NOT (NEW.delivery_id <=> OLD.delivery_id)
      OR NOT (NEW.delivery_attempt_id <=> OLD.delivery_attempt_id)
      OR NOT (NEW.type <=> OLD.type)
      OR NOT (NEW.description <=> OLD.description)
      OR NOT (NEW.reported_by_user_id <=> OLD.reported_by_user_id)
      OR NOT (NEW.reported_at <=> OLD.reported_at)
      OR NOT (NEW.evidence_json <=> OLD.evidence_json) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'delivery occurrence report is immutable';
  END IF;
END$$

CREATE TRIGGER delivery_occurrences_classification_final
BEFORE UPDATE ON delivery_occurrences FOR EACH ROW
BEGIN
  IF OLD.responsibility IS NOT NULL THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'delivery occurrence classification is final';
  END IF;
END$$

CREATE TRIGGER delivery_occurrences_delete_forbidden
BEFORE DELETE ON delivery_occurrences FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'delivery occurrence cannot be deleted';
END$$

CREATE TRIGGER revalidation_cycle_insert
BEFORE INSERT ON delivery_revalidations FOR EACH ROW
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM deliveries d
      JOIN orders o ON o.id = d.order_id
      JOIN delivery_attempts a ON a.id = NEW.delivery_attempt_id AND a.delivery_id = d.id
      JOIN delivery_occurrences oc ON oc.id = NEW.occurrence_id AND oc.delivery_id = d.id
        AND oc.delivery_attempt_id = a.id AND oc.type = 'temporary_external_obstruction'
      JOIN users receiver ON receiver.id = NEW.received_by_user_id
        AND receiver.role = 'company' AND receiver.company_id = o.company_id
      WHERE d.id = NEW.delivery_id AND d.status = 'awaiting_revalidation' AND d.courier_id IS NULL
        AND d.returned_at IS NOT NULL AND d.return_reported_at IS NOT NULL
        AND a.status = 'closed_unsuccessfully' AND a.end_nature = 'recoverable'
        AND a.end_reason = 'temporary_external_obstruction'
        AND a.attempt_number = (SELECT MAX(latest.attempt_number) FROM delivery_attempts latest
          WHERE latest.delivery_id = d.id)
        AND NOT EXISTS(SELECT 1 FROM delivery_attempts open WHERE open.delivery_id = d.id
          AND open.status IN ('active', 'returning'))
    ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid revalidation cycle or receiver';
  END IF;
END$$

CREATE TRIGGER revalidation_receipt_immutable
BEFORE UPDATE ON delivery_revalidations FOR EACH ROW
BEGIN
  IF NOT (NEW.id <=> OLD.id) OR NOT (NEW.delivery_id <=> OLD.delivery_id)
      OR NOT (NEW.delivery_attempt_id <=> OLD.delivery_attempt_id) OR NOT (NEW.occurrence_id <=> OLD.occurrence_id)
      OR NOT (NEW.received_by_user_id <=> OLD.received_by_user_id) OR NOT (NEW.received_at <=> OLD.received_at)
      OR OLD.verified_at IS NOT NULL THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'revalidation receipt and completed verification are immutable';
  END IF;
END$$

CREATE TRIGGER revalidation_verifier_insert
BEFORE INSERT ON delivery_revalidations FOR EACH ROW
BEGIN
  IF NEW.verified_by_user_id IS NOT NULL THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'revalidation must start pending';
  END IF;
END$$

CREATE TRIGGER revalidation_verifier_update
BEFORE UPDATE ON delivery_revalidations FOR EACH ROW
BEGIN
  IF NEW.verified_by_user_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM deliveries d JOIN orders o ON o.id = d.order_id
      JOIN users u ON u.id = NEW.verified_by_user_id AND u.role = 'company' AND u.company_id = o.company_id
      WHERE d.id = NEW.delivery_id AND d.status = 'awaiting_revalidation'
        AND NOT EXISTS(SELECT 1 FROM delivery_attempts a WHERE a.delivery_id = d.id AND a.status IN ('active','returning'))
    ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid revalidation verifier';
  END IF;
END$$

CREATE TRIGGER revalidation_delete_forbidden
BEFORE DELETE ON delivery_revalidations FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'revalidation cannot be deleted';
END$$

CREATE TRIGGER system_address_resolution_insert
BEFORE INSERT ON system_address_resolutions FOR EACH ROW
BEGIN
  IF NOT EXISTS (SELECT 1 FROM deliveries d JOIN orders o ON o.id = d.order_id
        JOIN delivery_attempts a ON a.id = NEW.delivery_attempt_id AND a.delivery_id = d.id
        JOIN delivery_occurrences oc ON oc.id = NEW.occurrence_id AND oc.delivery_id = d.id
          AND oc.delivery_attempt_id = a.id AND oc.type = 'address_problem'
          AND oc.responsibility = 'SISTEMA'
        JOIN users receiver ON receiver.id = NEW.received_by_user_id
          AND receiver.role = 'company' AND receiver.company_id = o.company_id
        WHERE d.id = NEW.delivery_id AND d.status = 'awaiting_revalidation'
          AND d.courier_id IS NULL AND d.return_reason = 'address_problem'
          AND d.returned_at IS NOT NULL AND d.return_reported_at IS NOT NULL
          AND a.status = 'closed_unsuccessfully' AND a.end_nature = 'recoverable'
          AND a.end_reason = 'address_problem'
          AND NOT EXISTS (SELECT 1 FROM delivery_attempts open WHERE open.delivery_id = d.id
            AND open.status IN ('active', 'returning'))) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid system address resolution cycle';
  END IF;
END$$

CREATE TRIGGER system_address_resolution_update
BEFORE UPDATE ON system_address_resolutions FOR EACH ROW
BEGIN
  IF OLD.resolution <> 'pending' OR NOT (NEW.id <=> OLD.id)
        OR NOT (NEW.delivery_id <=> OLD.delivery_id)
        OR NOT (NEW.delivery_attempt_id <=> OLD.delivery_attempt_id)
        OR NOT (NEW.occurrence_id <=> OLD.occurrence_id)
        OR NOT (NEW.received_by_user_id <=> OLD.received_by_user_id)
        OR NOT (NEW.received_at <=> OLD.received_at)
        OR NEW.resolution NOT IN ('corrected', 'persistent')
        OR NOT EXISTS (SELECT 1 FROM deliveries d JOIN orders o ON o.id = d.order_id
          JOIN users resolver ON resolver.id = NEW.resolved_by_user_id
            AND resolver.role = 'company' AND resolver.company_id = o.company_id
          WHERE d.id = NEW.delivery_id AND d.status = 'awaiting_revalidation'
            AND d.courier_id IS NULL AND o.status = 'confirmed'
            AND NOT EXISTS (SELECT 1 FROM delivery_attempts open WHERE open.delivery_id = d.id
              AND open.status IN ('active', 'returning'))) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid system address resolution';
  END IF;
END$$

CREATE TRIGGER system_address_resolution_delete
BEFORE DELETE ON system_address_resolutions FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'system address resolution cannot be deleted';
END$$

CREATE TRIGGER system_address_block_insert
BEFORE INSERT ON system_address_blocks FOR EACH ROW
BEGIN
  IF NOT (CAST(NEW.canonical_address_json AS BINARY) <=> CAST(CONCAT('{', '"postalCode":', JSON_QUOTE((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)), ',"state":', JSON_QUOTE((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin)), ',"city":', JSON_QUOTE((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin)), ',"neighborhood":', JSON_QUOTE((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)), ',"street":', JSON_QUOTE((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin)), ',"number":', JSON_QUOTE((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin)), ',"complement":', JSON_QUOTE((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin)), '}') AS BINARY))
        OR NOT EXISTS (SELECT 1 FROM system_address_resolutions r
        JOIN deliveries d ON d.id = r.delivery_id JOIN orders o ON o.id = d.order_id
        WHERE r.id = NEW.source_resolution_id AND r.resolution = 'persistent'
          AND d.status = 'returned' AND d.return_reason = 'address_problem'
          AND (CASE WHEN json_valid(NEW.canonical_address_json) = 1 AND json_valid(o.destination_snapshot_json) = 1 THEN
    ((json_type(NEW.canonical_address_json) COLLATE utf8mb4_0900_bin) = 'OBJECT'
    AND JSON_LENGTH(NEW.canonical_address_json) = 7
    AND (JSON_TYPE(JSON_EXTRACT(NEW.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin))
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) = 8
    AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^0-9]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin)) = 2
    AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^A-Z]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin)) > 0 AND (json_type(o.destination_snapshot_json) COLLATE utf8mb4_0900_bin) = 'OBJECT'
    AND JSON_LENGTH(o.destination_snapshot_json) = 7
    AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin))
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) = 8
    AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^0-9]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin)) = 2
    AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^A-Z]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin)) > 0
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin))
    ELSE 0 END) = 1) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid persistent system address block';
  END IF;
END$$

CREATE TRIGGER system_address_block_update
BEFORE UPDATE ON system_address_blocks FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'system address block is immutable';
END$$

CREATE TRIGGER system_address_block_delete
BEFORE DELETE ON system_address_blocks FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'system address block cannot be deleted';
END$$

CREATE TRIGGER system_address_block_order_confirmation
BEFORE UPDATE ON orders FOR EACH ROW
BEGIN
  IF (NOT (NEW.status <=> OLD.status)) AND (NEW.status = 'confirmed' AND EXISTS (SELECT 1 FROM system_address_blocks block
        WHERE (CASE WHEN json_valid(block.canonical_address_json) = 1 AND json_valid(NEW.destination_snapshot_json) = 1 THEN
    ((json_type(block.canonical_address_json) COLLATE utf8mb4_0900_bin) = 'OBJECT'
    AND JSON_LENGTH(block.canonical_address_json) = 7
    AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin))
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) = 8
    AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^0-9]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin)) = 2
    AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^A-Z]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin)) > 0 AND (json_type(NEW.destination_snapshot_json) COLLATE utf8mb4_0900_bin) = 'OBJECT'
    AND JSON_LENGTH(NEW.destination_snapshot_json) = 7
    AND (JSON_TYPE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin))
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) = 8
    AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^0-9]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin)) = 2
    AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^A-Z]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin)) > 0
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin))
    ELSE 0 END) = 1
          AND block.cleared_at IS NULL)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'system cannot process blocked address';
  END IF;
END$$

CREATE TRIGGER system_address_block_order_payment
BEFORE UPDATE ON orders FOR EACH ROW
BEGIN
  IF (NOT (NEW.payment_status <=> OLD.payment_status)) AND (NEW.payment_status = 'paid' AND EXISTS (SELECT 1 FROM system_address_blocks block
        WHERE (CASE WHEN json_valid(block.canonical_address_json) = 1 AND json_valid(NEW.destination_snapshot_json) = 1 THEN
    ((json_type(block.canonical_address_json) COLLATE utf8mb4_0900_bin) = 'OBJECT'
    AND JSON_LENGTH(block.canonical_address_json) = 7
    AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin))
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) = 8
    AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^0-9]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin)) = 2
    AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^A-Z]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin)) > 0 AND (json_type(NEW.destination_snapshot_json) COLLATE utf8mb4_0900_bin) = 'OBJECT'
    AND JSON_LENGTH(NEW.destination_snapshot_json) = 7
    AND (JSON_TYPE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin))
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) = 8
    AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^0-9]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin)) = 2
    AND (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^A-Z]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin)) > 0
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(NEW.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin))
    ELSE 0 END) = 1
          AND block.cleared_at IS NULL)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'system cannot process blocked address';
  END IF;
END$$

CREATE TRIGGER system_address_block_delivery_insert
BEFORE INSERT ON deliveries FOR EACH ROW
BEGIN
  IF EXISTS (SELECT 1 FROM orders o JOIN system_address_blocks block
        ON (CASE WHEN json_valid(block.canonical_address_json) = 1 AND json_valid(o.destination_snapshot_json) = 1 THEN
    ((json_type(block.canonical_address_json) COLLATE utf8mb4_0900_bin) = 'OBJECT'
    AND JSON_LENGTH(block.canonical_address_json) = 7
    AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(block.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin))
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) = 8
    AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^0-9]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin)) = 2
    AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^A-Z]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin)) > 0 AND (json_type(o.destination_snapshot_json) COLLATE utf8mb4_0900_bin) = 'OBJECT'
    AND JSON_LENGTH(o.destination_snapshot_json) = 7
    AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin)) AND (JSON_TYPE(JSON_EXTRACT(o.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin) = 'STRING'
      AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin) = trim((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin))
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin)) = 8
    AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^0-9]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin)) = 2
    AND (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) NOT REGEXP '[^A-Z]'
    AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin)) > 0 AND CHAR_LENGTH((JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin)) > 0
      AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.postalCode')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.state')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.state')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.city')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.city')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.neighborhood')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.street')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.street')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.number')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.number')) COLLATE utf8mb4_0900_bin) AND (JSON_UNQUOTE(JSON_EXTRACT(block.canonical_address_json, '$.complement')) COLLATE utf8mb4_0900_bin) = (JSON_UNQUOTE(JSON_EXTRACT(o.destination_snapshot_json, '$.complement')) COLLATE utf8mb4_0900_bin))
    ELSE 0 END) = 1
          AND block.cleared_at IS NULL WHERE o.id = NEW.order_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'system cannot process blocked address';
  END IF;
END$$

CREATE TRIGGER adjustment_validation_insert
BEFORE INSERT ON order_adjustment_validations FOR EACH ROW
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM order_adjustments a
      WHERE a.id = NEW.adjustment_id AND a.order_id = NEW.order_id
        AND a.company_id = NEW.company_id AND a.state = 'pending'
        AND a.proposed_items = NEW.proposed_items
        AND a.proposed_subtotal = NEW.proposed_subtotal
        AND a.proposed_weight = NEW.proposed_weight
    ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid adjustment validation';
  END IF;
END$$

CREATE TRIGGER adjustment_validation_no_update
BEFORE UPDATE ON order_adjustment_validations FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'adjustment validation is immutable';
END$$

CREATE TRIGGER adjustment_validation_no_delete
BEFORE DELETE ON order_adjustment_validations FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'adjustment validation is immutable';
END$$

CREATE TRIGGER adjustment_validate_insert
BEFORE INSERT ON order_adjustments FOR EACH ROW
BEGIN
  IF NEW.state <> 'pending' OR NEW.cancelled_at IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM deliveries d JOIN orders o ON o.id = d.order_id
      JOIN users u ON u.id = NEW.proposed_by AND u.role = 'company' AND u.company_id = o.company_id
      WHERE d.id = NEW.delivery_id AND o.id = NEW.order_id AND o.company_id = NEW.company_id
        AND o.status = 'confirmed' AND o.payment_status = 'paid'
        AND is_canonical_timestamp(NEW.created_at) = 1 AND NEW.created_at <= CAST(CURRENT_TIMESTAMP AS CHAR)
        AND o.version = NEW.base_version AND o.items_total_cents = NEW.original_subtotal
        AND (o.freight_total_cents <=> NEW.original_freight)
        AND d.status IN ('available', 'heading_to_pickup', 'awaiting_pickup') AND d.collected_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM delivery_attempts at WHERE at.delivery_id = d.id)
        AND NOT EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = d.id
          AND e.event_type = 'order_collected')) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid adjustment evidence';
  END IF;
END$$

CREATE TRIGGER adjustment_validate_update
BEFORE UPDATE ON order_adjustments FOR EACH ROW
BEGIN
  IF NOT (NEW.id <=> OLD.id) OR NOT (NEW.order_id <=> OLD.order_id)
      OR NOT (NEW.delivery_id <=> OLD.delivery_id) OR NOT (NEW.company_id <=> OLD.company_id)
      OR NOT (NEW.proposed_by <=> OLD.proposed_by) OR NOT (NEW.base_version <=> OLD.base_version)
      OR NOT (NEW.created_at <=> OLD.created_at)
      OR NOT (NEW.original_items <=> OLD.original_items) OR NOT (NEW.proposed_items <=> OLD.proposed_items)
      OR NOT (NEW.original_subtotal <=> OLD.original_subtotal) OR NOT (NEW.proposed_subtotal <=> OLD.proposed_subtotal)
      OR NOT (NEW.original_weight <=> OLD.original_weight) OR NOT (NEW.proposed_weight <=> OLD.proposed_weight)
      OR NOT (NEW.original_freight <=> OLD.original_freight) OR NOT (NEW.proposed_freight <=> OLD.proposed_freight)
      OR OLD.cancelled_at IS NOT NULL
      OR NOT EXISTS (
        SELECT 1 FROM deliveries d JOIN orders o ON o.id = d.order_id
        WHERE d.id = OLD.delivery_id AND o.id = OLD.order_id
          AND (NEW.cancelled_at IS NOT NULL OR o.client_id = NEW.decided_by)
          AND d.status IN ('available', 'heading_to_pickup', 'awaiting_pickup') AND d.collected_at IS NULL
          AND o.status = 'confirmed' AND o.payment_status = 'paid'
          AND ((NEW.state = 'applied' AND o.version = OLD.base_version + 1
                AND o.items_total_cents = OLD.proposed_subtotal AND (o.freight_total_cents <=> OLD.proposed_freight))
            OR (NEW.state <> 'applied' AND (NEW.cancelled_at IS NOT NULL
                OR (o.version = OLD.base_version AND o.items_total_cents = OLD.original_subtotal
                  AND (o.freight_total_cents <=> OLD.original_freight)))))
          AND NOT EXISTS (SELECT 1 FROM delivery_attempts at WHERE at.delivery_id = d.id)
          AND NOT EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = d.id
            AND e.event_type = 'order_collected'))
      OR NOT (
        (NEW.cancelled_at IS NOT NULL AND OLD.state IN ('pending', 'awaiting_payment')
          AND NEW.state = OLD.state AND (NEW.decided_by <=> OLD.decided_by)
          AND (NEW.decided_at <=> OLD.decided_at) AND (NEW.applied_at <=> OLD.applied_at)
          AND (NEW.paid_at <=> OLD.paid_at) AND (NEW.freight_payment_at <=> OLD.freight_payment_at)
          AND is_canonical_timestamp(NEW.cancelled_at) = 1
          AND NEW.cancelled_at BETWEEN COALESCE(OLD.decided_at, OLD.created_at) AND CURRENT_TIMESTAMP)
        OR (NEW.cancelled_at IS NULL AND is_canonical_timestamp(NEW.decided_at) = 1
          AND NEW.decided_at BETWEEN OLD.created_at AND CURRENT_TIMESTAMP
          AND (NEW.applied_at IS NULL OR (is_canonical_timestamp(NEW.applied_at) = 1
            AND NEW.applied_at BETWEEN NEW.decided_at AND CURRENT_TIMESTAMP))
          AND ((OLD.state = 'pending' AND NEW.state = 'rejected')
            OR (OLD.state = 'pending' AND NEW.state = 'awaiting_payment'
              AND (OLD.proposed_subtotal > OLD.original_subtotal
                OR OLD.proposed_freight > OLD.original_freight))
            OR (OLD.state = 'pending' AND NEW.state = 'applied'
              AND OLD.proposed_subtotal <= OLD.original_subtotal
              AND NOT (OLD.proposed_freight > OLD.original_freight)
              AND NEW.paid_at IS NULL AND NEW.freight_payment_at IS NULL)
            OR (OLD.state = 'awaiting_payment' AND NEW.state = 'applied'
              AND (NEW.decided_at <=> OLD.decided_at)
              AND (OLD.proposed_subtotal > OLD.original_subtotal) = (NEW.paid_at IS NOT NULL)
              AND (OLD.proposed_freight > OLD.original_freight) = (NEW.freight_payment_at IS NOT NULL)
              AND (NEW.freight_payment_at IS NULL OR NEW.freight_payment_at = NEW.applied_at))))) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid adjustment transition';
  END IF;
END$$

CREATE TRIGGER adjustment_no_delete
BEFORE DELETE ON order_adjustments FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'adjustment history is retained';
END$$

CREATE TRIGGER adjustment_blocks_attempt
BEFORE INSERT ON delivery_attempts FOR EACH ROW
BEGIN
  IF EXISTS (SELECT 1 FROM order_adjustments a WHERE a.delivery_id = NEW.delivery_id
      AND a.state IN ('pending', 'awaiting_payment') AND a.cancelled_at IS NULL)
      OR EXISTS (SELECT 1 FROM product_unavailability_closures c WHERE c.delivery_id = NEW.delivery_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'adjustment blocks delivery attempt';
  END IF;
END$$

CREATE TRIGGER adjustment_blocks_delivery_progress
BEFORE UPDATE ON deliveries FOR EACH ROW
BEGIN
  IF (NOT (NEW.status <=> OLD.status) OR NOT (NEW.collected_at <=> OLD.collected_at) OR NOT (NEW.courier_id <=> OLD.courier_id) OR NOT (NEW.accepted_at <=> OLD.accepted_at)) AND ((NOT (NEW.status <=> OLD.status) OR NOT (NEW.collected_at <=> OLD.collected_at)
        OR NOT (NEW.courier_id <=> OLD.courier_id) OR NOT (NEW.accepted_at <=> OLD.accepted_at))
      AND EXISTS (SELECT 1 FROM order_adjustments a WHERE a.delivery_id = OLD.id
        AND a.state IN ('pending', 'awaiting_payment') AND a.cancelled_at IS NULL)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'adjustment blocks delivery progress';
  END IF;
END$$

CREATE TRIGGER adjustment_blocks_collection_event
BEFORE INSERT ON delivery_events FOR EACH ROW
BEGIN
  IF NEW.event_type = 'order_collected' AND (
      EXISTS (SELECT 1 FROM order_adjustments a WHERE a.delivery_id = NEW.delivery_id
        AND a.state IN ('pending', 'awaiting_payment') AND a.cancelled_at IS NULL)
      OR EXISTS (SELECT 1 FROM product_unavailability_closures c WHERE c.delivery_id = NEW.delivery_id)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'adjustment blocks collection';
  END IF;
END$$

CREATE TRIGGER product_closure_validate
BEFORE INSERT ON product_unavailability_closures FOR EACH ROW
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM deliveries d JOIN orders o ON o.id = d.order_id
      JOIN users u ON u.id = NEW.actor_id
      WHERE d.id = NEW.delivery_id AND d.status = 'cancelled' AND d.courier_id IS NULL
        AND d.collected_at IS NULL AND d.completed_at IS NULL AND d.return_reason IS NULL
        AND d.return_reported_at IS NULL AND d.returned_at IS NULL AND o.status = 'confirmed'
        AND d.cancelled_at = NEW.occurred_at AND is_canonical_timestamp(NEW.occurred_at) = 1
        AND NOT EXISTS (SELECT 1 FROM order_adjustments a WHERE a.delivery_id = d.id
          AND a.state IN ('pending', 'awaiting_payment') AND a.cancelled_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM delivery_attempts at WHERE at.delivery_id = d.id)
        AND NOT EXISTS (SELECT 1 FROM delivery_events e WHERE e.delivery_id = d.id
          AND e.event_type = 'order_collected')
        AND ((NEW.origin = 'company_no_adjustment' AND u.role = 'company' AND u.company_id = o.company_id)
          OR (NEW.origin = 'client_rejected' AND u.id = o.client_id AND EXISTS (
            SELECT 1 FROM order_adjustments a WHERE a.id = NEW.adjustment_id AND a.delivery_id = d.id
              AND a.state = 'rejected' AND a.decided_by = u.id AND a.decided_at = NEW.occurred_at)))) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid product unavailability closure';
  END IF;
END$$

CREATE TRIGGER adjustment_events_no_update
BEFORE UPDATE ON delivery_events FOR EACH ROW
BEGIN
  IF OLD.event_type REGEXP '^order_adjustment_' OR NEW.event_type REGEXP '^order_adjustment_'
      OR (OLD.event_type = 'product_unavailable' AND EXISTS (
        SELECT 1 FROM product_unavailability_closures c WHERE c.delivery_id = OLD.delivery_id)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'adjustment evidence is append-only';
  END IF;
END$$

CREATE TRIGGER adjustment_events_no_delete
BEFORE DELETE ON delivery_events FOR EACH ROW
BEGIN
  IF OLD.event_type REGEXP '^order_adjustment_'
      OR (OLD.event_type = 'product_unavailable' AND EXISTS (
        SELECT 1 FROM product_unavailability_closures c WHERE c.delivery_id = OLD.delivery_id)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'adjustment evidence is append-only';
  END IF;
END$$

CREATE TRIGGER product_closure_final
BEFORE UPDATE ON deliveries FOR EACH ROW
BEGIN
  IF (NOT (NEW.status <=> OLD.status) OR NOT (NEW.collected_at <=> OLD.collected_at) OR NOT (NEW.courier_id <=> OLD.courier_id) OR NOT (NEW.cancelled_at <=> OLD.cancelled_at)) AND ((NEW.status <> 'cancelled' OR NEW.collected_at IS NOT NULL
        OR NEW.courier_id IS NOT NULL OR NOT (NEW.cancelled_at <=> OLD.cancelled_at))
      AND EXISTS (SELECT 1 FROM product_unavailability_closures c WHERE c.delivery_id = OLD.id)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'product unavailability closure is final';
  END IF;
END$$

CREATE TRIGGER product_closure_no_update
BEFORE UPDATE ON product_unavailability_closures FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'closure evidence is append-only';
END$$

CREATE TRIGGER product_closure_no_delete
BEFORE DELETE ON product_unavailability_closures FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'closure evidence is append-only';
END$$

CREATE TRIGGER tracking_period_identity_update
BEFORE UPDATE ON delivery_tracking_periods FOR EACH ROW
BEGIN
  IF NOT (NEW.id <=> OLD.id) OR NOT (NEW.delivery_id <=> OLD.delivery_id)
        OR NOT (NEW.courier_id <=> OLD.courier_id) OR NOT (NEW.started_at <=> OLD.started_at)
        OR (OLD.ended_at IS NOT NULL AND
          (NOT (NEW.ended_at <=> OLD.ended_at) OR NOT (NEW.end_kind <=> OLD.end_kind))) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'tracking period identity is immutable';
  END IF;
END$$

CREATE TRIGGER tracking_period_delete
BEFORE DELETE ON delivery_tracking_periods FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'tracking periods are retained';
END$$

CREATE TRIGGER tracking_period_end_after_positions
BEFORE UPDATE ON delivery_tracking_periods FOR EACH ROW
BEGIN
  IF (NOT (NEW.ended_at <=> OLD.ended_at)) AND (NEW.ended_at IS NOT NULL AND EXISTS (
        SELECT 1 FROM delivery_tracking_positions
        WHERE period_id = OLD.id AND captured_at > NEW.ended_at
      )) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'tracking period ends before a position';
  END IF;
END$$

CREATE TRIGGER tracking_period_authorized_insert
BEFORE INSERT ON delivery_tracking_periods FOR EACH ROW
BEGIN
  IF NOT EXISTS (
        SELECT 1 FROM deliveries d JOIN orders o ON o.id = d.order_id
        JOIN users u ON u.id = NEW.courier_id
        WHERE d.id = NEW.delivery_id AND d.courier_id = NEW.courier_id
          AND d.status IN ('heading_to_pickup', 'in_transit', 'returning')
          AND (d.status = 'heading_to_pickup' OR EXISTS (
            SELECT 1 FROM delivery_attempts a WHERE a.delivery_id = d.id
              AND a.courier_id = NEW.courier_id
              AND a.status = CASE d.status WHEN 'in_transit' THEN 'active' ELSE 'returning' END
          ))
          AND u.role = 'courier' AND u.status = 'active' AND u.company_id = o.company_id
      ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'tracking period requires current courier';
  END IF;
END$$

CREATE TRIGGER tracking_period_delivery_update
AFTER UPDATE ON deliveries FOR EACH ROW
BEGIN
  IF (NOT (NEW.status <=> OLD.status) OR NOT (NEW.courier_id <=> OLD.courier_id)) AND (NOT (OLD.status <=> NEW.status) OR NOT (OLD.courier_id <=> NEW.courier_id)) THEN
    UPDATE delivery_tracking_periods
          SET ended_at = GREATEST(CONCAT(DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%dT%H:%i:%s.'), LEFT(DATE_FORMAT(UTC_TIMESTAMP(3), '%f'), 3), 'Z'), started_at,
                COALESCE((SELECT max(captured_at) FROM delivery_tracking_positions
                  WHERE period_id = delivery_tracking_periods.id), started_at)),
              end_kind = CASE WHEN (NEW.courier_id <=> OLD.courier_id)
                AND NEW.status IN ('awaiting_pickup', 'awaiting_confirmation',
                  'awaiting_return_confirmation', 'awaiting_revalidation')
                THEN 'paused' ELSE 'ended' END
          WHERE delivery_id = NEW.id AND ended_at IS NULL
            AND (NEW.status NOT IN ('heading_to_pickup', 'in_transit', 'returning')
              OR NOT (NEW.courier_id <=> courier_id));
        INSERT INTO delivery_tracking_periods (delivery_id, courier_id, started_at)
          SELECT NEW.id, NEW.courier_id, CONCAT(DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%dT%H:%i:%s.'), LEFT(DATE_FORMAT(UTC_TIMESTAMP(3), '%f'), 3), 'Z')
          FROM orders o JOIN users u ON u.id = NEW.courier_id
          WHERE o.id = NEW.order_id AND u.role = 'courier'
            AND u.status = 'active' AND u.company_id = o.company_id
            AND NEW.status IN ('heading_to_pickup', 'in_transit', 'returning')
            AND (NEW.status = 'heading_to_pickup' OR EXISTS (
              SELECT 1 FROM delivery_attempts a WHERE a.delivery_id = NEW.id
                AND a.courier_id = NEW.courier_id
                AND a.status = CASE NEW.status WHEN 'in_transit' THEN 'active' ELSE 'returning' END
            ))
            AND NOT EXISTS (SELECT 1 FROM delivery_tracking_periods
              WHERE delivery_id = NEW.id AND ended_at IS NULL);
  END IF;
END$$

CREATE TRIGGER tracking_position_current_period_insert
BEFORE INSERT ON delivery_tracking_positions FOR EACH ROW
BEGIN
  IF NOT EXISTS (
        SELECT 1 FROM delivery_tracking_periods p
        JOIN deliveries d ON d.id = p.delivery_id
        JOIN orders o ON o.id = d.order_id
        JOIN users u ON u.id = p.courier_id
        WHERE p.id = NEW.period_id AND p.delivery_id = NEW.delivery_id
          AND p.courier_id = NEW.courier_id AND p.ended_at IS NULL
          AND NEW.captured_at >= p.started_at
          AND NEW.captured_at <= CONCAT(DATE_FORMAT(UTC_TIMESTAMP(3) + INTERVAL 30 SECOND, '%Y-%m-%dT%H:%i:%s.'), LEFT(DATE_FORMAT(UTC_TIMESTAMP(3), '%f'), 3), 'Z')
          AND d.id = NEW.delivery_id AND d.courier_id = NEW.courier_id
          AND d.status IN ('heading_to_pickup', 'in_transit', 'returning')
          AND (d.status = 'heading_to_pickup' OR EXISTS (
            SELECT 1 FROM delivery_attempts a WHERE a.delivery_id = d.id
              AND a.courier_id = NEW.courier_id
              AND a.status = CASE d.status WHEN 'in_transit' THEN 'active' ELSE 'returning' END
          ))
          AND u.role = 'courier' AND u.status = 'active' AND u.company_id = o.company_id
      ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'tracking period is not currently authorized';
  END IF;
END$$

CREATE TRIGGER tracking_positions_append_only_update
BEFORE UPDATE ON delivery_tracking_positions FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'tracking positions are append-only';
END$$

CREATE TRIGGER tracking_positions_append_only_delete
BEFORE DELETE ON delivery_tracking_positions FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'tracking positions are append-only';
END$$

CREATE TRIGGER order_freight_acceptance_valid
BEFORE INSERT ON order_freight_acceptances FOR EACH ROW
BEGIN
  IF NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = NEW.order_id AND o.client_id = NEW.client_id
        AND o.status = 'draft' AND o.version = NEW.version
        AND o.freight_quote_generation = NEW.quote_generation
        AND o.route_snapshot_json = NEW.route_snapshot_json
        AND o.freight_total_cents IS NOT NULL) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid freight acceptance';
  END IF;
END$$

CREATE TRIGGER order_freight_acceptance_no_update
BEFORE UPDATE ON order_freight_acceptances FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'freight acceptance is immutable';
END$$

CREATE TRIGGER order_freight_acceptance_no_delete
BEFORE DELETE ON order_freight_acceptances FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'freight acceptance is immutable';
END$$

CREATE TRIGGER accepted_order_freight_identity
BEFORE UPDATE ON orders FOR EACH ROW
BEGIN
  IF (NOT (NEW.freight_quote_required <=> OLD.freight_quote_required) OR NOT (NEW.freight_quote_generation <=> OLD.freight_quote_generation)) AND (EXISTS (SELECT 1 FROM order_freight_acceptances a WHERE a.order_id = OLD.id)
      AND (NEW.freight_quote_required <> OLD.freight_quote_required
        OR NEW.freight_quote_generation < OLD.freight_quote_generation
        OR (OLD.status <> 'draft' AND NEW.freight_quote_generation <> OLD.freight_quote_generation))) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid accepted freight identity';
  END IF;
END$$

CREATE TRIGGER order_submission_valid_insert
BEFORE INSERT ON order_submissions FOR EACH ROW
BEGIN
  IF NOT EXISTS (SELECT 1 FROM orders o JOIN users u ON u.id = o.client_id
      WHERE o.id = NEW.order_id AND o.status = 'draft' AND o.version = NEW.version
        AND u.role = 'client' AND u.id = NEW.submitted_by_user_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid order submission';
  END IF;
END$$

CREATE TRIGGER order_rejection_valid_insert
BEFORE INSERT ON order_rejections FOR EACH ROW
BEGIN
  IF NOT EXISTS (SELECT 1 FROM orders o JOIN users u ON u.company_id = o.company_id
      WHERE o.id = NEW.order_id AND o.company_id = NEW.company_id
        AND o.status = 'draft' AND o.version = NEW.version AND u.id = NEW.actor_user_id
        AND u.role = 'company' AND u.status = 'active'
        AND u.company_profile IN ('RESPONSAVEL', 'ATENDENTE')
        AND o.payment_status = 'pending' AND o.confirmed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.order_id = o.id)
        AND NOT EXISTS (SELECT 1 FROM financial_entries f WHERE f.order_id = o.id)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid order rejection';
  END IF;
END$$

CREATE TRIGGER order_rejection_final
BEFORE UPDATE ON orders FOR EACH ROW
BEGIN
  IF OLD.status = 'rejected' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'order rejection is final';
  END IF;
END$$

CREATE TRIGGER order_rejection_status
BEFORE UPDATE ON orders FOR EACH ROW
BEGIN
  IF (NOT (NEW.status <=> OLD.status)) AND ((NEW.status = 'rejected' AND NOT EXISTS
      (SELECT 1 FROM order_rejections r WHERE r.order_id = NEW.id AND r.version = NEW.version))
      OR (NEW.status <> 'rejected' AND EXISTS
      (SELECT 1 FROM order_rejections r WHERE r.order_id = NEW.id))) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'inconsistent order rejection';
  END IF;
END$$

CREATE TRIGGER rejected_order_no_delivery
BEFORE INSERT ON deliveries FOR EACH ROW
BEGIN
  IF EXISTS (SELECT 1 FROM order_rejections WHERE order_id = NEW.order_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rejected order cannot create delivery';
  END IF;
END$$

CREATE TRIGGER rejected_order_no_finance
BEFORE INSERT ON financial_entries FOR EACH ROW
BEGIN
  IF EXISTS (SELECT 1 FROM order_rejections WHERE order_id = NEW.order_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rejected order cannot create financial entries';
  END IF;
END$$

CREATE TRIGGER order_rejection_actor_identity
BEFORE UPDATE ON users FOR EACH ROW
BEGIN
  IF (NOT (NEW.role <=> OLD.role) OR NOT (NEW.company_id <=> OLD.company_id)) AND (EXISTS (SELECT 1 FROM order_rejections r WHERE r.actor_user_id = OLD.id
      AND (NEW.role <> 'company' OR NOT (NEW.company_id <=> r.company_id)))) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rejection actor identity is immutable';
  END IF;
END$$

CREATE TRIGGER rejected_order_items_INSERT
BEFORE INSERT ON order_items FOR EACH ROW
BEGIN
  IF EXISTS (SELECT 1 FROM order_rejections
        WHERE order_id = NEW.order_id
        ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rejected order items are immutable';
  END IF;
END$$

CREATE TRIGGER rejected_order_items_UPDATE
BEFORE UPDATE ON order_items FOR EACH ROW
BEGIN
  IF EXISTS (SELECT 1 FROM order_rejections
        WHERE order_id = NEW.order_id
        OR order_id = OLD.order_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rejected order items are immutable';
  END IF;
END$$

CREATE TRIGGER rejected_order_items_DELETE
BEFORE DELETE ON order_items FOR EACH ROW
BEGIN
  IF EXISTS (SELECT 1 FROM order_rejections
        WHERE order_id = OLD.order_id
        ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rejected order items are immutable';
  END IF;
END$$

CREATE TRIGGER order_submissions_immutable_UPDATE
BEFORE UPDATE ON order_submissions FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'commercial evidence is immutable';
END$$

CREATE TRIGGER order_submissions_immutable_DELETE
BEFORE DELETE ON order_submissions FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'commercial evidence is immutable';
END$$

CREATE TRIGGER order_rejections_immutable_UPDATE
BEFORE UPDATE ON order_rejections FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'commercial evidence is immutable';
END$$

CREATE TRIGGER order_rejections_immutable_DELETE
BEFORE DELETE ON order_rejections FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'commercial evidence is immutable';
END$$

CREATE TRIGGER product_changes_no_update
BEFORE UPDATE ON product_changes FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'immutable product change';
END$$

CREATE TRIGGER product_changes_no_delete
BEFORE DELETE ON product_changes FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'immutable product change';
END$$

CREATE TRIGGER archived_product_insert
BEFORE INSERT ON products FOR EACH ROW
BEGIN
  IF NEW.archived_at IS NOT NULL AND NEW.is_available<>0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'archived product unavailable';
  END IF;
END$$

CREATE TRIGGER archived_product_unavailable
BEFORE UPDATE ON products FOR EACH ROW
BEGIN
  IF NEW.archived_at IS NOT NULL AND NEW.is_available <> 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'archived product unavailable';
  END IF;
END$$

CREATE TRIGGER draft_cancellation_valid
BEFORE INSERT ON draft_cancellations FOR EACH ROW
BEGIN
  IF NOT EXISTS (SELECT 1 FROM orders o WHERE o.id=NEW.order_id AND o.client_id=NEW.client_id
        AND o.status='draft' AND o.version=NEW.version AND o.payment_status='pending'
        AND NOT EXISTS(SELECT 1 FROM order_submissions s WHERE s.order_id=o.id AND s.version=o.version)
        AND NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.order_id=o.id)
        AND NOT EXISTS(SELECT 1 FROM financial_entries f WHERE f.order_id=o.id)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid draft cancellation';
  END IF;
END$$

CREATE TRIGGER cancelled_draft_frozen
BEFORE UPDATE ON orders FOR EACH ROW
BEGIN
  IF EXISTS(SELECT 1 FROM draft_cancellations WHERE order_id=OLD.id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cancelled draft is final';
  END IF;
END$$

CREATE TRIGGER draft_cancellation_UPDATE
BEFORE UPDATE ON draft_cancellations FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'immutable cancellation';
END$$

CREATE TRIGGER draft_cancellation_DELETE
BEFORE DELETE ON draft_cancellations FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'immutable cancellation';
END$$

CREATE TRIGGER cancelled_draft_deliveries
BEFORE INSERT ON deliveries FOR EACH ROW
BEGIN
  IF EXISTS(SELECT 1 FROM draft_cancellations WHERE order_id=NEW.order_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cancelled draft';
  END IF;
END$$

CREATE TRIGGER cancelled_draft_financial_entries
BEFORE INSERT ON financial_entries FOR EACH ROW
BEGIN
  IF EXISTS(SELECT 1 FROM draft_cancellations WHERE order_id=NEW.order_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cancelled draft';
  END IF;
END$$

CREATE TRIGGER cancelled_draft_order_submissions
BEFORE INSERT ON order_submissions FOR EACH ROW
BEGIN
  IF EXISTS(SELECT 1 FROM draft_cancellations WHERE order_id=NEW.order_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cancelled draft';
  END IF;
END$$

CREATE TRIGGER cancelled_draft_order_items
BEFORE INSERT ON order_items FOR EACH ROW
BEGIN
  IF EXISTS(SELECT 1 FROM draft_cancellations WHERE order_id=NEW.order_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cancelled draft';
  END IF;
END$$

CREATE TRIGGER cancelled_draft_order_chat_messages
BEFORE INSERT ON order_chat_messages FOR EACH ROW
BEGIN
  IF EXISTS(SELECT 1 FROM draft_cancellations WHERE order_id=NEW.order_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cancelled draft';
  END IF;
END$$

CREATE TRIGGER cancelled_items_UPDATE
BEFORE UPDATE ON order_items FOR EACH ROW
BEGIN
  IF EXISTS(SELECT 1 FROM draft_cancellations WHERE order_id=OLD.order_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cancelled draft';
  END IF;
END$$

CREATE TRIGGER cancelled_items_DELETE
BEFORE DELETE ON order_items FOR EACH ROW
BEGIN
  IF EXISTS(SELECT 1 FROM draft_cancellations WHERE order_id=OLD.order_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cancelled draft';
  END IF;
END$$

CREATE TRIGGER delivery_chat_valid
BEFORE INSERT ON delivery_chat_messages FOR EACH ROW
BEGIN
  IF NOT EXISTS(SELECT 1 FROM deliveries d JOIN orders o ON o.id=d.order_id JOIN delivery_events e ON e.delivery_id=d.id
        WHERE d.id=NEW.delivery_id AND e.id=NEW.assignment_id AND e.event_type='delivery_accepted'
        AND e.actor_user_id=d.courier_id AND d.status NOT IN ('completed','cancelled','returned')
        AND NEW.sender_id IN (o.client_id,d.courier_id)
        AND e.id=(SELECT MAX(x.id) FROM delivery_events x WHERE x.delivery_id=d.id AND x.event_type='delivery_accepted')) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid delivery chat participant';
  END IF;
END$$

CREATE TRIGGER delivery_chat_UPDATE
BEFORE UPDATE ON delivery_chat_messages FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'immutable delivery chat';
END$$

CREATE TRIGGER delivery_chat_DELETE
BEFORE DELETE ON delivery_chat_messages FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'immutable delivery chat';
END$$

-- InnoDB não executa triggers dos filhos ao aplicar ON DELETE CASCADE.
CREATE TRIGGER delivery_retained_evidence_delete
BEFORE DELETE ON deliveries FOR EACH ROW
BEGIN
  IF EXISTS (SELECT 1 FROM delivery_occurrences WHERE delivery_id = OLD.id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'delivery occurrence cannot be deleted';
  END IF;
  IF EXISTS (SELECT 1 FROM delivery_events WHERE delivery_id = OLD.id
    AND event_type REGEXP '^order_adjustment_') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'adjustment evidence is append-only';
  END IF;
END$$

DELIMITER ;
