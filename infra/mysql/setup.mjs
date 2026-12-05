import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

const credentials = ["MYSQL_ROOT_PASSWORD", "MYSQL_PASSWORD"]
  .map((name) => `${name}=${randomBytes(32).toString("hex")}\n`).join("");

try {
  writeFileSync(new URL(".env", import.meta.url), credentials, { flag: "wx", mode: 0o600 });
  console.log("Credenciais locais criadas em infra/mysql/.env.");
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  console.log("Usando as credenciais locais existentes.");
}
