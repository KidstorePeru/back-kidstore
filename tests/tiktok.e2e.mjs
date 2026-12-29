// Monedas de TikTok de punta a punta: el servidor completo con un Postgres temporal propio (no toca .localdb ni ninguna base
// real, ni llama a TikTok). Los avisos push se capturan en vez de enviarse.   Uso: npm run test:tiktok
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import EmbeddedPostgres from 'embedded-postgres';
import webpush from 'web-push';
import { b64, jpg } from './imagen.mjs';
import { TIKTOK_TERMS } from '../src/lib/tiktok.js';

// KS_SLOT: para correrlas a la vez que otras sin pisarse los puertos.
const SLOT = Number(process.env.KS_SLOT) || 0, PORT = 5470 + SLOT, WEB = 3970 + SLOT, URL = `http://localhost:${WEB}`;
const dir = mkdtempSync(join(tmpdir(), 'ks-tt-pg-')), MAIL = mkdtempSync(join(tmpdir(), 'ks-tt-mail-'));
for (const k of Object.keys(process.env)) if (/^(RESEND|VAPID|RAILWAY|R2_|EYAD|KIDSTORE_|BACKUP)/.test(k)) delete process.env[k];
const vapid = webpush.generateVAPIDKeys();
Object.assign(process.env, {
    DATABASE_URL: `postgresql://postgres:local@localhost:${PORT}/tt`, PGSSLMODE: 'disable', PORT: String(WEB), EYAD_SIMULADO: '1',
    MAIL_PREVIEW_DIR: MAIL, ADMIN_EMAIL: 'equipo.prueba@example.com', STORAGE_DRIVER: 'local', UPLOADS_DIR: join(dir, 'uploads'),
    INTERNAL_API_KEY: 'x', ADMIN_SESSION_TOKEN: 'prueba', CHAT_VAULT_KEY: 'llave-de-prueba-del-chat-1',
    VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'https://example.com',
});
const pg = new EmbeddedPostgres({ databaseDir: join(dir, 'db'), user: 'postgres', password: 'local', port: PORT, persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {} });

// Todo lo que sale del servidor, para buscar después el enlace de cada QR: consola, avisos y respuestas.
const printed = [], pushed = [], answered = [];
for (const k of ['log', 'info', 'warn', 'error', 'debug']) {
    const real = console[k].bind(console);
    console[k] = (...a) => { printed.push(a.map((x) => (typeof x === 'string' ? x : inspect(x))).join(' ')); real(...a); };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await fn(); if (v) return v; } return fn(); };
let pool, C;
before(async () => {
    await pg.initialise(); await pg.start(); await pg.createDatabase('tt');
    pool = (await import('../src/db.js')).default;
    (await import('../src/lib/push.js')).setPushSender(async (sub, body, options) => { pushed.push({ to: sub.endpoint.split('/').pop(), ...JSON.parse(body), ttl: options.TTL }); });
    C = await import('../src/lib/chat.js');
    await import('../src/app.js');
    if (!await until(() => fetch(`${URL}/ready`).then((r) => r.ok, () => false), 20_000)) throw new Error('El servidor no arrancó');
    await device('admin', null, 'equipo');
    await turn(true);
}, { timeout: 90_000 });
after(async () => {
    pool?.on('error', () => {});
    await pg.stop();
    for (const d of [dir, MAIL]) await rm(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }).catch(() => {});
    setTimeout(() => process.exit(), 300);
}, { timeout: 30_000 });
// Cada prueba empieza sin ningún QR vigente de la anterior.
beforeEach(() => pool.query('UPDATE order_messages SET secret_enc = NULL, secret_until = NULL WHERE secret_until IS NOT NULL'));

const device = (audience, orderId, name) => pool.query(
    `INSERT INTO push_subscriptions (audience, order_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4, $5)`,
    [audience, orderId, `https://fcm.googleapis.com/fcm/send/${name}`, 'p'.repeat(87), 'a'.repeat(22)]);
let ipN = 0;
const newIp = () => `10.40.${Math.floor(++ipN / 250)}.${ipN % 250}`;
async function call(path, { method = 'GET', body, admin = false, ip = newIp() } = {}) {
    const res = await fetch(`${URL}${path}`, { method, body: body && JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip, ...(admin ? { 'x-admin-key': 'prueba' } : {}) } });
    const text = await res.text();
    answered.push({ path, text });
    return { ...JSON.parse(text), http: res.status, cache: res.headers.get('cache-control') };
}
const post = (path, body, o = {}) => call(path, { method: 'POST', body, ...o });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const turn = (on) => call('/admin/site-config', { method: 'PUT', admin: true, body: { key: 'game:tiktok', value: on } });
const mails = (to) => readdirSync(MAIL).filter((f) => f.includes(to)).sort().map((f) => readFileSync(join(MAIL, f), 'utf8')).filter((h) => h.includes('</html>'))
    .map((html) => ({ subject: html.match(/Asunto: (.*) -->/)?.[1], html }));

const PRICE = { 350: 16.9, 500: 23.9, 1000: 45.9, 2000: 90.9, 10000: 449.9, 30000: 1345.9 };
const coins = (n, details = {}, quantity = 1) => ({ id: `tiktok-${n}-monedas`, name: `${n} Monedas`, price: PRICE[n] ?? 50, quantity, details: { gameName: '@Maria.Live', terms: TIKTOK_TERMS, ...details } });
let num = 700_000, seed = 0;
const form = (items = [coins(1000)], { email = 'cliente.tt@example.com', ...over } = {}) => ({ email, order: {
    orderId: ++num, total: Math.round(items.reduce((a, i) => a + i.price * i.quantity, 0) * 100) / 100, currency: 'PEN', paymentMethod: 'yape', lang: 'ES',
    formData: { name: 'María Pérez', phone: '999888777', gameName: '@Maria.Live' }, items, proof: { data: b64(jpg({ seed: ++seed % 250, size: 400 + seed })) }, ...over } });
async function buy(items, over) {
    const b = form(items, over), r = await post('/orders', b);
    assert.equal(r.http, 201, r.error);
    return { id: r.id, token: r.token, num: b.order.orderId };
}
const move = (o, status, extra = {}) => call('/admin/orders/status', { method: 'PATCH', admin: true, body: { id: String(o.id), status, ...extra } });
const DONE = { tiktok: { account: true, card: true, session: true } };
/** Pedido con el pago confirmado y un celular del cliente que recibe avisos. */
async function paid(items, over) {
    const o = await buy(items, over);
    await device('customer', o.id, `cliente-${o.id}`);
    assert.equal((await move(o, 'processing')).http, 200);
    return o;
}
const me = (o, action, id) => post(`/orders/track/${o.token}/tiktok`, { action, ...(id === undefined ? {} : { id }) });
const team = (o, action, id, url, more = {}) => post(`/admin/orders/${o.id}/tiktok`, { action, id, ...(url === undefined ? {} : { url }), ...more }, { admin: true });
const seen = async (o) => (await call(`/orders/track/${o.token}/messages`)).tiktok;
const panel = async (o) => (await call(`/admin/orders/${o.id}/messages`, { admin: true })).tiktok;
const qrOf = (o) => call(`/orders/track/${o.token}/tiktok/qr`);
const code = (o, otp, id) => post(`/orders/track/${o.token}/tiktok`, { action: 'code', otp, id });
const otpOf = (o) => call(`/admin/orders/${o.id}/tiktok/code`, { admin: true });
const ask = (o, id, via = 'phone') => team(o, 'code', id, undefined, { via });
/** Un código distinto cada vez, con letras: así se sabe si alguno aparece donde no debe. */
const typed = [], newOtp = () => { const c = `Q7Z${'ABCDEFGHJK'[typed.length % 10]}${'KLMNPQRSTU'[Math.floor(typed.length / 10)]}X`; typed.push(c); return c; };
/** Pedido con el QR ya aprobado; con `inside`, y ya dentro de su cuenta. */
async function approved({ inside, over } = {}) {
    const o = await paid([coins(500)], over), r = await me(o, 'ready'), q = await team(o, 'qr', r.tiktok.id, newQr());
    const ok = await me(o, 'ok', q.tiktok.id);
    return Object.assign(o, { at: (inside ? await team(o, 'open', ok.tiktok.id) : ok).tiktok });
}
const listed = async (o) => (await call(`/admin/orders?ids=${o.id}`, { admin: true })).orders[0];
const steps = async (o) => (await pool.query(`SELECT body FROM order_messages WHERE order_id = $1 AND body LIKE 'tt\\_%' ORDER BY id`, [o.id])).rows.map((r) => r.body);
const secrets = async (o) => Number((await one('SELECT COUNT(*) AS n FROM order_messages WHERE order_id = $1 AND secret_enc IS NOT NULL', [o.id])).n);
const age = (o, body, seconds) => pool.query(`UPDATE order_messages SET created_at = created_at - make_interval(secs => $3), secret_until = secret_until - make_interval(secs => $3) WHERE order_id = $1 AND body = $2`, [o.id, body, seconds]);
const pushesTo = (o) => pushed.filter((p) => p.to === `cliente-${o.id}`);

