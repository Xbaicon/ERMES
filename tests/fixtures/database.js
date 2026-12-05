// SQL auxiliar dos testes de integração. As rotas usam diretamente src/database.js.
import { db as applicationDb } from "../../src/database.js";
export { transaction, seedDevelopmentData } from "../../src/database.js";

function mysqlForeignKeyViolations() {
  const keys = applicationDb.prepare(`SELECT table_name AS child, constraint_name AS keyName,
    column_name AS childColumn, referenced_table_name AS parent, referenced_column_name AS parentColumn
    FROM information_schema.key_column_usage WHERE table_schema=DATABASE()
    AND referenced_table_name IS NOT NULL ORDER BY table_name, constraint_name, ordinal_position`).all();
  const groups = Map.groupBy(keys, key => key.child + "." + key.keyName);
  const failures = [];
  for (const columns of groups.values()) {
    const { child, parent, keyName } = columns[0];
    const join = columns.map(key => `c.\`${key.childColumn}\`=p.\`${key.parentColumn}\``).join(" AND ");
    const required = columns.map(key => `c.\`${key.childColumn}\` IS NOT NULL`).join(" AND ");
    const orphan = applicationDb.prepare(`SELECT 1 FROM \`${child}\` c WHERE ${required}
      AND NOT EXISTS (SELECT 1 FROM \`${parent}\` p WHERE ${join}) LIMIT 1`).get();
    if (orphan) failures.push({ table: child, constraint: keyName });
  }
  return failures;
}

function integrityCheck() {
  const tables = applicationDb.prepare("SHOW TABLES").all().map(row => Object.values(row)[0]);
  const rows = applicationDb.prepare("CHECK TABLE " + tables.map(table => `\`${table}\``).join(", ")).all();
  return { integrity_check: rows.length === tables.length && rows.every(row => row.Msg_text === "OK")
    ? "ok" : JSON.stringify(rows) };
}

function prepare(sql) {
  if (/^PRAGMA foreign_key_check$/i.test(sql)) return { all: mysqlForeignKeyViolations };
  if (/^PRAGMA integrity_check$/i.test(sql)) return { get: integrityCheck };
  if (/^PRAGMA foreign_keys$/i.test(sql)) sql = "SELECT @@foreign_key_checks AS foreign_keys";
  const info = /^PRAGMA table_info\((\w+)\)/i.exec(sql);
  if (info) sql = `SELECT column_name AS name FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='${info[1]}' ORDER BY ordinal_position`;
  const foreign = /^PRAGMA foreign_key_list\((\w+)\)/i.exec(sql);
  if (foreign) sql = `SELECT k.referenced_table_name AS \`table\`, k.column_name AS \`from\`,
    k.referenced_column_name AS \`to\`, r.delete_rule AS on_delete FROM information_schema.key_column_usage k
    JOIN information_schema.referential_constraints r USING (constraint_schema, table_name, constraint_name)
    WHERE k.table_schema=DATABASE() AND k.table_name='${foreign[1]}'`;
  if (/FROM sqlite_(?:master|schema)/i.test(sql)) {
    const catalog = /type\s*=\s*'table'/i.test(sql)
      ? "(SELECT table_name AS name, 'table' AS type FROM information_schema.tables WHERE table_schema=DATABASE()) catalog"
      : `(SELECT trigger_name AS name, 'trigger' AS type, event_object_table AS tbl_name, action_order AS creation_order,
        CONCAT('CREATE TRIGGER ', trigger_name, ' ', action_timing, ' ', event_manipulation, ' ON ',
        event_object_table, ' FOR EACH ROW ', action_statement) AS \`sql\` FROM information_schema.triggers
        WHERE trigger_schema=DATABASE()) catalog`;
    sql = sql.replace(/\bsql\b/i, "`sql`").replace(/FROM sqlite_(?:master|schema)/i, "FROM " + catalog);
    if (/^SELECT name, `sql`/i.test(sql)) sql += " ORDER BY creation_order";
  }
  sql = sql.replace(/datetime\(\?, \?\)/gi, "DATE_FORMAT(DATE_ADD(?, INTERVAL CAST(SUBSTRING_INDEX(?, ' ', 1) AS SIGNED) SECOND), '%Y-%m-%d %H:%i:%s')")
    .replace(/idempotency_key \|\| ('[^']*')/g, "CONCAT(idempotency_key, $1)");
  return applicationDb.prepare(sql);
}

function exec(sql) {
  if (/^CREATE TRIGGER[\s\S]*? FOR EACH ROW/i.test(sql.trim())) return applicationDb.exec(sql);
  // Cada caso tem seu próprio schema descartável, inclusive as tabelas e triggers de auditoria.
  const statements = sql.trim().split(/;\s*(?=CREATE |RELEASE |DROP TRIGGER )/i);
  if (statements.length > 1) { for (const statement of statements) exec(statement); return; }
  sql = sql.trim().replace(/CREATE TEMP (TABLE|TRIGGER)/i, "CREATE $1").replace(/ ON main\./i, " ON ")
    .replace(/DROP TRIGGER temp\./i, "DROP TRIGGER ").replace(/id INTEGER PRIMARY KEY/i, "id BIGINT AUTO_INCREMENT PRIMARY KEY")
    .replace(/^RELEASE (?!SAVEPOINT)/i, "RELEASE SAVEPOINT ");
  const trigger = /^CREATE TRIGGER (\w+)\s+(BEFORE|AFTER) (INSERT|UPDATE|DELETE)(?: OF [\w, ]+)? ON (\w+)\s+(?:WHEN ([\s\S]*?)\s+)?BEGIN\s*([\s\S]*?);?\s*END;?$/i.exec(sql);
  if (trigger) {
    const [, name, timing, operation, table, condition, body] = trigger;
    const action = body.replace(/SELECT RAISE\(ABORT,\s*('[^']*')\)/i, "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT=$1")
      .replace(/SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT=('.*?') WHERE (NOT EXISTS \([\s\S]*?\));/i,
        "IF $2 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT=$1; END IF;")
      .replace(/SELECT RAISE\(ABORT,\s*('[^']*')\)/gi, "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT=$1");
    sql = `CREATE TRIGGER ${name} ${timing} ${operation} ON ${table} FOR EACH ROW BEGIN
      ${condition ? `IF ${condition} THEN ${action}; END IF` : action}; END`;
  }
  return applicationDb.exec(sql);
}

export const db = process.env.ERMES_DB_ENGINE === "mysql"
  ? { ...applicationDb, prepare, exec } : applicationDb;
