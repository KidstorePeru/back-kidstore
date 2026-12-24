// Abre un respaldo de la tienda (.ksb, los del panel → Seguridad): lo comprueba, lo exporta o lo carga en una base nueva.
//
// Uso (desde back-kidstore-main):
//   node scripts/restaurar-respaldo.mjs archivo.ksb                  comprueba que esté entero y dice qué trae
//   node scripts/restaurar-respaldo.mjs archivo.ksb --json=carpeta   guarda cada tabla en un .json (sin cifrar: cuídalo)
//   node scripts/restaurar-respaldo.mjs archivo.ksb --cargar         carga todo en una base de datos VACÍA
//
// Pide el código de recuperación (panel → Seguridad), o lo toma de KS_BACKUP_CODE. Para cargar pide la dirección de la base
// (Railway → Postgres → Variables → DATABASE_PUBLIC_URL), o la toma de DATABASE_URL.
//
// Para volver a tener la tienda en marcha: crea en Railway una base de datos nueva, cárgala con --cargar y pon su dirección en
// la variable DATABASE_URL del servidor de la tienda. Las imágenes (capturas y fotos del chat) no van en el respaldo: siguen
// en Cloudflare R2, y los pedidos restaurados las encuentran solos si R2_* no cambió. Lo mismo los respaldos anteriores: el
// panel los sigue mostrando y los borra a su tiempo.
import { createWriteStream, mkdirSync, readFileSync } from 'node:fs';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { BackupError, inspect, keyFromCode, rowsOf } from '../src/lib/backupFile.js';

const id = pg.escapeIdentifier;
const die = (text) => { throw new BackupError('STOP', text); };
const number = (n) => n.toLocaleString('es-PE');

async function ask(question) {
    if (!process.stdin.isTTY) return '';
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return (await rl.question(question)).trim(); } finally { rl.close(); }
}

/** El código del entorno o, si no está, el que escriba la persona (tres intentos). */
async function readKey() {
    if (process.env.KS_BACKUP_CODE) return keyFromCode(process.env.KS_BACKUP_CODE);
    for (let left = 2; ; left--) {
        const code = await ask('Código de recuperación: ');
        if (!code) die('Falta el código de recuperación (está en el panel → Seguridad, o donde lo guardaste).');
        try { return keyFromCode(code); } catch (err) { if (!left) throw err; console.log(err.message); }
    }
}

/* ── Exportar ────────────────────────────────────────────────────────────── */

/** Un archivo por tabla: lista de filas, con cada dato escrito como lo guarda Postgres. */
async function exportJson(file, key, tables, dir) {
    mkdirSync(dir, { recursive: true });
    for (const { name, columns } of tables) {
        const out = createWriteStream(join(dir, `${encodeURIComponent(name)}.json`));
        const done = once(out, 'finish');
        let first = true;
        out.write('[');
        for await (const row of rowsOf(file, key, name)) {
            const text = JSON.stringify(Object.fromEntries(columns.map((c, i) => [c.name, row[i]])));
            if (!out.write(`${first ? '' : ','}\n${text}`)) await once(out, 'drain');
            first = false;
        }
        out.end('\n]\n');
        await done;
    }
}

/* ── Cargar ──────────────────────────────────────────────────────────────── */

const REAL = ['users', 'orders', 'complaints']; // con algo aquí, esa base es de verdad: no se toca
async function refuseIfUsed(c) {
    for (const t of REAL) {
        const there = (await c.query('SELECT to_regclass($1) IS NOT NULL AS yes', [`public.${id(t)}`])).rows[0].yes;
        if (there && (await c.query(`SELECT 1 FROM public.${id(t)} LIMIT 1`)).rowCount) {
            die('Esa base de datos ya tiene pedidos, clientes o reclamos. Solo se puede cargar en una base nueva: así nunca se pisa nada.');
        }
    }
}

/** Columnas de esa tabla en la base nueva. El tipo va sin su largo: si un texto no cabe, Postgres avisa en vez de recortarlo. */
const columnsOf = async (c, table) => (await c.query(
    `SELECT a.attname AS name, format_type(a.atttypid, -1) AS type, a.attgenerated <> '' AS generated,
            pg_get_serial_sequence('public.' || quote_ident(t.relname), a.attname) AS seq
       FROM pg_class t JOIN pg_attribute a ON a.attrelid = t.oid
      WHERE t.relnamespace = 'public'::regnamespace AND t.relkind = 'r' AND t.relname = $1 AND a.attnum > 0 AND NOT a.attisdropped`, [table])).rows;

