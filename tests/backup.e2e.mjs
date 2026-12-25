// Respaldo de punta a punta con un Postgres temporal propio (no toca .localdb, ni R2, ni ninguna base real): se llena una tienda
// con datos raros, se respalda, se restaura en OTRA base y se compara todo. Un respaldo que no se puede restaurar no sirve.
// Uso:  npm run test:respaldo
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import bcrypt from 'bcrypt';
import pgLib from 'pg';
import { b64, jpg } from './imagen.mjs';

const PORT = 5460, WEB = 3960, ROOT = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'ks-resp-pg-')), MAIL = join(dir, 'correos'), UPLOADS = join(dir, 'uploads');
// Vacías y no borradas: así tampoco las rellena un archivo de configuración de la carpeta.
for (const k of ['RESEND_API_KEY', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'EYAD_STORE_KEY', 'KIDSTORE_API_KEY', 'KIDSTORE_WEBHOOK_SECRET', 'BACKUP_KEY',
    'RAILWAY_PROJECT_ID', 'RAILWAY_ENVIRONMENT', 'RAILWAY_ENVIRONMENT_NAME', 'USER_SESSION_SECRET']) process.env[k] = '';
const dbUrl = (name) => `postgresql://postgres:local@localhost:${PORT}/${name}`;
Object.assign(process.env, {
    DATABASE_URL: dbUrl('tienda'), PGSSLMODE: 'disable', PORT: String(WEB), MAIL_PREVIEW_DIR: MAIL, ADMIN_EMAIL: 'equipo.prueba@example.com',
    STORAGE_DRIVER: 'local', UPLOADS_DIR: UPLOADS, INTERNAL_API_KEY: 'x', ADMIN_SESSION_TOKEN: 'prueba', CHAT_VAULT_KEY: 'llave-de-prueba-del-chat-1',
});
const pg = new EmbeddedPostgres({ databaseDir: join(dir, 'db'), user: 'postgres', password: 'local', port: PORT, persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {} });

let pool, App, B, F;
const children = new Set(), loose = [];
process.on('unhandledRejection', (err) => loose.push(err));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ready = async (port) => { for (let i = 0; i < 150; i++) { if (await fetch(`http://localhost:${port}/ready`).then((r) => r.ok, () => false)) return; await sleep(100); } throw new Error(`El servidor ${port} no arrancó`); };
before(async () => {
    await pg.initialise(); await pg.start();
    for (const name of ['tienda', 'nueva', 'usada', 'rota']) await pg.createDatabase(name);
    pool = (await import('../src/db.js')).default;
    App = await import('../src/app.js');
    B = await import('../src/lib/backup.js');
    F = await import('../src/lib/backupFile.js');
    await ready(WEB);
}, { timeout: 90_000 });
after(async () => {
    pool?.on('error', () => {});
    for (const c of children) c.kill();
    await pg.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }).catch(() => {});
    setTimeout(() => process.exit(), 300);
}, { timeout: 30_000 });

