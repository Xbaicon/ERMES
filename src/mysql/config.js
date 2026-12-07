import { isIP } from "node:net";

export function mysqlConnectionOptions(env = process.env) {
  const hosted = env.ERMES_HOSTED === "vercel";
  const host = env.ERMES_MYSQL_HOST || (hosted ? "" : "127.0.0.1");
  const user = env.ERMES_MYSQL_USER || (hosted ? "" : "ermes");
  const database = env.ERMES_MYSQL_DATABASE || (hosted ? "" : "ermes_demo");
  const port = Number(env.ERMES_MYSQL_PORT || (hosted ? "" : "3307"));
  if (!host || !user || !database || !env.MYSQL_PASSWORD || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Configuração MySQL incompleta ou inválida.");
  }
  const options = { host, port, user, database, password: env.MYSQL_PASSWORD,
    dateStrings: true, decimalNumbers: true, supportBigNumbers: true,
    charset: "utf8mb4", timezone: "Z", connectTimeout: 10000 };
  if (hosted || env.ERMES_MYSQL_REQUIRE_TLS === "1") {
    if (isIP(host)) throw new Error("Use o hostname TLS do MySQL para verificar a identidade do servidor.");
    const ca = env.ERMES_MYSQL_TLS_CA_BASE64
      ? Buffer.from(env.ERMES_MYSQL_TLS_CA_BASE64, "base64").toString("utf8") : undefined;
    if (ca && !ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("CA TLS MySQL inválida.");
    options.ssl = { rejectUnauthorized: true, verifyIdentity: true, minVersion: "TLSv1.2",
      ...(ca ? { ca } : {}) };
  }
  return options;
}