// Un enlace distinto cada vez: así se sabe si alguno aparece donde no debe.
const used = [];
const LONG = (token) => `https://www.tiktok.com/passport/web/scan_index/?aid=1459&next_url=${encodeURIComponent('https://www.tiktok.com/passport/web/scan_qrcode/')}&qr_source_aid=1459&token=${token}`;
const newQr = (long = false) => { const t = `Zq${String(used.length).padStart(4, '0')}SecretoDelQR${'x'.repeat(8)}`; used.push(t); return long ? LONG(t) : `https://www.tiktok.com/t/${t}/`; };

test('el camino entero: compra, pago, listo, QR, aprobado, dentro y entregado', async () => {
    const o = await buy([coins(1000)], { email: 'camino.tt@example.com' });
    await device('customer', o.id, `cliente-${o.id}`);
    const saved = await one(`SELECT o.form_data->>'gameName' AS form, i.details FROM orders o JOIN order_items i ON i.order_id = o.id WHERE o.id = $1`, [o.id]);
    assert.deepEqual([saved.form, saved.details], ['maria.live', { gameName: 'maria.live', terms: TIKTOK_TERMS }], 'normalizado, y con el aviso que aceptó');
    // El pago aún no está confirmado: no hay ningún paso.
    assert.equal(await seen(o), null);
    assert.equal((await listed(o)).tiktokStep, null);
    assert.deepEqual([(await me(o, 'ready')).http, (await qrOf(o)).http, (await team(o, 'qr', 0, newQr())).http], [409, 410, 409]);
    assert.match((await call(`/orders/track/${o.token}/messages`)).messages.at(-1).text, /aprobarás en TikTok que entremos/);

    assert.equal((await move(o, 'processing')).http, 200);
    const start = { step: 'start', id: 0, user: 'maria.live' };
    assert.deepEqual([await seen(o), await panel(o), (await listed(o)).tiktokStep], [start, start, 'start']);
    const mail = await until(() => mails('camino.tt').find((m) => /^Pago confirmado/.test(m.subject)));
    assert.ok(/Estoy listo/.test(mail.html) && !/ningún acceso|no tienes que hacer nada/i.test(mail.html));
    // Sin su «Estoy listo» no se le puede mandar un QR.
    assert.deepEqual([(await team(o, 'qr', 0, newQr())).code, (await team(o, 'open', 0)).code, (await team(o, 'again', 0)).code], ['NOT_READY', 'NOT_READY', 'NOT_READY']);

    const ready = await me(o, 'ready');
    assert.deepEqual([ready.http, ready.tiktok.step, ready.tiktok.user], [200, 'waiting', 'maria.live']);
    assert.ok(ready.tiktok.left > 890 && ready.tiktok.left <= 900, ready.tiktok.left);
    const row = await listed(o);
    assert.deepEqual([row.tiktokStep, row.chatUnread], ['waiting', 1], 'cuenta como algo por atender');
    await until(() => pushed.some((p) => p.to === 'equipo' && p.title.includes(`${o.num}`) && /Listo para el QR/.test(p.title) && p.urgent));
    assert.deepEqual((await me(o, 'ready')).tiktok.id, ready.tiktok.id, 'otro toque no guarda otro aviso');

    const url = newQr(true), qr = await team(o, 'qr', ready.tiktok.id, url);
    assert.deepEqual([qr.http, qr.tiktok.step], [200, 'qr']);
    assert.ok(qr.tiktok.left > 95 && qr.tiktok.left <= 100, qr.tiktok.left);
    assert.deepEqual([(await seen(o)).step, (await panel(o)).step, (await listed(o)).tiktokStep], ['qr', 'qr', 'qr']);
    const got = await qrOf(o);
    assert.deepEqual([got.http, got.id, got.url, got.look, got.cache], [200, qr.tiktok.id, url, undefined, 'no-store']);
    assert.ok(got.left > 90 && got.left <= 100);
    const alert = await until(() => pushesTo(o).find((p) => /Ya puedes aprobar en TikTok/.test(p.title)));
    assert.ok(alert.ttl > 90 && alert.ttl <= 100, `el aviso dura lo que el QR (${alert.ttl})`);
    await until(() => pushed.some((p) => p.to === 'equipo' && /Se envió un QR/.test(p.title) && /Si no fuiste tú, revisa el panel/.test(p.body)));

    const ok = await me(o, 'ok', qr.tiktok.id);
    assert.deepEqual([ok.http, ok.tiktok.step, await secrets(o), (await qrOf(o)).http], [200, 'approved', 0, 410], 'usado: se borra');
    assert.deepEqual((await me(o, 'ok', qr.tiktok.id)).tiktok, ok.tiktok, 'otro toque devuelve lo mismo');
    assert.equal((await team(o, 'qr', ok.tiktok.id, newQr())).code, 'NOT_READY', 'ese «Estoy listo» ya se usó');
    const open = await team(o, 'open', ok.tiktok.id);
    assert.deepEqual([open.tiktok.inside, (await listed(o)).tiktokInside], [true, true], 'dentro hasta que se diga que se cerró la sesión');
    assert.deepEqual([open.http, open.tiktok.step, (await me(o, 'ready')).code, (await me(o, 'ok', open.tiktok.id)).tiktok.step], [200, 'open', 'OPEN', 'open']);

    // No se entrega sin confirmar las tres cosas.
    for (const extra of [{}, { tiktok: true }, { tiktok: { account: true, card: true } }, { tiktok: { account: true, card: true, session: 'true' } }]) {
        const r = await move(o, 'delivered', extra);
        assert.deepEqual([r.http, r.code], [409, 'TIKTOK_CHECKS'], JSON.stringify(extra));
    }
    assert.equal((await listed(o)).status, 'processing');
    assert.equal((await move(o, 'delivered', DONE)).http, 200);
    assert.deepEqual([await seen(o), await panel(o), (await listed(o)).tiktokStep, (await me(o, 'ready')).http], [null, null, null, 409]);
    assert.deepEqual(await steps(o), ['tt_ready', 'tt_qr', 'tt_ok', 'tt_open']);
    assert.match((await call(`/orders/track/${o.token}/messages?fmt=1`)).messages.at(-1).text, /Ya cerramos nuestra sesión/);
    const last = await until(() => mails('camino.tt').find((m) => /entregado/.test(m.subject)));
    assert.match(last.html, /Ya cerramos nuestra sesión/);
    const track = await call(`/orders/track/${o.token}`);
    assert.deepEqual(track.order.items[0].details, { gameName: 'maria.live' }, 'el aviso aceptado no se le muestra');
});

