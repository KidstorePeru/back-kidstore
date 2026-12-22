// Servidor SOLO en tu computadora, con la clave REAL de EyadStore: aquí las recargas se compran de verdad.
// Uso:  npm run db:local   (en otra ventana)   y luego   npm run dev:eyad
// La clave se lee de <tu usuario>/.kidstore/eyad.env, fuera del proyecto: nunca llega a GitHub.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const stop = (why) => { console.error(`⛔ ${why}`); process.exit(1); };
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const keyFile = join(homedir(), ".kidstore", "eyad.env");

const local = parseEnv(readFileSync(join(root, ".env.local"), "utf8"));
const host = URL.canParse(local.DATABASE_URL ?? "") ? new URL(local.DATABASE_URL).hostname : "";
if (!["localhost", "127.0.0.1"].includes(host)) stop("La base de datos de .env.local no es la de esta computadora.");

// Sin BOM: el Bloc de notas puede ponerlo al guardar.
const key = existsSync(keyFile) ? parseEnv(readFileSync(keyFile, "utf8").replace(/^\uFEFF/, "")).EYAD_STORE_KEY?.trim() : "";
if (!key) stop(`Falta pegar la clave en ${keyFile}`);

Object.assign(process.env, local, { EYAD_STORE_KEY: key });
delete process.env.EYAD_SIMULADO;
delete process.env.RESEND_API_KEY; // los correos de prueba se guardan en una carpeta, no se envían
console.log("⚡ Compras REALES en EyadStore, con la base de datos de esta computadora.");
await import("../src/app.js");