/** Lo que ya no crea la versión actual de la tienda (una tabla o una columna antigua) se crea tal como era: no se pierde ningún dato. */
async function addMissing(c, { name, columns }) {
    const have = new Set((await columnsOf(c, name)).map((x) => x.name));
    const missing = columns.filter((x) => !have.has(x.name));
    if (!missing.length) return;
    const defs = [];
    for (const x of missing) {
        const known = (await c.query('SELECT to_regtype($1) IS NOT NULL AS yes', [x.type.replace(/\(.*?\)/g, '')])).rows[0].yes;
        defs.push(`${id(x.name)} ${known ? x.type : 'text'}`);
    }
    await c.query(have.size ? `ALTER TABLE public.${id(name)} ${defs.map((d) => `ADD COLUMN ${d}`).join(', ')}` : `CREATE TABLE public.${id(name)} (${defs.join(', ')})`);
    console.log(`  · ${name}: ${have.size ? `columnas antiguas añadidas (${missing.map((x) => x.name).join(', ')})` : 'tabla antigua, creada solo con sus datos'}`);
}

/** Primero las tablas de las que dependen las otras (un pedido antes que sus mensajes). */
async function inOrder(c, names) {
    const { rows } = await c.query(
        `SELECT DISTINCT a.relname AS child, b.relname AS parent FROM pg_constraint k JOIN pg_class a ON a.oid = k.conrelid JOIN pg_class b ON b.oid = k.confrelid
          WHERE k.contype = 'f' AND k.connamespace = 'public'::regnamespace AND k.conrelid <> k.confrelid`);
    const left = new Set(names), out = [];
    while (left.size) {
        const free = [...left].filter((t) => !rows.some((r) => r.child === t && left.has(r.parent)));
        if (!free.length) die(`No se sabe en qué orden cargar estas tablas: ${[...left].join(', ')}.`);
        for (const t of free) { left.delete(t); out.push(t); }
    }
    return out;
}

async function insert(c, name, cols, rows) {
    const values = rows.map((_, r) => `(${cols.map((col, i) => `$${r * cols.length + i + 1}::${col.type}`).join(', ')})`).join(', ');
    await c.query(`INSERT INTO public.${id(name)} (${cols.map((x) => id(x.name)).join(', ')}) OVERRIDING SYSTEM VALUE VALUES ${values}`,
        rows.flatMap((r) => cols.map((x) => r[x.at])));
}