test('crear el pedido: cada motivo tiene su código y su texto en español e inglés', async () => {
    const PAVOS = { id: 'pavos-800', name: '800 V-Bucks', price: 22.9, quantity: 1 };
    const fails = async (http, code, items, over = {}) => {
        const texts = [];
        for (const lang of ['ES', 'EN']) { const r = await post('/orders', form(items, { ...over, lang })); assert.deepEqual([r.http, r.code], [http, code], r.error); texts.push(r.error); }
        assert.notEqual(texts[0], texts[1], code);
    };
    const n = Number((await one('SELECT COUNT(*) AS n FROM orders')).n);
    await fails(400, 'TIKTOK_ALONE', [coins(500), PAVOS]);
    const usd = [coins(1000)];
    await fails(400, 'TIKTOK_PEN', usd, { currency: 'USD', paymentMethod: 'paypal', total: 14 });
    for (const gameName of ['', 'con espacio', 'ana@gmail.com', undefined]) await fails(400, 'TIKTOK_USER', [coins(500, { gameName })]);
    await fails(400, 'TIKTOK_USER', [coins(500), coins(350, { gameName: 'otra' })]);
    await fails(400, 'TIKTOK_MAX', [coins(30000), coins(350)]);
    await fails(400, 'TIKTOK_MAX', [coins(500, {}, 61)]);
    await fails(400, 'TIKTOK_TERMS', [coins(500, { terms: undefined })]);
    await fails(400, 'TIKTOK_TERMS', [coins(500, { terms: '2025-01-01' })]);
    for (const id of ['tiktok-9000-monedas', 'tiktok-01000-monedas', 'TIKTOK-1000-monedas', 'tiktok-regalo', 'tiktok-1000-monedas-ua']) await fails(400, 'BAD_ITEM', [{ ...coins(1000), id }]);
    // Apagado desde el panel, o sin haberlo encendido nunca. El resto de la tienda sigue vendiendo.
    await turn(false);
    await fails(409, 'TIKTOK_OFF', [coins(500)]);
    await pool.query("DELETE FROM site_config WHERE key = 'game:tiktok'");
    await fails(409, 'TIKTOK_OFF', [coins(500)]);
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM orders')).n), n, 'ninguno quedó guardado');
    assert.equal((await post('/orders', form([PAVOS]))).http, 201);
    await turn(true);
    // Sin captura no hay chat ni dónde mandarle el QR: se exige aunque su interruptor esté apagado.
    await call('/admin/site-config', { method: 'PUT', admin: true, body: { key: 'flow:comprobante:tiktok', value: false } });
    assert.equal((await post('/orders', form([coins(500)], { proof: undefined }))).code, 'PROOF_REQUIRED');
    // El paquete más grande, y varios del mismo usuario justo en el tope.
    const big = await buy([coins(30000)]);
    assert.equal(Number((await one('SELECT total FROM orders WHERE id = $1', [big.id])).total), 1345.9);
    const o = await buy([coins(10000, {}, 2), coins(500, {}, 18), coins(1000, { gameName: 'https://www.tiktok.com/@maria.live?lang=es' })]);
    assert.deepEqual((await pool.query('SELECT DISTINCT details->>\'gameName\' AS u FROM order_items WHERE order_id = $1', [o.id])).rows, [{ u: 'maria.live' }]);
});

test('QR que vence, que se reemplaza y que hay que repetir', async () => {
    const o = await paid();
    const r1 = await me(o, 'ready'), q1 = await team(o, 'qr', r1.tiktok.id, newQr());
    // Otro QR en el mismo pedido: el anterior se borra y su paso ya no vale.
    const second = newQr(), q2 = await team(o, 'qr', q1.tiktok.id, second, { look: '3L6' });
    const got2 = await qrOf(o);
    assert.deepEqual([q2.http, q2.tiktok.step, await secrets(o), got2.url, got2.look], [200, 'qr', 1, second, '3L6'], 'con el dibujo que se copió');
    const late = await me(o, 'ok', q1.tiktok.id);
    assert.deepEqual([late.http, late.tiktok.step, late.tiktok.id], [200, 'qr', q2.tiktok.id], 'aprobó uno que ya se cambió: no cuenta');
    for (const id of [q1.tiktok.id, undefined]) assert.equal((await me(o, 'ready', id)).tiktok.id, q2.tiktok.id, 'un toque atrasado no borra el QR nuevo');
    // Vencido: nadie lo lee, y la limpieza lo borra aunque nadie toque nada.
    await age(o, 'tt_qr', 101);
    assert.deepEqual([(await seen(o)).step, (await listed(o)).tiktokStep, (await qrOf(o)).http, await secrets(o)], ['expired', 'expired', 410, 1]);
    await C.sweepExpiredAccess();
    assert.deepEqual([await secrets(o), (await seen(o)).step], [0, 'expired']);
    // Aprobó justo al vencer: puede decirlo.
    assert.equal((await me(o, 'ok', q2.tiktok.id)).tiktok.step, 'approved');
    const again = await team(o, 'again', (await panel(o)).id);
    assert.deepEqual([again.http, again.tiktok.step], [200, 'again']);
    const told = await until(() => pushesTo(o).find((p) => /Hay que aprobar otra vez/.test(p.title)));
    assert.equal(told.ttl, 12 * 3600, 'con el celular apagado un rato, también le llega');
    assert.equal((await team(o, 'qr', again.tiktok.id, newQr())).code, 'NOT_READY');
    assert.deepEqual((await team(o, 'again', again.tiktok.id)).tiktok, again.tiktok, 'dos veces seguidas no guarda otro');
    // Un «Estoy listo» de hace más de 15 minutos ya no vale.
    const r2 = await me(o, 'ready');
    assert.equal(r2.tiktok.step, 'waiting');
    assert.equal((await post(`/admin/orders/${o.id}/messages`, { text: 'Dame 5 minutos', clientId: `antes-${o.id}` }, { admin: true })).success, true);
    await pool.query(`UPDATE order_messages SET created_at = created_at - make_interval(secs => 901) WHERE order_id = $1`, [o.id]);
    // En la lista del panel sale como pendiente hasta que alguien del equipo le escribe (lo de antes de vencer no cuenta).
    assert.equal((await listed(o)).tiktokStep, 'late');
    assert.equal((await post(`/admin/orders/${o.id}/messages`, { text: 'Hola, toca «Estoy listo» otra vez', clientId: `tarde-${o.id}` }, { admin: true })).success, true);
    assert.equal((await listed(o)).tiktokStep, 'start');
    const old = await seen(o);
    assert.deepEqual([old, (await team(o, 'qr', old.id, newQr())).code], [{ step: 'start', id: r2.tiktok.id, user: 'maria.live' }, 'NOT_READY']);
    // Con uno en pantalla, «Estoy listo» en ese mismo QR pide otro y lo borra.
    const r3 = await me(o, 'ready'), q3 = await team(o, 'qr', r3.tiktok.id, newQr());
    assert.deepEqual([(await me(o, 'ready', q3.tiktok.id)).tiktok.step, await secrets(o)], ['waiting', 0]);
    // El pedido vuelve a «por verificar» y se confirma otra vez: se empieza de cero.
    const r4 = await seen(o);
    await team(o, 'qr', r4.id, newQr());
    await move(o, 'payment_review');
    assert.deepEqual([(await qrOf(o)).http, await seen(o)], [410, null]);
    await move(o, 'processing');
    assert.deepEqual(await seen(o), { step: 'start', id: 0, user: 'maria.live' });
});

