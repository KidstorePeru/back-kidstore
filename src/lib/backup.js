// Respaldo diario de la base de datos (dic 2026). Copia todas las tablas a un archivo cifrado (lib/backupFile.js) en el mismo
// almacenamiento de las capturas, lo vuelve a leer para comprobarlo y borra los viejos. Se restaura con
// scripts/restaurar-respaldo.mjs.
//
// Clave: BACKUP_KEY o, si no existe, CHAT_VAULT_KEY o ADMIN_SESSION_TOKEN (Railway). Sin ninguna, o sin almacenamiento, no se respalda y
// el panel lo dice (Seguridad).
import pg from 'pg';
import pool from '../db.js';
import { alertAdmins } from './adminAlert.js';
import { BackupError, header, inspect, keyFromEnv, keyPrint, pack, sameCounts } from './backupFile.js';
import * as storage from './storage.js';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const LIMA_MS = 5 * HOUR; // UTC-5 todo el año; el servidor corre en UTC
const FROM_HOUR = 4;      // desde las 4:00 a. m., con la tienda cerrada
const MAX_TRIES = 5;      // automáticos por día, contando los que cortó un reinicio
const RETRY_MS = 28 * MIN; // cada 30 min: se mira cada 10, así cae en la tercera vuelta y no en la cuarta
const GAP_MS = 2 * MIN;   // entre dos respaldos cualesquiera (además, cada archivo lleva su minuto en el nombre)
const KEEP_DAYS = 30, KEEP_MONTHS = 6; // si cambian, cambia también la política de privacidad de la web
const STALE_MS = 48 * HOUR;
const LOCK = [20_261_224, 1]; // candado de Postgres: un solo respaldo a la vez entre todos los servidores
const ROWS = 500;
const BAD_SHOWN = 5;      // fallidos que ve el panel: menos de los que enseña sin desplegar, así el último bueno queda a la vista

const lima = (t) => new Date(new Date(t).getTime() - LIMA_MS).toISOString();
export const limaDay = (t = Date.now()) => lima(t).slice(0, 10);
export const backupKey = (t) => `backups/db-${lima(t).slice(0, 16).replace('T', '-').replace(':', '')}.ksb`;
export const CUT = 'Se cortó a la mitad porque el servidor se reinició.';

/** ¿Está todo puesto en Railway? `key`: 'ok' | 'missing' | 'short'. */
export function backupConfig() {
    const { key, why } = keyFromEnv(), saves = storage.storageMode() !== null;
    return { ready: saves && !!key, storage: saves, key: why };
}

/* ── Cuándo toca y qué se borra ─────────────────────────────────────────── */

/**
 * Desde cuándo toca el próximo automático. Uno bueno al día basta, también si se hizo a mano.
 * @param {{ day: string, status: string, auto: boolean, error?: string | null, started: Date | number, finished?: Date | number | null }[]} rows
 */
export function nextAuto(rows, now = Date.now()) {
    const day = limaDay(now), from = Date.parse(`${day}T00:00:00Z`) + LIMA_MS + FROM_HOUR * HOUR;
    const today = rows.filter((r) => r.day === day);
    if (today.some((r) => r.status === 'ok') || today.filter((r) => r.auto).length >= MAX_TRIES) return from + DAY;
    // Lo que cortó un reinicio no falló de verdad: se repite sin esperar la media hora.
    const at = Math.max(from, ...today.map((r) => new Date(r.finished ?? r.started).getTime() + (r.status === 'failed' && r.error !== CUT ? RETRY_MS : GAP_MS)));
    return limaDay(at) === day ? at : from + DAY; // tras la medianoche ya es el de mañana, a su hora
}
export const autoDue = (rows, now = Date.now()) => now >= nextAuto(rows, now);

/** El día más viejo que se puede guardar: hace seis meses. */
function oldestDay(now) {
    const months = new Date(`${limaDay(now)}T00:00:00Z`), day = months.getUTCDate();
    months.setUTCDate(1); months.setUTCMonth(months.getUTCMonth() - KEEP_MONTHS);
    // 31 de agosto menos seis meses es el último de febrero, no el 3 de marzo.
    months.setUTCDate(Math.min(day, new Date(Date.UTC(months.getUTCFullYear(), months.getUTCMonth() + 1, 0)).getUTCDate()));
    return months.toISOString().slice(0, 10);
}

