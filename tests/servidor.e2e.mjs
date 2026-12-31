// El servidor completo con un Postgres temporal propio (no toca .localdb ni ninguna base real): pedidos, chat, cuentas,
// panel, avisos, límites y apagado.
// Uso:  npm run test:servidor
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import bcrypt from 'bcrypt';
import { b64, jpg, png } from './imagen.mjs';
import { CLUB_CODE_PRODUCT as CLUB } from '../src/lib/paymentProof.js';

// KS_SLOT: para correrlas a la vez que otras sin pisarse los puertos.
const SLOT = Number(process.env.KS_SLOT) || 0, PORT = 5444 + SLOT, WEB = 3944 + SLOT, URL = `http://localhost:${WEB}`;
const dir = mkdtempSync(join(tmpdir(), 'ks-srv-pg-'));
const MAIL = mkdtempSync(join(tmpdir(), 'ks-srv-mail-'));
for (const k of Object.keys(process.env)) if (/^(RESEND|VAPID|RAILWAY|R2_|EYAD|KIDSTORE_)/.test(k)) delete process.env[k];
Object.assign(process.env, {
    DATABASE_URL: `postgresql://postgres:local@localhost:${PORT}/srv`, PGSSLMODE: 'disable', PORT: String(WEB), EYAD_SIMULADO: '1',
    MAIL_PREVIEW_DIR: MAIL, ADMIN_EMAIL: 'equipo.prueba@example.com', STORAGE_DRIVER: 'local', UPLOADS_DIR: join(dir, 'uploads'),
    INTERNAL_API_KEY: 'x', ADMIN_SESSION_TOKEN: 'prueba',
});
const pg = new EmbeddedPostgres({ databaseDir: join(dir, 'db'), user: 'postgres', password: 'local', port: PORT, persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {} });

let pool, App;
before(async () => {
    await pg.initialise(); await pg.start(); await pg.createDatabase('srv');
    pool = (await import('../src/db.js')).default;
    App = await import('../src/app.js');
    for (let i = 0; i < 100; i++) { if (await fetch(`${URL}/ready`).then((r) => r.ok, () => false)) return; await sleep(100); }
    throw new Error('El servidor no arrancó');
}, { timeout: 90_000 });
after(async () => {
    pool?.on('error', () => {});
    await pg.stop();
    for (const d of [dir, MAIL]) await rm(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }).catch(() => {});
    setTimeout(() => process.exit(), 300);
}, { timeout: 30_000 });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const v = await fn(); if (v) return v; } return fn(); };
let ipN = 0;
const newIp = () => `10.20.${Math.floor(++ipN / 250)}.${ipN % 250}`;
async function call(path, { method = 'GET', body, admin = false, token, ip = newIp(), headers = {} } = {}) {
    const res = await fetch(`${URL}${path}`, {
        method, body: body && JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip, ...(admin ? { 'x-admin-key': 'prueba' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    });
    const json = await res.json();
    return { ...json, status: res.status, state: json.status }; // `state`: el estado del pedido o de la reseña que trae la respuesta
}
const post = (path, body, o = {}) => call(path, { method: 'POST', body, ...o });
const mails = (to) => readdirSync(MAIL).filter((f) => f.includes(to)).sort().map((f) => {
    const html = readFileSync(join(MAIL, f), 'utf8');
    return { subject: html.match(/Asunto: (.*) -->/)?.[1], html };
}).filter((m) => m.subject && m.html.includes('</html>')); // uno a medio escribir todavía no cuenta
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];

let num = 500_000, seed = 0;
const body = ({ email = 'cliente@example.com', proof = b64(jpg({ seed: ++seed % 250, size: 400 + seed })), ...over } = {}) => ({
    email, order: { orderId: ++num, total: 22.9, currency: 'PEN', paymentMethod: 'yape', lang: 'ES', formData: { name: 'Diego Pérez', phone: '999888777', epicUser: 'diego_1' },
        items: [{ id: 'pavos-800', name: '800 V-Bucks', price: 22.9, quantity: 1 }], ...(proof ? { proof: { data: proof } } : {}), ...over },
});
/** Pedido guardado: { dbId, token, orderId }. */
async function buy(over, o) {
    const b = body(over);
    const r = await post('/orders', b, o);
    assert.equal(r.status, 201, r.error);
    return { dbId: r.id, token: r.token, orderId: b.order.orderId };
}
const setStatus = (dbId, status, extra = {}) => call('/admin/orders/status', { method: 'PATCH', admin: true, body: { id: String(dbId), status, ...extra } });
const listed = async (dbId, q = '') => (await call(`/admin/orders${q}`, { admin: true })).orders.find((o) => o.dbId === String(dbId) || o.id === String(dbId) || String(o.dbId) === String(dbId));

/* ── Servidor ────────────────────────────────────────────────────────────── */

test('arranca con las tablas nuevas y otra vez encima sin romper nada', async () => {
    const { initDB } = await import('../src/db.js');
    await initDB(); // las migraciones se pueden repetir
    const cols = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'orders'`);
    for (const c of ['guest', 'proof_hash', 'new_proof_at', 'chat_notice_at']) assert.ok(cols.rows.some((r) => r.column_name === c), c);
    assert.deepEqual({ ...(await (await fetch(`${URL}/health`)).json()) }, { status: 'up' });
    assert.deepEqual({ ...(await (await fetch(`${URL}/ready`)).json()) }, { status: 'ready' });
});

test('arrancar mientras un respaldo ocupa los pedidos: la tienda no se queda esperando y al soltarla termina', async () => {
    const { initDB } = await import('../src/db.js');
    const backup = await pool.connect();
    await backup.query('BEGIN');
    await backup.query('SELECT COUNT(*) FROM orders');
    let ready = false;
    const boot = initDB().then(() => { ready = true; });
    let worst = 0;
    for (const end = Date.now() + 2500; Date.now() < end; await sleep(40)) {
        const t = Date.now();
        await pool.query('SELECT 1 FROM orders LIMIT 1');
        worst = Math.max(worst, Date.now() - t);
    }
    assert.equal(ready, false);
    assert.ok(worst < 2000, `${worst} ms`); // antes: lo que durara el respaldo
    await backup.query('COMMIT');
    backup.release();
    await boot;
});

test('cabeceras: el permiso del navegador se recuerda y las respuestas grandes van comprimidas', async () => {
    const pre = await fetch(`${URL}/orders`, { method: 'OPTIONS', headers: { origin: 'https://www.kidstoreperu.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
    assert.equal(pre.headers.get('access-control-max-age'), '86400');
    assert.equal(pre.headers.get('access-control-allow-origin'), 'https://www.kidstoreperu.com');
    for (let i = 0; i < 8; i++) await buy({ email: `peso${i}@example.com` });
    const raw = (enc) => new Promise((ok, bad) => http.get(`${URL}/admin/orders`, { headers: { 'x-admin-key': 'prueba', ...(enc ? { 'accept-encoding': enc } : {}) } }, (res) => {
        const parts = []; res.on('data', (d) => parts.push(d)).on('end', () => ok({ enc: res.headers['content-encoding'], type: res.headers['content-type'], bytes: Buffer.concat(parts).length })).on('error', bad);
    }));
    const zipped = await raw('gzip'), plain = await raw('');
    assert.equal(zipped.enc, 'gzip');
    assert.match(zipped.type, /application\/json/);
    assert.equal(plain.enc, undefined);
    assert.ok(zipped.bytes * 3 < plain.bytes, `${zipped.bytes} de ${plain.bytes}`);
    assert.ok((await call('/admin/orders', { admin: true })).orders.length >= 8); // fetch la descomprime solo
});

test('el límite se mira antes de leer el cuerpo, y lo que pesa demasiado se dice claro', async () => {
    const ip = newIp();
    for (let i = 0; i < 30; i++) await post('/orders', {}, { ip });
    const big = { email: 'x@example.com', order: { proof: { data: 'A'.repeat(8_600_000) } } };
    assert.equal((await post('/orders', big, { ip })).status, 429);
    const tooBig = await post('/orders', big);
    assert.equal(tooBig.status, 413);
    assert.match(tooBig.error, /demasiado grande/);
    // Una ruta sin imágenes no acepta más de 200 kb.
    assert.equal((await post('/auth/login', { identifier: 'a', password: 'A'.repeat(300_000) })).status, 413);
    const broken = await fetch(`${URL}/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-forwarded-for': newIp() }, body: '{"a":' });
    assert.equal(broken.status, 400);
    assert.equal((await fetch(`${URL}/orders`, { method: 'POST', headers: { 'x-forwarded-for': newIp() } })).status, 400); // sin cuerpo
});

/* ── Pedidos ─────────────────────────────────────────────────────────────── */

test('C11: cada método con su moneda y ningún producto gratis; lo que ofrece hoy la web entra', async () => {
    for (const m of ['yape', 'plin', 'transferencia']) {
        assert.equal((await post('/orders', body({ paymentMethod: m }))).status, 201, m);
        assert.equal((await post('/orders', body({ paymentMethod: m, currency: 'USD', total: 6.6 }))).code, 'BAD_PAYMENT', m);
    }
    for (const m of ['paypal', 'binance']) {
        assert.equal((await post('/orders', body({ paymentMethod: m, currency: 'USD', total: 6.6 }))).status, 201, m);
        assert.equal((await post('/orders', body({ paymentMethod: m }))).code, 'BAD_PAYMENT', m);
    }
    for (const m of ['bizum', 'efectivo', '__proto__', 'Yape gratis']) assert.equal((await post('/orders', body({ paymentMethod: m }))).code, 'BAD_PAYMENT', m);
    assert.equal((await post('/orders', body({ paymentMethod: 'yape', currency: 'EUR' }))).code, 'BAD_PAYMENT');
    const items = [{ id: 'pavos-800', name: '800 V-Bucks', price: 22.9, quantity: 1 }, { id: 'pavos-2400', name: '2.400 V-Bucks', price: 0, quantity: 1 }];
    const free = await post('/orders', body({ items }));
    assert.equal(free.status, 400);
    assert.equal(free.code, 'BAD_ITEM');
});

test('un pedido con caracteres nulos o invisibles se guarda limpio (antes daba error 500)', async () => {
    const o = await buy({ formData: { name: '✅ Ana\u0000 \u202EPérez', uid: '１２３\u200B456', notes: 'hola\u0000\n\n\n\n\n\nadiós' }, items: [{ id: 'pavos-800', name: '800\u0000 V-Bucks', price: 22.9, quantity: 1, details: { uid: '99\u200B9' } }] });
    const r = await one('SELECT form_data, (SELECT name FROM order_items WHERE order_id = o.id) AS name, (SELECT details FROM order_items WHERE order_id = o.id) AS details FROM orders o WHERE id = $1', [o.dbId]);
    assert.deepEqual(r.form_data, { name: 'Ana Pérez', uid: '123456', notes: 'hola\n\n\nadiós' });
    assert.equal(r.name, '800 V-Bucks');
    assert.deepEqual(r.details, { uid: '999' });
    const m = await post(`/orders/track/${o.token}/messages`, { text: 'hola\u0000 qué tal' });
    assert.equal(m.status, 201);
    assert.equal((await one('SELECT body FROM order_messages WHERE id = $1', [m.id])).body, 'hola qué tal');
    assert.equal((await post(`/orders/track/${o.token}/messages`, { text: '\u200B\u0000 ' })).status, 400);
});

test('una captura que no se puede abrir o ilegible no vale, y no queda ningún pedido', async () => {
    const before = (await one('SELECT COUNT(*)::int AS n FROM orders')).n;
    assert.match((await post('/orders', body({ proof: b64(png({ width: 1, height: 1 })) }))).error, /pequeña/);
    assert.match((await post('/orders', body({ proof: b64(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 1)])) }))).error, /captura/);
    assert.equal((await post('/orders', body({ proof: null }))).code, 'PROOF_REQUIRED');
    assert.equal((await one('SELECT COUNT(*)::int AS n FROM orders')).n, before);
});

test('cada error al guardar el pedido lleva su código, con el texto en español de siempre', async () => {
    const said = async (b) => { const r = await post('/orders', b); return [r.status, r.code, r.error]; };
    assert.deepEqual(await said(body({ email: 'ana@' })), [400, 'BAD_EMAIL', 'Email y orden son requeridos.']);
    assert.deepEqual(await said({ email: 'ana@example.com' }), [400, 'INCOMPLETE', 'Email y orden son requeridos.']);
    assert.deepEqual(await said(body({ items: [] })), [400, 'INCOMPLETE', 'Datos del pedido incompletos.']);
    assert.deepEqual(await said(body({ proof: 'aG9sYQ==' })), [400, 'BAD_PROOF', 'La imagen del comprobante no es válida.']);
    assert.deepEqual(await said(body({ proof: null })), [400, 'PROOF_REQUIRED', 'Sube la captura de tu pago para confirmar el pedido.']);
    const lost = await post('/orders/track/resend', { email: 'x' });
    assert.deepEqual([lost.status, lost.code, lost.error], [400, 'BAD_EMAIL', 'Escribe un correo válido.']);
});

