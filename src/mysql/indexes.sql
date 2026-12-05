CREATE INDEX delivery_attempts_delivery
    ON delivery_attempts(delivery_id, attempt_number);

CREATE INDEX delivery_attempts_courier
    ON delivery_attempts(courier_id, id);

CREATE UNIQUE INDEX one_open_attempt_per_delivery ON delivery_attempts (((CASE WHEN status IN ('active', 'returning') THEN delivery_id END)));

CREATE UNIQUE INDEX one_active_delivery_per_courier ON deliveries (((CASE WHEN courier_id IS NOT NULL AND status NOT IN ('completed', 'cancelled', 'returned') THEN courier_id END)));

CREATE INDEX order_chat_messages_order
    ON order_chat_messages(order_id, id);

CREATE INDEX financial_entries_order ON financial_entries(order_id, id);

CREATE INDEX financial_entries_delivery ON financial_entries(delivery_id, id);

CREATE INDEX financial_entries_party_user
    ON financial_entries(party_type, party_user_id, id);

CREATE INDEX financial_entries_party_company
    ON financial_entries(party_type, party_company_id, id);

CREATE INDEX company_audit_events_company_id_id
      ON company_audit_events(company_id, id);

CREATE UNIQUE INDEX company_audit_one_order_confirmation ON company_audit_events (((CASE WHEN action = 'order_confirmed' THEN entity_id END)));

CREATE INDEX delivery_occurrences_delivery
    ON delivery_occurrences(delivery_id, reported_at, id);

CREATE INDEX delivery_occurrences_attempt
    ON delivery_occurrences(delivery_attempt_id, id);

CREATE UNIQUE INDEX one_pending_revalidation_per_delivery ON delivery_revalidations (((CASE WHEN verified_at IS NULL THEN delivery_id END)));

CREATE UNIQUE INDEX one_pending_system_address_per_delivery ON system_address_resolutions (((CASE WHEN resolution = 'pending' THEN delivery_id END)));

CREATE INDEX system_address_blocks_canonical ON system_address_blocks(canonical_address_json(191), cleared_at);

CREATE UNIQUE INDEX order_adjustments_open ON order_adjustments (((CASE WHEN state IN ('pending', 'awaiting_payment') AND cancelled_at IS NULL THEN delivery_id END)));

CREATE UNIQUE INDEX order_adjustments_applied_version ON order_adjustments (((CASE WHEN state = 'applied' THEN order_id END)), ((CASE WHEN state = 'applied' THEN base_version END)));

CREATE UNIQUE INDEX one_open_tracking_period_per_delivery ON delivery_tracking_periods (((CASE WHEN ended_at IS NULL THEN delivery_id END)));

CREATE INDEX tracking_periods_delivery
      ON delivery_tracking_periods(delivery_id, id);

CREATE INDEX tracking_positions_history
      ON delivery_tracking_positions(delivery_id, captured_at, id);

CREATE INDEX tracking_positions_period
      ON delivery_tracking_positions(period_id, captured_at, id);
