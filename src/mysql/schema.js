import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";

// O DDL do MySQL faz commit implícito. Registre cada objeto e retome após falha.
export async function initializeSchema(connection) {
  const files = await Promise.all(["tables.sql", "indexes.sql", "triggers.sql", "functions.sql"].map(
    name => readFile(new URL(name, import.meta.url), "utf8")));
  const checksum = createHash("sha256").update(files.join("\n")).digest("hex");
  const [[database]] = await connection.query("SELECT DATABASE() AS name, @@collation_database AS collation");
  if (database.collation !== "utf8mb4_0900_bin") throw new Error("O banco requer utf8mb4_0900_bin.");
  const lockName = "ermes-schema-" + createHash("sha256").update(database.name).digest("hex").slice(0, 40);
  const [[locked]] = await connection.execute("SELECT GET_LOCK(?, 60) AS acquired", [lockName]);
  if (locked.acquired !== 1) throw new Error("Tempo esgotado aguardando a instalação do esquema.");
  try {
    const [tables] = await connection.query("SHOW TABLES");
    if (tables.length && !tables.some(row => Object.values(row)[0] === "ermes_schema")) {
      throw new Error("Use um banco vazio e exclusivo para inicializar o ERMES.");
    }
    await connection.query(`CREATE TABLE IF NOT EXISTS ermes_schema (
      id INTEGER PRIMARY KEY, checksum CHAR(64) NOT NULL, ready BOOLEAN NOT NULL
    ) ENGINE=InnoDB`);
    const [[version]] = await connection.query("SELECT checksum, ready FROM ermes_schema WHERE id=1");
    if (version && version.checksum !== checksum) throw new Error("A versão instalada requer uma migração de esquema.");
    if (version?.ready) return;
    if (!version) await connection.execute("INSERT INTO ermes_schema VALUES (1, ?, false)", [checksum]);
    for (const ddl of files[0].trim().split(/;\s*(?=CREATE TABLE|$)/).filter(Boolean)) await connection.query(ddl);
    const [indexes] = await connection.query("SELECT DISTINCT index_name AS name FROM information_schema.statistics WHERE table_schema=DATABASE()");
    const indexNames = new Set(indexes.map(row => row.name));
    for (const ddl of files[1].trim().split(/;\s*(?=CREATE|$)/).filter(Boolean)) {
      const [, name] = /INDEX (\w+)/.exec(ddl);
      if (!indexNames.has(name)) await connection.query(ddl);
    }
    const [routines] = await connection.query("SELECT routine_name AS name FROM information_schema.routines WHERE routine_schema=DATABASE() AND routine_type='FUNCTION'");
    for (const ddl of routineStatements(files[3])) {
      const [, name] = /CREATE FUNCTION (\w+)/.exec(ddl);
      if (!routines.some(row => row.name === name)) await connection.query(ddl);
    }
    const [triggers] = await connection.query("SELECT trigger_name AS name FROM information_schema.triggers WHERE trigger_schema=DATABASE()");
    const triggerNames = new Set(triggers.map(row => row.name));
    for (const ddl of routineStatements(files[2])) {
      const [, name] = /CREATE TRIGGER (\w+)/.exec(ddl);
      if (!triggerNames.has(name)) await connection.query(ddl);
    }
    await connection.query("UPDATE ermes_schema SET ready=true WHERE id=1");
  } finally {
    await connection.execute("SELECT RELEASE_LOCK(?)", [lockName]);
  }
}

function routineStatements(source) {
  return source.replace(/^DELIMITER .*$/gm, "").trim().split("$$").map(sql => sql.trim()).filter(Boolean);
}