let ipN = 0;
async function call(path, { method = 'GET', body, admin = false, token, port = WEB } = {}) {
    const res = await fetch(`http://localhost:${port}${path}`, {
        method, body: body && JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': `10.30.0.${++ipN % 250}`, ...(admin ? { 'x-admin-key': 'prueba' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    });
    return { ...(await res.json()), status: res.status };
}
const post = (path, body, o = {}) => call(path, { method: 'POST', body, ...o });
const one = async (sql, params, db = pool) => (await db.query(sql, params)).rows[0];
/** Otro servidor de verdad, en su propio proceso. */
async function server(port, env) {
    const c = spawn(process.execPath, ['src/app.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(c); c.log = '';
    for (const s of [c.stdout, c.stderr]) s.on('data', (d) => { c.log += d; });
    await ready(port);
    return { log: () => c.log, stop: () => new Promise((r) => { children.delete(c); c.once('exit', r); c.kill(); }) };
}
/** El script de restaurar, como lo correría una persona. */
const restore = (args, env = {}) => new Promise((done) => {
    const c = spawn(process.execPath, ['scripts/restaurar-respaldo.mjs', ...args], { cwd: ROOT, env: { ...process.env, DATABASE_URL: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    for (const s of [c.stdout, c.stderr]) s.on('data', (d) => { out += d; });
    c.on('exit', (code) => done({ code, out }));
});
/** Ningún respaldo, ni sus archivos: los de otra prueba no cuentan en la siguiente. */
const wipe = async () => { await pool.query('DELETE FROM backups'); await rm(join(UPLOADS, 'backups'), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); };
const files = () => (existsSync(join(UPLOADS, 'backups')) ? readdirSync(join(UPLOADS, 'backups')) : []);
const memory = () => { const m = new Map(); return { m, putObject: async (k, b) => { m.set(k, b); }, getObject: async (k) => (m.has(k) ? { body: m.get(k) } : null), deleteObject: async (k) => { m.delete(k); }, listObjects: async () => [...m.keys()].sort() }; };
const lima = (s) => Date.parse(`${s}:00-05:00`);

/* ── Datos ───────────────────────────────────────────────────────────────── */

const RARE = '¡Ñandú! 👨‍👩‍👧🇵🇪 "comillas" \'simples\' \\barra\\ \t tab\r\nsalto\n\nU+2028:\u2028 fin; DROP TABLE users;-- {llaves} $1 %s NULL \\N';
const SECRET = { login: 'cuenta.secreta@example.com', password: 'Clave-Del-Cliente-77' };
let order, token;

test('la tienda se llena con pedidos, chats y datos raros', async () => {
    await pool.query('INSERT INTO users (username, email, password, full_name, phone) VALUES ($1, $2, $3, $4, NULL)', ['ana_1', 'ana@example.com', await bcrypt.hash('clave-segura', 4), 'Ana «La Ñ» Pérez 👾']);
    token = (await post('/auth/login', { identifier: 'ana_1', password: 'clave-segura' })).token;
    const buy = (n, items) => post('/orders', { email: 'ana@example.com', order: { orderId: 700_000 + n, total: items.reduce((a, i) => a + i.price * i.quantity, 0), currency: 'PEN', paymentMethod: 'yape', lang: 'ES',
        formData: { name: 'Ana Pérez', phone: '999888777', notes: 'línea 1\nlínea "2" 🎮' }, items, proof: { data: b64(jpg({ seed: n, size: 500 + n })) } } }, { token });
    const r = await buy(1, [{ id: 'crew-mensual', name: 'Club de Fortnite', price: 19.9, quantity: 1, details: { user: 'Ana 👾' } }]);
    assert.equal(r.status, 201, r.error);
    order = { id: r.id, token: r.token };
    for (let i = 2; i <= 6; i++) await buy(i, [{ id: 'pavos-800', name: '800 V-Bucks', price: 22.9, quantity: i }]);
    assert.equal((await post(`/orders/track/${order.token}/messages`, { text: 'hola 👋 "qué tal"\n¿ya?' })).status, 201);
    assert.equal((await post(`/admin/orders/${order.id}/messages`, { text: 'Ya casi está ✅' }, { admin: true })).status, 201);
    const sent = await post(`/orders/track/${order.token}/access`, { ...SECRET, products: ['crew-mensual'] });
    assert.ok(sent.status < 300, JSON.stringify(sent));
    assert.ok((await one('SELECT secret_enc FROM order_messages WHERE secret_enc IS NOT NULL')).secret_enc.length > 40);

    // Más filas que un lote del cursor, textos raros y fechas con microsegundos.
    await pool.query(`INSERT INTO order_messages (order_id, sender, kind, body, meta, created_at)
        SELECT $1, 'customer', 'text', CASE WHEN g % 7 = 0 THEN NULL ELSE g || $2 END, CASE WHEN g % 3 = 0 THEN jsonb_build_object('n', g, 'x', $2::text) END, '2026-11-01 04:59:59.123456+00'::timestamptz + g * INTERVAL '1.000001 second' FROM generate_series(1, 1300) g`, [order.id, RARE]);
    // Un pedido de antes de la revisión de seguridad, con el formulario entero guardado.
    await pool.query(`UPDATE orders SET form_data = form_data || '{"password": "clave-vieja-del-juego", "gamePassword": "otra", "deep": {"a": [1, null, {"b": 1.10, "c": 12345678901234567890.123456789}], "": "vacía"}}' WHERE order_id = 700002`);
    await pool.query(`UPDATE order_items SET details = '["lista", 1]' WHERE order_id = (SELECT id FROM orders WHERE order_id = 700003)`);
    await pool.query(`INSERT INTO order_reviews (order_id, rating, comment, games, consent, status) VALUES ($1, 5, $2, $3, TRUE, 'approved')`, [order.id, RARE, ['fortnite', 'con "comillas"', 'con,coma', 'NULL', '']]);
    await pool.query(`INSERT INTO complaints (number, code, request_id, kind, email, sheet, due_on) VALUES (1, '000001-2026', 'pedido-0001', 'reclamo', 'ana@example.com', $1, '2027-01-15')`, [JSON.stringify({ texto: RARE, monto: 0.1 })]);
    await pool.query(`INSERT INTO push_subscriptions (audience, endpoint, p256dh, auth) VALUES ('admin', 'https://fcm.googleapis.com/x', 'p', 'a')`);
    await pool.query(`INSERT INTO supplier_orders (order_id, item_id, reference, game, product_id, request, charged_usd) SELECT order_id, id, 'KS-1', 'hok', 'tokens-80', '{"b": 1,  "a":  2, "b": 3}', 1.2300 FROM order_items ORDER BY id LIMIT 1`);
    // El último pedido se borró: su número no debe volver a salir.
    await pool.query('DELETE FROM orders WHERE id = (SELECT MAX(id) FROM orders)');
    // Una tabla y una columna de otra época, que la versión actual no crea, con todos los tipos difíciles.
    await pool.query(`ALTER TABLE users ADD COLUMN "Puntos viejos" NUMERIC(20, 5)`);
    await pool.query(`UPDATE users SET "Puntos viejos" = 123456789012345.67890`);
    await pool.query(`CREATE TABLE "Tabla Vieja" (n BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, doble BIGINT GENERATED ALWAYS AS (n0 * 2) STORED, n0 BIGINT, dinero NUMERIC, real8 DOUBLE PRECISION, real4 REAL, crudo BYTEA,
        dia DATE, hora TIME, rato INTERVAL, sinzona TIMESTAMP, conzona TIMESTAMPTZ, clave UUID, listas TEXT[], numeros NUMERIC(6,2)[], fijo CHAR(5), si BOOLEAN, js JSON, "Con ""comillas""" VARCHAR(20))`);
    await pool.query(`INSERT INTO "Tabla Vieja" (n0, dinero, real8, real4, crudo, dia, hora, rato, sinzona, conzona, clave, listas, numeros, fijo, si, js, "Con ""comillas""") VALUES
        (9223372036854775807 / 2, 0.1000000000000000000001, 0.1::float8 + 0.2::float8, 0.1, '\\x00ff0a5c27', '0044-03-15 BC', '23:59:59.999999', '1 mon -3 days 04:05:06.789', '2026-12-24 04:02:03.000001', 'infinity', gen_random_uuid(), ARRAY['a,b', NULL, 'NULL', '{"x"}', ''], '{1.10,NULL,-0.05}', 'ab', FALSE, '{ "z" : 1.0,  "z": [ ] }', 'más "raro"'),
        (NULL, 'NaN', '-Infinity', 'NaN', '', NULL, NULL, NULL, NULL, '2026-12-24 04:02:03.123456-05', NULL, '{}', NULL, NULL, NULL, 'null', '')`);
    assert.ok((await one('SELECT COUNT(*)::int AS n FROM order_messages')).n > 1300);
});

/* ── Respaldar ───────────────────────────────────────────────────────────── */

test('hacer uno desde el panel: contesta al momento, queda comprobado y ocupa solo una conexión aparte', async () => {
    const empty = await call('/admin/backups', { admin: true });
    assert.deepEqual([empty.config, empty.last, empty.running, empty.backups], [{ ready: true, storage: true, key: 'ok' }, null, null, []]);
    const r = await post('/admin/backups', {}, { admin: true });
    assert.equal(r.status, 202, r.error);
    const again = await post('/admin/backups', {}, { admin: true });
    assert.ok(['BUSY', 'TOO_SOON'].includes(again.code), again.code);
    let s;
    for (let i = 0; i < 100 && !(s = await call('/admin/backups', { admin: true })).last; i++) await sleep(50);
    assert.deepEqual([s.running, s.last.id, s.last.status, s.last.auto, s.last.users, s.last.orders], [null, r.id, 'ok', false, 1, 5]);
    assert.ok(s.last.size > 1000 && !s.last.otherKey);
    assert.equal(files().length, 1);
    assert.match(files()[0], /^db-\d{4}-\d\d-\d\d-\d{4}\.ksb$/);
    const soon = await post('/admin/backups', {}, { admin: true });
    assert.deepEqual([soon.status, soon.code], [429, 'TOO_SOON']);
    const left = async () => (await one(`SELECT (SELECT COUNT(*) FROM pg_stat_activity WHERE application_name = 'kidstore-respaldo')::int + (SELECT COUNT(*) FROM pg_locks WHERE locktype = 'advisory')::int AS n`)).n;
    for (let i = 0; i < 40 && await left(); i++) await sleep(50);
    assert.equal(await left(), 0, 'cerró su conexión y soltó el candado');
});

test('permisos: sin la clave del panel no hay lista, archivo ni código', async () => {
    const { last } = await call('/admin/backups', { admin: true });
    for (const [method, path] of [['GET', '/admin/backups'], ['POST', '/admin/backups'], ['GET', '/admin/backups/key'], ['GET', `/admin/backups/${last.id}/file`]]) {
        assert.equal((await call(path, { method, ...(method === 'POST' ? { body: {} } : {}) })).status, 401, `${method} ${path}`);
        assert.equal((await call(path, { method, token, ...(method === 'POST' ? { body: {} } : {}) })).status, 401, 'la sesión de un cliente no vale');
    }
    for (const id of ['0', '999999', 'x', '1;DROP', '99999999999999']) assert.equal((await call(`/admin/backups/${id}/file`, { admin: true })).status, 404, id);
});

let KSB, CODE;
test('se descarga cifrado, con su nombre, y el código de recuperación lo abre; todo queda anotado', async () => {
    const { last } = await call('/admin/backups', { admin: true });
    const res = await fetch(`http://localhost:${WEB}/admin/backups/${last.id}/file`, { headers: { 'x-admin-key': 'prueba' } });
    assert.equal(res.status, 200);
    assert.deepEqual(['content-type', 'cache-control', 'x-content-type-options'].map((h) => res.headers.get(h)), ['application/octet-stream', 'no-store', 'nosniff']);
    assert.equal(res.headers.get('content-disposition'), `attachment; filename="kidstore-${files()[0]}"`);
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.length, last.size);
    assert.deepEqual(body, readFileSync(join(UPLOADS, 'backups', files()[0])));
    const key = await call('/admin/backups/key', { admin: true });
    CODE = key.code; KSB = join(dir, 'copia.ksb');
    writeFileSync(KSB, body);
    assert.equal((await F.inspect(body, F.keyFromCode(CODE))).counts.orders, 5);
    await sleep(100);
    const log = (await pool.query(`SELECT action, detail FROM admin_audit WHERE action LIKE 'backup.%' ORDER BY id`)).rows;
    assert.deepEqual(log.map((r) => r.action), ['backup.run', 'backup.download', 'backup.key']);
    assert.ok(!JSON.stringify(log).includes(CODE.slice(0, 9)), 'el código no queda escrito en el registro');
});

/* ── Restaurar ───────────────────────────────────────────────────────────── */

/** Todas las filas de cada tabla, dato por dato como texto. */
async function everything(db) {
    const { rows } = await db.query(`SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2`);
    const cols = Map.groupBy(rows, (r) => r.t), out = {};
    for (const [t, list] of cols) {
        const r = await db.query(`SELECT ${list.map(({ c }) => `${pgLib.escapeIdentifier(c)}::text AS ${pgLib.escapeIdentifier(c)}`).join(', ')} FROM ${pgLib.escapeIdentifier(t)}`);
        out[t] = r.rows.map((x) => JSON.stringify(x)).sort();
    }
    return out;
}

test('el script dice qué trae el archivo; con otro código, un archivo dañado o cortado, avisa y no hace nada', async () => {
    const ok = await restore([KSB], { KS_BACKUP_CODE: CODE.toLowerCase() });
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /El archivo está entero/);
    assert.match(ok.out, /orders +5 filas/);
    assert.match(ok.out, /order_messages +1,?3\d\d filas \(sin los accesos/);
    const other = F.recoveryCode(Buffer.alloc(32, 7));
    assert.match((await restore([KSB], { KS_BACKUP_CODE: other })).out, /no es el de este archivo/);
    assert.match((await restore([KSB], { KS_BACKUP_CODE: CODE.slice(5) })).out, /Cópialo entero/);
    assert.match((await restore([KSB])).out, /Falta el código/);
    assert.match((await restore([])).out, /^\s*Uso:/);
    assert.match((await restore([join(dir, 'no-existe.ksb')], { KS_BACKUP_CODE: CODE })).out, /No se pudo abrir/);
    const cut = join(dir, 'cortado.ksb');
    writeFileSync(cut, readFileSync(KSB).subarray(0, -300));
    const r = await restore([cut, '--cargar'], { KS_BACKUP_CODE: CODE, DATABASE_URL: dbUrl('nueva') });
    assert.equal(r.code, 1);
    assert.match(r.out, /dañado o incompleto/);
});

const NEW = new pgLib.Pool({ connectionString: dbUrl('nueva'), max: 2 });
NEW.on('error', () => {});
test('restaurado en otra base, todo es idéntico dato por dato; solo falta lo que no se copia a propósito', async () => {
    // Nada escribe mientras tanto: se respalda otra vez para que la base y el archivo sean del mismo momento.
    await pool.query(`UPDATE backups SET started_at = started_at - INTERVAL '1 hour'`);
    const r = await B.startBackup();
    assert.equal(await r.done, true);
    const { body } = await B.backupFile(r.id);
    writeFileSync(KSB, body);
    // Al terminar solo cambia su propia fila (cuándo acabó): el script la deja como si hubiera terminado al empezar.
    await pool.query('UPDATE backups SET finished_at = started_at WHERE id = $1', [r.id]);
    const plain = JSON.stringify(await Array.fromAsync(F.rowsOf(body, F.keyFromCode(CODE), 'order_messages'))) + JSON.stringify(await Array.fromAsync(F.rowsOf(body, F.keyFromCode(CODE), 'orders')));
    const sealed = (await one('SELECT secret_enc FROM order_messages WHERE secret_enc IS NOT NULL')).secret_enc;
    for (const hidden of [sealed, SECRET.password, 'clave-vieja-del-juego', 'gamePassword']) assert.ok(!plain.includes(hidden), hidden);
    assert.ok(plain.includes('Ya casi está ✅'));

    const load = await restore([KSB, '--cargar'], { KS_BACKUP_CODE: CODE, DATABASE_URL: dbUrl('nueva') });
    assert.equal(load.code, 0, load.out);
    assert.match(load.out, /Tabla Vieja: tabla antigua/);
    assert.match(load.out, /columnas antiguas añadidas \(Puntos viejos\)/);

    // Lo único distinto: el acceso cifrado y las contraseñas de los pedidos antiguos.
    await pool.query(`UPDATE order_messages SET secret_enc = NULL`);
    await pool.query(`UPDATE orders SET form_data = form_data - 'password' - 'gamePassword'`);
    const a = await everything(pool), b = await everything(NEW);
    assert.deepEqual(Object.keys(b), Object.keys(a));
    for (const t of Object.keys(a)) assert.deepEqual(b[t], a[t], t);
    assert.ok(Object.values(a).flat().length > 1330);
    assert.deepEqual((await NEW.query('SELECT status, size IS NOT NULL AS size FROM backups')).rows, Array(2).fill({ status: 'ok', size: true }));
});

test('los contadores siguen donde iban: ningún número se repite, tampoco el del último pedido borrado', async () => {
    for (const seq of ['orders_id_seq', 'order_messages_id_seq', 'users_id_seq', 'admin_audit_id_seq', 'complaints_id_seq']) {
        const last = async (db) => (await one(`SELECT last_value::int AS v, is_called FROM ${seq}`, [], db));
        assert.deepEqual(await last(NEW), await last(pool), seq);
    }
    assert.ok((await one('SELECT last_value::int AS v FROM orders_id_seq', [], NEW)).v > (await one('SELECT MAX(id) AS v FROM orders', [], NEW)).v);
});

test('la tienda arranca sobre la base restaurada: el cliente entra con su contraseña y ve su pedido y su chat', async () => {
    const s = await server(WEB + 1, { DATABASE_URL: dbUrl('nueva') });
    const on = { port: WEB + 1 };
    const me = await post('/auth/login', { identifier: 'ana@example.com', password: 'clave-segura' }, on);
    assert.equal(me.status, 200, JSON.stringify(me));
    const mine = await call('/orders/me', { token: me.token, ...on });
    assert.equal(mine.orders.length, 5);
    assert.equal((await call(`/orders/track/${order.token}`, on)).order.items[0].name, 'Club de Fortnite', 'el enlace que ya tenía sigue valiendo');
    const chat = await call(`/orders/track/${order.token}/messages`, on);
    assert.ok(chat.messages.some((m) => m.text === 'hola 👋 "qué tal"\n¿ya?') && chat.messages.some((m) => m.text === 'Ya casi está ✅'));
    // El acceso a su cuenta está, como uno ya borrado.
    const access = chat.messages.find((m) => m.kind === 'access');
    assert.equal(access.accessAvailable, false);
    assert.equal((await call(`/admin/orders/${order.id}/messages/${access.id}/access`, { admin: true, ...on })).status, 410);
    // Los respaldos de antes siguen en el panel y se descargan, también el que se restauró.
    const { backups } = await call('/admin/backups', { admin: true, ...on });
    assert.deepEqual(backups.map((b) => [b.status, b.orders]), [['ok', 5], ['ok', 5]]);
    const got = await Promise.all(backups.map((b) => fetch(`http://localhost:${WEB + 1}/admin/backups/${b.id}/file`, { headers: { 'x-admin-key': 'prueba' } })));
    assert.deepEqual(got.map((r) => r.status), [200, 200]);
    assert.deepEqual(Buffer.from(await got[0].arrayBuffer()), readFileSync(KSB));
    assert.equal(backups[0].size, readFileSync(KSB).length);
    // Y se puede seguir vendiendo.
    const r = await post('/orders', { email: 'ana@example.com', order: { orderId: 800_001, total: 22.9, currency: 'PEN', paymentMethod: 'yape', formData: { name: 'Ana' }, items: [{ id: 'pavos-800', name: '800 V-Bucks', price: 22.9, quantity: 1 }], proof: { data: b64(jpg({ seed: 99, size: 900 })) } } }, on);
    assert.equal(r.status, 201, r.error);
    assert.ok((await call('/admin/orders', { admin: true, ...on })).orders.length === 6);
    assert.doesNotMatch(s.log(), /❌/);
    await s.stop();
});

test('solo carga en una base nueva, y si algo falla no deja nada a medias', async () => {
    const env = (name) => ({ KS_BACKUP_CODE: CODE, DATABASE_URL: dbUrl(name) });
    const before = await everything(NEW);
    const twice = await restore([KSB, '--cargar'], env('nueva'));
    assert.equal(twice.code, 1);
    assert.match(twice.out, /ya tiene pedidos/);
    assert.deepEqual(await everything(NEW), before);

    // Una base ajena con un solo cliente tampoco se toca, ni se le crean tablas.
    const used = new pgLib.Client({ connectionString: dbUrl('usada') });
    await used.connect();
    await used.query(`CREATE TABLE users (id INT, nombre TEXT); INSERT INTO users VALUES (1, 'de otra web')`);
    assert.match((await restore([KSB, '--cargar'], env('usada'))).out, /ya tiene pedidos/);
    assert.deepEqual((await used.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`)).rows, [{ table_name: 'users' }]);
    await used.end();

    // La última tabla no entra: las demás tampoco se quedan.
    const broken = new pgLib.Client({ connectionString: dbUrl('rota') });
    await broken.connect();
    await broken.query(`CREATE TABLE "users" (id SERIAL PRIMARY KEY, username VARCHAR(3) UNIQUE NOT NULL, email VARCHAR(255) UNIQUE NOT NULL, password VARCHAR(255) NOT NULL)`);
    const bad = await restore([KSB, '--cargar'], env('rota'));
    assert.equal(bad.code, 1);
    assert.match(bad.out, /no quedó nada a medias.*too long.*/);
    for (const t of ['users', 'orders', 'site_config', 'admin_audit', 'supplier_config', 'complaints']) assert.equal((await broken.query(`SELECT COUNT(*)::int AS n FROM ${t}`)).rows[0].n, 0, t);
    assert.equal((await broken.query(`SELECT to_regclass('public."Tabla Vieja"') AS t`)).rows[0].t, null);
    await broken.end();
    assert.match((await restore([KSB, '--cargar'], { KS_BACKUP_CODE: CODE, DATABASE_URL: 'https://example.com' })).out, /postgresql:\/\//);
});

test('--json guarda cada tabla en un archivo, con todas sus filas', async () => {
    const out = join(dir, 'tablas');
    const r = await restore([KSB, `--json=${out}`], { KS_BACKUP_CODE: CODE });
    assert.equal(r.code, 0, r.out);
    const read = (t) => JSON.parse(readFileSync(join(out, `${encodeURIComponent(t)}.json`), 'utf8'));
    assert.equal(read('orders').length, 5);
    assert.equal(read('users')[0].full_name, 'Ana «La Ñ» Pérez 👾');
    assert.ok(read('order_messages').some((m) => m.body?.endsWith(RARE)));
    assert.deepEqual(read('season_override'), []);
    assert.equal(read('Tabla Vieja')[0].crudo, '\\x00ff0a5c27');
});

/* ── Todos los días ──────────────────────────────────────────────────────── */

const mails = () => (existsSync(MAIL) ? readdirSync(MAIL) : []).map((f) => readFileSync(join(MAIL, f), 'utf8')).filter((h) => /Asunto: .*sin respaldo/.test(h));

test('el automático: a su hora, uno al día, y si falla reintenta sin borrar nada', async () => {
    await wipe();
    const store = memory(), tick = (t, s = store) => B.backupTick({ now: lima(t), store: s });
    const rows = async () => (await pool.query(`SELECT day::text AS day, status, auto, error, storage_key FROM backups ORDER BY id`)).rows;
    await tick('2027-03-01T03:55');
    assert.equal(store.m.size, 0);
    await tick('2027-03-01T04:05'); await tick('2027-03-01T04:15'); await tick('2027-03-01T18:00');
    assert.deepEqual([...store.m.keys()], ['backups/db-2027-03-01-0405.ksb']);
    assert.deepEqual(await rows(), [{ day: '2027-03-01', status: 'ok', auto: true, error: null, storage_key: 'backups/db-2027-03-01-0405.ksb' }]);

    // Al día siguiente el almacenamiento no responde: cinco intentos, cada uno a la media hora, y ninguno más.
    let tries = 0;
    const down = { ...store, putObject: async () => { tries++; throw new Error('R2 PUT 503: no disponible'); } };
    for (let t = lima('2027-03-02T04:00'); t < lima('2027-03-02T20:00'); t += 600_000) await B.backupTick({ now: t, store: down });
    assert.equal(tries, 5);
    assert.deepEqual((await rows()).slice(1).map((r) => [r.status, r.error, r.storage_key]), Array(5).fill(['failed', 'Cloudflare R2 no respondió bien (error 503).', null]));
    const s = await call('/admin/backups', { admin: true });
    assert.deepEqual([s.backups[0].status, s.last.day], ['failed', '2027-03-01']);
    // El dueño lo intenta a mano: con uno bueno, ya no hay más automáticos ese día.
    const r = await B.startBackup({ now: lima('2027-03-02T21:00'), store });
    assert.equal(await r.done, true);
    await tick('2027-03-02T21:30');
    assert.equal(store.m.size, 2);
});

test('solo vale si al volver a leerlo está entero: perdido, dañado o de otro momento cuenta como fallo', async () => {
    await wipe();
    const base = memory();
    let t = lima('2027-04-01T10:00');
    const attempt = async (store) => { const r = await B.startBackup({ now: (t += 300_000), store: { ...base, ...store } }); assert.equal(await r.done, false); return (await one('SELECT error FROM backups ORDER BY id DESC LIMIT 1')).error; };
    assert.match(await attempt({ getObject: async () => null }), /ya no estaba/);
    assert.match(await attempt({ getObject: async (k) => { const b = Buffer.from(base.m.get(k)); b[b.length >> 1] ^= 1; return { body: b }; } }), /llegó dañado/);
    const other = readFileSync(KSB); // entero y con la misma clave, pero de otro respaldo
    await pool.query(`INSERT INTO site_config (key, value) VALUES ('prueba', 'true')`);
    assert.match(await attempt({ getObject: async () => ({ body: other }) }), /no tiene todas las filas/);
    assert.match(await attempt({ getObject: async () => { throw new Error('R2 GET 403'); } }), /no dio permiso/);
    assert.match(await attempt({ putObject: async () => { throw new TypeError('fetch failed'); } }), /No se pudo guardar/);
    assert.equal(base.m.size, 0, 'un archivo sin comprobar no se queda guardado');
    // Y con el disco de verdad: la carpeta no se puede crear.
    const real = join(dir, 'uploads', 'backups');
    await rm(real, { recursive: true, force: true });
    writeFileSync(real, 'un archivo donde va la carpeta');
    const r = await B.startBackup({ now: (t += 300_000) });
    assert.equal(await r.done, false);
    await rm(real); mkdirSync(real);
});

test('si subirlo tarda demasiado, puede acabar llegando después de borrarlo: su nombre queda anotado y la limpieza lo quita', async () => {
    await wipe();
    const store = memory(), slow = { ...store, putObject: (k, b) => sleep(300).then(() => store.putObject(k, b)) };
    const r = await B.startBackup({ now: lima('2027-05-01T10:00'), store: slow, slowMs: 100 });
    assert.equal(await r.done, false);
    const { error, storage_key: key } = await one('SELECT error, storage_key FROM backups');
    assert.match(error, /tardó demasiado/);
    await sleep(400);
    assert.deepEqual([...store.m.keys()], [key], 'llegó tarde');
    assert.equal(await (await B.startBackup({ now: lima('2027-06-02T10:00'), store })).done, true);
    assert.deepEqual([...store.m.keys()], ['backups/db-2027-06-02-1000.ksb']);
});

test('se restauró uno de antes: los archivos que esa base no conoce se borran al pasar los 6 meses, como dice la política de privacidad', async () => {
    await wipe();
    const folder = join(UPLOADS, 'backups');
    mkdirSync(folder, { recursive: true });
    for (const f of ['db-2027-01-01-0402.ksb', 'db-2027-04-30-0402.ksb', 'nota.txt']) writeFileSync(join(folder, f), 'x');
    assert.equal(await (await B.startBackup({ now: lima('2027-10-15T10:00') })).done, true);
    assert.deepEqual(files(), ['db-2027-04-30-0402.ksb', 'db-2027-10-15-1000.ksb', 'nota.txt']);
    assert.equal(await (await B.startBackup({ now: lima('2027-11-02T10:00') })).done, true);
    assert.deepEqual(files(), ['db-2027-10-15-1000.ksb', 'db-2027-11-02-1000.ksb', 'nota.txt']);
});

test('el panel lista todos los que se pueden descargar, y de los fallidos solo los últimos', async () => {
    await wipe();
    await pool.query(`INSERT INTO backups (day, status, storage_key, counts, size, started_at, finished_at)
        SELECT t::date, 'ok', 'backups/x' || t::date, '{}', 1, t, t FROM generate_series('2026-07-01 09:02Z'::timestamptz, '2026-08-15 12:00Z', '1 day') t`);
    await pool.query(`INSERT INTO backups (day, status, error, started_at, finished_at) SELECT t::date, 'failed', 'x', t, t FROM generate_series('2026-08-16 09:02Z'::timestamptz, '2026-08-23 12:00Z', '4 hours') t`);
    const s = await call('/admin/backups', { admin: true });
    const good = s.backups.filter((b) => b.status === 'ok');
    assert.deepEqual([good.length, good.at(-1).day, s.backups.length - good.length], [46, '2026-07-01', 5]);
    assert.ok(s.backups.slice(0, 8).some((b) => b.id === s.last.id), 'el último bueno se ve sin desplegar la lista');
});

test('si cambia la clave en Railway, el panel avisa hasta que alguien ve el código nuevo', async () => {
    await wipe();
    const state = async () => { const s = await call('/admin/backups', { admin: true }); return [s.newCode, !!s.last?.otherKey]; };
    assert.equal(await (await B.startBackup({ now: Date.now() - 600_000 })).done, true);
    assert.deepEqual(await state(), [false, false]);
    process.env.BACKUP_KEY = 'otra clave, tambien larga';
    try {
        assert.deepEqual(await state(), [true, true]);
        assert.equal(await (await B.startBackup()).done, true);
        assert.deepEqual(await state(), [true, false], 'ya hay uno con la clave nueva, pero nadie guardó su código');
        assert.notEqual((await call('/admin/backups/key', { admin: true })).code, CODE);
        await sleep(100);
        assert.deepEqual(await state(), [false, false]);
    } finally { process.env.BACKUP_KEY = ''; }
});

test('la limpieza borra el archivo y su fila; si el almacenamiento falla al borrar, el respaldo vale igual y se repite mañana', async () => {
    await wipe();
    const store = memory();
    for (let d = 0; d < 100; d++) {
        const at = new Date(lima('2027-01-01T04:02') + d * 86_400_000), key = B.backupKey(at);
        store.m.set(key, 'x');
        await pool.query(`INSERT INTO backups (day, status, storage_key, started_at, finished_at) VALUES ($1, 'ok', $2, $3, $3)`, [B.limaDay(at), key, at]);
    }
    const stuck = { ...store, deleteObject: async () => { throw new Error('R2 DELETE 500'); } };
    assert.equal(await (await B.startBackup({ now: lima('2027-04-11T04:05'), store: stuck })).done, true);
    assert.equal(store.m.size, 101);
    assert.equal(await (await B.startBackup({ now: lima('2027-04-12T04:05'), store })).done, true);
    const days = (await pool.query('SELECT day::text AS day FROM backups ORDER BY day')).rows.map((r) => r.day);
    assert.deepEqual(days.slice(0, 5), ['2027-01-01', '2027-02-01', '2027-03-01', '2027-03-13', '2027-03-14']);
    assert.equal(days.length, store.m.size);
    assert.deepEqual([...store.m.keys()].map((k) => k.slice(11, 21)).sort(), days);
});

test('más de 48 h sin uno bueno: se avisa al dueño una vez al día; recién instalado, todavía no', async () => {
    await wipe();
    const store = { ...memory(), putObject: async () => { throw new Error('R2 PUT 403'); } };
    const tick = (t) => B.backupTick({ now: lima(t), store });
    await tick('2028-05-01T04:05');
    assert.equal((await pool.query('SELECT 1 FROM backups')).rowCount, 1);
    await tick('2028-05-02T04:05'); await tick('2028-05-03T03:00');
    assert.equal(mails().length, 0);
    for (const h of ['04:10', '04:20', '09:00', '23:00']) await tick(`2028-05-03T${h}`);
    assert.equal(mails().length, 1);
    assert.match(mails()[0], /lleva 2 días sin respaldo/);
    assert.match(mails()[0], /no dio permiso/);
    assert.equal((await one(`SELECT COUNT(*)::int AS n FROM admin_audit WHERE action = 'backup.alert'`)).n, 1);
    await tick('2028-05-04T04:20');
    assert.equal((await one(`SELECT COUNT(*)::int AS n FROM admin_audit WHERE action = 'backup.alert'`)).n, 2);
    // Con uno bueno se acabó el aviso.
    assert.equal(await (await B.startBackup({ now: lima('2028-05-05T10:00'), store: memory() })).done, true);
    await tick('2028-05-06T03:00');
    assert.equal((await one(`SELECT COUNT(*)::int AS n FROM admin_audit WHERE action = 'backup.alert'`)).n, 2);
});

test('sin clave o sin almacenamiento no se hace nada, y el panel lo dice', async () => {
    await wipe();
    const keep = { ...process.env };
    for (const [change, config] of [[{ CHAT_VAULT_KEY: '' }, { ready: false, storage: true, key: 'missing' }], [{ BACKUP_KEY: 'corta' }, { ready: false, storage: true, key: 'short' }], [{ STORAGE_DRIVER: '' }, { ready: false, storage: false, key: 'ok' }]]) {
        Object.assign(process.env, change);
        await B.backupTick({ now: lima('2029-01-01T05:00') });
        const r = await post('/admin/backups', {}, { admin: true });
        assert.deepEqual([r.status, r.code], [503, 'OFF']);
        assert.deepEqual((await call('/admin/backups', { admin: true })).config, config);
        if (config.key !== 'ok') assert.equal((await call('/admin/backups/key', { admin: true })).status, 503);
        Object.assign(process.env, keep);
    }
    assert.equal((await pool.query('SELECT 1 FROM backups')).rowCount, 0);
});

test('al arrancar, si hoy aún no hay uno y ya pasaron las 4:00, lo hace solo', async () => {
    await wipe();
    const due = B.autoDue([]);
    B.startBackups({ firstMs: 20, everyMs: 60_000 });
    const n = async () => (await pool.query(`SELECT 1 FROM backups WHERE status = 'ok' AND auto`)).rowCount;
    for (let i = 0; i < 40 && !(await n()); i++) await sleep(50);
    assert.equal(await n(), due ? 1 : 0);
});

/* ── Dos servidores y apagado ────────────────────────────────────────────── */

test('dos servidores a la vez (Railway los solapa al publicar): sale uno solo', async () => {
    await wipe();
    const s = await server(WEB + 2, {});
    const both = await Promise.all([WEB, WEB + 2, WEB, WEB + 2].map((port) => post('/admin/backups', {}, { admin: true, port })));
    assert.deepEqual(both.map((r) => r.status).filter((x) => x === 202).length, 1, JSON.stringify(both));
    assert.ok(both.every((r) => r.status === 202 || ['BUSY', 'TOO_SOON'].includes(r.code)));
    for (let i = 0; i < 100 && (await one('SELECT status FROM backups')).status === 'running'; i++) await sleep(50);
    assert.deepEqual((await pool.query('SELECT status FROM backups')).rows, [{ status: 'ok' }]);
    assert.equal(files().length, 1);

    // El otro tiene uno en marcha: este lo ve y no empieza otro.
    await wipe();
    const holder = new pgLib.Client({ connectionString: dbUrl('tienda') });
    await holder.connect();
    await holder.query('SELECT pg_advisory_lock(20261224, 1)');
    await pool.query(`INSERT INTO backups (day, status) VALUES ('2026-12-24', 'running')`);
    assert.equal((await B.startBackup()).code, 'BUSY');
    assert.ok((await call('/admin/backups', { admin: true })).running);
    // Ese servidor se cayó a la mitad: no bloquea nada y queda dicho.
    await holder.end();
    await sleep(100);
    const seen = await call('/admin/backups', { admin: true });
    assert.deepEqual([seen.running, seen.backups[0].status, seen.backups[0].error], [null, 'failed', B.CUT]);
    await pool.query(`UPDATE backups SET started_at = started_at - INTERVAL '10 minutes'`);
    assert.equal(await (await B.startBackup()).done, true);
    assert.deepEqual((await pool.query('SELECT status, error FROM backups ORDER BY id')).rows, [{ status: 'failed', error: B.CUT }, { status: 'ok', error: null }]);
    await s.stop();
});

test('mientras se respalda, la tienda responde igual y el servidor puede cambiar las tablas', async () => {
    await pool.query(`INSERT INTO order_messages (order_id, sender, kind, body) SELECT $1, 'customer', 'text', repeat(md5(g::text), 12) FROM generate_series(1, 60000) g`, [order.id]);
    await wipe();
    const r = await B.startBackup();
    let worst = 0, n = 0, over = false;
    r.done.then(() => { over = true; });
    const { initDB } = await import('../src/db.js');
    const boot = initDB();
    while (!over) { const t = Date.now(); await call('/season'); worst = Math.max(worst, Date.now() - t); n++; }
    assert.equal(await r.done, true);
    await boot;
    assert.ok(n > 3 && worst < 700, `${n} consultas, la peor ${worst} ms`);
    assert.equal((await one('SELECT counts FROM backups')).counts.order_messages, (await one('SELECT COUNT(*)::int AS n FROM order_messages')).n);
});

test('al apagar no se espera al respaldo: se corta, queda anotado y no deja errores sueltos', async () => {
    await wipe();
    const never = { ...memory(), putObject: () => new Promise(() => {}) }; // el almacenamiento no contesta
    const r = await B.startBackup({ store: never });
    await sleep(1500);
    assert.equal((await call('/admin/backups', { admin: true })).running.step, 'save');
    const t = Date.now();
    await App.shutdown({ end: async () => {} });
    assert.ok(Date.now() - t < 3000, `${Date.now() - t} ms`);
    assert.equal(await r.done, false);
    assert.deepEqual(await one('SELECT status, error FROM backups'), { status: 'failed', error: B.CUT });
    assert.equal((await B.startBackup()).code, 'BUSY', 'ya no empieza otro');
    await NEW.end();
    await sleep(100);
    assert.deepEqual(loose, []);
});