test('el panel: enlaces que no son de TikTok, pasos que ya cambiaron y pedidos de otra cosa', async () => {
    const o = await paid();
    const ready = await me(o, 'ready');
    for (const bad of [undefined, null, '', 'hola', { a: 1 }, 'https://malo.com/t/ZAbCdEfGh/', 'https://www.tiktok.com/link/v2?target=https://malo.com', 'https://www.tiktok.com/@maria.live']) {
        const r = await team(o, 'qr', ready.tiktok.id, bad);
        assert.deepEqual([r.http, r.code], [400, 'BAD_QR'], String(bad));
        assert.ok(!r.error.includes('malo.com'));
    }
    for (const id of [undefined, 0, ready.tiktok.id + 1, String(ready.tiktok.id)]) for (const action of ['qr', 'open', 'again']) {
        const r = await team(o, action, id, newQr());
        assert.deepEqual([r.http, r.code, r.tiktok?.step, r.tiktok?.id], [409, 'STEP_CHANGED', 'waiting', ready.tiktok.id], `${action} ${id}`);
    }
    assert.equal((await team(o, 'nada', ready.tiktok.id)).http, 400);
    assert.equal((await post(`/admin/orders/${o.id}/tiktok`, { action: 'open', id: ready.tiktok.id })).http, 401, 'solo el panel');
    assert.equal((await me(o, 'borrar')).http, 400);
    assert.equal((await post('/orders/track/no-existe-este-pedido/tiktok', { action: 'ready' })).http, 404);
    assert.equal((await team({ id: 999_999 }, 'open', 1)).http, 404);
    assert.deepEqual(await steps(o), ['tt_ready']);
    // Otros pedidos no tienen nada de esto, y se entregan como siempre.
    const other = await buy([{ id: 'pavos-800', name: '800 V-Bucks', price: 22.9, quantity: 1 }]);
    await move(other, 'processing');
    assert.deepEqual([await seen(other), (await listed(other)).tiktokStep, (await me(other, 'ready')).http, (await team(other, 'open', 0)).http, (await qrOf(other)).http], [null, null, 409, 409, 410]);
    assert.equal((await move(other, 'delivered')).http, 200);
});

test('un solo QR en toda la tienda, también con dos administradores a la vez', async () => {
    const a = await paid(), b = await paid([coins(350, { gameName: 'beto' })]);
    const [ra, rb] = [await me(a, 'ready'), await me(b, 'ready')];
    const qa = await team(a, 'qr', ra.tiktok.id, newQr());
    const busy = await team(b, 'qr', rb.tiktok.id, newQr());
    assert.deepEqual([busy.http, busy.code, busy.other, busy.tiktok.step], [409, 'QR_BUSY', a.num, 'waiting']);
    assert.match(busy.error, new RegExp(`#${a.num}`));
    // Vence el primero: ya se puede. Aprobado, reemplazado o terminado, también.
    await age(a, 'tt_qr', 101);
    const qb = await team(b, 'qr', rb.tiktok.id, newQr());
    assert.equal(qb.http, 200);
    assert.equal((await team(a, 'qr', qa.tiktok.id, newQr())).code, 'QR_BUSY');
    assert.equal((await me(b, 'ok', qb.tiktok.id)).http, 200);
    assert.equal((await team(a, 'qr', qa.tiktok.id, newQr())).http, 200);
    assert.equal((await move(a, 'cancelled')).http, 200);
    assert.equal(await secrets(a), 0, 'terminado: se borra');

    for (let i = 0; i < 6; i++) {
        const list = [await paid(), await paid(), await paid()];
        const ready = await Promise.all(list.map((o) => me(o, 'ready')));
        const got = await Promise.all(list.map((o, k) => team(o, 'qr', ready[k].tiktok.id, newQr())));
        assert.deepEqual(got.map((r) => r.code ?? r.http).sort(), [200, 'QR_BUSY', 'QR_BUSY'], `vuelta ${i}`);
        await pool.query('UPDATE order_messages SET secret_enc = NULL WHERE secret_enc IS NOT NULL');
    }
}, { timeout: 60_000 });

test('a la vez: varios toques, dos administradores en el mismo pedido y un QR justo cuando se entrega', async () => {
    const o = await paid();
    const taps = await Promise.all(Array.from({ length: 6 }, () => me(o, 'ready')));
    assert.ok(taps.every((r) => r.http === 200 && r.tiktok.id === taps[0].tiktok.id));
    assert.deepEqual(await steps(o), ['tt_ready']);
    const id = taps[0].tiktok.id, two = await Promise.all([team(o, 'qr', id, newQr()), team(o, 'qr', id, newQr())]);
    assert.deepEqual(two.map((r) => r.code ?? r.http).sort(), [200, 'STEP_CHANGED']);
    assert.equal(await secrets(o), 1);
    // «Ya lo aprobé» a la vez que el equipo pide otro: gana uno y el otro ve cómo quedó.
    const q = await seen(o), race = await Promise.all([me(o, 'ok', q.id), team(o, 'again', q.id)]);
    assert.equal(await secrets(o), 0);
    assert.ok((race[1].http === 409) !== (race[0].tiktok.step === 'again'), JSON.stringify(race.map((r) => [r.http, r.tiktok?.step])));
    // Pase lo que pase, un pedido terminado no se queda con el QR ni lo entrega.
    for (let i = 0; i < 12; i++) {
        const x = await paid(), r = await me(x, 'ready');
        const [qr, done] = await Promise.all([team(x, 'qr', r.tiktok.id, newQr()), move(x, 'delivered', DONE)]);
        assert.ok([200, 409].includes(qr.http), qr.http);
        assert.equal(done.http, 200, done.error);
        assert.deepEqual([await secrets(x), (await qrOf(x)).http, await seen(x)], [0, 410, null], `vuelta ${i}`);
    }
}, { timeout: 60_000 });

test('el chat: un código no se guarda, no se avisa ni se repite; el n.º de operación, sí pasa', async () => {
    const o = await paid(), en = await paid([coins(500)], { lang: 'EN' });
    const say = (x, text, extra = {}) => post(`/orders/track/${x.token}/messages`, { text, ...extra });
    const count = async () => Number((await one('SELECT COUNT(*) AS n FROM order_messages WHERE order_id = $1', [o.id])).n), n = await count();
    for (const text of ['482913', '482 913', '48-29-13', 'mi código es 482913', 'Code: 482913']) {
        for (const extra of [{}, { image: { data: b64(jpg({ seed: 99 })) } }]) {
            const r = await say(o, text, extra);
            assert.deepEqual([r.http, r.code], [422, 'NO_CODES'], text);
            assert.ok(!/482|913/.test(JSON.stringify(r)));
        }
    }
    assert.match((await say(en, '482913')).error, /looks like a code/);
    assert.equal(await count(), n);
    for (const text of ['12345678', 'código de operación 482914', 'hola, ya pagué']) assert.equal((await say(o, text)).http, 201, text);
    // En otro pedido un código sí hace falta (Epic, Supercell…).
    const pavos = await buy([{ id: 'pavos-800', name: '800 V-Bucks', price: 22.9, quantity: 1 }]);
    assert.equal((await say(pavos, '482915')).http, 201);
    await sleep(150);
    const dump = JSON.stringify([printed, pushed, (await pool.query('SELECT body, meta FROM order_messages WHERE order_id = ANY($1::int[])', [[o.id, en.id]])).rows]);
    assert.ok(!/482913|482 913|48-29-13/.test(dump));
    // El equipo pega el enlace en el chat por error: tampoco se guarda, aunque vaya pegado a otros signos, sin https o en el pedido de otro.
    const to = (x) => (text) => post(`/admin/orders/${x.id}/messages`, { text }, { admin: true });
    for (const paste of [to(o), to(pavos)]) for (const wrap of [(u) => `mira ${u} ya`, (u) => `${u},`, (u) => `(${u})`, (u) => `QR:${u}`, (u) => u.replace('https://', ''), (u) => u.replace('https://www.', 'x ')]) for (const long of [false, true]) {
        const r = await paste(wrap(newQr(long)));
        assert.deepEqual([r.http, r.code], [422, 'QR_IN_CHAT'], wrap('…'));
    }
    assert.equal((await say(o, `no abre ${newQr()}`)).code, 'NO_CODES', 'si lo pega el cliente, tampoco');
    assert.equal((await to(pavos)('Mira https://www.tiktok.com/@kidstoreperu')).http, 201);
    assert.equal((await post(`/admin/orders/${o.id}/messages`, { text: 'Hola, ya casi' }, { admin: true })).http, 201);
});

