// Respaldo de la base de datos de KidStore (solo LECTURA: no cambia nada en la base).
// Guarda cada tabla (pedidos, clientes, configuración…) en un archivo JSON y un resumen.
//
// Uso (desde back-kidstore-main):
//   node scripts/respaldo-db.mjs
// Te pedirá la dirección de la base de datos: en Railway → Postgres → Variables →
// DATABASE_PUBLIC_URL (botón de copiar). No la compartas ni la guardes en archivos.
//
// El respaldo queda en ../respaldos/db-AAAA-MM-DD-HHMM/ (fuera de los repositorios: no se sube a GitHub).
// Para volver a cargar los datos: initDB() crea las tablas y luego se insertan las filas de cada JSON.
import pg from "pg";
import { mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

async function askUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const url = (await rl.question("Pega la DATABASE_PUBLIC_URL de Railway y presiona Enter: ")).trim();
  rl.close();
  return url;
}

const url = await askUrl();
if (!/^postgres(ql)?:\/\//.test(url)) {
  console.error("Eso no parece una dirección de base de datos (debe empezar con postgresql://).");
  process.exit(1);
}

const stamp = new Date().toISOString().slice(0, 16).replace("T", "-").replace(":", "");
const out = resolve(here, "..", "..", "respaldos", `db-${stamp}`);
mkdirSync(out, { recursive: true });

const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await client.connect();
try {
  await client.query("BEGIN TRANSACTION READ ONLY ISOLATION LEVEL REPEATABLE READ");
  const { rows: tables } = await client.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`);

  const resumen = { fecha: new Date().toISOString(), tablas: {} };
  for (const { table_name: t } of tables) {
    const { rows: columns } = await client.query(
      `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1
       ORDER BY ordinal_position`, [t]);
    const { rows } = await client.query(`SELECT * FROM "${t.replace(/"/g, '""')}"`);
    writeFileSync(join(out, `${t}.json`), JSON.stringify({ tabla: t, columnas: columns, filas: rows }, null, 2));
    resumen.tablas[t] = rows.length;
    console.log(`  ✓ ${t}: ${rows.length} filas`);
  }
  await client.query("COMMIT");
  writeFileSync(join(out, "resumen.json"), JSON.stringify(resumen, null, 2));
  console.log(`\nRespaldo listo en: ${out}`);
  console.log("Contiene datos personales de clientes: guárdalo en un lugar privado.");
} catch (err) {
  await client.query("ROLLBACK").catch(() => {});
  console.error("No se pudo completar el respaldo:", err.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
