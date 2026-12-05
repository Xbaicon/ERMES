import { fileURLToPath } from "node:url";

process.env.ERMES_DB_ENGINE = "mysql";
delete process.env.MYSQL_ROOT_PASSWORD;
process.env.ERMES_CONFIRMATION_KEY_PATH ||= fileURLToPath(new URL("../../data/mysql.confirmation-key", import.meta.url));
const { startServer } = await import("../../src/server.js");
await startServer();