test('se venció la casilla del código justo al decir que se abrió otra cuenta: igual se guarda y se le avisa', async () => {
    const o = await approved(), a = await ask(o, o.at.id);
    await age(o, 'tt_code', 601);
    const r = await team(o, 'again', a.tiktok.id, undefined, { other: true });
    assert.deepEqual([r.http, r.tiktok.step, r.tiktok.why, (await seen(o)).why], [200, 'again', 'account', 'account']);
    assert.equal((await team(o, 'again', r.tiktok.id, undefined, { other: true })).tiktok.id, r.tiktok.id, 'dos toques no lo repiten');
    assert.equal((await move(o, 'cancelled')).http, 200);
});

test('se abrió otra cuenta: se le dice cuál es la suya y tiene que repetirlo', async () => {
    const o = await paid([coins(1000, { gameName: 'ana_ok' })]), r = await me(o, 'ready'), q = await team(o, 'qr', r.tiktok.id, newQr());
    const other = await team(o, 'again', q.tiktok.id, undefined, { other: true });
    assert.deepEqual(other.tiktok, { step: 'again', id: other.tiktok.id, why: 'account', user: 'ana_ok' });
    assert.deepEqual([await seen(o), await panel(o), (await listed(o)).tiktokStep, await secrets(o), (await qrOf(o)).http], [other.tiktok, other.tiktok, 'again', 0, 410]);
    assert.equal((await team(o, 'qr', other.tiktok.id, newQr())).code, 'NOT_READY', 'primero, su «Estoy listo»');
    const push = await until(() => pushesTo(o).find((p) => /Se abrió otra cuenta de TikTok/.test(p.title)));
    assert.match(push.body, /Cámbiate a @ana_ok.*«Estoy listo»/);
    const audit = () => pool.query(`SELECT detail FROM admin_audit WHERE action = 'tiktok.again' AND detail->>'orderId' = $1 ORDER BY id`, [String(o.num)]).then((x) => x.rows.map((y) => y.detail));
    assert.deepEqual(await until(async () => (await audit()).length && audit()), [{ orderId: o.num, other: true }]);
    const again = await me(o, 'ready', other.tiktok.id);
    assert.deepEqual([again.tiktok.step, again.tiktok.why], ['waiting', undefined]);
    // Solo un `true` de verdad; y pedirlo sin más sigue siendo lo de siempre.
    assert.deepEqual((await team(o, 'again', again.tiktok.id, undefined, { other: 'true' })).tiktok.why, undefined);
    assert.deepEqual(await steps(o), ['tt_ready', 'tt_qr', 'tt_other', 'tt_ready', 'tt_again']);
});

test('escribió mal su usuario: el equipo lo corrige en el pedido y los dos lo ven', async () => {
    const o = await paid([coins(500, { gameName: 'ana_mal' }), coins(350, { gameName: 'ana_mal' })]), r = await me(o, 'ready'), q = await team(o, 'qr', r.tiktok.id, newQr());
    for (const user of ['', 'con espacio', 'correo@gmail.com', null, { a: 1 }]) assert.equal((await team(o, 'user', 0, undefined, { user })).code, 'BAD_USER', String(user));
    const other = await team(o, 'again', q.tiktok.id, undefined, { other: true }), fixed = await team(o, 'user', other.tiktok.id, undefined, { user: ' @Ana_Bien ' });
    assert.deepEqual([fixed.http, fixed.tiktok], [200, { ...other.tiktok, user: 'ana_bien' }], 'sigue en el mismo paso');
    assert.deepEqual([await seen(o), await panel(o)], [fixed.tiktok, fixed.tiktok]);
    const row = await listed(o);
    assert.deepEqual(row.items.map((i) => i.details.gameName), ['ana_bien', 'ana_bien']);
    assert.equal(row.items[0].details.terms, TIKTOK_TERMS, 'lo que aceptó no se toca');
    const said = (await call(`/orders/track/${o.token}/messages`)).messages.filter((m) => m.status === 'tt_user');
    assert.deepEqual(said.map((m) => m.note), ['@ana_bien']);
    await team(o, 'user', other.tiktok.id, undefined, { user: 'ana_bien' });
    assert.equal((await steps(o)).filter((s) => s === 'tt_user').length, 1, 'el mismo otra vez no se anota');
    assert.equal((await me(o, 'ready', other.tiktok.id)).tiktok.user, 'ana_bien');
    // Terminado o sin pagar, ya no; y un pedido de otra cosa, nunca.
    assert.equal((await move(o, 'delivered', DONE)).http, 200);
    assert.deepEqual([(await team(o, 'user', 0, undefined, { user: 'otra' })).code, (await listed(o)).items[0].details.gameName], ['CLOSED', 'ana_bien']);
});

test('el enlace de un QR tampoco pasa como link de activación de un Nitro', async () => {
    const o = await paid([{ id: 'discord-nitro-boost-3-meses', name: 'Discord Nitro', price: 15, quantity: 1 }]);
    const send = (activationLink) => post(`/admin/orders/${o.id}/messages`, { activationLink }, { admin: true });
    for (const long of [false, true]) {
        const chat = await send(newQr(long)), done = await move(o, 'delivered', { link: newQr(long) });
        assert.deepEqual([chat.http, chat.code, done.http, done.code, (await listed(o)).status], [422, 'QR_IN_CHAT', 422, 'QR_IN_CHAT', 'processing']);
    }
    assert.equal((await send('https://promos.discord.gg/abcDEF123')).http, 201);
});

test('el enlace de un QR no puede ir en el motivo de un rechazo', async () => {
    const o = await paid();
    const r = await move(o, 'cancelled', { note: `Entra aquí: ${newQr()}` });
    assert.deepEqual([r.http, r.code, (await listed(o)).status], [422, 'QR_IN_CHAT', 'processing']);
});

test('con la cuenta abierta: ni otro QR ni soltar el pedido sin quitar la tarjeta y cerrar la sesión', async () => {
    const inside = async (over) => { const o = await paid([coins(500)], over), r = await me(o, 'ready'), q = await team(o, 'qr', r.tiktok.id, newQr()); return Object.assign(o, { open: (await team(o, 'open', q.tiktok.id)).tiktok }); };
    const o = await inside();
    for (const more of [{}, { other: true }, { closed: 'true' }]) {
        const r = await team(o, 'again', o.open.id, undefined, more);
        assert.deepEqual([r.http, r.code, r.tiktok, r.error], [409, 'TIKTOK_CLOSE', o.open, 'Antes de seguir, quita tu tarjeta de esa cuenta y cierra la sesión de TikTok.'], JSON.stringify(more));
    }
    const other = await team(o, 'again', o.open.id, undefined, { other: true, closed: true });
    assert.deepEqual([other.http, other.tiktok.step, other.tiktok.why], [200, 'again', 'account']);
    // Fuera de «ya entré» no hace falta confirmarlo.
    assert.equal((await move(o, 'payment_review')).http, 200);

    const images = [{ data: b64(jpg({ seed: 7 })) }], email = 'dentro.tt@example.com';
    for (const [status, extra] of [['cancelled', {}], ['rejected', { note: 'No llegó' }], ['refunded', { images }], ['payment_review', {}]]) {
        const x = await inside({ email });
        for (const tiktok of [undefined, true, { card: true }, { card: true, session: 'true' }]) {
            const r = await move(x, status, { ...extra, tiktok });
            assert.deepEqual([r.http, r.code], [409, 'TIKTOK_CLOSE'], `${status} ${JSON.stringify(tiktok)}`);
        }
        assert.deepEqual([(await listed(x)).status, (await seen(x)).step], ['processing', 'open']);
        assert.equal((await move(x, status, { ...extra, tiktok: { card: true, session: true } })).http, 200, status);
        if (status === 'rejected' || status === 'refunded') assert.match((await call(`/orders/track/${x.token}/messages`)).messages.at(-1).text, /¿Llegaste a aprobar en TikTok\?/, status);
    }
    // Hubo un QR: el correo también le dice cómo mirar que no quede nuestra sesión.
    for (const subject of [/cancelado/, /No pudimos confirmar/, /Reembolso/]) assert.match((await until(() => mails('dentro.tt').find((m) => subject.test(m.subject)))).html, /Si llegaste a aprobar en TikTok/, String(subject));
    // Sin haberle mandado ninguno, no se le asusta.
    for (const [status, extra] of [['cancelled', {}], ['refunded', { images }]]) {
        const x = await paid([coins(500)], { email: `nada.${status}@example.com` });
        await me(x, 'ready');
        assert.equal((await move(x, status, extra)).http, 200);
        assert.doesNotMatch((await until(() => mails(`nada.${status}`).find((m) => /cancelado|Reembolso/.test(m.subject)))).html, /aprobar en TikTok/);
        assert.doesNotMatch((await call(`/orders/track/${x.token}/messages`)).messages.at(-1).text ?? '', /Llegaste a aprobar/);
    }
});

