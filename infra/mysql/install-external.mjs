import mysql from "mysql2/promise";
import { mysqlConnectionOptions } from "../../src/mysql/config.js";
import { initializeSchema, verifySchema } from "../../src/mysql/schema.js";

const options = mysqlConnectionOptions({ ...process.env, ERMES_HOSTED: "vercel",
  ERMES_MYSQL_USER: process.env.ERMES_MYSQL_INSTALL_USER || process.env.ERMES_MYSQL_USER,
  MYSQL_PASSWORD: process.env.ERMES_MYSQL_INSTALL_PASSWORD || process.env.MYSQL_PASSWORD });
const connection = await mysql.createConnection(options);
try {
  const [[state]] = await connection.query(`SELECT VERSION() AS version,
    @@default_storage_engine AS engine, @@collation_database AS collation,
    @@log_bin AS binaryLog, @@log_bin_trust_function_creators AS trustCreators`);
  if (!/^8\.4\./.test(state.version) || state.engine !== "InnoDB"
    || state.collation !== "utf8mb4_0900_bin") {
    throw new Error("Exigido MySQL 8.4, InnoDB e utf8mb4_0900_bin.");
  }
  if (state.binaryLog && !state.trustCreators) {
    throw new Error("Binary logging exige log_bin_trust_function_creators=1 antes da instalação.");
  }
  const [[tls]] = await connection.query("SHOW STATUS LIKE 'Ssl_cipher'");
  if (!tls?.Value) throw new Error("Conexão MySQL sem TLS.");
  await initializeSchema(connection);
  await verifySchema(connection);
  console.log("Esquema ERMES instalado e verificado; TLS ativo.");
} finally {
  await connection.end();
}