/**
 * Los que ya no hacen falta: se guardan los de 30 días, el primero bueno de cada mes hasta los 6 meses y, siempre, el último
 * bueno. Si el de hoy no salió bien no se borra nada: puede que haya que volver a uno viejo.
 */
export function expired(rows, now = Date.now()) {
    const good = rows.filter((r) => r.status === 'ok').sort((a, b) => new Date(a.started) - new Date(b.started));
    if (good.at(-1)?.day !== limaDay(now)) return [];
    const since = limaDay(now - KEEP_DAYS * DAY), oldest = oldestDay(now), first = new Map();
    for (const r of good) if (!first.has(r.day.slice(0, 7))) first.set(r.day.slice(0, 7), r);
    return rows.filter((r) => r.day < since && r !== good.at(-1) && r.status !== 'running'
        && !(first.get(r.day.slice(0, 7)) === r && r.day >= oldest));
}

/** Archivos de más de seis meses que esta base no conoce: se hicieron después del respaldo que se restauró. La fecha va en el nombre. */
export const strays = (keys, rows, now = Date.now()) => keys.filter((key) => {
    const day = key.match(/^backups\/db-(\d{4}-\d\d-\d\d)-\d{4}\.ksb$/)?.[1];
    return day && day < oldestDay(now) && !rows.some((r) => r.key === key);
});

/* ── Leer la base ────────────────────────────────────────────────────────── */

// Lo que NO se copia: lo que la tienda prometió borrar. Un respaldo dura hasta 6 meses y no puede alargarle la vida.
//   · order_messages.secret_enc: el acceso a la cuenta de un cliente (se borra al terminar el pedido o a las 24 h) o el QR de
//     TikTok (dura segundos). El mensaje sí va; restaurado, el chat lo muestra como un acceso ya borrado.
//   · Contraseñas de juegos en los datos de un pedido: hoy no se piden ni se guardan, pero los pedidos de antes de la revisión
//     de seguridad guardaban el formulario entero.
// Lo que SÍ va, y por qué: el hash de la contraseña de cada cuenta y los códigos de seguimiento (sin ellos, los clientes no
// podrían entrar ni ver su pedido); las suscripciones a los avisos (sin VAPID_PRIVATE_KEY, que solo está en Railway, no
// sirven para nada; sin ellas, tras restaurar no te avisaría ningún pedido); los códigos del Club y los links de Nitro (es lo que se
// entregó, y el cliente lo busca en su chat); la lista de respaldos (tras restaurar, los anteriores siguen en el panel y se
// borran a su tiempo). Los códigos de verificación por correo nunca se guardan en la base.
const noPasswords = (col) => `CASE WHEN jsonb_typeof(${col}) = 'object'
    THEN ${col} - ARRAY(SELECT k FROM jsonb_object_keys(${col}) k WHERE k ~* 'pass|contrase|clave|pwd') ELSE ${col} END`;
const OMIT = { order_messages: { secret_enc: 'NULL' }, orders: { form_data: noPasswords('form_data') }, order_items: { details: noPasswords('details') } };

const id = pg.escapeIdentifier;

/** Todas las tablas de public con sus columnas, y por dónde va cada contador (un id no debe volver a salir tras restaurar). */
async function readTables(c) {
    const { rows } = await c.query(
        `SELECT t.relname AS "table", a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attgenerated <> '' AS generated,
                pg_get_serial_sequence('public.' || quote_ident(t.relname), a.attname) AS seq
           FROM pg_class t JOIN pg_attribute a ON a.attrelid = t.oid
          WHERE t.relnamespace = 'public'::regnamespace AND t.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY t.relname, a.attnum`);
    const tables = new Map();
    for (const { table, name, type, generated, seq } of rows) {
        const omitted = Object.keys(OMIT[table] ?? {}).filter((col) => OMIT[table][col] === 'NULL');
        if (!tables.has(table)) tables.set(table, { name: table, columns: [], ...(omitted.length ? { omitted } : {}) });
        const last = seq && (await c.query(`SELECT last_value::text AS v FROM ${seq} WHERE is_called`)).rows[0]?.v;
        tables.get(table).columns.push({ name, type, ...(generated ? { generated: true } : {}), ...(last ? { seq: last } : {}) });
    }
    return [...tables.values()];
}