async function load(file, key, { tables, counts }, url) {
    const local = /@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url);
    // Antes de importar db.js: lee DATABASE_URL al cargarse y, si no, tomaría la del archivo de configuración de la carpeta.
    process.env.DATABASE_URL = url;
    process.env.PGSSLMODE ||= local ? 'disable' : 'require';
    process.env.DOTENV_CONFIG_QUIET = 'true';
    const c = new pg.Client({ connectionString: url, ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false }, connectionTimeoutMillis: 15_000 });
    c.on('error', () => {});
    await c.connect().catch((err) => die(`No se pudo entrar a esa base de datos: ${err.message}`));
    try {
        await refuseIfUsed(c); // antes de crear nada
        const { default: pool, initDB } = await import('../src/db.js');
        await initDB().finally(() => pool.end());

        await c.query('BEGIN');
        await c.query(`SET LOCAL lock_timeout = '20s'; SET LOCAL TimeZone = 'UTC'; SET LOCAL DateStyle = 'ISO, YMD'; SET LOCAL IntervalStyle = 'postgres'`);
        for (const t of tables) await addMissing(c, t);
        const names = tables.map((t) => t.name), all = names.map((t) => `public.${id(t)}`).join(', ');
        await c.query(`LOCK TABLE ${all} IN ACCESS EXCLUSIVE MODE`);
        await refuseIfUsed(c); // nadie pudo colar un pedido mientras tanto
        // Una tienda recién estrenada puede tener ajustes o movimientos del panel: quedan los del respaldo.
        await c.query(`TRUNCATE ${all} CASCADE`);

        const sequences = [];
        for (const name of await inOrder(c, names)) {
            const saved = tables.find((t) => t.name === name).columns;
            const cols = (await columnsOf(c, name)).map((x) => ({ ...x, at: saved.findIndex((s) => s.name === x.name) })).filter((x) => x.at >= 0);
            const plain = cols.filter((x) => !x.generated), size = Math.max(1, Math.min(200, Math.floor(60_000 / plain.length)));
            let batch = [];
            for await (const row of rowsOf(file, key, name)) {
                if (batch.push(row) === size) { await insert(c, name, plain, batch); batch = []; }
            }
            if (batch.length) await insert(c, name, plain, batch);
            for (const x of cols) if (x.seq) sequences.push({ table: name, col: x.name, seq: x.seq, last: saved[x.at].seq ?? null });
            const n = Number((await c.query(`SELECT COUNT(*) AS n FROM public.${id(name)}`)).rows[0].n);
            if (n !== counts[name]) die(`En ${name} entraron ${n} filas y el respaldo tiene ${counts[name]}.`);
            console.log(`  ✓ ${name}: ${number(n)}`);
        }
        // La lista de respaldos se copió con este aún en marcha: está entero (se acaba de comprobar) y se podrá descargar.
        await c.query(`UPDATE public.backups SET status = 'ok', size = $1, counts = $2, finished_at = started_at WHERE status = 'running'`, [file.length, JSON.stringify(counts)]);
        // Los contadores siguen donde iban, aunque el último pedido se hubiera borrado: ningún número se repite.
        for (const s of sequences) {
            await c.query(`SELECT setval($1::regclass, v) FROM (SELECT GREATEST((SELECT MAX(${id(s.col)}) FROM public.${id(s.table)}), $2::bigint) AS v) x WHERE v IS NOT NULL`, [s.seq, s.last]);
        }
        await c.query('COMMIT');
    } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        if (err instanceof BackupError) throw err;
        die(`No se pudo cargar y no quedó nada a medias. Motivo: ${err.message}${err.table ? ` (tabla ${err.table})` : ''}`);
    } finally {
        await c.end().catch(() => {});
    }
}

/* ── Principal ───────────────────────────────────────────────────────────── */

async function main() {
    let args;
    try { args = parseArgs({ allowPositionals: true, options: { json: { type: 'string' }, cargar: { type: 'boolean' } } }); } catch { /* se explica abajo */ }
    const path = args?.positionals[0];
    if (!path || args.positionals.length > 1 || args.values.json === '') die('Uso: node scripts/restaurar-respaldo.mjs archivo.ksb [--json=carpeta] [--cargar]');
    let file;
    try { file = readFileSync(path); } catch { die(`No se pudo abrir ${path}. Revisa el nombre y la carpeta.`); }
    const key = await readKey(), found = await inspect(file, key);

    console.log(`\nRespaldo del ${new Date(found.at).toLocaleString('es-PE', { timeZone: 'America/Lima', dateStyle: 'full', timeStyle: 'short' })} (hora de Perú)`);
    console.log('El archivo está entero. Trae:');
    for (const t of found.tables) console.log(`  ${t.name.padEnd(22)} ${number(found.counts[t.name]).padStart(8)} filas${t.omitted ? ' (sin los accesos a cuentas de clientes: nunca se copian)' : ''}`);

    if (args.values.json) {
        const dir = resolve(args.values.json);
        await exportJson(file, key, found.tables, dir);
        console.log(`\nTablas guardadas en ${dir}\nTienen datos personales de tus clientes y NO están cifradas: bórralas cuando termines.`);
    }
    if (args.values.cargar) {
        const url = process.env.DATABASE_URL || await ask('\nDirección de la base de datos nueva (postgresql://…): ');
        let to;
        try { to = new URL(url); } catch { /* se explica abajo */ }
        if (!/^postgres(ql)?:$/.test(to?.protocol)) die('Eso no es la dirección de una base de datos: debe empezar con postgresql://');
        console.log(`\nCargando en ${to.host}${to.pathname}…`);
        await load(file, key, found, url);
        console.log('\nListo: están todas las filas del respaldo.');
        console.log('Pon la dirección de esta base en DATABASE_URL del servidor de la tienda. Si allí no existe USER_SESSION_SECRET, tus clientes tendrán que volver a iniciar sesión (con su misma contraseña).');
    }
}

main().catch((err) => {
    console.error(`\n${err instanceof BackupError ? err.message : `Algo falló: ${err.stack || err}`}`);
    process.exitCode = 1;
});
