import { parentPort } from "node:worker_threads";
import { startServer } from "../../src/server.js";
import { db } from "../../src/database.js";

const server = await startServer(0);
parentPort.postMessage(server.address().port);
parentPort.once("message", () => server.close(() => { db.close(); parentPort.close(); }));