/** La base entera, línea a línea, por lotes con cursor. Cada dato sale como texto: vuelve exactamente igual al restaurar. */
async function* dump(c, tables, counts, at) {
    yield `${JSON.stringify(header(tables, at))}\n`;
    for (const { name, columns } of tables) {
        yield `${JSON.stringify({ t: name })}\n`;
        counts[name] = 0;
        await c.query(`DECLARE ks NO SCROLL CURSOR FOR SELECT ${columns.map((col) => `(${OMIT[name]?.[col.name] ?? id(col.name)})::text`).join(', ')} FROM public.${id(name)}`);
        for (;;) {
            const { rows } = await c.query({ text: `FETCH ${ROWS} FROM ks`, rowMode: 'array' });
            if (!rows.length) break;
            counts[name] += rows.length;
            yield rows.map((r) => `${JSON.stringify(r)}\n`).join('');
        }
        await c.query('CLOSE ks');
    }
    yield `${JSON.stringify({ end: true, counts })}\n`;
}

/** Foto de la base en un solo instante, de solo lectura y sin frenar a nadie. */
async function readAll(c, key, { at, signal }) {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    // Los textos no dependen de cómo esté configurado el servidor: fechas ISO en UTC y decimales completos.
    await c.query(`SET LOCAL TimeZone = 'UTC'; SET LOCAL DateStyle = 'ISO, YMD'; SET LOCAL IntervalStyle = 'postgres';
                   SET LOCAL extra_float_digits = 1; SET LOCAL bytea_output = 'hex'`);
    const counts = {}, tables = await readTables(c);
    const file = await pack(dump(c, tables, counts, at), key, { signal });
    await c.query('COMMIT'); // antes de subirlo: la transacción dura lo que tarda en leer
    return { file, counts };
}

/* ── Hacer uno ───────────────────────────────────────────────────────────── */

let job = null;      // { id, step, cut, client } del que está en marcha en este servidor
let starting = false;
let closing = false;

/** Conexión propia, fuera del pool: el respaldo nunca le quita una a un cliente. Al cerrarla se suelta el candado, pase lo que pase. */
async function connect() {
    const { connectionString, ssl } = pool.options;
    const c = new pg.Client({ connectionString, ssl, application_name: 'kidstore-respaldo', keepAlive: true,
        connectionTimeoutMillis: 10_000, statement_timeout: MIN, lock_timeout: 20_000, idle_in_transaction_session_timeout: MIN });
    c.on('error', () => {}); // si se corta, la consulta en curso ya lo dice
    await c.connect();
    return c;
}
async function hangUp(c) {
    const cut = setTimeout(() => c.connection.stream.destroy(), 3_000); // una conexión muerta no contesta a la despedida
    await c.end().catch(() => {});
    clearTimeout(cut);
}

const COLS = `id, day::text AS day, auto, status, storage_key AS key, size, counts, key_print AS print, error, started_at AS started, finished_at AS finished`;

/** Espera como mucho `ms`, o hasta que se apague el servidor. Si `work` falla después, ya no le importa a nadie. */
function limit(work, ms, signal) {
    let timer, stop;
    work.catch(() => {});
    return Promise.race([work, new Promise((_, no) => {
        stop = () => no(new Error('El servidor se está apagando'));
        timer = setTimeout(() => no(new BackupError('SLOW', 'El almacenamiento de archivos tardó demasiado en responder.')), ms);
        if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
    })]).finally(() => { clearTimeout(timer); signal?.removeEventListener('abort', stop); });
}

