// El servidor completo con un Postgres temporal propio (no toca .localdb ni ninguna base real): pedidos, chat, cuentas,
// panel, avisos, límites y apagado.
// Uso:  npm run test:servidor
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import bcrypt from 'bcrypt';
import { b64, jpg, png } from './imagen.mjs';

const PORT = 5444, WEB = 3944, URL = `http://localhost:${WEB}`;
const dir = mkdtempSync(join(tmpdir(), 'ks-srv-pg-'));
const MAIL = mkdtempSync(join(tmpdir(), 'ks-srv-mail-'));
for (const k of Object.keys(process.env)) if (/^(RESEND|VAPID|RAILWAY|R2_|EYAD)/.test(k)) delete process.env[k];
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
    return { subject: html.match(/Asunto: (.*) -->/)[1], html };
});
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

    const c = await buy({ email: 'cancelado@example.com' });
    await setStatus(c.dbId, 'cancelled', { note: 'pidió cancelar' });
    assert.equal((await setStatus(c.dbId, 'rejected', { note: 'x' })).code, 'ALREADY_CANCELLED');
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
    assert.deepEqual(Object.keys(devices[0]).sort(), ['createdAt', 'id', 'label', 'lastOkAt']);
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
    assert.deepEqual(await put().then((r) => [r.status, r.code]), [400, 'PASSWORD_REQUIRED']);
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