test('C6: captura repetida, número repetido y pedido con el correo de otra cuenta se marcan en el panel', async () => {
    await pool.query('INSERT INTO users (username, email, password) VALUES ($1, $2, $3)', ['duena', 'Duena@example.com', await bcrypt.hash('clave-segura', 4)]);
    const same = b64(jpg({ seed: 251, size: 900 }));
    const a = await buy({ email: 'a1@example.com', proof: same });
    const c = await buy({ email: 'duena@example.com' }); // sin iniciar sesión
    const dup = body({ email: 'b1@example.com', proof: same });
    dup.order.orderId = a.orderId; // el número lo elige el navegador
    const b = await post('/orders', dup);
    assert.equal(b.status, 201);
    const A = await listed(a.dbId), B = await listed(b.id), C = await listed(c.dbId);
    assert.deepEqual(A.proofSeenIn, [{ id: String(b.id), orderId: a.orderId }]);
    assert.deepEqual(B.proofSeenIn, [{ id: String(a.dbId), orderId: a.orderId }]);
    assert.equal(A.sameNumber, true);
    assert.equal(B.sameNumber, true);
    assert.equal(A.guest, undefined);
    assert.equal(C.guest, true);
    assert.equal(C.sameNumber, undefined);
    assert.equal(C.proofSeenIn, undefined);
    // La misma captura mandada después por el chat de otro pedido también cuenta.
    await post(`/orders/track/${c.token}/messages`, { image: { data: same } });
    assert.equal((await listed(c.dbId)).proofSeenIn.length, 2);
    // Con la sesión de esa cuenta no es «invitado».
    const s = await post('/auth/login', { identifier: 'duena', password: 'clave-segura' });
    const mine = await buy({ email: 'duena@example.com' }, { token: s.token });
    assert.equal((await listed(mine.dbId)).guest, undefined);
    const me = await call('/orders/me', { token: s.token });
    assert.equal(me.orders.find((o) => o.orderId === c.orderId).guest, true);
});

test('la lista del panel: todos por defecto; por id, por días, por texto y por páginas', async () => {
    const all = await call('/admin/orders', { admin: true });
    assert.equal(all.orders.length, all.total);
    const o = await buy({ email: 'busca_100%@example.com', formData: { name: 'Zoila Baca', phone: '+51 987 654 321', uid: '800111222' } });
    const old = await buy({ email: 'viejo@example.com' });
    await pool.query(`UPDATE orders SET created_at = NOW() - INTERVAL '90 days', status = 'delivered' WHERE id = $1`, [old.dbId]);
    const oldOpen = await buy({ email: 'viejo2@example.com' });
    await pool.query(`UPDATE orders SET created_at = NOW() - INTERVAL '90 days' WHERE id = $1`, [oldOpen.dbId]);
    const ids = async (q) => (await call(`/admin/orders?${q}`, { admin: true })).orders.map((x) => Number(x.dbId ?? x.id));
    assert.deepEqual(await ids(`ids=${o.dbId},${old.dbId},zz`), (await ids(`ids=${old.dbId},${o.dbId}`)));
    assert.equal((await ids(`ids=${o.dbId}`)).length, 1);
    assert.deepEqual(await ids('ids='), []);
    const recent = await ids('days=30');
    assert.ok(recent.includes(o.dbId) && !recent.includes(old.dbId));
    assert.ok(recent.includes(oldOpen.dbId), 'uno viejo que sigue por verificar siempre sale');
    for (const q of ['zoila', '987654321', '800111222', `%23${o.orderId}`, encodeURIComponent('busca_100%@')]) assert.deepEqual(await ids(`q=${q}`), [o.dbId], q);
    assert.deepEqual(await ids('q=%25%25%25'), []); // % no es comodín
    const page = await ids('limit=3');
    assert.equal(page.length, 3);
    assert.ok((await ids(`limit=3&before=${o.dbId}`)).every((x) => x < o.dbId));
});

test('?days= trae también lo viejo que espera algo: mensajes sin leer, una reseña por revisar o un reembolso de esos días', async () => {
    const old = async (email, sql) => { const o = await buy({ email }); await setStatus(o.dbId, 'cancelled', { notify: false }); await pool.query(`UPDATE orders SET created_at = NOW() - INTERVAL '200 days'${sql} WHERE id = $1`, [o.dbId]); return o.dbId; };
    const quiet = await old('viejo1@example.com', ''), wrote = await old('viejo2@example.com', ''), review = await old('viejo3@example.com', '');
    const back = await old('viejo4@example.com', `, status = 'refunded', refunded_at = NOW() - INTERVAL '20 days', refund_amount = 5`);
    await pool.query(`INSERT INTO order_messages (order_id, sender, kind, body) VALUES ($1, 'customer', 'text', 'hola')`, [wrote]);
    await pool.query(`INSERT INTO order_reviews (order_id, rating, consent, status) VALUES ($1, 5, TRUE, 'pending')`, [review]);
    const has = async (days) => { const { orders } = await call(`/admin/orders?days=${days}`, { admin: true }); return [quiet, wrote, review, back].map((id) => orders.some((o) => o.id === String(id))); };
    assert.deepEqual(await has(30), [false, true, true, true]);
    assert.deepEqual(await has(7), [false, true, true, false], 'reembolsado fuera de esos días');
    await call(`/admin/orders/${wrote}/messages?seen=1`, { admin: true });
    await pool.query('DELETE FROM order_reviews WHERE order_id = $1', [review]);
    assert.deepEqual(await has(30), [false, false, false, true], 'leído y revisada: ya no esperan nada');
    const fresh = await buy();
    assert.equal((await listed(fresh.dbId)).chatUnread, 0, 'la captura del pago no es un mensaje sin leer');
    await post(`/orders/track/${fresh.token}/messages`, { text: '¿ya?' });
    assert.equal((await listed(fresh.dbId)).chatUnread, 1);
});

/* ── Chat ────────────────────────────────────────────────────────────────── */

test('C2: el mismo envío repetido no sale dos veces (cliente y panel, texto e imagen, y a la vez)', async () => {
    const o = await buy();
    const path = `/orders/track/${o.token}/messages`, adminPath = `/admin/orders/${o.dbId}/messages`;
    const first = await post(path, { text: 'hola', clientId: 'cliente-0001' });
    const again = await post(path, { text: 'hola', clientId: 'cliente-0001' });
    assert.deepEqual([first.status, again.status, again.id, again.duplicate], [201, 200, first.id, true]);
    const many = await Promise.all(Array.from({ length: 6 }, () => post(path, { image: { data: b64(jpg({ seed: 9 })) }, clientId: 'cliente-0002' })));
    assert.equal(new Set(many.map((m) => m.id)).size, 1);
    assert.equal(many.filter((m) => m.status === 201).length, 1);
    const a1 = await post(adminPath, { text: 'te ayudo', clientId: 'panel_00001' }, { admin: true });
    const a2 = await post(adminPath, { text: 'te ayudo', clientId: 'panel_00001' }, { admin: true });
    assert.deepEqual([a2.status, a2.id, a2.duplicate], [200, a1.id, true]);
    const chat = await call(path);
    const mine = chat.messages.filter((m) => m.clientId);
    assert.deepEqual(mine.map((m) => m.clientId), ['cliente-0001', 'cliente-0002', 'panel_00001']);
    // Un código raro se ignora: el mensaje entra igual.
    assert.equal((await post(path, { text: 'x', clientId: 'no válido!' })).status, 201);
    // El mismo código en otro pedido es otro mensaje.
    const other = await buy();
    assert.equal((await post(`/orders/track/${other.token}/messages`, { text: 'hola', clientId: 'cliente-0001' })).status, 201);
});

test('chat con negrita: la página nueva recibe las marcas, la de antes el texto limpio, y un panel de antes escribe sin formato', async () => {
    const o = await buy();
    const path = `/orders/track/${o.token}/messages`, adminPath = `/admin/orders/${o.dbId}/messages`;
    await post(adminPath, { text: '*Listo* _ya_', fmt: true }, { admin: true });
    await post(adminPath, { text: 'Epic ID: _Luna_' }, { admin: true });
    await post(path, { text: 'ok *gracias*', fmt: true }); // el cliente no puede dar formato
    const seen = async (p, on) => (await call(p, on)).messages.filter((m) => m.text).slice(-3).map((m) => [m.text, m.fmt]);
    for (const [p, on] of [[path], [adminPath, { admin: true }]]) {
        assert.deepEqual(await seen(`${p}?after=0&fmt=1`, on), [['*Listo* _ya_', true], ['Epic ID: _Luna_', undefined], ['ok *gracias*', undefined]]);
        assert.deepEqual(await seen(`${p}?after=0`, on), [['Listo ya', undefined], ['Epic ID: _Luna_', undefined], ['ok *gracias*', undefined]]);
    }
    const all = (await call(`${path}?after=0&fmt=1`)).messages.filter((m) => m.auto);
    assert.ok(all.length > 0 && all.every((m) => m.fmt === true));
});

test('C3: pedidos con mensajes del equipo sin leer', async () => {
    const s = await post('/auth/login', { identifier: 'duena@example.com', password: 'clave-segura' });
    const o = await buy({ email: 'duena@example.com' }, { token: s.token });
    const unread = async () => (await call('/orders/me', { token: s.token })).orders.find((x) => x.orderId === o.orderId).unread;
    assert.equal(await unread(), 0);
    await post(`/admin/orders/${o.dbId}/messages`, { text: 'uno' }, { admin: true });
    const last = await post(`/admin/orders/${o.dbId}/messages`, { text: 'dos' }, { admin: true });
    assert.equal(await unread(), 2);
    await call(`/orders/track/${o.token}/messages?after=${last.id}&seen=1`);
    assert.equal(await unread(), 0);
});

test('«Visto»: lo que llega durante la espera no se marca como leído hasta la siguiente consulta', async () => {
    const o = await buy();
    const top = (await call(`/orders/track/${o.token}/messages`)).messages.at(-1).id;
    const waiting = call(`/orders/track/${o.token}/messages?after=${top}&seen=1&wait=1`);
    await sleep(300);
    const m = await post(`/admin/orders/${o.dbId}/messages`, { text: 'tu código está listo' }, { admin: true });
    const got = await waiting;
    assert.deepEqual(got.messages.map((x) => x.id), [m.id]);
    const seen = async () => (await call(`/admin/orders/${o.dbId}/messages`, { admin: true })).seenByCustomer;
    assert.ok(await seen() < m.id, 'todavía no lo vio');
    await call(`/orders/track/${o.token}/messages?after=${m.id}&seen=1`);
    assert.equal(await seen(), m.id);
    // Un número inventado no marca mensajes futuros como leídos.
    await call(`/orders/track/${o.token}/messages?after=999999999&seen=1`);
    assert.equal(await seen(), m.id);
});