/** El motivo, en palabras para el panel. El detalle técnico queda en los registros de Railway. */
function why(err, step) {
    if (err instanceof BackupError) return ['SLOW', 'LOST', 'MISMATCH'].includes(err.code) ? err.message : 'El archivo guardado llegó dañado: no es igual al que se envió.';
    if (step === 'read') return /^(55P03|57014|40P01)$/.test(err?.code) ? 'La base de datos estaba ocupada y no dio tiempo a leerla.' : 'No se pudo leer la base de datos.';
    const http = Number(String(err?.message).match(/^R2 [A-Z]+ (\d{3})/)?.[1]);
    if (http === 401 || http === 403) return 'Cloudflare R2 no dio permiso para guardarlo. Revisa las claves R2 en Railway.';
    if (http === 404) return 'Cloudflare R2 no encuentra el depósito de archivos. Revisa R2_BUCKET en Railway.';
    if (http) return `Cloudflare R2 no respondió bien (error ${http}).`;
    return step === 'check' ? 'Se guardó, pero no se pudo volver a leer para comprobarlo.' : 'No se pudo guardar el archivo en el almacenamiento.';
}

/**
 * Empieza un respaldo y vuelve en cuanto está en marcha; `done` avisa cuando termina (nunca lanza error).
 * @param {{ auto?: boolean, now?: number, store?: typeof storage, slowMs?: number }} [o] slowMs: lo que se espera al almacenamiento
 * @returns {Promise<{ id: number, done: Promise<boolean> } | { code: 'OFF' | 'BUSY' | 'TOO_SOON' | 'NOT_DUE', wait?: number }>}
 */
export async function startBackup({ auto = false, now = Date.now(), store = storage, slowMs = 3 * MIN } = {}) {
    if (closing || job || starting) return { code: 'BUSY' };
    if (!backupConfig().ready) return { code: 'OFF' };
    starting = true;
    let c;
    try {
        c = await connect();
        if (!(await c.query('SELECT pg_try_advisory_lock($1, $2) AS mine', LOCK)).rows[0].mine) { await hangUp(c); return { code: 'BUSY' }; }
        // Con el candado en la mano no puede haber otro en marcha: el que siga así se quedó a medias en un reinicio.
        await c.query(`UPDATE backups SET status = 'failed', error = $1, finished_at = started_at WHERE status = 'running'`, [CUT]);
        const { rows } = await c.query(`SELECT ${COLS} FROM backups ORDER BY started_at DESC LIMIT 30`);
        const wait = rows[0] ? GAP_MS - (now - rows[0].started) : 0;
        const no = auto ? !autoDue(rows, now) && { code: 'NOT_DUE' } : wait > 0 && { code: 'TOO_SOON', wait: Math.min(wait, GAP_MS) };
        if (no) { await hangUp(c); return no; }
        const { key } = keyFromEnv();
        const row = (await c.query(
            `INSERT INTO backups (day, auto, storage_key, key_print, started_at) VALUES ($1, $2, $3, $4, $5) RETURNING ${COLS}`,
            [limaDay(now), auto, backupKey(now), keyPrint(key), new Date(now)])).rows[0];
        job = { id: row.id, step: 'read', cut: new AbortController(), client: c };
        if (closing) job.cut.abort(); // se apagó mientras se conectaba
        return { id: row.id, done: run(job, row, key, { now, store, slowMs }).finally(() => { job = null; }) };
    } catch (err) {
        if (c) await hangUp(c);
        throw err;
    } finally {
        starting = false;
    }
}

