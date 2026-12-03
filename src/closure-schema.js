export function evolveClosureSchema(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare('PRAGMA table_info(products)').all().some(c => c.name === 'archived_at')) db.exec('ALTER TABLE products ADD COLUMN archived_at TEXT');
    db.exec(`
      CREATE TABLE IF NOT EXISTS product_changes(id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id),actor_id INTEGER NOT NULL REFERENCES users(id), before_json TEXT NOT NULL, after_json TEXT NOT NULL, changed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TRIGGER IF NOT EXISTS product_changes_no_update BEFORE UPDATE ON product_changes BEGIN SELECT RAISE(ABORT,'immutable product change'); END;
      CREATE TRIGGER IF NOT EXISTS product_changes_no_delete BEFORE DELETE ON product_changes BEGIN SELECT RAISE(ABORT,'immutable product change'); END;
      CREATE TRIGGER IF NOT EXISTS archived_product_insert BEFORE INSERT ON products WHEN NEW.archived_at IS NOT NULL AND NEW.is_available<>0 BEGIN SELECT RAISE(ABORT,'archived product unavailable'); END;
      CREATE TRIGGER IF NOT EXISTS archived_product_unavailable BEFORE UPDATE ON products
      WHEN NEW.archived_at IS NOT NULL AND NEW.is_available <> 0
      BEGIN SELECT RAISE(ABORT, 'archived product unavailable'); END;
      CREATE TABLE IF NOT EXISTS draft_cancellations (
        order_id INTEGER PRIMARY KEY REFERENCES orders(id),
        client_id INTEGER NOT NULL REFERENCES users(id), version INTEGER NOT NULL,
        cancelled_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TRIGGER IF NOT EXISTS draft_cancellation_valid BEFORE INSERT ON draft_cancellations
      WHEN NOT EXISTS (SELECT 1 FROM orders o WHERE o.id=NEW.order_id AND o.client_id=NEW.client_id
        AND o.status='draft' AND o.version=NEW.version AND o.payment_status='pending'
        AND NOT EXISTS(SELECT 1 FROM order_submissions s WHERE s.order_id=o.id AND s.version=o.version)
        AND NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.order_id=o.id)
        AND NOT EXISTS(SELECT 1 FROM financial_entries f WHERE f.order_id=o.id))
      BEGIN SELECT RAISE(ABORT, 'invalid draft cancellation'); END;
      CREATE TRIGGER IF NOT EXISTS cancelled_draft_frozen BEFORE UPDATE ON orders
      WHEN EXISTS(SELECT 1 FROM draft_cancellations WHERE order_id=OLD.id)
      BEGIN SELECT RAISE(ABORT, 'cancelled draft is final'); END;
    `);
    for (const action of ['UPDATE','DELETE']) db.exec(`CREATE TRIGGER IF NOT EXISTS draft_cancellation_${action} BEFORE ${action} ON draft_cancellations BEGIN SELECT RAISE(ABORT,'immutable cancellation'); END;`);
    for (const table of ['deliveries','financial_entries','order_submissions','order_items','order_chat_messages']) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS cancelled_draft_${table} BEFORE INSERT ON ${table}
      WHEN EXISTS(SELECT 1 FROM draft_cancellations WHERE order_id=NEW.order_id)
      BEGIN SELECT RAISE(ABORT,'cancelled draft'); END;`);
    }
    for (const action of ['UPDATE','DELETE']) db.exec(`CREATE TRIGGER IF NOT EXISTS cancelled_items_${action} BEFORE ${action} ON order_items
      WHEN EXISTS(SELECT 1 FROM draft_cancellations WHERE order_id=OLD.order_id)
      BEGIN SELECT RAISE(ABORT,'cancelled draft'); END;`);
    db.exec(`CREATE TABLE IF NOT EXISTS delivery_chat_messages(
      id INTEGER PRIMARY KEY, delivery_id INTEGER NOT NULL REFERENCES deliveries(id),
      assignment_id INTEGER NOT NULL REFERENCES delivery_events(id), sender_id INTEGER NOT NULL REFERENCES users(id),
      content TEXT NOT NULL CHECK(length(trim(content)) BETWEEN 1 AND 2000),created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TRIGGER IF NOT EXISTS delivery_chat_valid BEFORE INSERT ON delivery_chat_messages
      WHEN NOT EXISTS(SELECT 1 FROM deliveries d JOIN orders o ON o.id=d.order_id JOIN delivery_events e ON e.delivery_id=d.id
        WHERE d.id=NEW.delivery_id AND e.id=NEW.assignment_id AND e.event_type='delivery_accepted'
        AND e.actor_user_id=d.courier_id AND d.status NOT IN ('completed','cancelled','returned')
        AND NEW.sender_id IN (o.client_id,d.courier_id)
        AND e.id=(SELECT MAX(x.id) FROM delivery_events x WHERE x.delivery_id=d.id AND x.event_type='delivery_accepted'))
      BEGIN SELECT RAISE(ABORT,'invalid delivery chat participant'); END;`);
    for(const action of ['UPDATE','DELETE']) db.exec(`CREATE TRIGGER IF NOT EXISTS delivery_chat_${action} BEFORE ${action} ON delivery_chat_messages BEGIN SELECT RAISE(ABORT,'immutable delivery chat'); END;`);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