test('cerró la página sin leer: el correo sale más tarde; si lo leyó, no', async () => {
    const { sweepChatNotices } = await import('../src/lib/chatNotice.js');
    const run = async (email, reads) => {
        const o = await buy({ email });
        await call(`/orders/track/${o.token}/messages`); // está en la página ahora mismo
        const m = await post(`/admin/orders/${o.dbId}/messages`, { text: 'ya casi está' }, { admin: true });
        const due = await until(async () => (await one('SELECT chat_notice_at FROM orders WHERE id = $1', [o.dbId])).chat_notice_at);
        assert.ok(due > new Date(), 'queda anotado para más tarde');
        assert.equal(mails(email).filter((x) => /mensaje/i.test(x.subject)).length, 0);
        if (reads) await call(`/orders/track/${o.token}/messages?after=${m.id}&seen=1`);
        await pool.query(`UPDATE orders SET chat_notice_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [o.dbId]);
        await sweepChatNotices();
        await sweepChatNotices(); // no lo repite
        return mails(email).filter((x) => x.html.includes('ya casi está')).length;
    };
    assert.equal(await run('se.fue@example.com', false), 1);
    assert.equal(await run('lo.leyo@example.com', true), 0);
});

test('pago rechazado y el cliente manda otra captura: se marca, se le confirma una vez y el estado no cambia', async () => {
    const o = await buy({ email: 'rechazo@example.com' });
    assert.equal((await setStatus(o.dbId, 'rejected', { note: 'No se ve el monto' })).status, 200);
    const path = `/orders/track/${o.token}/messages`;
    assert.equal((await call(path)).newProof, false);
    await post(path, { text: 'ahora la mando' });
    assert.equal((await call(path)).newProof, false);
    await post(path, { image: { data: b64(jpg({ seed: 33 })) } });
    await post(path, { image: { data: b64(jpg({ seed: 34 })) } });
    const chat = await call(path);
    assert.equal(chat.newProof, true);
    assert.equal(chat.order.status, 'rejected');
    assert.equal((await one(`SELECT COUNT(*)::int AS n FROM order_messages WHERE order_id = $1 AND meta->>'auto' = 'new_proof'`, [o.dbId])).n, 1);
    assert.equal((await listed(o.dbId)).newProof, true);
    assert.equal((await setStatus(o.dbId, 'payment_review', { from: 'rejected' })).status, 200);
    assert.equal((await listed(o.dbId)).newProof, undefined);
    assert.equal((await call(path)).newProof, false);
});

test('la otra captura tampoco vale: se rechaza de nuevo en un solo paso, con su motivo, y se avisa una vez', async () => {
    const o = await buy({ email: 'segundo.rechazo@example.com' }), path = `/orders/track/${o.token}/messages`;
    const news = async () => ({ mails: mails('segundo.rechazo').filter((m) => /No pudimos confirmar/.test(m.subject)).length,
        ...(await one(`SELECT COUNT(*) FILTER (WHERE kind = 'status' AND body = 'rejected')::int AS said, COUNT(*) FILTER (WHERE meta->>'auto' = 'rejected')::int AS auto FROM order_messages WHERE order_id = $1`, [o.dbId])),
        ...(await one(`SELECT COUNT(*)::int AS logged FROM admin_audit WHERE action = 'order_status' AND detail->>'orderId' = $1 AND detail->>'to' = 'rejected'`, [String(o.orderId)])) });
    await setStatus(o.dbId, 'rejected', { from: 'payment_review', note: 'No se ve el monto' });
    // Sin otra captura, repetirlo no le escribe otra vez.
    assert.equal((await setStatus(o.dbId, 'rejected', { from: 'rejected', note: 'No se ve el monto' })).status, 200);
    await until(async () => (await news()).mails === 1);
    assert.deepEqual(await news(), { mails: 1, said: 1, auto: 1, logged: 1 });
    await post(path, { image: { data: b64(jpg({ seed: 71 })) } });
    // Dos toques a la vez.
    const twice = await Promise.all([1, 2].map(() => setStatus(o.dbId, 'rejected', { from: 'rejected', note: 'Es de otro pedido' })));
    assert.ok(twice.some((r) => r.status === 200) && twice.every((r) => r.status === 200 || r.code === 'STATE_CHANGED'), JSON.stringify(twice));
    await until(async () => (await news()).mails === 2);
    await sleep(200);
    assert.deepEqual(await news(), { mails: 2, said: 2, auto: 2, logged: 2 });
    assert.ok(mails('segundo.rechazo').some((m) => m.html.includes('Es de otro pedido')));
    const chat = await call(path);
    assert.deepEqual([chat.newProof, chat.order.status, (await listed(o.dbId)).statusNote, (await listed(o.dbId)).newProof], [false, 'rejected', 'Es de otro pedido', undefined]);
    assert.deepEqual((await one(`SELECT detail FROM admin_audit WHERE action = 'order_status' ORDER BY id DESC LIMIT 1`)).detail, { orderId: o.orderId, from: 'rejected', to: 'rejected', again: true });
    // Y puede mandar otra: vuelve a la cola.
    await post(path, { image: { data: b64(jpg({ seed: 72 })) } });
    assert.equal((await listed(o.dbId)).newProof, true);
});

test('C4: tras «ya lo recibí» puede reabrir el chat con un problema durante 48 h', async () => {
    const o = await buy({ email: 'reabre@example.com' });
    await setStatus(o.dbId, 'delivered');
    assert.equal((await post(`/orders/track/${o.token}/received`, {})).status, 200);
    const path = `/orders/track/${o.token}/messages`;
    let chat = await call(path);
    assert.deepEqual([chat.canReopen, chat.canWrite, chat.received], [true, false, true]);
    assert.equal((await call(`/orders/track/${o.token}`)).canReopen, true);
    assert.equal((await post(`/orders/track/${o.token}/problem`, {})).status, 200);
    chat = await call(path);
    assert.deepEqual([chat.canReopen, chat.canWrite, chat.received, chat.chat.problem], [false, true, false, true]);
    assert.ok(await until(() => mails('equipo.prueba').some((m) => /Problema con el pedido/.test(m.subject) && m.subject.includes(o.orderId))));
    // Pasadas las 48 h ya no.
    await post(`/orders/track/${o.token}/received`, {});
    await pool.query(`UPDATE orders SET delivered_at = NOW() - INTERVAL '49 hours' WHERE id = $1`, [o.dbId]);
    assert.equal((await call(path)).canReopen, false);
    assert.equal((await post(`/orders/track/${o.token}/problem`, {})).status, 409);
});

/* ── Panel ───────────────────────────────────────────────────────────────── */

test('C1: no se pisa el cambio de otro administrador, y un pedido reembolsado no se rechaza', async () => {
    const o = await buy({ email: 'estados@example.com' });
    assert.equal((await setStatus(o.dbId, 'processing', { from: 'payment_review' })).status, 200);
    const late = await setStatus(o.dbId, 'rejected', { from: 'payment_review', note: 'x' });
    assert.deepEqual([late.status, late.code, late.current], [409, 'STATE_CHANGED', 'processing']);
    assert.equal((await setStatus(o.dbId, 'processing')).status, 200, 'sin `from`, como siempre');

    const shot = { images: [{ data: b64(jpg({ seed: 41 })) }] };
    const r1 = await setStatus(o.dbId, 'refunded', { from: 'processing', amount: 10, ...shot });
    assert.equal(r1.status, 200, r1.error);
    for (const to of ['rejected', 'cancelled']) assert.equal((await setStatus(o.dbId, to, { from: 'refunded', note: 'x' })).code, 'ALREADY_REFUNDED');
    const again = await setStatus(o.dbId, 'refunded', { from: 'refunded', amount: 12.9, ...shot });
    assert.deepEqual([again.status, again.code, again.previous.amount, again.previous.currency], [409, 'REFUND_AGAIN', 10, 'PEN']);
    assert.ok(again.previous.at);
    assert.equal(again.total, undefined, '10 + 12.90 es justo lo que pagó: no se pasa');
    // Reabierto y reembolsado otra vez: también pregunta.
    assert.equal((await setStatus(o.dbId, 'processing', { from: 'refunded' })).status, 200);
    assert.equal((await setStatus(o.dbId, 'refunded', { from: 'processing', amount: 12.9, ...shot })).code, 'REFUND_AGAIN');
    // A propósito, sí. Dos toques a la vez solo cuentan una vez.
    const twice = await Promise.all([1, 2].map(() => setStatus(o.dbId, 'refunded', { from: 'processing', amount: 12.9, again: true, ...shot })));
    assert.deepEqual(twice.map((x) => x.status).sort(), [200, 409]);
    const row = await listed(o.dbId);
    assert.equal(row.refundAmount, 12.9);
    assert.deepEqual(row.refunds.map((f) => f.amount), [10, 12.9]);
    // Otra parte más, con el pedido ya reembolsado.
    assert.equal((await setStatus(o.dbId, 'refunded', { from: 'refunded', amount: 1, again: true, ...shot })).status, 200);
    assert.deepEqual((await listed(o.dbId)).refunds.map((f) => f.amount), [10, 12.9, 1]);
    // Cuenta todo lo devuelto, no solo lo último, y avisa si con este se le devuelve más de lo que pagó.
    const more = await setStatus(o.dbId, 'refunded', { from: 'refunded', amount: 5, ...shot });
    assert.deepEqual([more.code, more.previous.amount, more.total], ['REFUND_AGAIN', 23.9, 22.9]);
    await pool.query('DELETE FROM order_refunds WHERE order_id = $1', [o.dbId]);
    assert.equal((await setStatus(o.dbId, 'refunded', { from: 'refunded', amount: 5, ...shot })).previous.amount, 1, 'sin filas: el dato del pedido');

    const c = await buy({ email: 'cancelado@example.com' });
    await setStatus(c.dbId, 'cancelled', { note: 'pidió cancelar' });
    assert.equal((await setStatus(c.dbId, 'rejected', { note: 'x' })).code, 'ALREADY_CANCELLED');
});

test('«ya lo recibí» y una reseña no son mensajes sin leer; un problema y lo que escriba, sí', async () => {
    const unread = async (o) => (await listed(o.dbId)).chatUnread;
    const o = await buy({ email: 'recibido@example.com' });
    await setStatus(o.dbId, 'delivered');
    assert.equal((await post(`/orders/track/${o.token}/received`, {})).status, 200);
    assert.ok((await post(`/orders/track/${o.token}/review`, { rating: 5, comment: 'Todo bien', name: 'Ana', consent: true })).success);
    assert.equal(await unread(o), 0);
    await pool.query('DELETE FROM order_reviews WHERE order_id = $1', [o.dbId]); // la prueba de las reseñas las cuenta todas
    const p = await buy({ email: 'conproblema@example.com' });
    await setStatus(p.dbId, 'delivered');
    assert.equal((await post(`/orders/track/${p.token}/problem`, {})).status, 200);
    assert.equal(await unread(p), 1);
    await post(`/orders/track/${p.token}/messages`, { text: 'no me llegó' });
    assert.equal(await unread(p), 2);
});

test('el registro nombra el pedido con el número que se busca en el panel', async () => {
    const o = await buy({ email: 'registro@example.com' });
    await setStatus(o.dbId, 'delivered');
    assert.equal((await call(`/admin/orders/${o.dbId}/chat`, { method: 'PATCH', body: { state: 'closed' }, admin: true })).status, 200);
    await pool.query(`INSERT INTO admin_audit (action, detail) VALUES ('auto.retry', $1), ('auto.manual', '{"order":"99999999","row":1}'), ('auto.target', '{"order":"x"}')`, [JSON.stringify({ order: Number(o.dbId), queued: 1 })]);
    const seen = await until(async () => {
        const { entries } = await call('/admin/audit?limit=10', { admin: true });
        return entries.some((e) => e.action === 'chat_state') && entries;
    });
    const of = (action) => seen.find((e) => e.action === action).detail;
    assert.equal(String(of('chat_state').order_id), String(o.orderId));
    assert.equal(String(of('auto.retry').order_id), String(o.orderId));
    assert.deepEqual([of('auto.manual').order_id, of('auto.target').order_id], [undefined, undefined], 'un pedido que ya no está no rompe la lista');
    assert.deepEqual(seen.map((e) => e.id), seen.map((e) => e.id).sort((a, b) => b - a));
});

test('cancelar sin avisar: ni correo ni aviso, y queda anotado; en los demás estados el cliente se entera siempre', async () => {
    const o = await buy({ email: 'sin.aviso@example.com' });
    await until(() => mails('sin.aviso').length);
    // Un mensaje sin leer que estaba por avisarse también se queda sin correo.
    await call(`/orders/track/${o.token}/messages`);
    await post(`/admin/orders/${o.dbId}/messages`, { text: 'hola' }, { admin: true });
    await until(async () => (await one('SELECT chat_notice_at FROM orders WHERE id = $1', [o.dbId])).chat_notice_at);
    const n = mails('sin.aviso').length;
    assert.equal((await setStatus(o.dbId, 'cancelled', { from: 'payment_review', notify: false })).status, 200);
    await pool.query(`UPDATE orders SET chat_notice_at = chat_notice_at - INTERVAL '1 hour' WHERE id = $1`, [o.dbId]);
    await (await import('../src/lib/chatNotice.js')).sweepChatNotices();
    await sleep(300);
    assert.equal(mails('sin.aviso').length, n);
    assert.equal((await call(`/orders/track/${o.token}`)).order.status, 'cancelled');
    const last = async () => (await one(`SELECT detail FROM admin_audit WHERE action = 'order_status' ORDER BY id DESC LIMIT 1`)).detail;
    assert.deepEqual(await last(), { orderId: o.orderId, from: 'payment_review', to: 'cancelled', silent: true });
    // `notify: false` no vale para otra cosa.
    const p = await buy({ email: 'con.aviso@example.com' });
    await setStatus(p.dbId, 'processing', { notify: false });
    assert.ok(await until(() => mails('con.aviso').some((m) => /Pago confirmado/.test(m.subject))));
    assert.equal((await last()).silent, undefined);
});

test('en la página del pedido y en «Mis pedidos»: a qué cuenta va cada producto, sin enlaces ni otros datos', async () => {
    const { token } = await post('/auth/login', { identifier: 'duena@example.com', password: 'clave-segura' });
    const o = await buy({ email: 'duena@example.com', total: 45.8, items: [
        { id: 'pavos-800', name: '800 V-Bucks', price: 22.9, quantity: 1, details: { platform: 'Xbox', user: 'correo@example.com', link: 'https://ejemplo.com/x' } },
        { id: 'tokens-80', name: '80 Tokens', price: 22.9, quantity: 1, details: { uid: '123456789', server: '2001', gameName: 'Ana' } }] }, { token });
    const mine = async (id) => (await call('/orders/me', { token })).orders.find((x) => x.orderId === id).items.map((i) => i.details);
    const shown = [{ platform: 'Xbox' }, { gameName: 'Ana', uid: '123456789', server: '2001' }];
    assert.deepEqual((await call(`/orders/track/${o.token}`)).order.items.map((i) => i.details), shown);
    assert.deepEqual(await mine(o.orderId), shown); // con esto, «Comprar de nuevo» no vuelve a pedir el ID
    const plain = await buy();
    assert.equal((await call(`/orders/track/${plain.token}`)).order.items[0].details, undefined);
});

test('una captura sale siempre como imagen: ni se ejecuta ni se interpreta', async () => {
    const o = await buy();
    const { messages } = await call(`/orders/track/${o.token}/messages`);
    const sent = await post(`/orders/track/${o.token}/messages`, { image: { data: b64(Buffer.concat([jpg(), Buffer.from('<script>alert(1)</script>')])) } });
    assert.equal(sent.status, 201, sent.error);
    assert.ok(Array.isArray(messages));
    for (const [path, admin] of [[`/admin/orders/${o.dbId}/proof`, true], [`/orders/track/${o.token}/messages/${sent.id}/image`, false]]) {
        const h = (await fetch(`${URL}${path}`, { headers: admin ? { 'x-admin-key': 'prueba' } : {} })).headers;
        assert.deepEqual(['content-type', 'x-content-type-options', 'content-security-policy', 'content-disposition'].map((k) => h.get(k)),
            ['image/jpeg', 'nosniff', "default-src 'none'; sandbox", 'inline; filename="kidstore.jpg"'], path);
    }
});

test('datos raros en cualquier campo: se rechazan o se ignoran, nunca error 500', async () => {
    const o = await buy();
    const odd = [null, true, -1, 1.5, 1e400, 9e15, '9'.repeat(30), '', ' ', 'NaN', "' OR 1=1 --", [], [[1]], {}, { toString: 1, valueOf: 1 }, { trim: 1, toString: null }, { length: 5 }];
    const track = `/orders/track/${o.token}`;
    const forms = [
        ['POST', '/send-verification', { email: 'raro@example.com', purpose: 'register', username: 'x', lang: 'ES' }],
        ['POST', '/verify-code', { email: 'raro@example.com', code: '1', lang: 'ES' }],
        ['POST', '/auth/register', { username: 'raro_1', email: 'raro@example.com', password: 'clave-1234', verifyToken: 'x' }],
        ['POST', '/auth/login', { identifier: 'raro', password: 'x', lang: 'ES' }],
        ['POST', '/auth/reset-password', { email: 'raro@example.com', newPassword: 'clave-1234', verifyToken: 'x', lang: 'ES' }],
        ['POST', '/orders/track/resend', { email: 'raro@example.com', lang: 'ES' }],
        ['POST', `${track}/messages`, { text: 'hola', image: null, clientId: 'abcdefgh1' }],
        ['POST', `${track}/club`, { choice: 'code' }],
        ['POST', `${track}/review`, { rating: 5, comment: 'x', consent: true }],
        ['POST', '/push/off', { endpoint: 'https://example.com/x' }],
        ['POST', '/complaints', { requestId: 'r'.repeat(20), kind: 'queja', name: 'Ana', docType: 'DNI', docNumber: '12345678', amount: '5', email: 'raro@example.com', detail: 'x', request: 'y' }],
        ['PATCH', '/admin/orders/status', { id: '1', status: 'nada', from: 'x', amount: 5, notify: false, again: true }],
        ['POST', '/admin/login-alert', { ip: '1.1.1.1', kind: 'x' }],
    ];
    const bad = [];
    const send = async (method, path, body) => {
        const res = await fetch(`${URL}${path}`, { method, body: body && JSON.stringify(body), headers: { 'Content-Type': 'application/json', 'x-forwarded-for': newIp(), 'x-admin-key': 'prueba' } });
        if (res.status >= 500 && res.status !== 503) bad.push(`${res.status} ${method} ${path} ${JSON.stringify(body)?.slice(0, 160)}`);
        await res.arrayBuffer();
    };
    for (const [method, path, form] of forms) for (const key of Object.keys(form)) for (const v of odd) await send(method, path, { ...form, [key]: v });
    const base = body();
    for (const v of odd) {
        for (const key of ['orderId', 'total', 'currency', 'paymentMethod', 'lang', 'formData', 'items', 'proof']) await send('POST', '/orders', { ...base, order: { ...base.order, [key]: v } });
        for (const key of ['id', 'name', 'price', 'quantity', 'image', 'details']) await send('POST', '/orders', { ...base, order: { ...base.order, items: [{ ...base.order.items[0], [key]: v }] } });
    }
    for (const id of ['0', '-1', '1.5', '2147483648', '9'.repeat(30), 'abc', 'Infinity', '%27', '1e3']) {
        for (const path of [`/reviews/${id}/image`, `/reviews?limit=${id}&offset=${id}&rating=${id}&game=${id}`, `${track}/messages/${id}/image`, `${track}/messages?after=${id}&since=${id}`,
            `/admin/orders/${id}/proof`, `/admin/orders/${id}/messages`, `/admin/orders/${id}/messages/${id}/image`, `/admin/reviews/${id}/image`, `/admin/orders?id=${id}&limit=${id}&days=${id}&q=${id}`]) await send('GET', path);
        await send('PATCH', '/admin/orders/status', { id, status: 'cancelled' });
        await send('PATCH', `/admin/reviews/${id}`, { status: 'approved' });
        await send('PATCH', `/admin/orders/${id}/chat`, { state: 'open' });
    }
    assert.deepEqual(bad, []);
}, { timeout: 60_000 });

test('dos toques a la vez: la reseña y la elección del Club se avisan una sola vez', async () => {
    const count = async (dbId, where) => Number((await one(`SELECT COUNT(*) AS n FROM order_messages WHERE order_id = $1 AND ${where}`, [dbId])).n);
    const o = await buy();
    await setStatus(o.dbId, 'delivered');
    const got = await Promise.all(Array.from({ length: 6 }, () => post(`/orders/track/${o.token}/review`, { rating: 5, comment: 'todo bien', consent: true })));
    assert.deepEqual(got.map((r) => r.status).sort(), [201, 409, 409, 409, 409, 409]);
    assert.equal(await count(o.dbId, "body = 'reviewed'"), 1);
    await pool.query('DELETE FROM order_reviews WHERE order_id = $1', [o.dbId]); // otra prueba cuenta las publicadas
    const c = await buy({ total: 19.9, items: [{ id: CLUB, name: 'Club de Fortnite', price: 19.9, quantity: 1 }] });
    await setStatus(c.dbId, 'processing');
    const auto = () => count(c.dbId, "meta->>'auto' IS NOT NULL");
    const n = await auto();
    const picks = await Promise.all(Array.from({ length: 6 }, () => post(`/orders/track/${c.token}/club`, { choice: 'code' })));
    assert.ok(picks.every((r) => r.status === 200 && r.choice === 'code'), JSON.stringify(picks[0]));
    assert.equal(await count(c.dbId, "body = 'club_code'"), 1);
    assert.equal(await auto() - n, 1);
    assert.equal((await post(`/orders/track/${c.token}/club`, { choice: 'access' })).status, 200, 'puede cambiar de idea');
    assert.equal(await count(c.dbId, "body = 'club_access'"), 1);
});

test('código del Club: al enviarlo el pedido queda Entregado, con un solo aviso; con más cosas o más Clubs, cuando toca', async () => {
    const ITEM = { id: CLUB, name: 'Club de Fortnite', price: 19.9, quantity: 1 }, C = (n) => `KS-${String(n).padStart(4, '0')}-AAAA-BBBB`;
    const start = async (email, items) => { const o = await buy({ email, total: items.reduce((n, i) => n + i.price * i.quantity, 0), items }); await setStatus(o.dbId, 'processing'); return o; };
    const send = (o, clubCode, more = {}) => post(`/admin/orders/${o.dbId}/messages`, { clubCode, ...more }, { admin: true });
    const now = async (o) => (await one('SELECT status FROM orders WHERE id = $1', [o.dbId])).status;
    const said = async (o) => (await pool.query(`SELECT COALESCE(meta->>'auto', CASE WHEN meta->>'clubCode' IS NOT NULL THEN 'codigo' END, body) AS k FROM order_messages WHERE order_id = $1 ORDER BY id`, [o.dbId])).rows.map((r) => r.k);

    // Solo el Club: el código, «Entregado» y el mensaje automático, en ese orden; y un solo correo, con el código.
    const solo = await start('club.solo@example.com', [ITEM]);
    await post(`/orders/track/${solo.token}/club`, { choice: 'code' });
    // Con un mensaje suyo de hace un momento, cuyo correo estaba por salir: ese ya no se manda aparte.
    await pool.query(`UPDATE orders SET chat_notice_at = NOW() + INTERVAL '2 minutes' WHERE id = $1`, [solo.dbId]);
    await until(() => mails('club.solo').some((m) => /^Pago confirmado/.test(m.subject))); // el correo sale en segundo plano
    const before = mails('club.solo').length;
    const r = await send(solo, `Tu código del Club de Fortnite: ${C(1)}\nCanjéalo aquí: https://www.kidstoreperu.net/club#codigo=${C(1)}\nVale hasta que se active. No lo compartas.`, { clientId: 'club-solo-0001' });
    assert.deepEqual([r.status, r.code, r.delivered, r.left], [201, C(1), true, undefined]);
    assert.equal(await now(solo), 'delivered');
    assert.deepEqual((await said(solo)).slice(-3), ['codigo', 'delivered', 'delivered']);
    await until(() => mails('club.solo').length > before);
    await sleep(400);
    const got = mails('club.solo').slice(before);
    assert.equal(got.length, 1, got.map((m) => m.subject).join(' | '));
    assert.match(got[0].subject, /^Tu código del Club de Fortnite está listo/);
    assert.ok(got[0].html.includes(`https://www.kidstoreperu.net/club#codigo=${C(1)}`));
    // Se perdió la respuesta y el panel lo repite: ni otro código ni otra entrega.
    const n = (await said(solo)).length;
    const again = await send(solo, C(1), { clientId: 'club-solo-0001' });
    assert.deepEqual([again.duplicate, again.delivered], [true, true], 'y sabe que ya quedó Entregado');
    assert.equal((await one('SELECT chat_notice_at FROM orders WHERE id = $1', [solo.dbId])).chat_notice_at, null);
    assert.equal((await said(solo)).length, n);
    // El cliente lo sigue viendo y puede confirmar o avisar.
    const page = await call(`/orders/track/${solo.token}/messages`);
    assert.deepEqual([page.club.byCode, page.received, page.canWrite], [true, false, true]);
    // Ya entregado, otro código es solo un mensaje: no se vuelve a entregar.
    const other = await send(solo, C(2));
    assert.deepEqual([other.status, other.delivered, await now(solo)], [201, false, 'delivered']);
    assert.equal((await said(solo)).filter((k) => k === 'delivered').length, 2);

    // Un código que ya se envió (el del pedido anterior, pegado por error) se avisa y no sale.
    const next = await start('club.otro@example.com', [ITEM]);
    const dup = await send(next, C(1));
    assert.deepEqual([dup.status, dup.code, dup.error, await now(next)], [409, 'CLUB_CODE_USED', `Ese código ya lo enviaste en el pedido #${solo.orderId}.`, 'processing']);
    assert.ok(!(await said(next)).includes('codigo'));
    assert.match((await send(solo, C(1))).error, /ya se lo enviaste en este pedido/);
    assert.deepEqual([(await send(next, C(1), { reuse: true })).delivered, await now(next)], [true, 'delivered'], 'si insiste, sale');

    // Dos Clubs: queda entregado con el segundo código, y el correo lleva los dos.
    const two = await start('club.dos@example.com', [{ ...ITEM, quantity: 2 }]);
    const a = await send(two, C(11), { clientId: 'club-dos-00001' });
    assert.deepEqual([a.delivered, a.left, await now(two)], [false, 1, 'processing']);
    const a2 = await send(two, C(11), { clientId: 'club-dos-00001' });
    assert.deepEqual([a2.duplicate, a2.delivered, a2.left], [true, false, 1], 'repetido: sigue faltando uno');
    const b = await send(two, C(12));
    assert.deepEqual([b.delivered, b.left, await now(two)], [true, undefined, 'delivered']);
    const last = await until(() => mails('club.dos').find((m) => /está listo/.test(m.subject)));
    assert.ok(last.html.includes(C(11)) && last.html.includes(C(12)));

    // Con otro producto: el código sale, pero lo demás se entrega aparte.
    const mix = await start('club.mixto@example.com', [ITEM, { id: 'lattices-100', name: '100 Lattices', price: 5, quantity: 1, details: { uid: '123' } }]);
    const m = await send(mix, C(21));
    assert.deepEqual([m.delivered, m.left, await now(mix)], [false, undefined, 'processing']);
    await setStatus(mix.dbId, 'delivered');
    const both = await until(() => mails('club.mixto').find((x) => /entregado/.test(x.subject)));
    assert.ok(both.html.includes(C(21)), 'al entregarlo a mano, el correo también lleva su código');

    // Sin el pago confirmado, un código escrito en el chat no entrega nada.
    const unpaid = await buy({ email: 'club.sinpagar@example.com', total: 19.9, items: [ITEM] });
    assert.deepEqual([(await send(unpaid, C(31))).delivered, await now(unpaid)], [false, 'payment_review']);
}, { timeout: 60_000 });

test('acceso a la cuenta: en Brawl Stars basta el correo y una contraseña nunca se guarda; en los demás es obligatoria', async () => {
    const GEMAS = { id: 'brawl-30-gemas', name: '30 Gemas', price: 4.99, quantity: 1 }, RP = { id: 'lol-575-rp', name: '575 RP', price: 19.9, quantity: 1, details: { server: 'LAN', platform: 'Riot' } };
    const start = async (items) => { const o = await buy({ total: items.reduce((n, i) => n + i.price, 0), items }); await setStatus(o.dbId, 'processing'); return o; };
    const send = (o, login, password, items) => post(`/orders/track/${o.token}/access`, { login, password, items });
    const opened = async (o, id) => { const r = await call(`/admin/orders/${o.dbId}/messages/${id}/access`, { admin: true }); return [r.access?.login, r.access?.password]; };
    const solo = await start([GEMAS]);
    for (const bad of ['', 'diego_1', 'diego@', 'a b@c.com', `${'x'.repeat(200)}@c.com`]) {
        const r = await send(solo, bad, '', [GEMAS.id]);
        assert.deepEqual([r.status, r.error], [400, 'Escribe el correo de tu Supercell ID.'], bad);
    }
    for (const [password, items] of [['', [GEMAS.id]], [undefined, undefined], ['MiClave123', [GEMAS.id]], ['MiClave123', ['lol-575-rp@LAN']]]) {
        const r = await send(solo, 'diego@example.com', password, items);
        assert.equal(r.status, 201, r.error);
        assert.deepEqual(await opened(solo, r.id), ['diego@example.com', '']);
    }
    const mix = await start([GEMAS, RP]);
    for (const items of [[RP.id], ['lol-575-rp@LAN'], undefined, ['otro'], [GEMAS.id, 'lol-575-rp@LAN']]) {
        const r = await send(mix, 'diego_1', '', items);
        assert.deepEqual([r.status, r.error], [400, 'Escribe la contraseña de tu cuenta.'], JSON.stringify(items));
    }
    const a = await send(mix, 'diego@example.com', 'LaDeRiot1', [GEMAS.id]), b = await send(mix, 'diego_1', 'LaDeRiot1', ['lol-575-rp@LAN']);
    assert.deepEqual([a.status, b.status], [201, 201]);
    assert.deepEqual(await opened(mix, a.id), ['diego@example.com', '']);
    assert.deepEqual(await opened(mix, b.id), ['diego_1', 'LaDeRiot1']);
});

test('acceso a la cuenta: en Fortnite va el correo (no el usuario) y queda con qué inicia sesión', async () => {
    const CLUB = { id: 'club-turquia', name: 'Club de Fortnite · Global', price: 19.9, quantity: 1 }, PAVOS = { id: 'pavos-800', name: '800 V-Bucks', price: 22.9, quantity: 1 };
    const REGALO = { id: 'v2:/' + 'a'.repeat(64), name: 'Kim K festiva', price: 10, quantity: 1, details: { gameName: 'Ana', platform: 'Xbox' } }, RP = { id: 'lol-575-rp', name: '575 RP', price: 19.9, quantity: 1, details: { server: 'LAN', platform: 'Riot' } };
    const start = async (items, formData) => { const o = await buy({ total: items.reduce((n, i) => n + i.price, 0), items, ...(formData ? { formData } : {}) }); await setStatus(o.dbId, 'processing'); return o; };
    const send = (o, login, extra = {}) => post(`/orders/track/${o.token}/access`, { login, password: 'LaDeEpic1', ...extra });
    const opened = async (o, id) => (await call(`/admin/orders/${o.dbId}/messages/${id}/access`, { admin: true })).access;
    const saved = async (o) => (await pool.query("SELECT product_id AS id, details->>'platform' AS platform FROM order_items WHERE order_id = $1 ORDER BY order_items.id", [o.dbId])).rows.map((r) => r.platform);
    const general = async (o) => (await one("SELECT form_data->>'platform' AS p FROM orders WHERE id = $1", [o.dbId])).p;

    const club = await start([CLUB]);
    for (const [login, platform] of [['mi_usuario', undefined], ['mi_usuario', 'epic'], ['mi_usuario', 'google'], ['999888777', 'xbox'], ['ana@', 'playstation'], ['mi_usuario', 'inventada']]) {
        const r = await send(club, login, { platform, items: [CLUB.id] });
        assert.equal(r.status, 400, `${login} ${platform}`);
        assert.match(r.error, /Escribe el correo de tu cuenta, no tu usuario/);
    }
    assert.match((await send(club, 'mi_usuario', { platform: 'facebook', items: [CLUB.id] })).error, /correo o el celular/);
    assert.deepEqual([await saved(club), await general(club)], [[null], null], 'un intento fallido no cambia nada');

    const a = await send(club, 'ana@example.com', { platform: 'google', items: [CLUB.id] });
    assert.equal(a.status, 201, a.error);
    assert.deepEqual(await opened(club, a.id), { login: 'ana@example.com', password: 'LaDeEpic1', platform: 'Google' });
    assert.deepEqual([await saved(club), await general(club)], [['Google'], 'Google']);
    assert.match((await call(`/orders/track/${club.token}/messages`)).messages.at(-1).text, /Si Google o Epic Games te envía un código de verificación/);
    // El cliente lo ve en su pedido, y el panel en la lista; el acceso no sale en ninguno.
    const track = await call(`/orders/track/${club.token}`);
    assert.deepEqual([track.order.items[0].details, track.order.platform], [{ platform: 'Google' }, 'Google']);
    assert.equal((await listed(club.dbId)).items[0].details.platform, 'Google');
    assert.doesNotMatch(JSON.stringify([track, await listed(club.dbId), await call(`/orders/track/${club.token}/messages`)]), /ana@example\.com|LaDeEpic1/);
    // Se equivocó: lo vuelve a mandar y manda lo último.
    const b = await send(club, 'mi_steam', { platform: 'steam', items: [CLUB.id] });
    assert.deepEqual([b.status, (await opened(club, b.id)).platform, await saved(club), await general(club)], [201, 'Steam', ['Steam'], 'Steam']);

    // Una página abierta desde antes no dice con qué: vale lo que eligió al comprar, y no se borra.
    const old = await start([{ ...PAVOS, details: { platform: 'Steam' } }]);
    assert.equal((await send(old, 'mi_steam')).status, 201);
    assert.deepEqual(await saved(old), ['Steam']);
    const oldEpic = await start([{ ...PAVOS, details: { platform: 'Epic Games' } }]);
    assert.equal((await send(oldEpic, 'mi_usuario')).status, 400);
    assert.equal((await send(oldEpic, 'ana@example.com')).status, 201);
    // Esa página nombra solo el primer producto de la cuenta: lo que dijo en el otro también cuenta.
    const oldTwo = await start([CLUB, { ...PAVOS, details: { platform: 'Steam' } }]);
    assert.equal((await send(oldTwo, 'mi_steam', { items: [CLUB.id] })).status, 201);
    // Y si no hay forma de saberlo, se le dice cómo elegirlo.
    const oldClub = await start([CLUB]);
    assert.match((await send(oldClub, 'mi_steam', { items: [CLUB.id] })).error, /no tu usuario.*Si entras con Steam o con tu celular de Facebook, actualiza esta página/);
    assert.doesNotMatch((await send(oldClub, 'mi_usuario', { items: [CLUB.id], platform: 'epic' })).error, /actualiza/);

    // La página de antes en inglés no enseña el motivo: ahí se acepta como hasta ahora. La nueva sí lo exige.
    const english = await start([CLUB]);
    await pool.query("UPDATE orders SET lang = 'EN' WHERE id = $1", [english.dbId]);
    assert.equal((await send(english, 'mi_usuario', { items: [CLUB.id], platform: 'epic' })).status, 400);
    assert.equal((await send(english, 'mi_usuario', { items: [CLUB.id] })).status, 201);

    // El Club vía Xbox siempre va con la cuenta de Xbox, aunque lleve pavos o el navegador diga otra cosa.
    const xbox = await start([{ id: 'club-xbox', name: 'Club · Vía Xbox', price: 19.9, quantity: 1, details: { platform: 'Xbox' } }, { ...PAVOS, details: { platform: 'Epic Games' } }]);
    const x1 = await send(xbox, 'ana@example.com', { platform: 'epic', items: ['club-xbox'] });
    assert.deepEqual([x1.status, (await opened(xbox, x1.id)).platform, await saved(xbox)], [201, 'Xbox', ['Xbox', 'Epic Games']]);
    assert.equal((await send(xbox, 'ana@example.com', { platform: 'xbox', items: ['club-xbox'] })).status, 201);
    assert.deepEqual([await saved(xbox), await general(xbox)], [['Xbox', 'Xbox'], 'Xbox']);

    // Varias cuentas: solo cambia la suya, y nunca la del regalo (ahí es de dónde es ese usuario).
    const mix = await start([REGALO, { ...PAVOS, details: { platform: 'Epic Games' } }, RP, CLUB], { platform: 'Epic Games' });
    assert.equal((await send(mix, 'ana@example.com', { platform: 'apple', items: [PAVOS.id] })).status, 201);
    assert.deepEqual([await saved(mix), await general(mix)], [['Xbox', 'Apple', 'Riot', 'Apple'], 'Apple']);
    assert.equal((await send(mix, 'ana_riot', { platform: 'riot', items: ['lol-575-rp@LAN'] })).status, 201);
    assert.deepEqual([await saved(mix), await general(mix)], [['Xbox', 'Apple', 'Riot', 'Apple'], 'Apple']);
    // Algo que ese juego no ofrece no se guarda.
    assert.equal((await send(mix, 'ana_riot', { platform: 'steam', items: ['lol-575-rp@LAN'] })).status, 201);
    assert.deepEqual(await saved(mix), ['Xbox', 'Apple', 'Riot', 'Apple']);

    // Genshin, Honkai, Zenless y Roblox por cuenta: lo que dijo al comprar, o lo que elige al mandar el acceso.
    const GI = { id: 'cristales-300', name: '300 Cristales de Génesis', price: 15.9, quantity: 1, details: { gameName: 'Lumine', server: 'América' } };
    const bought = await start([{ ...GI, details: { ...GI.details, platform: 'X (Twitter)' } }], { platform: 'X (Twitter)' });
    const g0 = await send(bought, 'lumine_x', { items: [GI.id] });
    assert.deepEqual([g0.status, (await opened(bought, g0.id)).platform, await saved(bought), await general(bought)], [201, 'X (Twitter)', ['X (Twitter)'], 'X (Twitter)']);
    assert.equal((await listed(bought.dbId)).items[0].details.platform, 'X (Twitter)');
    for (const [id, platform, label, login] of [['cristales-300', 'hoyo', 'HoYoverse', 'lumine_1'], ['esquirla-300', 'google', 'Google', 'ana@gmail.com'], ['fotogramas-300', 'facebook', 'Facebook', '999888777'], ['cuenta-1000-robux', 'roblox', 'Roblox', 'juan_123'], ['roblox-plus', 'apple', 'Apple', 'ana@icloud.com']]) {
        const o = await start([{ id, name: 'Recarga', price: 15.9, quantity: 1, details: { gameName: 'Ana' } }]), r = await send(o, login, { platform, items: [id] });
        assert.deepEqual([r.status, (await opened(o, r.id)).platform, await saved(o), await general(o)], [201, label, [label], label], id);
    }
    // Dos usuarios distintos que entran distinto: mandar uno no cambia lo que dijo del otro.
    const kid = (gameName, platform, id) => ({ id, name: `Recarga ${gameName}`, price: 15.9, quantity: 1, details: { gameName, platform } });
    const kids = await start([kid('hijo_1', 'Google', 'cuenta-1000-robux'), kid('hijo_2', 'Roblox', 'cuenta-2000-robux')]);
    const k1 = await send(kids, 'ana@gmail.com', { platform: 'google', items: ['cuenta-1000-robux'] });
    assert.deepEqual([k1.status, (await opened(kids, k1.id)).platform, await saved(kids)], [201, 'Google', ['Google', 'Roblox']]);
    const both = await start([kid('hijo_1', 'Google', 'cuenta-1000-robux'), kid('hijo_2', 'Google', 'cuenta-2000-robux')]);
    assert.deepEqual([(await send(both, 'hijo_2', { platform: 'roblox', items: ['cuenta-1000-robux'] })).status, await saved(both)], [201, ['Google', 'Google']]);
    // Genshin y Honkai con la misma cuenta: el nombre cambia de un juego a otro, pero se corrigen los dos.
    const two = await start([kid('Lumine', 'Google', 'cristales-300'), kid('Stelle', 'HoYoverse', 'esquirla-300')], { platform: 'Google' });
    assert.deepEqual([(await send(two, 'lumine_1', { platform: 'hoyo', items: ['cristales-300', 'esquirla-300'] })).status, await saved(two), await general(two)], [201, ['HoYoverse', 'HoYoverse'], 'HoYoverse']);
    // Una página abierta de antes no manda con qué: entra igual, con su usuario.
    const before = await start([GI]);
    assert.deepEqual([(await send(before, 'lumine_1', { items: [GI.id] })).status, await saved(before)], [201, [null]]);
    // Con Google hace falta el correo.
    assert.equal((await send(before, 'lumine_1', { platform: 'google', items: [GI.id] })).status, 400);
});

test('reembolso: el monto se redondea antes de mirarlo (0.004 quedaba como reembolsado por 0.00)', async () => {
    const o = await buy();
    await setStatus(o.dbId, 'processing');
    const refund = (amount) => setStatus(o.dbId, 'refunded', { amount, image: { data: b64(png()) } });
    for (const amount of [0.004, '0.001', 1e-9, -5, 'abc', true, [5], { a: 1 }]) {
        const r = await refund(amount);
        assert.deepEqual([r.status, r.error], [400, 'Escribe cuánto le devolviste.'], JSON.stringify(amount));
    }
    assert.equal((await listed(o.dbId)).status, 'processing');
    assert.equal((await refund('10.50')).status, 200);
    assert.equal((await one('SELECT refund_amount FROM orders WHERE id = $1', [o.dbId])).refund_amount, '10.50');
});

test('un pedido abierto en demasiadas pestañas: las de más esperan; las primeras y el panel siguen', async () => {
    const o = await buy();
    const path = `/orders/track/${o.token}/messages`;
    await sleep(400); // el mensaje automático de «recibimos tu pago»
    const top = (await call(path)).messages.at(-1).id;
    const ask = () => call(`${path}?after=${top}&wait=1`);
    const early = [];
    const waiting = Array.from({ length: 34 }, () => ask().then((r) => { early.push(r.status); return r; }));
    await until(() => early.length >= 4);
    assert.deepEqual(early, [429, 429, 429, 429]);
    assert.equal((await call(path)).status, 200, 'sin esperar siempre responde');
    await post(`/admin/orders/${o.dbId}/messages`, { text: 'hola' }, { admin: true });
    const codes = (await Promise.all(waiting)).map((r) => r.status);
    assert.deepEqual([codes.filter((c) => c === 200).length, codes.filter((c) => c === 429).length], [30, 4]);
    // Al soltarse, vuelve a haber sitio.
    const again = ask();
    await sleep(200);
    await post(`/admin/orders/${o.dbId}/messages`, { text: 'otra' }, { admin: true });
    assert.equal((await again).status, 200);
});

test('novedades del panel: dice qué pedidos cambiaron', async () => {
    const o = await buy();
    const { at } = await call('/admin/orders/events', { admin: true });
    const waiting = call(`/admin/orders/events?since=${at}&wait=1`, { admin: true });
    await sleep(200);
    await post(`/orders/track/${o.token}/messages`, { text: 'hola' });
    const r = await waiting;
    assert.deepEqual([r.changed, r.ids], [true, [String(o.dbId)]]);
    assert.equal((await call('/admin/orders/events?since=1000', { admin: true })).ids, undefined, 'marca muy vieja: hay que recargar todo');
});

test('C8 y C9: entradas al panel y registro de movimientos', async () => {
    assert.equal((await post('/admin/login-alert', { kind: 'login' })).status, 401);
    assert.equal((await post('/admin/login-alert', { kind: 'otra' }, { admin: true })).status, 400);
    const count = (re) => mails('equipo.prueba').filter((m) => re.test(m.subject)).length;
    const login = { kind: 'login', ip: '190.12.3.4', device: 'Chrome en Windows <b>x</b> malo.com' };
    for (let i = 0; i < 3; i++) assert.equal((await post('/admin/login-alert', login, { admin: true })).status, 200);
    assert.ok(await until(() => count(/Entraron a tu panel/)));
    await post('/admin/login-alert', { kind: 'blocked', ip: 'no es una ip', device: 'Firefox en Linux' }, { admin: true });
    assert.ok(await until(() => count(/probando contraseñas/)));
    await sleep(100);
    assert.equal(count(/Entraron a tu panel/), 1, 'el mismo equipo no llena la bandeja');
    const { html } = mails('equipo.prueba').find((m) => /Entraron a tu panel/.test(m.subject));
    assert.ok(html.includes('190.12.3.4') && !html.includes('<b>x</b>') && !html.includes('malo.com'));

    // Aunque acabe de salir el de «prueban contraseñas»: que alguien ya la sepa va aparte, una vez por hora.
    const urgent = /Alguien sabe tu contraseña del panel: cámbiala ya/;
    for (const extra of [{ knowsPassword: 'sí' }, { knowsPassword: true }, { knowsPassword: true }]) await post('/admin/login-alert', { kind: 'blocked', ip: '190.12.3.5', device: 'Chrome en Android', ...extra }, { admin: true });
    assert.ok(await until(() => count(urgent)));
    await sleep(100);
    assert.deepEqual([count(urgent), count(/probando contraseñas/)], [1, 1]);
    const steps = mails('equipo.prueba').find((m) => urgent.test(m.subject)).html;
    for (const t of ['No entró', 'ADMIN_PASSWORD', '190.12.3.5', 'código de 6 cifras']) assert.ok(steps.includes(t), t);
    assert.equal((await call('/admin/audit?limit=1', { admin: true })).entries[0].detail.knowsPassword, true);
    assert.equal((await call('/admin/audit?limit=3', { admin: true })).entries[2].detail.knowsPassword, undefined);
    await pool.query(`DELETE FROM admin_audit WHERE id IN (SELECT id FROM admin_audit ORDER BY id DESC LIMIT 3)`);

    // Falló la contraseña quien ya estaba dentro (al pedir el código de los respaldos): nunca se le dice que «nadie entró».
    const inside = /Alguien dentro de tu panel no sabe la contraseña/;
    for (let i = 0; i < 2; i++) await post('/admin/login-alert', { kind: 'blocked', ip: '190.12.3.6', device: 'Chrome en Android', inside: true }, { admin: true });
    assert.ok(await until(() => count(inside)));
    await sleep(100);
    assert.deepEqual([count(inside), count(urgent), count(/probando contraseñas/)], [1, 1, 1], 'una vez por hora, y no lo tapan los otros');
    const mail = mails('equipo.prueba').find((m) => inside.test(m.subject)).html;
    for (const t of ['ya está dentro del panel', 'ADMIN_PASSWORD', '190.12.3.6']) assert.ok(mail.includes(t), t);
    assert.doesNotMatch(mail, /[Nn]adie entró|No entró|no tienes que hacer nada/);
    assert.equal((await call('/admin/audit?limit=1', { admin: true })).entries[0].detail.inside, true);
    await pool.query(`DELETE FROM admin_audit WHERE id IN (SELECT id FROM admin_audit ORDER BY id DESC LIMIT 2)`);

    const page = await call('/admin/audit?limit=3', { admin: true });
    assert.equal(page.entries.length, 3);
    assert.equal(page.hasMore, true);
    assert.deepEqual(page.entries.map((e) => e.action), ['admin_login', 'admin_login', 'admin_login']);
    assert.deepEqual([page.entries[0].detail.kind, page.entries[0].detail.ip], ['blocked', '']);
    assert.ok(page.entries[0].id > page.entries[2].id && page.entries[0].at);
    const next = await call(`/admin/audit?limit=200&before=${page.entries[2].id}`, { admin: true });
    assert.ok(next.entries.every((e) => e.id < page.entries[2].id));
    assert.equal((await call('/admin/audit')).status, 401);
});

test('C10: equipos que reciben los avisos del panel', async () => {
    const add = (label) => pool.query(`INSERT INTO push_subscriptions (audience, endpoint, p256dh, auth, label) VALUES ('admin', $1, 'p', 'a', $2) RETURNING id`, [`https://fcm.googleapis.com/${label}`, label]);
    await add('Chrome en Windows'); await add('Safari en iPhone'); await add('Chrome en Android');
    await pool.query(`INSERT INTO push_subscriptions (audience, order_id, endpoint, p256dh, auth) SELECT 'customer', MAX(id), 'https://fcm.googleapis.com/c', 'p', 'a' FROM orders`);
    const { devices } = await call('/admin/push/devices', { admin: true });
    assert.deepEqual(devices.map((d) => d.label).sort(), ['Chrome en Android', 'Chrome en Windows', 'Safari en iPhone']);
    assert.deepEqual(Object.keys(devices[0]).sort(), ['createdAt', 'id', 'label', 'lastOkAt', 'seenAt']);
    // Cuál es el equipo que mira la lista: manda la huella de su dirección de avisos, y su dirección no vuelve.
    const print = (label) => createHash('sha256').update(`https://fcm.googleapis.com/${label}`).digest('hex');
    const mine = await call(`/admin/push/devices?me=${print('Safari en iPhone')}`, { admin: true });
    assert.deepEqual(mine.devices.filter((d) => d.current).map((d) => d.label), ['Safari en iPhone']);
    assert.ok(!JSON.stringify(mine).includes('googleapis'));
    for (const bad of ['', 'zz', 'a'.repeat(64), '%00', `${print('Safari en iPhone')}&me=x`]) assert.ok((await call(`/admin/push/devices?me=${bad}`, { admin: true })).devices.every((d) => !d.current), bad);
    // Abrir el panel otra vez no cambia cuándo se activó: solo cuándo se usó.
    const { saveSubscription } = await import('../src/lib/push.js');
    await pool.query(`UPDATE push_subscriptions SET created_at = '2026-01-02T03:04:05Z', seen_at = NULL WHERE label = 'Safari en iPhone'`);
    assert.equal(await saveSubscription({ endpoint: 'https://fcm.googleapis.com/Safari en iPhone', p256dh: 'p', auth: 'a' }, { audience: 'admin', label: 'Safari en iPhone' }), false, 'ya estaba');
    const phone = (await call('/admin/push/devices', { admin: true })).devices.find((d) => d.label === 'Safari en iPhone');
    assert.equal(phone.createdAt, '2026-01-02T03:04:05.000Z');
    assert.ok(Date.now() - Date.parse(phone.seenAt) < 10_000);
    const del = (id) => call(`/admin/push/devices/${id}`, { method: 'DELETE', admin: true });
    assert.equal((await del(devices[0].id)).status, 200);
    assert.equal((await del(devices[0].id)).status, 404);
    assert.equal((await del('x')).status, 400);
    assert.equal((await del('all')).removed, 2);
    assert.equal((await one(`SELECT COUNT(*)::int AS n FROM push_subscriptions WHERE audience = 'customer'`)).n, 1, 'los del cliente no se tocan');
    assert.equal((await call('/admin/audit?limit=1', { admin: true })).entries[0].action, 'push_device_remove');
});

test('reseñas: el nombre del producto sale del catálogo y los totales cuentan todas', async () => {
    const rate = async (rating, comment, over) => {
        const o = await buy({ email: `r${num}@example.com`, ...over });
        await setStatus(o.dbId, 'delivered');
        return { o, r: await post(`/orders/track/${o.token}/review`, { rating, comment, consent: true }) };
    };
    const good = await rate(5, 'todo bien.gracias', { items: [{ id: 'pavos-800', name: 'Premio en malo.com', price: 22.9, quantity: 1 }] });
    assert.deepEqual([good.r.status, good.r.state], [201, 'approved']);
    assert.equal((await one('SELECT product FROM order_reviews WHERE order_id = $1', [good.o.dbId])).product, '800 V-Bucks');
    await rate(3, 'escríbeme a t.me/pepito');
    const list = await call('/admin/reviews?limit=1', { admin: true });
    assert.deepEqual([list.reviews.length, list.hasMore, list.reviews[0].status], [1, true, 'pending']);
    assert.deepEqual([list.stats.total, list.stats.byStatus.approved, list.stats.byStatus.pending, list.stats.avg, list.stats.dist[5]], [2, 1, 1, 5, 1]);
    assert.equal((await call('/admin/reviews?status=approved', { admin: true })).reviews.length, 1);
});

test('reseña al entregar: las estrellas confirman la recepción; con 1 o 2 el chat sigue abierto', async () => {
    const ready = async (email) => { const o = await buy({ email }); await setStatus(o.dbId, 'delivered'); return o; };
    const page = async (o) => { const c = await call(`/orders/track/${o.token}/messages`); return [c.received, c.canWrite, c.noReview, c.review?.rating ?? null]; };
    const cita = async (o) => (await one('SELECT review_ask_at FROM orders WHERE id = $1', [o.dbId])).review_ask_at;
    const good = await ready('estrellas5@example.com');
    assert.ok(await cita(good) > new Date());
    assert.equal((await call(`/orders/track/${good.token}/messages`)).reviewName, 'Diego P.');
    assert.equal((await post(`/orders/track/${good.token}/review`, { rating: 5, comment: 'Rápido y confiable.', consent: true })).status, 201);
    assert.deepEqual([await page(good), await cita(good)], [[true, false, false, 5], null]);
    // No le llegó y lo cuenta con una estrella: puede seguir escribiendo y avisar del problema.
    const bad = await ready('estrellas1@example.com');
    assert.equal((await post(`/orders/track/${bad.token}/review`, { rating: 1, comment: 'No me llegó', consent: true })).state, 'approved');
    assert.deepEqual([await page(bad), await cita(bad)], [[false, true, false, 1], null]);
    const unread = async (o) => (await listed(o.dbId)).chatUnread;
    assert.deepEqual([await unread(bad), await unread(good)], [1, 0], 'la mala nota sin confirmar queda pendiente en el panel; la buena no');
    // Se lo entregan otra vez: el correo ya no pide la reseña, solo que confirme.
    await setStatus(bad.dbId, 'processing'); await setStatus(bad.dbId, 'delivered');
    const again = () => mails('estrellas1').find((m) => /confírmanos que ya lo recibiste/.test(m.html));
    assert.ok(await until(again));
    assert.doesNotMatch(again().html, /estrellas=/);
    assert.equal((await post(`/orders/track/${bad.token}/problem`, {})).status, 200);
    // «Lo recibí, sin reseña» y «Ahora no».
    const quiet = await ready('sinresena@example.com');
    assert.equal((await post(`/orders/track/${quiet.token}/received`, { noReview: true })).status, 200);
    assert.deepEqual([await page(quiet), await cita(quiet)], [[true, false, true, null], null]);
    const later = await ready('ahorano@example.com');
    assert.equal((await post(`/orders/track/${later.token}/no-review`, {})).status, 200);
    assert.deepEqual([await page(later), await cita(later)], [[false, true, true, null], null]);
    assert.equal((await post(`/orders/track/${later.token}/review`, { rating: 4, consent: false })).state, 'private', 'puede cambiar de idea');
    assert.equal((await post('/orders/track/no_existe_este_pedido/no-review', {})).status, 404);
    await pool.query('DELETE FROM order_reviews WHERE order_id = ANY($1)', [[good, bad, later].map((o) => o.dbId)]);
});

test('recordatorio de la reseña: uno solo, al que falta, y nunca con un problema abierto', async () => {
    const { sweepReviewAsks } = await import('../src/lib/reviewAsk.js');
    const NOON = Date.parse('2026-12-28T12:00:00-05:00'), NIGHT = Date.parse('2026-12-28T03:00:00-05:00');
    const ready = async (email, over) => { const o = await buy({ email, ...over }); await setStatus(o.dbId, 'delivered'); return o; };
    const due = (o) => pool.query(`UPDATE orders SET review_ask_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [o.dbId]);
    const row = (o) => one('SELECT review_ask_at AS at, review_asked_at AS sent FROM orders WHERE id = $1', [o.dbId]);
    const got = (email) => mails(email).filter((m) => /^¿Qué tal te fue/.test(m.subject)).length;
    await pool.query('UPDATE orders SET review_ask_at = NULL');

    const a = await ready('recordar.a@example.com');
    assert.equal(await sweepReviewAsks(NOON), 0, 'todavía no toca');
    await due(a);
    assert.equal(await sweepReviewAsks(NIGHT), 0, 'de madrugada no');
    assert.equal(await sweepReviewAsks(NOON), 1);
    assert.equal(got('recordar.a'), 1);
    assert.ok(mails('recordar.a').at(-1).html.includes(`c=${a.token}&amp;estrellas=5`));
    assert.deepEqual([(await row(a)).at, !!(await row(a)).sent], [null, true]);
    // Ni otra vez por el mismo pedido (aunque se vuelva a entregar) ni, esa semana, por otro del mismo cliente.
    await setStatus(a.dbId, 'processing'); await setStatus(a.dbId, 'delivered');
    assert.equal((await row(a)).at, null);
    const a2 = await ready('Recordar.A@example.com'); await due(a2);
    assert.equal(await sweepReviewAsks(NOON), 0);
    assert.deepEqual([got('recordar.a'), (await row(a2)).at], [1, null]);

    // Con un problema abierto, o con un mensaje suyo sin leer, espera; al resolverse, sale.
    const p = await ready('recordar.p@example.com'); await due(p);
    await post(`/orders/track/${p.token}/problem`, {});
    const m = await ready('recordar.m@example.com'); await due(m);
    await post(`/orders/track/${m.token}/messages`, { text: 'Hola, no me llegó' });
    assert.equal(await sweepReviewAsks(NOON), 0);
    for (const o of [p, m]) assert.ok((await row(o)).at > new Date(Date.now() + 20 * 3600_000));
    // Que el equipo lo haya leído no es que esté resuelto: espera 2 días más desde lo último que escribió.
    await call(`/admin/orders/${m.dbId}/messages?seen=1&after=0`, { admin: true });
    await due(m);
    assert.equal(await sweepReviewAsks(NOON), 0);
    await pool.query(`UPDATE orders SET delivered_at = NOW() - INTERVAL '3 days' WHERE id = $1`, [m.dbId]);
    await pool.query(`UPDATE order_messages SET created_at = NOW() - INTERVAL '50 hours' WHERE order_id = $1`, [m.dbId]);
    await due(m);
    assert.equal(await sweepReviewAsks(NOON), 1);
    assert.equal(got('recordar.m'), 1);

    // Ya la dejó, dijo que no o el pedido volvió a estar en curso: nada.
    const r = await ready('recordar.r@example.com'); await post(`/orders/track/${r.token}/review`, { rating: 5, consent: true });
    const n = await ready('recordar.n@example.com'); await post(`/orders/track/${n.token}/no-review`, {});
    const d = await ready('recordar.d@example.com'); await setStatus(d.dbId, 'processing');
    assert.equal((await row(d)).at, null);
    for (const o of [r, n, d]) await due(o);
    assert.equal(await sweepReviewAsks(NOON), 0);

    // Lo que se activa después, más tarde: el Gamepass a los 6 días.
    const g = await ready('recordar.g@example.com', { items: [{ id: 'gamepass-1000', name: '1.000 Robux', price: 22.9, quantity: 1 }] });
    const days = Math.round((new Date((await row(g)).at) - Date.now()) / 86_400_000);
    assert.ok(days === 6 || days === 5 || days === 7, `${days}`);

    // El panel cuenta cuántos entregados dejaron reseña y cuántas llegaron tras el recordatorio.
    await post(`/orders/track/${m.token}/review`, { rating: 5, consent: true });
    const { asks } = await call('/admin/reviews?limit=1', { admin: true });
    assert.deepEqual([asks.days, asks.asked, asks.askedReviewed], [30, 2, 1]);
    assert.ok(asks.reviewed >= 2 && asks.delivered > asks.reviewed && asks.week.delivered === asks.delivered && asks.before.delivered === 0);
    const chat = await call(`/admin/orders/${a.dbId}/messages`, { admin: true });
    assert.deepEqual([chat.reviewAsk.at, !!chat.reviewAsk.sent], [null, true]);
    await pool.query('DELETE FROM order_reviews');
});

/* ── Cuentas ─────────────────────────────────────────────────────────────── */

const code = (email) => mails(email).at(-1).html.match(/letter-spacing:0\.32em[^>]*>(\d{6})</)[1];
async function verified(email, purpose) {
    assert.equal((await post('/send-verification', { email, purpose })).status, 200);
    return (await post('/verify-code', { email, code: code(email) })).verifyToken;
}

test('C5: cambiar el correo pide la contraseña y avisa al correo anterior', async () => {
    const email = 'cambia@example.com', password = 'mi-clave-123';
    const reg = await post('/auth/register', { username: 'cambia_1', email, password, verifyToken: await verified(email, 'register') });
    assert.equal(reg.status, 201, reg.error);
    const verifyToken = await verified('nuevo.dueno@example.com', 'email-change');
    const put = (extra) => call('/auth/update-profile', { method: 'PUT', token: reg.token, body: { newEmail: 'nuevo.dueno@example.com', verifyToken, ...extra } });
    assert.deepEqual(await put().then((r) => [r.status, r.code, /Recarga la página/.test(r.error)]), [400, 'PASSWORD_REQUIRED', true]);
    assert.deepEqual(await put({ currentPassword: 'otra-cosa' }).then((r) => [r.status, r.code]), [400, 'PASSWORD_WRONG']);
    assert.deepEqual(await put({ currentPassword: 'A'.repeat(300) }).then((r) => [r.status, r.code]), [400, 'PASSWORD_WRONG']);
    const ok = await put({ currentPassword: password }); // el código del correo nuevo sigue valiendo
    assert.deepEqual([ok.status, ok.user?.email], [200, 'nuevo.dueno@example.com']);
    const mail = await until(() => mails(email).find((m) => /Cambió el correo/.test(m.subject)));
    assert.ok(mail && !mail.html.includes('nuevo.dueno'));
    // Lo demás del perfil no pide contraseña.
    assert.equal((await call('/auth/update-profile', { method: 'PUT', token: reg.token, body: { fullName: 'Ana  Pérez\u0000', phone: null } })).user.fullName, 'Ana Pérez');
    // Y no se puede probar contraseñas sin fin con una sesión robada.
    for (let i = 0; i < 10; i++) await call('/auth/update-profile', { method: 'PUT', token: reg.token, body: { newEmail: 'x@example.com', currentPassword: 'mal' } });
    assert.equal((await call('/auth/update-profile', { method: 'PUT', token: reg.token, body: { newEmail: 'x@example.com', currentPassword: password } })).status, 429);
});

test('con el usuario ya ocupado el código no se gasta: elige otro y sigue', async () => {
    const email = 'ocupado@example.com', password = 'mi-clave-123';
    const verifyToken = await verified(email, 'register');
    const reg = (username, extra = {}) => post('/auth/register', { username, email, password, verifyToken, ...extra });
    assert.equal((await reg('DUENA')).error, 'El usuario o correo ya existe.');
    assert.equal((await reg('libre_1', { verifyToken: 'x'.repeat(43) })).status, 403);
    // Dos toques a la vez: una sola cuenta.
    const twice = await Promise.all([reg('libre_1'), reg('libre_1')]);
    assert.equal(twice.filter((r) => r.status === 201).length, 1);
    assert.equal((await reg('libre_2')).status, 403, 'y el código ya no vale');
    // Lo mismo al cambiar el correo: un nombre o un correo ocupados se dicen sin pedir otro código.
    const { token } = twice.find((r) => r.status === 201);
    const moveTo = await verified('ocupado2@example.com', 'email-change');
    const put = (body) => call('/auth/update-profile', { method: 'PUT', token, body: { newEmail: 'ocupado2@example.com', verifyToken: moveTo, currentPassword: password, ...body } });
    assert.equal((await put({ username: 'no vale' })).status, 400);
    assert.equal((await put({ username: 'duena' })).error, 'Ese usuario o correo ya está en uso.');
    const ok = await Promise.all([put(), put()]);
    assert.deepEqual(ok.map((r) => r.status).sort(), [200, 403]);
});

test('al cambiar el correo, los pedidos de la cuenta se van con ella; los que hizo otra persona con ese correo, no', async () => {
    const from = 'Muda.Correo@example.com', to = 'muda.nuevo@example.com', password = 'mi-clave-123';
    const before = await buy({ email: from.toLowerCase() });            // compró antes de crear su cuenta
    const reg = await post('/auth/register', { username: 'muda_1', email: from, password, verifyToken: await verified(from, 'register') });
    assert.equal(reg.status, 201, reg.error);
    const mine = await buy({ email: from }, { token: reg.token });
    const other = await buy({ email: from });                            // otra persona, sin sesión
    const same = await buy({ email: from }, { token: reg.token });
    await pool.query('UPDATE orders SET order_id = $2 WHERE id = $1', [(await buy({ email: to })).dbId, same.orderId]); // número que el correo nuevo ya tiene
    const legacy = await buy({ email: from });
    await pool.query('UPDATE orders SET guest = NULL WHERE id = $1', [legacy.dbId]);                                   // pedido de antes de esa columna
    const upper = await buy({ email: from.toUpperCase() }, { token: reg.token });
    await pool.query('UPDATE orders SET order_id = $2 WHERE id = $1', [upper.dbId, mine.orderId]);                     // mismo número con otras mayúsculas

    const changed = await call('/auth/update-profile', { method: 'PUT', token: reg.token, body: { newEmail: to, currentPassword: password, verifyToken: await verified(to, 'email-change') } });
    assert.deepEqual([changed.status, changed.user?.email], [200, to], changed.error);
    const emailOf = async (o) => (await one('SELECT user_email FROM orders WHERE id = $1', [o.dbId])).user_email;
    assert.deepEqual(await Promise.all([before, mine, legacy].map(emailOf)), [to, to, to]);
    assert.equal(await emailOf(other), from, 'el de otra persona no se mueve');
    assert.equal(await emailOf(same), from, 'número repetido: se queda');
    assert.equal(await emailOf(upper), from.toUpperCase());
    const me = await call('/orders/me', { token: reg.token });
    assert.deepEqual(me.orders.map((o) => o.trackToken).filter((t) => [before, mine, legacy, other, same].some((o) => o.token === t)).sort(), [before, mine, legacy].map((o) => o.token).sort());
    assert.equal((await call(`/orders/track/${same.token}`)).status, 200, 'el que se queda sigue abriendo');
    const log = await one(`SELECT detail FROM admin_audit WHERE action = 'user_email' ORDER BY id DESC LIMIT 1`);
    assert.deepEqual([log.detail.from, log.detail.to, log.detail.orders], [from, to, 3]);
    // Los avisos de esos pedidos ya van al correo nuevo.
    await setStatus(mine.dbId, 'processing');
    assert.ok(await until(() => mails(to).some((m) => m.subject.includes(mine.orderId))));
});

test('freno de contraseñas: por cuenta, sin dejar fuera a quien ya entró desde su equipo', async () => {
    const pass = 'clave-correcta-1';
    await pool.query('INSERT INTO users (username, email, password) VALUES ($1, $2, $3)', ['victima', 'victima@example.com', await bcrypt.hash(pass, 4)]);
    const home = newIp();
    const login = (password, o = {}, identifier = 'victima') => post('/auth/login', { identifier, password, ...(o.device ? { device: o.device } : {}) }, { ip: o.ip ?? newIp() });
    const first = await login(pass, { ip: home });
    assert.ok(first.status === 200 && first.device);
    await until(async () => one('SELECT 1 FROM known_logins k JOIN users u ON u.id = k.user_id WHERE u.username = $1', ['victima']));

    for (let i = 0; i < 10; i++) assert.equal((await login('mal', {}, i % 2 ? 'victima@example.com' : 'VICTIMA')).status, 401);
    const locked = await login(pass);
    assert.deepEqual([locked.status, locked.code], [429, 'LOCKED'], 'desde un sitio desconocido, ni con la contraseña correcta');
    assert.equal((await login(pass, { ip: home })).status, 200, 'su casa sigue entrando');
    assert.equal((await login(pass, { device: first.device })).status, 200, 'su equipo, también desde otra red');
    assert.equal((await login(pass)).status, 429, 'y eso no desbloquea a los demás');
    assert.equal((await login(pass, { device: `${first.device}x` })).status, 429, 'un código falso no vale');
    // El equipo conocido tampoco puede probar sin fin.
    for (let i = 0; i < 10; i++) await login('mal', { device: first.device });
    assert.equal((await login(pass, { device: first.device })).status, 429);
    // Una cuenta que no existe se frena igual: no se nota la diferencia.
    for (let i = 0; i < 10; i++) assert.equal((await login('mal', {}, 'no_existe_9')).status, 401);
    assert.equal((await login('mal', {}, 'no_existe_9')).status, 429);
    // Mil a la vez no se cuelan.
    await pool.query('INSERT INTO users (username, email, password) VALUES ($1, $2, $3)', ['rafaga', 'rafaga@example.com', await bcrypt.hash(pass, 4)]);
    const burst = await Promise.all(Array.from({ length: 40 }, () => login('mal', {}, 'rafaga')));
    assert.equal(burst.filter((r) => r.status === 401).length, 10);
    // Restablecer la contraseña lo quita.
    const verifyToken = await verified('victima@example.com', 'reset');
    assert.equal((await post('/auth/reset-password', { email: 'victima@example.com', newPassword: 'otra-clave-22', verifyToken })).status, 200);
    assert.equal((await login('otra-clave-22')).status, 200);
});

test('límite por IP: solo cuentan los fallos; textos larguísimos no llegan a la contraseña', async () => {
    const ip = newIp();
    for (let i = 0; i < 25; i++) assert.equal((await post('/auth/login', { identifier: 'duena', password: 'clave-segura' }, { ip })).status, 200);
    for (let i = 0; i < 20; i++) await post('/auth/login', { identifier: `nadie_${i}`, password: 'x' }, { ip });
    assert.equal((await post('/auth/login', { identifier: 'duena', password: 'clave-segura' }, { ip })).status, 429);
    for (const b of [{ identifier: 'a'.repeat(256), password: 'x' }, { identifier: 'duena', password: 'x'.repeat(256) }, { identifier: { a: 1 }, password: 'x' }, { identifier: 'duena', password: ['x'] }]) {
        assert.equal((await post('/auth/login', b)).status, 400);
    }
    assert.equal((await post('/auth/reset-password', { email: 'duena@example.com', newPassword: 'x'.repeat(256) })).status, 400);
});

test('códigos por correo: seis por hora a la misma bandeja, aunque la escriban de otra forma', async () => {
    const same = ['ana.bandeja@gmail.com', 'anabandeja@gmail.com', 'a.nabandeja@gmail.com', 'anabandeja+1@gmail.com', 'an.abandeja@googlemail.com', 'ANA.BANDEJA+x@gmail.com', 'anaban.deja@gmail.com', 'anabandeja+2@gmail.com'];
    const got = [];
    for (const email of same) got.push((await post('/send-verification', { email, purpose: 'register' })).status);
    assert.deepEqual(got, [200, 200, 200, 200, 200, 200, 429, 429]);
});

test('restablecer con un correo sin cuenta responde exactamente igual que con cuenta', async () => {
    const steps = async (email) => {
        const out = [];
        const add = (r) => out.push([r.status, r.error ?? r.message.replace(email, 'X')]);
        add(await post('/send-verification', { email, purpose: 'reset' }));
        add(await post('/send-verification', { email, purpose: 'reset' }));
        for (let i = 0; i < 6; i++) add(await post('/verify-code', { email, code: '000000' }));
        return out;
    };
    assert.deepEqual(await steps('sin.cuenta@example.com'), await steps('duena@example.com'));
    assert.match(mails('sin.cuenta').at(-1).subject, /./);
});

/* ── Avisos y límites ────────────────────────────────────────────────────── */

test('muchos pedidos seguidos: el pedido entra siempre, el equipo recibe uno conjunto y el cliente no se llena de correos', async () => {
    const { flushOrderNews } = await import('../src/lib/orderNews.js');
    await sleep(300);
    await flushOrderNews(); // lo que quedó de las pruebas anteriores
    const team = () => mails('equipo.prueba');
    const n = team().length, email = 'bombardeado@example.com';
    for (let i = 0; i < 12; i++) await buy({ email: i % 2 ? email : 'Bombardeado+x@example.com' });
    await until(() => mails('ombardeado').length >= 5);
    await sleep(300);
    assert.equal(mails('ombardeado').length, 5, 'cinco por hora a la misma bandeja');
    await flushOrderNews();
    const fresh = team().slice(n);
    assert.equal(fresh.length, 1, 'los demás van juntos');
    assert.match(fresh[0].subject, /12 pedidos nuevos/);
});

test('«perdí mi enlace»: uno cada 5 minutos por correo, con la misma respuesta', async () => {
    const ask = () => post('/orders/track/resend', { email: 'reabre@example.com', lang: 'ES' });
    const before = mails('reabre@').length;
    const a = await ask(), b = await ask();
    assert.deepEqual([a.status, a.message], [b.status, b.message]);
    await sleep(400);
    assert.equal(mails('reabre@').length - before, 1);
});

test('en la misma red (IP) cada pedido tiene su propio límite', async () => {
    const ip = newIp();
    const a = await buy(), b = await buy();
    for (let i = 0; i < 60; i++) await post(`/orders/track/${a.token}/messages`, {}, { ip });
    assert.equal((await post(`/orders/track/${a.token}/messages`, { text: 'hola' }, { ip })).status, 429);
    assert.equal((await post(`/orders/track/${b.token}/messages`, { text: 'hola' }, { ip })).status, 201);
});

test('comprobar el ID: un visitante no gasta el cupo de todos', async () => {
    const { saveConfig, checkPlayer } = await import('../src/lib/autoDelivery.js');
    await saveConfig('game:hok', { on: true, packs: { 'tokens-80': { id: 'x', name: 'x' } } });
    const ask = (i, ip) => checkPlayer({ product: 'tokens-80', uid: String(123400000 + i), ip }).then((r) => r.status);
    const greedy = []; for (let i = 0; i < 30; i++) greedy.push(await ask(i, 'malo'));
    assert.equal(greedy.filter((s) => s !== 'unavailable').length, 6);
    assert.notEqual(await ask(0, 'malo'), 'unavailable', 'lo ya comprobado no gasta');
    const others = []; for (let i = 0; i < 14; i++) others.push(await ask(100 + i, `otro-${i}`));
    assert.ok(others.every((s) => s !== 'unavailable'), others.join());
    assert.equal(await ask(999, 'uno-mas'), 'unavailable', 'el tope general sigue: 20 por minuto');
});

/* ── Apagado (la última: el servidor se cierra) ──────────────────────────── */

test('al publicar: suelta a los que esperan, termina lo que está a medias y deja de aceptar', async () => {
    const o = await buy();
    const top = (await call(`/orders/track/${o.token}/messages`)).messages.at(-1).id;
    const waiting = Array.from({ length: 5 }, () => call(`/orders/track/${o.token}/messages?after=${top}&wait=1`));
    // Un pedido con su captura que se está subiendo justo ahora.
    const data = JSON.stringify(body({ email: 'a.medias@example.com' }));
    const slow = new Promise((ok, bad) => {
        const req = http.request(`${URL}/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
            let t = ''; res.on('data', (d) => { t += d; }).on('end', () => ok({ ...JSON.parse(t), status: res.statusCode }));
        }).on('error', bad);
        req.write(data.slice(0, 100));
        setTimeout(() => req.end(data.slice(100)), 1200);
    });
    await sleep(300);
    const started = Date.now();
    const closing = App.shutdown({ end: async () => {} }); // la base de datos la cierra after()
    const got = await Promise.all(waiting);
    assert.ok(got.every((r) => r.status === 200 && r.success), 'su página vuelve a preguntar sola');
    assert.ok(Date.now() - started < 1000);
    await assert.rejects(fetch(`${URL}/health`), 'ya no acepta a nadie más');
    const saved = await slow;
    assert.equal(saved.status, 201, 'el pedido a medias se guardó');
    assert.equal(await closing, true);
    assert.ok(Date.now() - started < 9_000);
    assert.ok(await one('SELECT 1 FROM orders WHERE id = $1', [saved.id]));
    assert.ok(mails('a.medias').length, 'y su correo salió');
});