test('«hace falta otro QR» le llega por correo si no hubo push ni tiene la página abierta', async () => {
    const { sweepChatNotices } = await import('../src/lib/chatNotice.js');
    const asked = (email) => mails(email).filter((m) => /Falta un paso|One step left/.test(m.subject));
    const due = (o) => one('SELECT chat_notice_at AS at FROM orders WHERE id = $1', [o.id]).then((r) => r.at);
    /** Pedido sin avisos en el celular, con un QR que no sirvió. */
    const failed = async (email, { visit, more, over } = {}) => {
        const o = await buy([coins(500, { gameName: 'ana_ok' })], { email: `${email}@example.com`, ...over });
        await move(o, 'processing');
        const r = await me(o, 'ready'), q = await team(o, 'qr', r.tiktok.id, newQr());
        if (visit) await seen(o); // tiene la página abierta
        return Object.assign(o, { again: (await team(o, 'again', q.tiktok.id, undefined, more)).tiktok });
    };
    const sweep = async (o) => { await until(() => due(o)); await pool.query(`UPDATE orders SET chat_notice_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [o.id]); await sweepChatNotices(); await sweepChatNotices(); };

    // Se fue: sale enseguida, con qué hacer y el botón a su pedido.
    const gone = await failed('qr.sefue', { more: { other: true } });
    const [mail] = await until(() => asked('qr.sefue').length && asked('qr.sefue'));
    assert.ok(mail.html.includes(`mi-pedido?c=${gone.token}`) && /cámbiate a .*@ana_ok/.test(mail.html) && /«Estoy listo»/.test(mail.html) && !/tiktok\.com/.test(mail.html));
    // Otro a los pocos minutos: espera su turno (uno cada 30 min).
    const r2 = await me(gone, 'ready'), q2 = await team(gone, 'qr', r2.tiktok.id, newQr());
    await team(gone, 'again', q2.tiktok.id);
    assert.ok(await until(() => due(gone)) > new Date(Date.now() + 20 * 60_000));
    await sweep(gone);
    assert.equal(asked('qr.sefue').length, 1);
    await pool.query(`UPDATE orders SET chat_emailed_at = chat_emailed_at - INTERVAL '31 minutes' WHERE id = $1`, [gone.id]);
    await sweep(gone);
    assert.equal(asked('qr.sefue').length, 2);

    // Con la página abierta se espera: si la cerró sin verlo, sale; si volvió, si ya tocó «Estoy listo» o si el pedido terminó, no.
    const en = await failed('qr.cerro', { visit: true, over: { lang: 'EN' } });
    assert.equal(asked('qr.cerro').length, 0);
    await sweep(en);
    assert.match(asked('qr.cerro')[0].html, /approve again on TikTok/);
    const back = await failed('qr.volvio', { visit: true });
    await call(`/orders/track/${back.token}/messages?after=${back.again.id}&seen=1`);
    const ready = await failed('qr.listo', { visit: true });
    await me(ready, 'ready');
    const over = await failed('qr.fin', { visit: true });
    await until(() => due(over));
    await move(over, 'cancelled');
    for (const [o, email] of [[back, 'qr.volvio'], [ready, 'qr.listo'], [over, 'qr.fin']]) {
        await sweep(o);
        assert.deepEqual([asked(email).length, await due(o)], [0, null], email);
    }
    // Con avisos en el celular basta el push.
    const o = await paid([coins(500)], { email: 'qr.push@example.com' }), r = await me(o, 'ready'), q = await team(o, 'qr', r.tiktok.id, newQr());
    await team(o, 'again', q.tiktok.id);
    await until(() => pushesTo(o).some((p) => /Hay que aprobar otra vez/.test(p.title)));
    await sleep(150);
    assert.deepEqual([asked('qr.push').length, await due(o)], [0, null]);
}, { timeout: 60_000 });

test('el código de TikTok: se pide, lo escribe en su casilla, lo ve el equipo y se borra al usarlo', async () => {
    const o = await paid();
    const r = await me(o, 'ready');
    assert.equal((await ask(o, r.tiktok.id)).code, 'NO_QR_YET', 'sin un QR no hay para qué');
    const q = await team(o, 'qr', r.tiktok.id, newQr()), ok = await me(o, 'ok', q.tiktok.id);
    for (const via of [undefined, 'sms', ['phone']]) assert.equal((await team(o, 'code', ok.tiktok.id, undefined, { via })).http, 400);
    assert.equal((await ask(o, q.tiktok.id)).code, 'STEP_CHANGED');
    assert.equal((await code(o, newOtp(), ok.tiktok.id)).code, 'CODE_LATE', 'nadie se lo ha pedido');

    const asked = await ask(o, ok.tiktok.id);
    assert.deepEqual([asked.http, asked.tiktok.step, asked.tiktok.via, asked.tiktok.bad, asked.tiktok.inside], [200, 'code', 'phone', undefined, undefined]);
    assert.ok(asked.tiktok.left > 590 && asked.tiktok.left <= 600, asked.tiktok.left);
    assert.deepEqual([(await seen(o)).step, (await listed(o)).tiktokStep, (await otpOf(o)).http], ['code', 'code', 410]);
    const push = await until(() => pushesTo(o).find((p) => /te mandó un código/.test(p.title)));
    assert.ok(push.ttl > 590 && push.ttl <= 600 && /Mira tu celular/.test(push.body), 'el aviso dura lo que la casilla');
    await until(() => pushed.some((p) => p.to === 'equipo' && p.title.includes(`${o.num}`) && /Se pidió un código/.test(p.title)));
    assert.deepEqual((await ask(o, asked.tiktok.id)).tiktok.id, asked.tiktok.id, 'dos veces seguidas no guarda otro');
    // Se equivocó de sitio: lo mandaron al correo. No es que el código no sirviera.
    const mail = await ask(o, asked.tiktok.id, 'email');
    assert.deepEqual([mail.tiktok.step, mail.tiktok.via, mail.tiktok.bad], ['code', 'email', undefined]);

    for (const bad of [undefined, null, '', '12', 'mi clave es Hola12', 'abcdef', { a: 1 }]) {
        const b = await code(o, bad, mail.tiktok.id);
        assert.deepEqual([b.http, b.code], [400, 'BAD_CODE'], String(bad));
        assert.ok(!/Hola12|abcdef/.test(JSON.stringify(b)));
    }
    // Con la casilla a la vista, en el chat se le manda a ella: también si lo dice en una frase.
    for (const text of ['482913', 'ya me llegó, es 482913', '4829', '3000']) { const x = await post(`/orders/track/${o.token}/messages`, { text }); assert.deepEqual([x.http, x.code], [422, 'NO_CODES']); assert.match(x.error, /casilla «Código de TikTok»/); }
    const first = newOtp(), sent = await code(o, ` ${first.toLowerCase()} `, mail.tiktok.id);
    assert.deepEqual([sent.http, sent.tiktok.step, sent.tiktok.via, await secrets(o)], [200, 'code_sent', 'email', 1]);
    assert.ok(sent.tiktok.left > 290 && sent.tiktok.left <= 300, sent.tiktok.left);
    await until(() => pushed.some((p) => p.to === 'equipo' && p.title.includes(`${o.num}`) && /Te mandó el código/.test(p.title) && p.urgent));
    const got = await otpOf(o);
    assert.deepEqual([got.http, got.otp, got.id, got.cache], [200, first, sent.tiktok.id, 'no-store']);
    assert.equal((await call(`/admin/orders/${o.id}/tiktok/code`)).http, 401, 'solo el panel');
    await otpOf(o);

    // Se cortó la respuesta y lo manda otra vez: es el que ya está. Uno distinto con la casilla vieja, no.
    assert.deepEqual([(await code(o, first, mail.tiktok.id)).tiktok.id, (await code(o, newOtp(), mail.tiktok.id)).code], [sent.tiktok.id, 'CODE_LATE']);
    const second = newOtp(), fixed = await code(o, second, sent.tiktok.id);
    assert.deepEqual([fixed.tiktok.step, (await otpOf(o)).otp, await secrets(o)], ['code_sent', second, 1], 'lo corrigió: vale el último');
    const views = await until(async () => { const n = (await one(`SELECT COUNT(*)::int AS n FROM admin_audit WHERE action = 'tiktok.code_view' AND detail->>'orderId' = $1`, [String(o.num)])).n; return n >= 2 && n; });
    assert.equal(views, 2, 'queda anotado una vez por código');

    // En el chat no entra: ni el suyo, tenga letras o no, ni el que copió el equipo.
    const say = (text) => post(`/orders/track/${o.token}/messages`, { text }), us = (text) => post(`/admin/orders/${o.id}/messages`, { text }, { admin: true });
    for (const text of [newOtp(), '482913', '48291377', 'es 482913', '482913 gracias', 'TikTok: 482913']) { const x = await say(text); assert.deepEqual([x.http, x.code], [422, 'NO_CODES'], text); assert.match(x.error, /te saldrá dónde escribirlo/, 'la casilla ya no está a la vista'); }
    for (const text of ['No me llega el código, mi usuario es maria2024', 'No me llegó el código. Mi correo es ana2024@gmail.com', 'es el pedido 700123', 'ya compré 100000 monedas', 'solo me llegaron 15000 de 20000']) assert.equal((await say(text)).http, 201, text);
    for (const text of [second, `Ponlo: ${second}`, second.toLowerCase()]) assert.deepEqual([(await us(text)).code], ['QR_IN_CHAT']);
    // Copiado aquí y pegado en el chat de otro pedido: tampoco.
    const other = await paid([coins(500)]);
    assert.equal((await post(`/admin/orders/${other.id}/messages`, { text: `Ponlo: ${second}` }, { admin: true })).code, 'QR_IN_CHAT');
    assert.equal((await move(other, 'cancelled')).http, 200);
    assert.deepEqual([(await say('operación 48291377')).http, (await us('Listo, son 1000 monedas')).http], [201, 201]);

    // Funcionó: se borra. Que ya entramos se anota aunque acabe de corregirlo.
    const open = await team(o, 'open', sent.tiktok.id);
    assert.deepEqual([open.http, open.tiktok.step, open.tiktok.inside, await secrets(o), (await otpOf(o)).http], [200, 'open', true, 0, 410]);
    assert.equal((await code(o, newOtp(), fixed.tiktok.id)).code, 'CODE_LATE');
    assert.equal((await say('A7K2QD')).http, 201, 'fuera de ese paso puede ser su usuario');
    assert.equal((await move(o, 'delivered', DONE)).http, 200);
    assert.deepEqual([(await code(o, newOtp(), 1)).http, (await ask(o, 1)).code, (await otpOf(o)).http], [409, 'CLOSED', 410]);
});

test('el código que no sirve, que se vence o que TikTok pide ya dentro de la cuenta', async () => {
    const o = await approved(), a1 = await ask(o, o.at.id), s1 = await code(o, newOtp(), a1.tiktok.id);
    const a2 = await ask(o, s1.tiktok.id);
    assert.deepEqual([a2.tiktok.step, a2.tiktok.bad, await secrets(o)], ['code', true, 0], 'no sirvió: se borra y se le dice');
    await until(() => pushesTo(o).some((p) => /Ese código no sirvió/.test(p.title)));
    // Lo mandó y nadie lo usó a tiempo: se borra, pero sigue tocándole al equipo.
    const s2 = await code(o, newOtp(), a2.tiktok.id);
    await age(o, 'tt_code_sent', 301);
    assert.deepEqual([(await seen(o)).step, (await seen(o)).left, (await otpOf(o)).http, (await listed(o)).tiktokStep], ['code_sent', 0, 410, 'code_sent']);
    await C.sweepExpiredAccess();
    assert.equal(await secrets(o), 0);
    const a3 = await ask(o, s2.tiktok.id);
    assert.deepEqual([a3.tiktok.step, a3.tiktok.bad], ['code', undefined], 'no fue culpa del código');
    // No lo escribió: empieza de nuevo con su «Estoy listo».
    await age(o, 'tt_code', 601);
    const late = await seen(o);
    assert.deepEqual([late.step, late.why, late.left, (await code(o, newOtp(), a3.tiktok.id)).code], ['again', 'code', undefined, 'CODE_LATE']);
    assert.equal((await team(o, 'qr', late.id, newQr())).code, 'NOT_READY');
    const again = await me(o, 'ready', late.id);
    assert.deepEqual([again.tiktok.step, (await team(o, 'qr', again.tiktok.id, newQr())).http, (await move(o, 'cancelled')).http], ['waiting', 200, 200]);

    // Con la cuenta abierta no se le hace empezar de nuevo, y no se suelta el pedido sin cerrar la sesión.
    const x = await approved({ inside: true }), b1 = await ask(x, x.at.id);
    assert.deepEqual([b1.tiktok.step, b1.tiktok.inside, (await listed(x)).tiktokInside], ['code', true, true]);
    assert.deepEqual([(await team(x, 'again', b1.tiktok.id)).code, (await move(x, 'cancelled')).code, (await me(x, 'ready')).code], ['TIKTOK_CLOSE', 'TIKTOK_CLOSE', 'OPEN']);
    await age(x, 'tt_code', 601);
    const back = await seen(x);
    assert.deepEqual([back.step, back.inside, back.why, (await listed(x)).tiktokStep, (await me(x, 'ready')).code], ['open', true, 'code', 'open', 'OPEN']);
    const b2 = await ask(x, back.id), t2 = await code(x, newOtp(), b2.tiktok.id);
    assert.equal((await move(x, 'cancelled')).code, 'TIKTOK_CLOSE');
    const closed = await team(x, 'again', t2.tiktok.id, undefined, { closed: true });
    assert.deepEqual([closed.tiktok.step, closed.tiktok.inside, await secrets(x), (await listed(x)).tiktokInside], ['again', undefined, 0, undefined]);
    assert.equal((await ask(x, closed.tiktok.id)).code, 'NO_QR_YET', 'primero, otro QR');
    // Se le pidió otro y al final sí se abrió con el de antes: ya dentro, TikTok puede pedir el código igual.
    const r = await me(x, 'ready', closed.tiktok.id), in2 = await team(x, 'open', r.tiktok.id), b3 = await ask(x, in2.tiktok.id);
    assert.deepEqual([in2.tiktok.step, b3.http, b3.tiktok.step, b3.tiktok.inside], ['open', 200, 'code', true]);
    assert.equal((await team(x, 'again', b3.tiktok.id, undefined, { closed: true })).http, 200);
    assert.equal((await move(x, 'cancelled')).http, 200);
});

test('el código: topes para que TikTok no deje de mandarlos, y un solo cliente a la vez', async () => {
    const o = await approved();
    let at = o.at;
    for (let i = 0; i < 5; i++) at = (await ask(o, at.id, i % 2 ? 'email' : 'phone')).tiktok;
    const more = await ask(o, at.id, 'email');
    assert.deepEqual([more.http, more.code], [409, 'CODE_LIMIT']);
    for (let i = 0; i < 6; i++) at = (await code(o, newOtp(), at.id)).tiktok;
    const tired = await code(o, newOtp(), at.id);
    assert.deepEqual([tired.http, tired.code, tired.tiktok.step], [429, 'TOO_MANY', 'code_sent']);
    // Mientras uno está con su código no se le manda un QR a otro: las ventanas de incógnito comparten la sesión.
    const b = await paid([coins(350, { gameName: 'beto' })]), rb = await me(b, 'ready');
    const busy = await team(b, 'qr', rb.tiktok.id, newQr());
    assert.deepEqual([busy.http, busy.code, busy.other], [409, 'QR_BUSY', o.num]);
    assert.match(busy.error, /está con su código de TikTok/);
    await team(o, 'again', at.id);
    const q = await team(b, 'qr', rb.tiktok.id, newQr());
    assert.equal(q.http, 200);
    await ask(b, (await me(b, 'ok', q.tiktok.id)).tiktok.id);
    const c = await paid(), rc = await me(c, 'ready');
    assert.equal((await team(c, 'qr', rc.tiktok.id, newQr())).code, 'QR_BUSY', 'también mientras lo busca');
    assert.equal((await move(b, 'cancelled')).http, 200);
    assert.equal((await team(c, 'qr', rc.tiktok.id, newQr())).http, 200, 'terminado: ya no estorba');
});

test('nunca se pide ni se recibe la contraseña', async () => {
    const o = await paid();
    // Escrita en el chat tampoco se guarda ni se le avisa a nadie; preguntar por ella, sí se puede.
    const say = (text) => post(`/orders/track/${o.token}/messages`, { text });
    for (const text of ['mi contraseña es Hola1234', 'usuario maria.live clave Hola1234', 'password: Hola1234']) {
        const r = await say(text);
        assert.deepEqual([r.http, r.code], [422, 'NO_CODES'], text);
        assert.ok(/contraseña/.test(r.error) && !/Hola1234/.test(JSON.stringify(r)), r.error);
    }
    for (const text of ['pin 482913', 'me llegó 482913']) assert.match((await say(text)).error, /parece un código/, text);
    for (const text of ['¿me piden contraseña?', '¿cuál es la clave para comprar 1000 monedas?', 'operación 12345679']) assert.equal((await say(text)).http, 201, text);
    await sleep(150);
    const kept = (await pool.query('SELECT body FROM order_messages WHERE order_id = $1', [o.id])).rows;
    assert.ok(!/Hola1234|482913/.test(JSON.stringify([kept, pushed.filter((p) => p.url?.includes(`chat=${o.id}`)), printed])));
    const r = await post(`/orders/track/${o.token}/access`, { login: 'maria.live', password: 'MiClaveDeTikTok1', items: ['tiktok-1000-monedas'] });
    assert.equal(r.http, 409);
    assert.ok(/apruebas en tu app/.test(r.error) && !/UID/.test(r.error), r.error);
    assert.deepEqual([(await call(`/orders/track/${o.token}/messages`)).canSendAccess, await secrets(o)], [false, 0]);
    assert.equal((await call(`/admin/orders/${o.id}/messages/1/access`, { admin: true })).http, 410);
});

test('límite por pedido: muchos toques seguidos se frenan sin afectar a otro', async () => {
    const o = await paid(), b = await paid(), ip = newIp();
    const hit = (x) => post(`/orders/track/${x.token}/tiktok`, { action: 'ready' }, { ip });
    for (let i = 0; i < 30; i++) assert.equal((await hit(o)).http, 200);
    assert.deepEqual([(await hit(o)).http, (await hit(b)).http], [429, 200]);
});

test('ni el enlace del QR ni el código quedan en ningún sitio: respuestas, avisos, correos, base, auditoría, consola ni respaldo', async () => {
    // Uno vigente mientras se mira todo (y se hace el respaldo).
    const o = await paid(), ready = await me(o, 'ready'), url = newQr(true), token = used.at(-1);
    const qr = await team(o, 'qr', ready.tiktok.id, url);
    assert.equal((await qrOf(o)).url, url);
    const mid = qr.tiktok.id;
    const p = await paid(), rp = await me(p, 'ready'); // y otro con su código recién escrito
    await age(o, 'tt_qr', 101);
    const qp = await team(p, 'qr', rp.tiktok.id, newQr()), otp = newOtp(), sentOtp = await code(p, otp, (await ask(p, (await me(p, 'ok', qp.tiktok.id)).tiktok.id)).tiktok.id);
    assert.equal((await otpOf(p)).otp, otp);
    await call(`/orders/track/${p.token}/messages?fmt=1`);
    for (const path of ['/admin/orders', `/admin/orders/${p.id}/messages`, `/admin/orders/${p.id}/messages/${sentOtp.tiktok.id}/access`]) await call(path, { admin: true });
    for (const path of [`/orders/track/${o.token}`, `/orders/track/${o.token}/messages?fmt=1`, `/orders/track/${o.token}/messages/${mid}/image`]) await call(path);
    for (const path of ['/admin/orders', `/admin/orders/${o.id}/messages`, `/admin/orders/${o.id}/messages/${mid}/access`, '/admin/audit', '/site-config', '/reviews']) await call(path, { admin: true });
    await sleep(300);

    const { startBackup } = await import('../src/lib/backup.js'), F = await import('../src/lib/backupFile.js'), files = new Map();
    const store = { putObject: async (k, v) => { files.set(k, Buffer.from(v)); }, getObject: async (k) => (files.has(k) ? { body: files.get(k) } : null), deleteObject: async (k) => { files.delete(k); }, listObjects: async () => [] };
    const run = await startBackup({ store });
    assert.equal(await run.done, true);
    const kept = [];
    for await (const row of F.rowsOf([...files.values()][0], F.keyFromEnv().key, 'order_messages')) kept.push(row);
    assert.ok(kept.length > 0);
    const line = JSON.stringify(kept);
    const sealed = (await one('SELECT secret_enc FROM order_messages WHERE id = $1', [mid])).secret_enc;
    assert.ok(sealed && !line.includes(sealed), 'ni siquiera cifrado');
    const sealedOtp = (await one('SELECT secret_enc FROM order_messages WHERE id = $1', [sentOtp.tiktok.id])).secret_enc;
    assert.ok(sealedOtp && !line.includes(sealedOtp) && !Buffer.from(sealedOtp, 'base64').toString('latin1').includes(otp));

    const tables = (await pool.query(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`)).rows.map((r) => r.t);
    const places = {
        respuestas: JSON.stringify(answered.filter((a) => !/\/tiktok\/(qr|code)$/.test(a.path))), avisos: JSON.stringify(pushed), consola: printed.join('\n'), respaldo: line,
        correos: readdirSync(MAIL).map((f) => readFileSync(join(MAIL, f), 'utf8')).join('\n'),
        base: JSON.stringify(await Promise.all(tables.map(async (t) => (await pool.query(`SELECT to_jsonb(x) AS r FROM "${t}" x`)).rows))),
    };
    assert.ok(used.length > 20 && typed.length > 15 && pushed.length > 20 && places.correos.length > 1000 && places.base.includes('tiktok.qr'));
    for (const [where, text] of Object.entries(places)) for (const t of [...used, ...typed, 'tiktok.com/t/', 'scan_index', token])
        assert.ok(!text.includes(t), `${where}: ${t}`);
    // La auditoría dice qué se hizo y en qué pedido, nada más.
    const audit = await until(() => one(`SELECT detail FROM admin_audit WHERE action = 'tiktok.qr' AND detail->>'orderId' = $1`, [String(o.num)]));
    assert.deepEqual(audit.detail, { orderId: o.num });
    const about = (await pool.query(`SELECT action, detail FROM admin_audit WHERE action LIKE 'tiktok.code%' AND detail->>'orderId' = $1 ORDER BY id`, [String(p.num)])).rows;
    assert.deepEqual(about, [{ action: 'tiktok.code', detail: { orderId: p.num } }, { action: 'tiktok.code_view', detail: { orderId: p.num } }]);
    // Terminado: no queda ni cifrado.
    await move(o, 'delivered', DONE);
    assert.equal((await one('SELECT COUNT(*)::int AS n FROM order_messages WHERE order_id = $1 AND secret_enc IS NOT NULL', [o.id])).n, 0);
});
