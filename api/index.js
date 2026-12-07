if (process.env.NODE_ENV !== "production") throw new Error("A função hospedada exige NODE_ENV=production.");
if (!process.env.ERMES_CONFIRMATION_CODE_KEY) throw new Error("ERMES_CONFIRMATION_CODE_KEY é obrigatória.");
process.env.ERMES_HOSTED = "vercel";
process.env.ERMES_DB_ENGINE = "mysql";

const { handleRequest } = await import("../src/server.js");
export default handleRequest;
