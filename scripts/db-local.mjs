// Base de datos Postgres SOLO para pruebas en tu computadora (no toca la de Railway).
// Uso:  npm run db:local     → queda encendida en localhost:5433 hasta cerrar la ventana (Ctrl+C).
// Los datos se guardan en back-kidstore-main/.localdb (ignorado por git).
// Después, en otra ventana:  npm run dev:local  (servidor contra esta base).
import EmbeddedPostgres from "embedded-postgres";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = resolve(root, ".localdb");
const firstRun = !existsSync(dataDir);

const pg = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: "postgres",
  password: "local",
  port: 5433,
  persistent: true,
  // UTF-8 siempre (en Windows initdb usaría WIN1252 y fallarían los acentos y símbolos).
  initdbFlags: ["--encoding=UTF8", "--locale=C"],
});

if (firstRun) await pg.initialise();
await pg.start();
if (firstRun) await pg.createDatabase("kidstore");

console.log("🐘 Postgres local encendido: postgresql://postgres:local@localhost:5433/kidstore");
console.log("   Ctrl+C para apagarlo.");

const stop = async () => { await pg.stop(); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
