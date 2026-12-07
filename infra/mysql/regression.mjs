import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const compose = ["compose", "-f", "infra/mysql/compose.yaml", "exec", "-T", "mysql",
  "sh", "-c", 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --user=root'];
function admin(sql) {
  const result = spawnSync("docker", compose, { cwd: root, input: sql, encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || "Falha no MySQL de teste.");
}

const extra = ["api.test.js", "closure.test.js", "delivery-attempts.persistence.test.js", "delivery-creation.test.js"];
const files = process.argv.slice(2).length ? process.argv.slice(2) : [
  ...(await readdir(new URL("../../tests/", import.meta.url))).filter(
    name => name.endsWith(".api.test.js") || extra.includes(name)).sort().map(name => `tests/${name}`),
  "infra/mysql/corrections.mjs",
  "infra/mysql/vercel-check.mjs",
];
const totals = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0 };
async function runSuite(file) {
  const database = "ermes_test_" + randomUUID().replaceAll("-", "");
  admin(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`);
  try {
    admin(`GRANT ALL ON \`${database}\`.* TO 'ermes'@'%'`);
    // As credenciais administrativas ficam no serviço do Compose.
    const env = { ...process.env, ERMES_DB_ENGINE: "mysql", ERMES_MYSQL_DATABASE: database,
      ERMES_MYSQL_HOST: "127.0.0.1", ERMES_MYSQL_USER: "ermes" };
    delete env.MYSQL_ROOT_PASSWORD;
    const child = spawn(process.execPath, ["--test", "--test-reporter=tap", file],
      { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", data => { stdout += data; });
    child.stderr.on("data", data => { stderr += data; });
    const status = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    for (const key of Object.keys(totals)) {
      const count = new RegExp("^# " + key + " (\\d+)$", "m").exec(stdout);
      if (count) totals[key] += Number(count[1]);
    }
    if (status !== 0 || !/^# tests [1-9]\d*$/m.test(stdout)) {
      process.exitCode = 1;
      console.error(stdout, stderr);
    } else {
      console.log(`${file} — ${/^# pass (\d+)$/m.exec(stdout)[1]} aprovados`);
    }
  } finally {
    // O nome é exclusivo desta execução e não provém de variáveis do usuário.
    admin(`DROP DATABASE \`${database}\`; REVOKE ALL ON \`${database}\`.* FROM 'ermes'@'%'`);
  }
}
const pending = files.values();
await Promise.all(Array.from({ length: 2 }, async () => {
  for (const file of pending) await runSuite(file);
}));
console.log("MySQL", totals);