async function run(j, row, key, { now, store, slowMs }) {
    const { client: c } = j, { signal } = j.cut, t0 = Date.now();
    const at = () => new Date(now + Date.now() - t0);
    try {
        const { file, counts } = await readAll(c, key, { at: new Date(now), signal });
        j.step = 'save';
        await limit(store.putObject(row.key, file, 'application/octet-stream'), slowMs, signal);
        // «Guardado» no basta: se baja otra vez, se descifra y se cuentan las filas.
        j.step = 'check';
        const back = await limit(store.getObject(row.key), slowMs, signal);
        if (!back) throw new BackupError('LOST', 'Se guardó, pero al volver a leerlo ya no estaba.');
        if (!sameCounts((await inspect(back.body, key)).counts, counts)) throw new BackupError('MISMATCH', 'El archivo guardado no tiene todas las filas de la base.');
        // Por el pool: subir y bajar el archivo puede tardar, y la conexión del candado quizá ya se cortó.
        await pool.query(`UPDATE backups SET status = 'ok', size = $2, counts = $3, finished_at = $4 WHERE id = $1`, [row.id, file.length, JSON.stringify(counts), at()]);
        console.log(`💾 Respaldo listo: ${row.key} (${Math.ceil(file.length / 1024)} KB, ${counts.orders ?? 0} pedidos)`);
        await tidy(now, store, signal).catch((err) => console.error('⚠️ Respaldos viejos sin borrar:', err.message));
        return true;
    } catch (err) {
        const cut = signal.aborted;
        if (!cut) console.error(`❌ Respaldo (${j.step}):`, err?.message || err);
        // Un archivo sin comprobar no se queda ahí como si valiera. Si no se puede borrar, su nombre queda anotado para la limpieza;
        // también si tardó demasiado en subir: puede terminar de llegar después de borrarlo.
        const erased = j.step !== 'read' && !cut && await limit(store.deleteObject(row.key), 20_000, signal).then(() => true, () => false);
        const gone = j.step === 'read' || (erased && !(j.step === 'save' && err.code === 'SLOW'));
        // Al apagar puede no llegar a anotarse: lo corrige el siguiente.
        await pool.query(`UPDATE backups SET status = 'failed', error = $2, finished_at = $3${gone ? ', storage_key = NULL' : ''} WHERE id = $1`,
            [row.id, cut ? CUT : why(err, j.step), at()]).catch((e) => { if (!cut) console.error('❌ Respaldo: no quedó anotado el fallo:', e.message); });
        return false;
    } finally {
        await hangUp(c);
    }
}

/** Primero el archivo y después su fila: si el almacenamiento falla, se vuelve a intentar mañana. */
async function tidy(now, store, signal) {
    const { rows } = await pool.query(`SELECT ${COLS} FROM backups`);
    for (const r of expired(rows, now)) {
        if (r.key) await limit(store.deleteObject(r.key), 20_000, signal);
        await pool.query('DELETE FROM backups WHERE id = $1', [r.id]);
    }
    for (const key of strays(await limit(store.listObjects('backups'), 20_000, signal), rows, now)) await limit(store.deleteObject(key), 20_000, signal);
}

/* ── Todos los días ──────────────────────────────────────────────────────── */

/** Una vuelta del reloj: hace el de hoy si toca y avisa al dueño si lleva más de 48 h sin uno bueno. */
export async function backupTick({ now = Date.now(), upSince = now, store } = {}) {
    if (closing || !backupConfig().ready) return;
    const { rows } = await pool.query(`SELECT ${COLS} FROM backups ORDER BY started_at DESC LIMIT 30`);
    let failed = null;
    if (autoDue(rows, now)) await startBackup({ auto: true, now, store }).then((r) => r.done, (err) => { failed = err; });
    if (!closing) await warnIfStale(now, upSince);
    if (failed) throw failed;
}

/** Recién instalado no hay ninguno: se cuenta desde el primer intento (o desde que arrancó, si ni eso) y no se avisa antes de 48 h. */
async function warnIfStale(now, upSince) {
    const { rows: [r] } = await pool.query(
        `SELECT MAX(started_at) FILTER (WHERE status = 'ok') AS good, MIN(started_at) AS first,
                (SELECT error FROM backups WHERE status = 'failed' ORDER BY started_at DESC LIMIT 1) AS error FROM backups`);
    const age = now - (r.good ?? r.first ?? upSince);
    if (age <= STALE_MS) return;
    // Una vez al día entre todos los servidores, también si se reinician: queda anotado en el registro del panel.
    const days = Math.floor(age / DAY);
    const mine = await pool.query(
        `INSERT INTO admin_audit (action, detail, created_at) SELECT 'backup.alert', $1::jsonb, $2::timestamptz
          WHERE NOT EXISTS (SELECT 1 FROM admin_audit WHERE action = 'backup.alert' AND created_at > $2::timestamptz - INTERVAL '1 day')`,
        [JSON.stringify({ days }), new Date(now)]);
    if (!mine.rowCount) return;
    await alertAdmins({
        title: `⚠️ La tienda lleva ${days} días sin respaldo`,
        body: `La tienda funciona con normalidad, pero no hay una copia reciente de tus pedidos.${r.error ? ` Último intento: ${r.error}` : ''} Entra a Seguridad y toca «Hacer uno ahora».`,
        url: '/admin?tab=seguridad', tag: 'backup',
    });
}

