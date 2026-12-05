CREATE TABLE IF NOT EXISTS companies (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  name LONGTEXT NOT NULL,
  cnpj VARCHAR(255) NOT NULL UNIQUE,
  email VARCHAR(255) NOT NULL,
  phone LONGTEXT,
  address_json LONGTEXT NOT NULL DEFAULT ('{}'),
  status VARCHAR(255) NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'blocked')),
  created_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS users (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  company_id BIGINT,
  role VARCHAR(255) NOT NULL CHECK(role IN ('client', 'company', 'courier', 'platform_admin')),
  company_profile VARCHAR(255),
  full_name LONGTEXT NOT NULL,
  email VARCHAR(255) NOT NULL UNIQUE,
  cpf VARCHAR(255) UNIQUE,
  birth_date VARCHAR(255),
  phone LONGTEXT,
  password_hash VARCHAR(255) NOT NULL,
  status VARCHAR(255) NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'pending', 'blocked')),
  order_blocked_until VARCHAR(255),
  created_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  CHECK(role NOT IN ('company', 'courier') OR company_id IS NOT NULL),
  CHECK(COALESCE((role = 'company' AND company_profile IN ('RESPONSAVEL', 'ATENDENTE'))
      OR (role <> 'company' AND company_profile IS NULL), 0) = 1),
  FOREIGN KEY (company_id) REFERENCES companies(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS couriers (
  user_id BIGINT PRIMARY KEY,
  vehicle_type VARCHAR(255) NOT NULL,
  vehicle_identifier LONGTEXT,
  plate LONGTEXT,
  cnh LONGTEXT,
  is_online BIGINT NOT NULL DEFAULT 0 CHECK(is_online IN (0, 1)),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS client_default_addresses (
  client_id BIGINT PRIMARY KEY,
  postal_code VARCHAR(255) NOT NULL CHECK(CHAR_LENGTH(postal_code) = 8 AND postal_code NOT REGEXP '[^0-9]'),
  state VARCHAR(255) NOT NULL CHECK(CHAR_LENGTH(state) = 2 AND state = upper(state)),
  city LONGTEXT NOT NULL CHECK(CHAR_LENGTH(trim(city)) > 0),
  neighborhood LONGTEXT NOT NULL CHECK(CHAR_LENGTH(trim(neighborhood)) > 0),
  street LONGTEXT NOT NULL CHECK(CHAR_LENGTH(trim(street)) > 0),
  number LONGTEXT NOT NULL CHECK(CHAR_LENGTH(trim(number)) > 0),
  complement LONGTEXT NOT NULL DEFAULT (''),
  updated_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  FOREIGN KEY (client_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS freight_configs (
  company_id BIGINT PRIMARY KEY,
  under_1kg_cents BIGINT NOT NULL DEFAULT 300,
  from_1_to_3kg_cents BIGINT NOT NULL DEFAULT 500,
  from_3_to_8kg_cents BIGINT NOT NULL DEFAULT 900,
  from_8_to_12kg_cents BIGINT NOT NULL DEFAULT 1200,
  per_km_cents BIGINT NOT NULL DEFAULT 50,
  per_minute_cents BIGINT NOT NULL DEFAULT 30,
  max_weight_kg DOUBLE NOT NULL DEFAULT 12,
  updated_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS products (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  company_id BIGINT NOT NULL,
  name LONGTEXT NOT NULL,
  description LONGTEXT,
  price_cents BIGINT NOT NULL CHECK(price_cents >= 0),
  unit_weight_kg DOUBLE NOT NULL CHECK(unit_weight_kg > 0),
  is_available BIGINT NOT NULL DEFAULT 1 CHECK(is_available IN (0, 1)),
  created_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  archived_at VARCHAR(255),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS orders (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  client_id BIGINT NOT NULL,
  company_id BIGINT NOT NULL,
  status VARCHAR(255) NOT NULL DEFAULT 'draft',
  version BIGINT NOT NULL DEFAULT 1 CHECK(version >= 1),
  destination_snapshot_json LONGTEXT,
  recipient_snapshot_json LONGTEXT,
  route_snapshot_json LONGTEXT,
  freight_quote_required BIGINT NOT NULL DEFAULT 0 CHECK(freight_quote_required IN (0, 1)),
  freight_quote_generation BIGINT NOT NULL DEFAULT 0,
  items_total_cents BIGINT NOT NULL DEFAULT 0,
  freight_total_cents BIGINT,
  payment_status VARCHAR(255) NOT NULL DEFAULT 'pending' CHECK(payment_status IN ('pending', 'paid')),
  payment_paid_at VARCHAR(255),
  confirmed_at VARCHAR(255),
  created_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  updated_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  FOREIGN KEY (client_id) REFERENCES users(id),
  FOREIGN KEY (company_id) REFERENCES companies(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS order_items (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  order_id BIGINT NOT NULL,
  product_id BIGINT NOT NULL,
  quantity BIGINT NOT NULL CHECK(quantity > 0),
  unit_price_cents BIGINT NOT NULL CHECK(unit_price_cents >= 0),
  unit_weight_kg DOUBLE NOT NULL CHECK(unit_weight_kg > 0),
  name_snapshot LONGTEXT,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS deliveries (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  order_id BIGINT NOT NULL UNIQUE,
  courier_id BIGINT,
  status VARCHAR(255) NOT NULL DEFAULT 'available',
  confirmation_code_hash VARCHAR(255),
  confirmation_code_ciphertext VARCHAR(255),
  invalid_code_attempts BIGINT NOT NULL DEFAULT 0,
  accepted_at VARCHAR(255),
  collected_at VARCHAR(255),
  completed_at VARCHAR(255),
  cancelled_at VARCHAR(255),
  return_reason LONGTEXT,
  return_reported_at VARCHAR(255),
  returned_at VARCHAR(255),
  last_location_json LONGTEXT,
  created_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  FOREIGN KEY (order_id) REFERENCES orders(id),
  FOREIGN KEY (courier_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS delivery_attempts (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  delivery_id BIGINT NOT NULL,
  attempt_number BIGINT NOT NULL CHECK(attempt_number > 0),
  courier_id BIGINT NOT NULL,
  status VARCHAR(255) NOT NULL CHECK(
      status IN ('active', 'returning', 'completed', 'closed_unsuccessfully')
    ),
  invalid_code_attempts DECIMAL(50,24) NOT NULL DEFAULT 0
      CHECK(invalid_code_attempts IN (0, 1, 2, 3)),
  started_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  ended_at VARCHAR(255),
  end_reason LONGTEXT,
  end_nature VARCHAR(255) CHECK(end_nature IS NULL OR end_nature IN ('recoverable', 'terminal')),
  UNIQUE(delivery_id, attempt_number),
  CHECK(
      (status IN ('active', 'returning') AND ended_at IS NULL
        AND end_reason IS NULL AND end_nature IS NULL)
      OR (status = 'completed' AND ended_at IS NOT NULL
        AND end_reason IS NULL AND end_nature IS NULL)
      OR (status = 'closed_unsuccessfully' AND ended_at IS NOT NULL
        AND end_reason IS NOT NULL AND CHAR_LENGTH(trim(end_reason)) > 0
        AND end_nature IS NOT NULL)
    ),
  FOREIGN KEY (delivery_id) REFERENCES deliveries(id) ON DELETE CASCADE,
  FOREIGN KEY (courier_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS delivery_events (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  delivery_id BIGINT NOT NULL,
  actor_user_id BIGINT,
  event_type VARCHAR(255) NOT NULL,
  details_json LONGTEXT NOT NULL DEFAULT ('{}'),
  occurred_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  FOREIGN KEY (delivery_id) REFERENCES deliveries(id) ON DELETE CASCADE,
  FOREIGN KEY (actor_user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS order_chat_messages (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  order_id BIGINT NOT NULL,
  sender_user_id BIGINT NOT NULL,
  sender_role VARCHAR(255) NOT NULL CHECK(sender_role IN ('client', 'company')),
  content LONGTEXT NOT NULL CHECK(
      CHAR_LENGTH(trim(content)) BETWEEN 1 AND 2000
    ),
  created_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  FOREIGN KEY (order_id) REFERENCES orders(id),
  FOREIGN KEY (sender_user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS financial_entries (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  order_id BIGINT NOT NULL,
  delivery_id BIGINT,
  entry_type VARCHAR(255) NOT NULL CHECK(entry_type IN ('payment', 'refund', 'distribution')),
  component VARCHAR(255) NOT NULL CHECK(component IN ('products', 'freight')),
  party_type VARCHAR(255) NOT NULL CHECK(party_type IN ('client', 'courier', 'company', 'ermes')),
  party_user_id BIGINT,
  party_company_id BIGINT,
  amount_cents DECIMAL(50,24) NOT NULL CHECK(
      amount_cents = FLOOR(amount_cents)
      AND amount_cents >= 0
      AND amount_cents <= 9007199254740991
    ),
  reason LONGTEXT NOT NULL CHECK(CHAR_LENGTH(trim(reason)) > 0),
  idempotency_key VARCHAR(255) NOT NULL UNIQUE CHECK(CHAR_LENGTH(trim(idempotency_key)) > 0),
  occurred_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  CHECK(
      (entry_type = 'payment' AND party_type = 'client')
      OR (entry_type = 'refund' AND party_type = 'client')
      OR (entry_type = 'distribution' AND component = 'freight'
          AND party_type IN ('courier', 'company', 'ermes'))
    ),
  CHECK(
      (party_type IN ('client', 'courier') AND party_user_id IS NOT NULL AND party_company_id IS NULL)
      OR (party_type = 'company' AND party_user_id IS NULL AND party_company_id IS NOT NULL)
      OR (party_type = 'ermes' AND party_user_id IS NULL AND party_company_id IS NULL)
    ),
  FOREIGN KEY (order_id) REFERENCES orders(id),
  FOREIGN KEY (delivery_id) REFERENCES deliveries(id),
  FOREIGN KEY (party_user_id) REFERENCES users(id),
  FOREIGN KEY (party_company_id) REFERENCES companies(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS sessions (
  token_hash VARCHAR(255) PRIMARY KEY,
  user_id BIGINT NOT NULL,
  expires_at VARCHAR(255) NOT NULL,
  created_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS company_audit_events (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  company_id BIGINT NOT NULL,
  actor_user_id BIGINT NOT NULL,
  action VARCHAR(255) NOT NULL CHECK(action IN ('company_user_created', 'order_confirmed',
        'product_created', 'product_availability_changed', 'courier_created', 'freight_config_changed')),
  entity_type VARCHAR(255) NOT NULL CHECK(entity_type IN ('user', 'order', 'product', 'freight_config')),
  entity_id BIGINT NOT NULL,
  details_json LONGTEXT NOT NULL DEFAULT ('{}'),
  created_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (actor_user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS delivery_occurrences (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  delivery_id BIGINT NOT NULL,
  delivery_attempt_id BIGINT,
  type VARCHAR(255) NOT NULL CHECK(type IN (
      'courier_failure_before_pickup',
      'courier_failure_after_pickup',
      'recipient_absent',
      'recipient_refused',
      'confirmation_failed',
      'address_problem',
      'temporary_external_obstruction'
    )),
  description LONGTEXT CHECK(
      description IS NULL OR CHAR_LENGTH(trim(description)) BETWEEN 1 AND 500
    ),
  reported_by_user_id BIGINT NOT NULL,
  reported_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  evidence_json LONGTEXT NOT NULL DEFAULT ('{}'),
  responsibility VARCHAR(255) CHECK(
      responsibility IS NULL OR responsibility IN ('CLIENTE', 'EMPRESA', 'MOTOBOY', 'SISTEMA', 'INDEFINIDO')
    ),
  classified_by_user_id BIGINT,
  classified_at VARCHAR(255),
  analysis_result LONGTEXT CHECK(
      analysis_result IS NULL OR CHAR_LENGTH(trim(analysis_result)) BETWEEN 1 AND 2000
    ),
  CHECK(
      (responsibility IS NULL AND classified_by_user_id IS NULL
        AND classified_at IS NULL AND analysis_result IS NULL)
      OR (responsibility IS NOT NULL AND classified_by_user_id IS NOT NULL
        AND classified_at IS NOT NULL)
    ),
  FOREIGN KEY (delivery_id) REFERENCES deliveries(id) ON DELETE CASCADE,
  FOREIGN KEY (delivery_attempt_id) REFERENCES delivery_attempts(id),
  FOREIGN KEY (reported_by_user_id) REFERENCES users(id),
  FOREIGN KEY (classified_by_user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS delivery_revalidations (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  delivery_id BIGINT NOT NULL,
  delivery_attempt_id BIGINT NOT NULL UNIQUE,
  occurrence_id BIGINT NOT NULL UNIQUE,
  received_by_user_id BIGINT NOT NULL,
  received_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  verified_by_user_id BIGINT,
  verified_at VARCHAR(255),
  verification_result LONGTEXT CHECK(verification_result IS NULL OR CHAR_LENGTH(trim(verification_result)) BETWEEN 1 AND 2000),
  CHECK((verified_by_user_id IS NULL AND verified_at IS NULL AND verification_result IS NULL)
      OR (verified_by_user_id IS NOT NULL AND verified_at IS NOT NULL AND verification_result IS NOT NULL)),
  FOREIGN KEY (delivery_id) REFERENCES deliveries(id),
  FOREIGN KEY (delivery_attempt_id) REFERENCES delivery_attempts(id),
  FOREIGN KEY (occurrence_id) REFERENCES delivery_occurrences(id),
  FOREIGN KEY (received_by_user_id) REFERENCES users(id),
  FOREIGN KEY (verified_by_user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS system_address_resolutions (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  delivery_id BIGINT NOT NULL,
  delivery_attempt_id BIGINT NOT NULL UNIQUE,
  occurrence_id BIGINT NOT NULL UNIQUE,
  received_by_user_id BIGINT NOT NULL,
  received_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  resolution VARCHAR(255) NOT NULL DEFAULT 'pending'
        CHECK(resolution IN ('pending', 'corrected', 'persistent')),
  resolved_by_user_id BIGINT,
  resolved_at VARCHAR(255),
  verification_result LONGTEXT CHECK(verification_result IS NULL
        OR CHAR_LENGTH(trim(verification_result)) BETWEEN 1 AND 2000),
  client_available BIGINT CHECK(client_available IS NULL OR client_available = 1),
  CHECK((resolution = 'pending' AND resolved_by_user_id IS NULL AND resolved_at IS NULL
          AND verification_result IS NULL AND client_available IS NULL)
        OR (resolution = 'corrected' AND resolved_by_user_id IS NOT NULL AND resolved_at IS NOT NULL
          AND verification_result IS NOT NULL AND client_available = 1)
        OR (resolution = 'persistent' AND resolved_by_user_id IS NOT NULL AND resolved_at IS NOT NULL
          AND verification_result IS NOT NULL AND client_available IS NULL)),
  FOREIGN KEY (delivery_id) REFERENCES deliveries(id),
  FOREIGN KEY (delivery_attempt_id) REFERENCES delivery_attempts(id),
  FOREIGN KEY (occurrence_id) REFERENCES delivery_occurrences(id),
  FOREIGN KEY (received_by_user_id) REFERENCES users(id),
  FOREIGN KEY (resolved_by_user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS system_address_blocks (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  source_resolution_id BIGINT NOT NULL UNIQUE,
  canonical_address_json LONGTEXT NOT NULL,
  created_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  cleared_at VARCHAR(255),
  FOREIGN KEY (source_resolution_id) REFERENCES system_address_resolutions(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS order_adjustments (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  order_id BIGINT NOT NULL,
  delivery_id BIGINT NOT NULL,
  company_id BIGINT NOT NULL,
  proposed_by BIGINT NOT NULL,
  base_version BIGINT NOT NULL CHECK(base_version BETWEEN 1 AND 9007199254740990),
  original_items LONGTEXT NOT NULL CHECK(json_valid(original_items)),
  proposed_items LONGTEXT NOT NULL CHECK(json_valid(proposed_items)),
  original_subtotal BIGINT NOT NULL CHECK(original_subtotal BETWEEN 0 AND 9007199254740991),
  proposed_subtotal BIGINT NOT NULL CHECK(proposed_subtotal BETWEEN 0 AND 9007199254740991),
  original_weight DOUBLE NOT NULL CHECK(original_weight > 0 AND original_weight <= 12),
  proposed_weight DOUBLE NOT NULL CHECK(proposed_weight > 0 AND proposed_weight <= 12),
  original_freight BIGINT CHECK(original_freight BETWEEN 0 AND 9007199254740991),
  proposed_freight BIGINT CHECK(proposed_freight BETWEEN 0 AND 9007199254740991),
  state VARCHAR(255) NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'awaiting_payment', 'applied', 'rejected')),
  created_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  decided_by BIGINT,
  decided_at VARCHAR(255),
  applied_at VARCHAR(255),
  paid_at VARCHAR(255),
  freight_payment_at VARCHAR(255),
  cancelled_at VARCHAR(255),
  CHECK((state = 'pending' AND decided_by IS NULL AND decided_at IS NULL)
       OR (state <> 'pending' AND decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CHECK((state = 'applied') = (applied_at IS NOT NULL)),
  CHECK(paid_at IS NULL OR (state = 'applied' AND paid_at = applied_at
      AND proposed_subtotal > original_subtotal)),
  FOREIGN KEY (order_id) REFERENCES orders(id),
  FOREIGN KEY (delivery_id) REFERENCES deliveries(id),
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (proposed_by) REFERENCES users(id),
  FOREIGN KEY (decided_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS order_adjustment_validations (
  adjustment_id BIGINT PRIMARY KEY,
  order_id BIGINT NOT NULL,
  company_id BIGINT NOT NULL,
  proposed_items LONGTEXT NOT NULL CHECK(json_valid(proposed_items)),
  proposed_subtotal BIGINT NOT NULL,
  proposed_weight DOUBLE NOT NULL,
  seal VARCHAR(255) NOT NULL CHECK(CHAR_LENGTH(seal) = 64),
  FOREIGN KEY (adjustment_id) REFERENCES order_adjustments(id),
  FOREIGN KEY (order_id) REFERENCES orders(id),
  FOREIGN KEY (company_id) REFERENCES companies(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS product_unavailability_closures (
  delivery_id BIGINT PRIMARY KEY,
  actor_id BIGINT NOT NULL,
  adjustment_id BIGINT UNIQUE,
  reason LONGTEXT NOT NULL DEFAULT ('PRODUTO_INDISPONIVEL') CHECK(reason = 'PRODUTO_INDISPONIVEL'),
  responsibility VARCHAR(255) NOT NULL DEFAULT 'EMPRESA' CHECK(responsibility = 'EMPRESA'),
  origin VARCHAR(255) NOT NULL CHECK(origin IN ('company_no_adjustment', 'client_rejected')),
  occurred_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  CHECK((origin = 'client_rejected') = (adjustment_id IS NOT NULL)),
  FOREIGN KEY (delivery_id) REFERENCES deliveries(id),
  FOREIGN KEY (actor_id) REFERENCES users(id),
  FOREIGN KEY (adjustment_id) REFERENCES order_adjustments(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS delivery_tracking_periods (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  delivery_id BIGINT NOT NULL,
  courier_id BIGINT NOT NULL,
  started_at VARCHAR(255) NOT NULL,
  ended_at VARCHAR(255),
  end_kind VARCHAR(255) CHECK(end_kind IN ('paused', 'ended')),
  CHECK((ended_at IS NULL AND end_kind IS NULL)
        OR (ended_at IS NOT NULL AND end_kind IS NOT NULL AND ended_at >= started_at)),
  FOREIGN KEY (delivery_id) REFERENCES deliveries(id),
  FOREIGN KEY (courier_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS delivery_tracking_positions (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  delivery_id BIGINT NOT NULL,
  period_id BIGINT NOT NULL,
  courier_id BIGINT NOT NULL,
  latitude DOUBLE NOT NULL CHECK(latitude BETWEEN -90 AND 90),
  longitude DOUBLE NOT NULL CHECK(longitude BETWEEN -180 AND 180),
  accuracy_meters DOUBLE CHECK(accuracy_meters IS NULL OR
        (accuracy_meters >= 0)),
  captured_at VARCHAR(255) NOT NULL CHECK((captured_at REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$' AND DAY(STR_TO_DATE(LEFT(captured_at, 10), '%Y-%m-%d')) > 0)),
  received_at VARCHAR(255) NOT NULL CHECK((received_at REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$' AND DAY(STR_TO_DATE(LEFT(received_at, 10), '%Y-%m-%d')) > 0)),
  UNIQUE(period_id, courier_id, captured_at, latitude, longitude),
  FOREIGN KEY (delivery_id) REFERENCES deliveries(id),
  FOREIGN KEY (period_id) REFERENCES delivery_tracking_periods(id),
  FOREIGN KEY (courier_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS freight_location_candidates (
  token VARCHAR(255) PRIMARY KEY,
  address_json LONGTEXT NOT NULL CHECK(json_valid(address_json)),
  location_json LONGTEXT NOT NULL CHECK(json_valid(location_json)),
  expires_at VARCHAR(255) NOT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS company_freight_locations (
  company_id BIGINT PRIMARY KEY,
  address_json LONGTEXT NOT NULL CHECK(json_valid(address_json)),
  location_json LONGTEXT NOT NULL CHECK(json_valid(location_json)),
  confirmed_by BIGINT NOT NULL,
  confirmed_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (confirmed_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS order_freight_acceptances (
  order_id BIGINT NOT NULL,
  quote_generation BIGINT NOT NULL,
  version BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  route_snapshot_json LONGTEXT NOT NULL CHECK(json_valid(route_snapshot_json)),
  accepted_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  PRIMARY KEY(order_id, quote_generation),
  FOREIGN KEY (order_id) REFERENCES orders(id),
  FOREIGN KEY (client_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS order_submissions (
  order_id BIGINT NOT NULL,
  version BIGINT NOT NULL CHECK(version > 0),
  submitted_by_user_id BIGINT NOT NULL,
  submitted_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  PRIMARY KEY(order_id, version),
  FOREIGN KEY (order_id) REFERENCES orders(id),
  FOREIGN KEY (submitted_by_user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS order_rejections (
  order_id BIGINT PRIMARY KEY,
  version BIGINT NOT NULL,
  company_id BIGINT NOT NULL,
  actor_user_id BIGINT NOT NULL,
  reason LONGTEXT NOT NULL CHECK(CHAR_LENGTH(trim(reason)) BETWEEN 1 AND 500),
  rejected_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  FOREIGN KEY(order_id, version) REFERENCES order_submissions(order_id, version),
  FOREIGN KEY (order_id) REFERENCES orders(id),
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (actor_user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS product_changes (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  product_id BIGINT NOT NULL,
  actor_id BIGINT NOT NULL,
  before_json LONGTEXT NOT NULL,
  after_json LONGTEXT NOT NULL,
  changed_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  FOREIGN KEY (product_id) REFERENCES products(id),
  FOREIGN KEY (actor_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS draft_cancellations (
  order_id BIGINT PRIMARY KEY,
  client_id BIGINT NOT NULL,
  version BIGINT NOT NULL,
  cancelled_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  FOREIGN KEY (order_id) REFERENCES orders(id),
  FOREIGN KEY (client_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS delivery_chat_messages (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  delivery_id BIGINT NOT NULL,
  assignment_id BIGINT NOT NULL,
  sender_id BIGINT NOT NULL,
  content LONGTEXT NOT NULL CHECK(CHAR_LENGTH(trim(content)) BETWEEN 1 AND 2000),
  created_at VARCHAR(255) NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  FOREIGN KEY (delivery_id) REFERENCES deliveries(id),
  FOREIGN KEY (assignment_id) REFERENCES delivery_events(id),
  FOREIGN KEY (sender_id) REFERENCES users(id)
) ENGINE=InnoDB;