let timers = [];
/** A los 2 minutos de arrancar (si hoy aún no hay uno) y luego cada 10. */
export function startBackups({ firstMs = 2 * MIN, everyMs = 10 * MIN } = {}) {
    const upSince = Date.now();
    let busy = false;
    const look = async () => {
        if (busy) return;
        busy = true;
        try { await backupTick({ upSince }); } catch (err) { if (!closing) console.error('❌ Respaldo diario:', err.message); } finally { busy = false; }
    };
    const { ready, storage: saves, key } = backupConfig();
    if (!ready) console.warn(`⚠️ Respaldo diario apagado: ${!saves ? 'falta el almacenamiento (R2_*)' : key === 'short' ? 'BACKUP_KEY (o CHAT_VAULT_KEY) es muy corta' : 'falta BACKUP_KEY'}. En el panel → Seguridad hay una clave lista para copiar.`);
    timers.push(setTimeout(look, firstMs).unref(), setInterval(look, everyMs).unref());
}

/** Al apagar el servidor no se espera al respaldo: se corta y el servidor nuevo lo repite. */
export function stopBackups() {
    closing = true;
    timers.forEach((t) => { clearTimeout(t); clearInterval(t); });
    timers = [];
    if (job) { job.cut.abort(); hangUp(job.client); }
}

/* ── Lo que ve el panel ──────────────────────────────────────────────────── */

const view = (r, print) => ({
    id: r.id, day: r.day, at: r.started, auto: r.auto, status: r.status, size: r.size === null ? null : Number(r.size),
    orders: r.counts?.orders ?? null, users: r.counts?.users ?? null, error: r.error,
    // Hecho con otra clave: se abre con el código de recuperación de entonces.
    ...(r.status === 'ok' && r.print !== print ? { otherKey: true } : {}),
});

export async function backupState() {
    const config = backupConfig(), { key } = keyFromEnv(), print = key && keyPrint(key);
    // Van todos los que se pueden descargar (la limpieza deja unos 36) y solo los últimos fallidos.
    // «En marcha» de verdad es quien tiene el candado; una fila que quedó así tras un reinicio, no.
    const [{ rows }, today, seen, lock] = await Promise.all([
        pool.query(`SELECT ${COLS} FROM backups WHERE status = 'ok' OR id IN (SELECT id FROM backups WHERE status <> 'ok' ORDER BY started_at DESC LIMIT ${BAD_SHOWN}) ORDER BY started_at DESC`),
        pool.query(`SELECT ${COLS} FROM backups WHERE day = $1`, [limaDay()]),
        pool.query(`SELECT EXISTS (SELECT 1 FROM admin_audit WHERE action = 'backup.key' AND detail->>'print' = $1) AS yes`, [print]),
        pool.query(`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = $1 AND objid = $2 AND objsubid = 2 AND granted
                      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS held`, LOCK),
    ]);
    const live = lock.rows[0].held ? rows.find((r) => r.status === 'running') : undefined;
    const backups = rows.map((r) => view(r.status === 'running' && r !== live ? { ...r, status: 'failed', error: CUT } : r, print));
    const last = rows.find((r) => r.status === 'ok');
    return {
        config, backups,
        last: last ? view(last, print) : null,
        next: config.ready ? new Date(nextAuto(today.rows)).toISOString() : null,
        // Cambió la clave en Railway y nadie ha visto aún el código que abre los respaldos nuevos: el que guardó ya no sirve.
        newCode: !!print && !seen.rows[0].yes && rows.some((r) => r.status === 'ok' && r.print !== print),
        running: live ? { id: live.id, at: live.started, step: job?.id === live.id ? job.step : null } : null,
    };
}

/** Archivo cifrado, tal cual. null si ese respaldo no existe o no terminó bien; `body` null si ya no está en el almacenamiento. */
export async function backupFile(which) {
    const r = (await pool.query(`SELECT day::text AS day, storage_key AS key FROM backups WHERE id = $1 AND status = 'ok'`, [which])).rows[0];
    if (!r?.key) return null;
    return { day: r.day, name: `kidstore-${r.key.split('/').pop()}`, body: (await storage.getObject(r.key))?.body ?? null };
}
