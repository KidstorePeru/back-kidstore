// Regalos de la tienda de Fortnite de punta a punta: el servidor completo, un Postgres temporal propio y el panel de regalos
// de mentira (tests/regalosApi.mjs). No llama a la API real ni envía nada.   Uso: npm run test:regalos
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { OFFERS, startGiftApi } from './regalosApi.mjs';
import { signGift } from '../src/lib/giftHook.js';
import { b64, jpg } from './imagen.mjs';

const PORT = 5447, WEB = 3947, URL = `http://localhost:${WEB}`, SECRET = 'whsec_de_prueba_1', H = 3600_000;
const dir = mkdtempSync(join(tmpdir(), 'ks-reg-pg-')), MAIL = mkdtempSync(join(tmpdir(), 'ks-reg-mail-'));
for (const k of Object.keys(process.env)) if (/^(RESEND|VAPID|RAILWAY|R2_|EYAD|KIDSTORE_)/.test(k)) delete process.env[k];
const api = await startGiftApi({ secret: SECRET, hookUrl: `${URL}/webhooks/regalos` });
Object.assign(process.env, {
    DATABASE_URL: `postgresql://postgres:local@localhost:${PORT}/reg`, PGSSLMODE: 'disable', PORT: String(WEB), MAIL_PREVIEW_DIR: MAIL, ADMIN_EMAIL: 'equipo.prueba@example.com',
    STORAGE_DRIVER: 'local', UPLOADS_DIR: join(dir, 'uploads'), INTERNAL_API_KEY: 'x', ADMIN_SESSION_TOKEN: 'prueba', EYAD_SIMULADO: '1',
    KIDSTORE_API_URL: api.url, KIDSTORE_API_KEY: 'ks_live_prueba_local', KIDSTORE_WEBHOOK_SECRET: SECRET,
});
const pg = new EmbeddedPostgres({ databaseDir: join(dir, 'db'), user: 'postgres', password: 'local', port: PORT, persistent: true, initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {} });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await fn(); if (v) return v; } return fn(); };

let pool, G, A, Test;
before(async () => {
    await pg.initialise(); await pg.start(); await pg.createDatabase('reg');
    pool = (await import('../src/db.js')).default;
    await import('../src/app.js');
    G = await import('../src/lib/gifts.js');
    A = await import('../src/lib/autoDelivery.js');
    Test = await import('../src/lib/giftTest.js');
    await until(() => fetch(`${URL}/ready`).then((r) => r.ok, () => false), 20_000);
}, { timeout: 90_000 });
after(async () => {
    pool?.on('error', () => {});
    await api.close(); await pg.stop();
    for (const d of [dir, MAIL]) await rm(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }).catch(() => {});
    setTimeout(() => process.exit(), 300);
}, { timeout: 30_000 });
beforeEach(async () => {
    process.env.KIDSTORE_API_KEY = 'ks_live_prueba_local';
    await sleep(80);
    api.reset(); api.hookUrl = `${URL}/webhooks/regalos`;
    await pool.query('TRUNCATE orders, supplier_orders, supplier_config, gift_events RESTART IDENTITY CASCADE');
    await pool.query("INSERT INTO supplier_config (key, value) VALUES ('gifts', '{\"on\": true}')");
    for (const f of readdirSync(MAIL)) rmSync(join(MAIL, f), { force: true });
    G.clearGiftCache();
});

let ipN = 0, n = 5000;
async function call(path, { method = 'GET', body, admin = false, ip } = {}) {
    const res = await fetch(`${URL}${path}`, { method, body: body && JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip ?? `10.30.${Math.floor(++ipN / 250)}.${ipN % 250}`, ...(admin ? { 'x-admin-key': 'prueba' } : {}) } });
    return { ...(await res.json()), http: res.status };
}
const post = (path, body, o = {}) => call(path, { method: 'POST', body, ...o });
const check = (player, offers = [OFFERS.pico], o = {}, opts) => post('/gift-check', { player, platform: 'epic', offers, ...o }, opts);
const gift = (key, player = 'Ana', extra = {}) => { const o = api.offers.find((x) => x.offer_id === OFFERS[key]); return { product_id: o.offer_id, name: o.name, price: +(o.price_vbucks * 0.013).toFixed(2), quantity: 1, details: { gameName: player, platform: 'Epic Games' }, ...extra }; };
const BOOK = { product_id: 'pack-de-prueba-a-mano', name: 'Otra cosa', price: 10, quantity: 1, details: null };
async function order(items = [gift('pico')], o = {}) {
    const sum = items.reduce((a, i) => a + i.price * i.quantity, 0), num = String(++n);
    const r = await pool.query(`INSERT INTO orders (order_id, user_email, total, currency, status, form_data, lang, proof_key, access_token, payment_method) VALUES ($1, 'cliente@example.com', $2, $3, $4, $5, $6, 'comprobante', $7, $8) RETURNING id`,
        [num, o.total ?? sum, o.currency || 'PEN', o.status || 'payment_review', JSON.stringify({ name: 'Ana', epicUser: items[0].details?.gameName, ...(o.form || {}) }), o.lang || 'ES', `token_de_prueba_${num}`, o.method || 'Yape']);
    const id = Number(r.rows[0].id);
    for (const i of items) await pool.query('INSERT INTO order_items (order_id, product_id, name, price, quantity, details) VALUES ($1,$2,$3,$4,$5,$6)', [id, i.product_id, i.name, i.price, i.quantity, i.details]);
    return id;
}
const move = (id, status, extra = {}) => call('/admin/orders/status', { method: 'PATCH', admin: true, body: { id, status, ...extra } });
const refund = (id, extra = {}) => move(id, 'refunded', { amount: 1, images: [{ data: b64(jpg({ seed: id })) }], ...extra });
const rows = async (id) => (await pool.query('SELECT * FROM supplier_orders WHERE order_id = $1 ORDER BY id', [id])).rows;
const state = async (id) => (await pool.query('SELECT status FROM orders WHERE id = $1', [id])).rows[0].status;
const chat = async (id) => (await pool.query("SELECT body, meta FROM order_messages WHERE order_id = $1 AND kind = 'text' ORDER BY id", [id])).rows;
const mails = (to) => readdirSync(MAIL).filter((f) => f.includes(to)).sort().map((f) => readFileSync(join(MAIL, f), 'utf8')).filter((h) => h.includes('</html>'));
const alerts = () => mails('equipo.prueba').map((h) => h.match(/Asunto: (.*) -->/)[1] + ' | ' + h.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '));
/** Da vueltas al motor sin esperar los plazos. */
async function run(steps = 3) {
    for (let i = 0; i < steps; i++) { await pool.query('UPDATE supplier_orders SET wake_at = NOW() WHERE wake_at IS NOT NULL'); await G.giftTick(); await sleep(15); }
}
const last = async (id) => (await rows(id)).at(-1);
const settled = (id, status) => until(async () => { const r = await last(id); return r?.status === status && r; });
const made = () => api.calls.filter((c) => c.method === 'POST' && c.path === '/orders');

/* ── Antes de cobrar ── */
test('comprobar antes de cobrar: cada estado llega con el texto de la API tal cual', async () => {
    api.players = { Lista: { status: 'ready' }, Nueva: { status: 'not_added' }, Espera: { status: 'waiting_friendship', readyAt: Date.now() + 30 * H }, Tope: { status: 'unavailable' }, Rara: { status: 'unknown' }, Nadie: null, Dos: { ambiguous: true, status: 'ready' } };
    const r = await check('Lista');
    assert.deepEqual([r.enabled, r.status, r.message, r.items[0].ok], [true, 'ready', '¡Todo listo! Ya podemos enviarte tu regalo.', true]);
    const nueva = await check('Nueva');
    assert.deepEqual([nueva.status, nueva.accounts, nueva.items[0].ok], ['not_added', ['Tienda0001', 'Tienda0002'], true]);
    assert.match(nueva.message, /Agrega como amigo/);
    assert.ok(Date.parse((await check('Espera')).readyAt) > Date.now() + 29 * H);
    assert.equal((await check('Tope')).status, 'unavailable');
    assert.equal((await check('Nadie')).status, 'not_found');
    assert.equal((await check('Dos')).status, 'ambiguous');
    assert.equal((await check(' ')).status, 'format');
    // Con lo que no se sabe no se frena la venta.
    assert.deepEqual([(await check('Rara')).status, (await check('Rara')).items[0].ok], ['unknown', true]);
    assert.ok(api.calls.every((c) => c.key === 'ks_live_prueba_local'));
});

test('no llega a tiempo o ya no está: se dice antes de cobrar', async () => {
    api.players = { Nueva: { status: 'not_added' } };
    api.offers.find((o) => o.offer_id === OFFERS.hoy).leaves = Date.now() + 20 * H;
    const r = await check('Nueva', [OFFERS.hoy, OFFERS.pico, `v2:/${'b'.repeat(64)}`]);
    assert.deepEqual(r.items.map((i) => [i.ok, i.reason]), [[false, 'leaves'], [true, undefined], [false, 'gone']]);
    api.offers.find((o) => o.offer_id === OFFERS.hoy).leaves = Date.now() + 4 * 60_000;
    G.clearGiftCache();
    assert.deepEqual((await check('Ana', [OFFERS.hoy])).items.map((i) => [i.ok, i.reason]), [[false, 'soon']]);
});

test('interruptor apagado, sin clave, clave rara o API caída: la compra sigue como siempre', async () => {
    api.on = () => 'cut';
    assert.equal((await check('Ana')).status, 'unavailable_api');
    api.on = () => ({ status: 401, json: { error: { code: 'key_revoked', message: 'Clave anulada.' } } });
    assert.deepEqual((await check('Beto')).enabled, false);
    api.on = null;
    await pool.query("UPDATE supplier_config SET value = '{\"on\": false}' WHERE key = 'gifts'");
    assert.equal((await check('Ana')).enabled, false);
    await pool.query("UPDATE supplier_config SET value = '{\"on\": true}' WHERE key = 'gifts'");
    for (const k of ['', 'pegué otra cosa']) { process.env.KIDSTORE_API_KEY = k; assert.equal((await check('Ana')).enabled, false); }
    // En Railway, una clave de prueba no les cambia nada a los clientes.
    process.env.KIDSTORE_API_KEY = 'ks_test_1'; process.env.RAILWAY_ENVIRONMENT = 'production';
    assert.equal((await check('Ana')).enabled, false);
    delete process.env.RAILWAY_ENVIRONMENT;
});

test('un visitante no gasta el cupo de todos, y lo ya preguntado sale de memoria', async () => {
    for (let i = 0; i < 9; i++) await check(`Curioso${i}`, [], { });
    G.clearGiftCache(); api.calls.length = 0;
    const from = (p) => post('/gift-check', { player: p, platform: 'epic', offers: [] }, { ip: '10.99.0.1' });
    const seen = [];
    for (let i = 0; i < 9; i++) seen.push((await from(`Pesado${i}`)).status);
    assert.equal(api.calls.filter((c) => c.path === '/customers/check').length, 6);
    assert.equal(seen.at(-1), 'unavailable_api');
    assert.equal((await from('Pesado0')).status, 'ready');
    assert.equal((await check('Otra')).status, 'ready');
    await Promise.all([check('Junta'), check('Junta'), check('Junta')]);
    assert.equal(api.calls.filter((c) => c.body.player_name === 'Junta').length, 1);
});

test('«ya los agregué» vuelve a preguntar a Fortnite, con una pausa entre una vez y otra', async () => {
    api.players = { Nueva: { status: 'not_added' } };
    await check('Nueva');
    api.players.Nueva = { status: 'pending_acceptance' };
    assert.equal((await check('Nueva', [OFFERS.pico], { refresh: true })).status, 'pending_acceptance');
    assert.equal(api.calls.at(-1).body.refresh, true);
    const again = await check('Nueva', [OFFERS.pico], { refresh: true });
    assert.ok(again.wait > 0 && again.status === 'pending_acceptance');
});

test('un visitante no gasta las preguntas a Fortnite de los demás, y quien no pudo preguntar se entera', async () => {
    api.players = { Nueva: { status: 'not_added' } };
    await check('Nueva');
    const seen = [];
    for (let i = 0; i < 5; i++) seen.push(await check(`Inventado${i}`, [], { refresh: true }, { ip: '10.98.0.1' }));
    assert.deepEqual(seen.map((s) => !!s.wait), [false, false, false, true, true]);
    api.players.Nueva = { status: 'pending_acceptance' };
    const r = await check('Nueva', [OFFERS.pico], { refresh: true });
    assert.deepEqual([r.status, r.wait, api.calls.at(-1).body.refresh], ['pending_acceptance', undefined, true]);
    // Los cuatro sitios del público están ocupados: el quinto es del equipo, y sin memoria la respuesta igual dice que espere.
    api.players.Beto = { status: 'not_added' };
    assert.ok((await check('Beto', [OFFERS.pico], { refresh: true })).wait > 0);
    assert.equal((await G.checkGift({ player: 'Beto', offers: [OFFERS.pico], refresh: true, team: true })).wait, undefined);
});

/* ── Pago confirmado ── */
test('pago confirmado: un pedido con el número en external_id, sale y el pedido queda Entregado', async () => {
    const id = await order();
    assert.equal(made().length, 0);
    assert.equal((await move(id, 'processing')).http, 200);
    const r = await settled(id, 'processing');
    const [sent] = made();
    const num = (await pool.query('SELECT order_id FROM orders WHERE id = $1', [id])).rows[0].order_id;
    assert.equal(sent.body.external_id, `${num}-${id}-${r.item_id}`);
    assert.deepEqual([sent.body.player_name, sent.body.platform, sent.body.items], ['Ana', 'epic', [{ offer_id: OFFERS.pico, expected_price_vbucks: 800, paid_cents: 1040 }]]);
    await api.work(); // sale y manda el aviso firmado
    await until(async () => (await state(id)) === 'delivered');
    const done = await last(id);
    assert.deepEqual([done.status, done.info.from, done.supplier, await state(id)], ['completed', 'Tienda0001', 'gift', 'delivered']);
    assert.equal(made().length, 1);
    const texts = (await chat(id)).map((m) => m.body).join('\n');
    assert.match(texts, /Sale solo apenas Fortnite lo permita/);
    assert.ok(!/KIDSTORE0001/.test(texts), 'no habla de los bots de siempre');
});

test('confirmar dos veces, o reabrir algo ya entregado, no regala dos veces', async () => {
    const id = await order();
    await Promise.all([move(id, 'processing'), move(id, 'processing')]);
    await settled(id, 'processing');
    await G.queueGifts(id); await G.queueGifts(id, { retry: true });
    await api.work(); await until(async () => (await state(id)) === 'delivered');
    await move(id, 'processing');
    await run(2);
    assert.equal((await rows(id)).length, 1);
    assert.equal(api.orders.length, 1);
});

test('se corta la conexión antes o después de crear el pedido: misma petición, mismo número, un solo regalo', async () => {
    for (const how of ['cut', 'cut-after']) {
        let first = true;
        api.on = ({ method, path }) => { if (method === 'POST' && path === '/orders' && first) { first = false; return how; } };
        const id = await order([gift('pico', `Ana ${how}`)]);
        await move(id, 'processing');
        await until(async () => made().some((c) => c.body.player_name === `Ana ${how}`));
        assert.equal((await settled(id, 'sending')).status, 'sending');
        await run(2);
        assert.equal((await settled(id, 'processing')).supplier_order_id, api.orders.at(-1).id);
        const mine = api.orders.filter((o) => o.player.name === `Ana ${how}`);
        assert.equal(mine.length, 1, how);
        const tries = made().filter((c) => c.body.player_name === `Ana ${how}`);
        assert.equal(new Set(tries.map((c) => JSON.stringify(c.body))).size, 1);
    }
});

test('el pedido entró sin respuesta y luego la API dice que no: se busca antes de creerle', async () => {
    let step = 0;
    api.on = ({ method, path }) => { if (method === 'POST' && path === '/orders' && step++ === 0) return 'cut-after'; };
    const id = await order();
    await move(id, 'processing');
    await settled(id, 'sending');
    // La búsqueda falla una vez; al repetir, el objeto ya cambió de precio: igual ya había un pedido hecho.
    let gets = 0;
    api.on = ({ method, path }) => (method === 'GET' && path === '/orders' && gets++ === 0 ? { status: 200, json: { orders: [] } } : method === 'POST' && path === '/orders' ? api.fail(409, 'price_changed', 'Cambió.') : undefined);
    await run(3);
    assert.equal((await last(id)).supplier_order_id, api.orders[0].id);
    assert.equal(api.orders.length, 1);
});

test('la API caída no se da por «no enviado»: se avisa al equipo y se sigue intentando', async () => {
    api.on = ({ method, path }) => (path === '/orders' && method === 'POST' ? { status: 502, json: { error: { code: 'epic_unavailable', message: 'Epic no responde.' } } } : undefined);
    const id = await order();
    await move(id, 'processing');
    await settled(id, 'sending');
    assert.ok(await until(async () => (await last(id)).info.lostAt), 'el panel lo muestra como atrasado, no como «saliendo»');
    await pool.query("UPDATE supplier_orders SET sent_at = NOW() - INTERVAL '15 minutes'");
    await run(3);
    assert.equal((await last(id)).status, 'sending');
    await until(() => alerts().length);
    assert.equal(alerts().length, 1);
    assert.match(alerts()[0], /No lo envíes a mano todavía/);
    api.on = null;
    await run(2);
    assert.deepEqual([(await last(id)).status, (await last(id)).info.lostAt], ['processing', null]);
});

test('cada «no» de la API queda para el equipo con un motivo claro', async () => {
    const cases = [
        ['player_not_found', 404, /no encuentra a «Ana»/], ['player_ambiguous', 409, /Epic, PlayStation o Xbox/], ['item_not_in_shop', 409, /ya no está en la tienda/],
        ['no_accounts', 409, /no tiene cuentas/], ['shop_suspended', 403, /no acepta la clave/], ['invalid_request', 400, /no aceptó el regalo/], ['cannot_deliver_in_time', 409, /Sale de la tienda antes/],
    ];
    api.players = {};
    for (const [code, http, reason] of cases) {
        await pool.query('TRUNCATE orders, supplier_orders RESTART IDENTITY CASCADE');
        G.clearGiftCache();
        api.on = ({ method, path }) => (method === 'POST' && path === '/orders' ? api.fail(http, code, 'Texto de la API.')
            : path === '/customers/check' ? { status: 200, json: { status: 'not_added', items: [{ offer_id: OFFERS.pico, deliverable: false, reason: 'leaves_before_delivery' }] } } : undefined);
        const id = await order();
        await move(id, 'processing');
        await until(async () => ['held'].includes((await last(id))?.status) || !(await run(1)));
        assert.equal((await last(id)).status, 'held', code);
        assert.match((await last(id)).reason, reason, code);
        assert.equal(await state(id), 'processing');
    }
});

test('demasiadas peticiones: espera lo que pide la API y sale después', async () => {
    let once = true;
    api.on = ({ method, path }) => { if (method === 'POST' && path === '/orders' && once) { once = false; return api.fail(429, 'rate_limited', 'Espera.', {}, { 'Retry-After': '30' }); } };
    const id = await order();
    await move(id, 'processing');
    const r = await until(async () => { const x = await last(id); return x?.status === 'queued' && x.reason && x; });
    assert.ok(new Date(r.wake_at) - Date.now() > 20_000);
    G.clearGiftCache();
    await run(2);
    assert.equal((await last(id)).status, 'processing');
});

test('el precio de hoy manda: si pagó de menos no se regala solo, salvo que el equipo lo acepte', async () => {
    const id = await order([gift('traje', 'Ana', { price: 6.5 })]);
    await move(id, 'processing');
    const r = await settled(id, 'held');
    assert.match(r.reason, /Cuesta 1500 pavos \(S\/ 19\.50\) y el pedido lleva S\/ 6\.50/);
    assert.equal(made().length, 0);
    assert.equal((await post(`/admin/auto/orders/${id}/retry`, { row: Number(r.id), force: true }, { admin: true })).queued, 1);
    await settled(id, 'processing');
    assert.match((await last(id)).reference, /-2$/);
    // En dólares se mira el total: un total de 0.50 no cubre nada.
    const usd = await order([gift('traje')], { currency: 'USD', total: 0.5, method: 'PayPal' });
    await move(usd, 'processing');
    assert.match((await settled(usd, 'held')).reason, /no cubre este regalo/);
    const fine = await order([gift('traje', 'Bea')], { currency: 'USD', total: 6.4, method: 'PayPal' });
    await move(fine, 'processing');
    await settled(fine, 'processing');
});

test('lo confirmado después de que cambió la tienda no se pide', async () => {
    api.offers = api.offers.filter((o) => o.offer_id !== OFFERS.pico);
    const id = await order([{ product_id: OFFERS.pico, name: 'Pico', price: 10.4, quantity: 1, details: { gameName: 'Ana' } }]);
    await move(id, 'processing');
    assert.match((await settled(id, 'held')).reason, /ya no está en la tienda/);
    api.offers.push({ offer_id: OFFERS.pico, name: 'Pico de ejemplo', type: 'Pico', price_vbucks: 800, days: 3 });
});

test('dos objetos: cada uno con su número; el que falla no arrastra al otro', async () => {
    const id = await order([gift('pico'), gift('gesto')]);
    await move(id, 'processing');
    await until(() => api.orders.length === 2);
    await until(async () => (await rows(id)).every((r) => r.status === 'processing'));
    await api.finish(api.orders.find((o) => o.items[0].offer_id === OFFERS.pico), null, 'sent');
    await api.finish(api.orders.find((o) => o.items[0].offer_id === OFFERS.gesto), null, 'failed');
    await until(async () => (await last(id)).status === 'failed');
    assert.deepEqual((await rows(id)).map((r) => r.status), ['completed', 'failed']);
    assert.equal(await state(id), 'processing');
    await until(() => alerts().some((a) => /Un regalo no salió/.test(a)));
    // Reintentar usa el MISMO pedido del panel (nunca dos vivos a la vez).
    const r = await post(`/admin/auto/orders/${id}/retry`, { row: Number((await last(id)).id) }, { admin: true });
    assert.equal(r.queued, 1);
    await settled(id, 'processing');
    assert.equal(api.orders.length, 2);
    assert.ok(api.calls.some((c) => c.path.endsWith('/retry')));
    await api.work();
    await until(async () => (await state(id)) === 'delivered');
});

test('mismo objeto dos veces, para el mismo jugador, o un usuario imposible: queda para el equipo', async () => {
    const id = await order([gift('pico', 'Ana', { quantity: 2 }), gift('gesto', '   ')], { form: { epicUser: '' } });
    await move(id, 'processing');
    await until(async () => (await rows(id)).length === 2);
    const rs = await rows(id);
    assert.match(rs[0].reason, /2 unidades/); assert.match(rs[1].reason, /no es válido/);
    assert.equal(made().length, 0);
});

/* ── Esperas ── */
test('sin amistad: se le escribe qué cuenta agregar y antes de cuándo, un mensaje por paso y nunca hacia atrás', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order();
    await move(id, 'processing');
    await settled(id, 'processing');
    const auto = async () => (await chat(id)).filter((m) => /^gift_/.test(m.meta?.auto));
    await until(async () => (await auto()).length === 1);
    const [m] = await auto();
    assert.equal(m.meta.auto, 'gift_add');
    assert.match(m.body, /\*Tienda0001\* o \*Tienda0002\*/); assert.match(m.body, /Agrégala antes \*?de/);
    await run(3);
    assert.equal((await auto()).length, 1);
    api.players.Ana = { status: 'waiting_friendship', readyAt: Date.now() + 40 * H };
    await run(2);
    assert.match((await auto()).at(-1).body, /Ya somos amigos/);
    api.players.Ana = { status: 'not_added' };
    await run(2);
    assert.equal((await auto()).length, 2);
    api.players.Ana = { status: 'ready' };
    await run(1); await api.work();
    await until(async () => (await state(id)) === 'delivered');
});

test('no nos agregó y ya no da tiempo: el equipo se entera una vez, sin esperar a que salga de la tienda', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order(), mine = () => alerts().filter((a) => a.includes(`#${n} `));
    await move(id, 'processing'); await settled(id, 'processing');
    await run(1);
    assert.equal(mine().length, 0);
    api.orders[0].items[0].leaves_at = new Date(Date.now() + 40 * H).toISOString();
    await run(3);
    await until(() => mine().length);
    assert.equal(mine().length, 1); assert.match(mine()[0], /Regalo por revisar.*ofrécele otro o devuélvele su dinero/);
    assert.equal((await last(id)).status, 'processing', 'sigue en la cola: lo decide el equipo');
});

test('nos agrega tarde: no se le promete una fecha en la que el objeto ya no estará, y el equipo lo ve', async () => {
    for (const late of [false, true]) {
        api.players = { Ana: { status: 'not_added' } };
        const id = await order(), num = n, mine = () => alerts().filter((a) => a.includes(`#${num} `)), token = `token_de_prueba_${num}`;
        await move(id, 'processing'); await settled(id, 'processing');
        await until(async () => (await chat(id)).some((m) => m.meta?.auto === 'gift_add'));
        // late: ya se había pasado la hora y el equipo lo sabía · si no, la agrega con minutos de margen y no alcanza.
        api.orders.at(-1).items[0].leaves_at = new Date(Date.now() + (late ? 40 : 48.1) * H).toISOString();
        await run(2);
        if (late) await until(() => mine().length);
        assert.equal(mine().length, late ? 1 : 0);
        api.orders.at(-1).items[0].leaves_at = new Date(Date.now() + (late ? 40 : 47.9) * H).toISOString();
        const before = (await chat(id)).length;
        for (const p of [{ status: 'pending_acceptance' }, { status: 'waiting_friendship', readyAt: Date.now() + 48 * H }]) {
            api.players.Ana = p; await run(2);
            const g = (await call(`/orders/track/${token}/messages`)).gift[0];
            assert.deepEqual([g.status, g.items[0].late, g.addBefore], [p.status, true, null]);
        }
        await until(() => mine().length);
        assert.equal(mine().length, 1); assert.equal((await chat(id)).length, before, 'no se le promete nada');
    }
});

test('dos objetos que salen en días distintos: el que ya no llega no esconde las cuentas del que sí', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order([gift('pico'), gift('gesto')]), token = `token_de_prueba_${n}`;
    const page = async () => (await call(`/orders/track/${token}/messages`)).gift[0];
    await move(id, 'processing');
    await until(async () => (await rows(id)).filter((r) => r.status === 'processing').length === 2);
    const far = Date.now() + 5 * 24 * H, [one, two] = (await rows(id)).map((r) => api.orders.find((o) => o.external_id === r.reference).items[0]);
    one.leaves_at = new Date(Date.now() + 47 * H).toISOString(); two.leaves_at = new Date(far).toISOString();
    await run(2);
    let g = await page();
    assert.deepEqual([g.status, g.accounts.length, g.items.map((i) => !!i.late)], ['not_added', 2, [true, false]]);
    assert.equal(Date.parse(g.addBefore), far - 48 * H);
    api.players.Ana = { status: 'waiting_friendship', readyAt: Date.now() + 48 * H };
    await run(2);
    g = await page();
    assert.deepEqual(g.items.map((i) => !!i.late), [true, false]);
    const m = await until(async () => (await chat(id)).find((x) => x.meta?.auto === 'gift_wait'));
    const [{ name: lost }, { name: fine }] = (await pool.query('SELECT name FROM order_items WHERE order_id = $1 ORDER BY id', [id])).rows;
    assert.ok(m.body.includes(fine) && !m.body.includes(lost), m.body);
});

test('«Ya la agregué» sin poder preguntar lo dice, y funciona también con el interruptor apagado', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order(), token = `token_de_prueba_${n}`, press = async (ip) => (await post(`/orders/track/${token}/gift`, { refresh: true }, { ip })).gift[0];
    await move(id, 'processing'); await settled(id, 'processing');
    api.on = ({ path }) => (path.startsWith('/customers') ? 'cut' : undefined);
    let g = await press();
    assert.deepEqual([g.status, g.accounts.length, g.unsure], ['not_added', 2, true]);
    api.on = null; G.clearGiftCache();
    await pool.query("UPDATE supplier_config SET value = '{\"on\": false}' WHERE key = 'gifts'");
    api.players.Ana = { status: 'waiting_friendship', readyAt: Date.now() + 48 * H };
    g = await press();
    assert.deepEqual([g.status, g.unsure], ['waiting_friendship', undefined]);
    await until(async () => (await last(id)).info.friend === 'waiting_friendship');
    assert.deepEqual((await check('Ana')).enabled, false, 'para comprar, sigue apagado');
});

test('la página del cliente: antes de confirmar el pago ya ve qué cuenta agregar, y después en qué va', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order(), token = (await pool.query('SELECT access_token FROM orders WHERE id = $1', [id])).rows[0].access_token;
    const page = (body = {}) => post(`/orders/track/${token}/gift`, body);
    assert.equal((await call(`/orders/track/${token}/messages`)).giftAsk, true);
    const a = (await page()).gift[0];
    assert.deepEqual([a.status, a.accounts, a.items], ['not_added', ['Tienda0001', 'Tienda0002'], [{ name: 'Pico de ejemplo', state: 'waiting' }]]);
    await move(id, 'processing'); await settled(id, 'processing');
    const g = (await call(`/orders/track/${token}/messages`)).gift[0];
    assert.equal(g.status, 'not_added'); assert.ok(g.addBefore);
    api.players.Ana = { status: 'pending_acceptance' };
    assert.equal((await page({ refresh: true })).gift[0].status, 'pending_acceptance');
    await api.finish(api.orders[0], null, 'sent');
    await until(async () => (await state(id)) === 'delivered');
    assert.equal((await page()).gift, null);
    assert.equal((await post('/orders/track/no_existe_ese_token/gift', {})).http, 404);
});

test('sin respuesta clara no se borra lo que ya se sabía, y pulsar mucho no gasta las peticiones de todos', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order(), token = (await pool.query('SELECT access_token FROM orders WHERE id = $1', [id])).rows[0].access_token;
    const page = (body = {}, ip) => post(`/orders/track/${token}/gift`, body, { ip });
    api.on = () => 'cut';
    assert.deepEqual((await page({ refresh: true })).gift, []);
    api.on = null; G.clearGiftCache();
    await move(id, 'processing'); await settled(id, 'processing');
    api.players.Ana = { status: 'unknown' };
    const g = (await page({ refresh: true })).gift[0];
    assert.deepEqual([g.status, g.accounts], ['not_added', ['Tienda0001', 'Tienda0002']]);
    await run(1);
    assert.deepEqual((await last(id)).info.friend, 'not_added');
    // Con el cupo de esa conexión gastado no se le preguntó nada a Fortnite: el motor no se despierta.
    G.clearGiftCache();
    for (let i = 0; i < 8; i++) await post('/gift-check', { player: `Otro${i}`, offers: [] }, { ip: '10.97.0.1' });
    await sleep(100); api.calls.length = 0;
    for (let i = 0; i < 5; i++) { const p = (await page({ refresh: true }, '10.97.0.1')).gift[0]; assert.ok(p.unsure && !p.wait, 'se lo decimos'); }
    await sleep(150);
    assert.equal(api.calls.length, 0);
});

test('el nombre del producto lo manda el navegador: un enlace no viaja en nuestro mensaje', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order([gift('pico', 'Ana', { name: 'tu premio, míralo en https://malo.example/x' })]);
    await move(id, 'processing'); await settled(id, 'processing');
    const m = await until(async () => (await chat(id)).find((x) => x.meta?.auto === 'gift_add'));
    assert.match(m.body, /Regalo de la tienda de Fortnite/); assert.ok(!/malo\.example/.test(m.body));
});

test('un pedido reabierto no promete que el regalo sale solo', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order();
    await move(id, 'processing'); await settled(id, 'processing');
    await move(id, 'delivered', { accept: ['gift_waiting'] });
    const before = (await chat(id)).length;
    assert.equal((await move(id, 'processing')).http, 200);
    const texts = await until(async () => { const c = (await chat(id)).slice(before); return c.length && c.map((m) => m.body).join('\n'); });
    assert.ok(!/Salen? solos? apenas/.test(texts), texts);
    assert.equal(api.orders.length, 1);
});

test('un regalo que espera 48 h no retrasa el aviso de lo que ya llegó', async () => {
    api.players = { Ana: { status: 'ready' }, Beto: { status: 'waiting_friendship', readyAt: Date.now() + 40 * H } };
    const id = await order([gift('pico', 'Ana'), gift('gesto', 'Beto')]);
    await move(id, 'processing');
    await until(async () => { const rs = await rows(id); return rs.length === 2 && rs.every((r) => r.status === 'processing'); });
    await api.work();
    await until(async () => (await chat(id)).some((m) => /Ya te enviamos como regalo/.test(m.body)));
    assert.match((await chat(id)).at(-1).body, /Lo que falta sale solo/);
    assert.equal(await state(id), 'processing');
});

/* ── Cancelar, reembolsar, entregar a mano ── */
test('reembolsar cancela antes en el panel de regalos; si ya salió, avisa', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order();
    await move(id, 'processing'); await settled(id, 'processing');
    const look = await call(`/admin/gifts/orders/${id}?to=refunded`, { admin: true });
    assert.deepEqual([look.ok, look.waiting], [true, 1]);
    assert.equal(api.orders[0].status, 'queued', 'mirar no cancela nada');
    assert.equal((await refund(id)).http, 200);
    assert.equal(api.orders[0].status, 'cancelled');
    assert.equal((await last(id)).status, 'cancelled');
    await run();
    assert.ok(!alerts().some((a) => a.includes(`#${n} `)), 'lo cancelamos nosotros: no es un «Regalo por revisar»');
    // El que salió justo antes:
    api.players.Beto = { status: 'ready' };
    const two = await order([gift('pico', 'Beto'), BOOK]);
    await move(two, 'processing'); await settled(two, 'processing');
    await api.finish(api.orders[1], null, 'sent', { quiet: true });
    const r = await refund(two);
    assert.deepEqual([r.http, r.code, r.ask], [409, 'GIFT_ASK', 'gift_sent']);
    assert.match(r.error, /ya se envió/);
    assert.equal(await state(two), 'processing');
    assert.equal((await refund(two, { accept: ['gift_sent'] })).http, 200);
});

test('needs_check y cancel_requested: nunca se devuelve dinero ni se reenvía sin confirmarlo', async () => {
    const id = await order();
    await move(id, 'processing'); await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'failed', { needs_check: true, error: 'Epic no confirmó el envío.' });
    const r = await settled(id, 'held');
    assert.match(r.reason, /Puede que SÍ haya llegado/);
    assert.equal((await refund(id)).ask, 'gift_check');
    const again = await post(`/admin/auto/orders/${id}/retry`, { row: Number(r.id) }, { admin: true });
    assert.deepEqual([again.http, again.ask], [409, 'gift_check']);
    assert.equal(api.orders.length, 1);
    assert.equal((await post(`/admin/auto/orders/${id}/retry`, { row: Number(r.id), accept: ['gift_check'] }, { admin: true })).queued, 1);
    await settled(id, 'processing');
    assert.equal(api.orders.length, 2);
    // Saliendo en este momento: cancelar solo lo «pide».
    api.orders[1].items[0].status = 'sending';
    const s = await refund(id);
    assert.equal(s.ask, 'gift_sending');
    assert.equal(await state(id), 'processing');
    await api.finish(api.orders[1], null, 'sent');
    await until(async () => (await state(id)) === 'delivered');
});

test('sin respuesta del panel no se da por cancelado: se avisa antes de devolver el dinero', async () => {
    const id = await order();
    await move(id, 'processing'); await settled(id, 'processing');
    api.on = () => 'cut';
    assert.equal((await refund(id)).ask, 'gift_unknown');
    assert.equal((await refund(id, { accept: ['gift_unknown'] })).http, 200);
    api.on = null; // al volver, el motor lo cancela solo
    await run(2);
    assert.equal(api.orders[0].status, 'cancelled');
    assert.equal((await last(id)).status, 'cancelled');
});

test('solo falla la cancelación: el pedido no cambia sin avisar, y se insiste enseguida', async () => {
    api.players = { Ana: { status: 'not_added' } };
    for (const [i, to] of ['cancelled', 'rejected', 'refunded', 'delivered'].entries()) {
        const id = await order();
        await move(id, 'processing'); await settled(id, 'processing');
        await pool.query("UPDATE supplier_orders SET sent_at = NOW() - INTERVAL '2 hours'"); // con ese tiempo se miraría cada 10 minutos
        api.on = ({ path }) => (path.endsWith('/cancel') ? { status: 500, json: { error: { code: 'internal', message: 'x' } } } : undefined);
        const go = (accept = []) => (to === 'refunded' ? refund(id, { accept }) : move(id, to, { note: 'No llegó el pago', accept: ['gift_waiting', ...accept] }));
        const r = await go();
        assert.deepEqual([to, r.http, r.ask, await state(id)], [to, 409, 'gift_unknown', 'processing']);
        assert.equal((await go(['gift_unknown'])).http, 200);
        const { wake_at: wake } = await last(id);
        assert.ok(wake && new Date(wake).getTime() - Date.now() < 25_000, 'se vuelve a intentar enseguida');
        api.on = null;
        await run(2);
        assert.equal(api.orders[i].status, 'cancelled');
    }
});

test('needs_check de vuelta en la cola: el aviso de la cancelación no tapa la pregunta', async () => {
    api.players = { Ana: { status: 'not_added' } };
    for (const to of ['cancelled', 'rejected']) {
        const id = await order();
        await move(id, 'processing'); await settled(id, 'processing');
        api.orders.at(-1).items[0].needs_check = true;
        api.on = ({ method }) => (method === 'GET' ? sleep(150) : undefined);
        const r = await move(id, to, { note: 'No llegó el pago' });
        api.on = null;
        assert.deepEqual([r.http, r.ask, await state(id)], [409, 'gift_check', 'processing']);
    }
});

test('un regalo ya llegó y el otro espera: la hoja de reembolso dice las dos cosas', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order([gift('pico'), gift('gesto')]);
    await move(id, 'processing');
    await until(async () => (await rows(id)).filter((r) => r.status === 'processing').length === 2);
    await api.finish(api.orders[0], null, 'sent');
    await until(async () => (await rows(id)).some((r) => r.status === 'completed'));
    const look = async () => { const r = await call(`/admin/gifts/orders/${id}?to=refunded`, { admin: true }); return [r.ask, r.waiting]; };
    assert.deepEqual(await look(), ['gift_sent', 1]);
    assert.equal((await post(`/admin/gifts/orders/${id}/stop`, {}, { admin: true })).stopped, 1);
    assert.deepEqual(await look(), ['gift_sent', 0]);
});

test('la hoja de reembolso trae TODOS los avisos a la vez, antes de devolver el dinero', async () => {
    for (const [i, ask] of ['gift_check', 'gift_unknown', 'gift_sending'].entries()) {
        api.players = { Ana: { status: 'not_added' } };
        const id = await order([gift('pico'), gift('gesto')]);
        await move(id, 'processing');
        await until(async () => (await rows(id)).filter((r) => r.status === 'processing').length === 2);
        const [a, b] = api.orders.slice(i * 2);
        await api.finish(a, null, 'sent');
        await until(async () => (await rows(id)).some((r) => r.status === 'completed'));
        if (ask === 'gift_check') { b.items[0].needs_check = true; await api.finish(b, null, 'failed'); await until(async () => (await rows(id)).some((r) => r.status === 'held')); }
        if (ask === 'gift_unknown') api.on = () => 'cut';
        if (ask === 'gift_sending') b.items[0].cancel_requested = true;
        const r = await call(`/admin/gifts/orders/${id}?to=refunded`, { admin: true });
        assert.deepEqual([r.ask, r.asks.map((x) => x.ask), r.waiting], ['gift_sent', ['gift_sent', ask], 0]);
        assert.ok(r.asks.every((x) => x.title && x.error && x.confirm));
        assert.equal((await refund(id, { accept: ['gift_sent', ask] })).http, 200);
        api.on = null;
    }
});

test('se cancela el pedido justo cuando el motor empieza a pedir el otro regalo: no queda ninguno suelto', async () => {
    api.players = { Ana: { status: 'not_added' } };
    let full = true;
    api.on = ({ method, path, body }) => (full && method === 'POST' && path === '/orders' && body.items[0].offer_id === OFFERS.gesto ? { status: 409, json: { error: { code: 'shop_limit', message: 'Hay muchos en cola.' } } } : undefined);
    const id = await order([gift('pico'), gift('gesto')]);
    await move(id, 'processing');
    await until(async () => { const rs = await rows(id); return rs[0]?.status === 'processing' && rs[1]?.reason; });
    full = false;
    api.on = ({ method, path }) => (method === 'POST' && path === '/orders' ? sleep(900) : method === 'GET' && /^\/orders\/./.test(path) ? sleep(300) : undefined);
    const going = move(id, 'cancelled');
    await sleep(100);
    await pool.query("UPDATE supplier_orders SET wake_at = NOW() WHERE order_id = $1 AND status = 'queued'", [id]);
    void G.giftTick();
    const r = await going;
    assert.deepEqual([r.http, r.ask, await state(id)], [409, 'gift_unknown', 'processing']);
    await sleep(1000); api.on = null;
    assert.equal((await move(id, 'cancelled')).http, 200);
    assert.deepEqual([api.orders.length, ...api.orders.map((o) => o.status)], [2, 'cancelled', 'cancelled']);
});

test('se cambia el pedido mientras se está pidiendo: lo que llegó a crearse se cancela', async () => {
    let first = true;
    api.on = ({ method, path }) => { if (method === 'POST' && path === '/orders' && first) { first = false; return 'cut-after'; } };
    const id = await order();
    await move(id, 'processing'); await settled(id, 'sending');
    assert.equal((await refund(id)).http, 200);
    assert.equal(api.orders[0].status, 'cancelled');
});

test('Entregado a mano con el regalo en cola: pregunta, y si se acepta cancela el envío', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order();
    await move(id, 'processing'); await settled(id, 'processing');
    const r = await move(id, 'delivered');
    assert.deepEqual([r.http, r.ask], [409, 'gift_waiting']);
    assert.equal(api.orders[0].status, 'queued');
    assert.equal((await move(id, 'delivered', { accept: ['gift_waiting'] })).http, 200);
    assert.equal(api.orders[0].status, 'cancelled');
});

test('«Detener» y «Ya lo envié a mano»: primero se cancela en el panel de regalos', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order();
    await move(id, 'processing'); const r = await settled(id, 'processing');
    assert.equal((await post(`/admin/gifts/orders/${id}/stop`, {}, { admin: true })).stopped, 1);
    assert.equal(api.orders[0].status, 'cancelled');
    assert.equal((await last(id)).status, 'held');
    assert.equal(await state(id), 'processing');
    assert.equal((await post(`/admin/auto/orders/${id}/retry`, { row: Number(r.id) }, { admin: true })).queued, 1);
    const r2 = await settled(id, 'processing');
    assert.equal((await post(`/admin/auto/orders/${id}/manual`, { row: Number(r2.id) }, { admin: true })).http, 200);
    assert.equal(api.orders[1].status, 'cancelled');
    await until(async () => (await state(id)) === 'delivered');
});

test('cancelado desde el otro panel: queda para el equipo, no se repite solo', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order();
    await move(id, 'processing'); await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'cancelled');
    assert.match((await settled(id, 'held')).reason, /Se canceló desde tu panel/);
    await run(2);
    assert.equal(api.orders.length, 1);
});

/* ── Corregir ── */
test('usuario equivocado: se corrige antes de confirmar, tras el error y también en la cola', async () => {
    api.players = { Mal: null, Bien: { status: 'not_added' }, Otra: { status: 'ready' } };
    const id = await order([gift('pico', 'Mal'), gift('gesto', 'Mal')]);
    const item = (await pool.query('SELECT id FROM order_items WHERE order_id = $1 ORDER BY id', [id])).rows.map((r) => r.id);
    const list = (await call(`/admin/orders?ids=${id}`, { admin: true })).orders[0];
    assert.deepEqual([list.autoReady, list.autoTargets[0].game, list.autoTargets[0].uid], [2, 'fngift', 'Mal']);
    const t = await post(`/admin/auto/orders/${id}/target`, { item: item[0], uid: 'Mal2', server: 'psn' }, { admin: true });
    assert.deepEqual([t.http, t.items, t.server], [200, item, 'psn']);
    api.players.Mal2 = null;
    await move(id, 'processing');
    await until(async () => (await rows(id)).filter((r) => r.status === 'held').length === 2);
    const [a] = await rows(id);
    assert.match(a.reason, /«Mal2» en PlayStation/);
    assert.equal((await post(`/admin/auto/orders/${id}/retry`, { row: Number(a.id), uid: 'Bien', server: 'epic' }, { admin: true })).queued, 1);
    const w = await until(async () => (await rows(id)).find((r) => r.status === 'processing'));
    assert.equal(w.user_id, 'Bien');
    // Ya en la cola, dice que era otro: se cancela el anterior antes de pedir el nuevo.
    assert.equal((await post(`/admin/auto/orders/${id}/retry`, { row: Number(w.id), uid: 'Otra', server: 'epic' }, { admin: true })).queued, 1);
    await until(async () => (await rows(id)).some((r) => r.user_id === 'Otra' && r.status === 'processing'));
    assert.deepEqual(api.orders.map((o) => [o.player.name, o.status]), [['Bien', 'cancelled'], ['Otra', 'queued']]);
    const d = (await pool.query('SELECT details FROM order_items WHERE id = $1', [item[0]])).rows[0].details;
    assert.deepEqual([d.gameName, d.platform], ['Otra', 'Epic Games']);
});

/* ── Avisos firmados ── */
test('avisos: firma mala, vieja o sin secreto se rechazan; repetidos y de prueba no hacen nada', async () => {
    const id = await order();
    await move(id, 'processing'); await settled(id, 'processing');
    const ev = { id: 'evt_1', type: 'order.item.sent', test: false, created_at: new Date().toISOString(), data: { order: { external_id: api.orders[0].external_id } } };
    assert.equal(await api.deliver(ev, { secret: 'otro' }), 400);
    assert.equal(await api.deliver(ev, { t: Math.floor(Date.now() / 1000) - 400 }), 400);
    assert.equal(await api.deliver(ev, { header: 'x' }), 400);
    assert.equal((await fetch(`${URL}/webhooks/regalos`, { method: 'POST', body: '{}' })).status, 400);
    assert.ok((await call('/admin/gifts', { admin: true })).hook.bad);
    // Un aviso firmado que miente no entrega nada: el servidor lo pregunta.
    assert.equal(await api.deliver(ev), 200);
    await sleep(200);
    assert.equal(await state(id), 'processing');
    assert.equal(await api.deliver(ev), 200);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM gift_events')).rows[0].n, 1);
    assert.equal(await api.ping(), 200);
    delete process.env.KIDSTORE_WEBHOOK_SECRET;
    assert.equal(await api.deliver({ ...ev, id: 'evt_2' }), 503);
    process.env.KIDSTORE_WEBHOOK_SECRET = `whsec_nuevo, ${SECRET}`;
    assert.equal(await api.deliver({ ...ev, id: 'evt_3' }), 200);
    process.env.KIDSTORE_WEBHOOK_SECRET = SECRET;
    const body = Buffer.from('{"a":1}');
    assert.match(signGift(body, SECRET, 1), /^t=1,v1=[0-9a-f]{64}$/);
});

test('sin avisos también se entera: el motor pregunta solo', async () => {
    api.hookUrl = '';
    const id = await order();
    await move(id, 'processing'); await settled(id, 'processing');
    await api.work(); await run(1);
    await until(async () => (await state(id)) === 'delivered');
});

test('un envío tardío de un intento ya reemplazado se avisa', async () => {
    const id = await order();
    await move(id, 'processing'); const r = await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'failed', { needs_check: true });
    await settled(id, 'held');
    await post(`/admin/auto/orders/${id}/retry`, { row: Number(r.id), accept: ['gift_check'] }, { admin: true });
    await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'sent');
    await until(() => alerts().some((a) => /salió igual/.test(a)));
    assert.equal((await rows(id))[0].status, 'held');
});

/* ── Panel ── */
test('interruptor: apagado no pide nada nuevo, pero sigue lo que ya estaba en camino', async () => {
    const id = await order();
    await move(id, 'processing'); await settled(id, 'processing');
    assert.equal((await call('/admin/gifts', { method: 'PUT', admin: true, body: { on: false } })).http, 200);
    const two = await order([gift('pico', 'Beto')]);
    await move(two, 'processing');
    assert.equal((await rows(two)).length, 0);
    assert.match((await chat(two)).map((m) => m.body).join(), /KIDSTORE0001/);
    await api.work();
    await until(async () => (await state(id)) === 'delivered');
    api.me = { shop: {}, key: {}, capacity: { accounts: 0 } };
    assert.match((await call('/admin/gifts', { method: 'PUT', admin: true, body: { on: true } })).error, /ninguna cuenta/);
    api.me = null;
    assert.equal((await call('/admin/gifts', { method: 'PUT', admin: true, body: { on: true } })).http, 200);
    // Los que se confirmaron con el interruptor apagado se piden con el botón.
    assert.equal((await post(`/admin/auto/orders/${two}/retry`, { only: 'buys' }, { admin: true })).http, 409);
    assert.equal((await rows(two)).length, 0, '«solo las recargas» no pide regalos');
    assert.equal((await post(`/admin/auto/orders/${two}/retry`, { only: 'gifts' }, { admin: true })).queued, 1);
    await settled(two, 'processing');
    assert.match((await post(`/admin/auto/orders/${two}/retry`, { only: 'gifts' }, { admin: true })).error, /\w/, 'ya pedido: lo dice');
    const g = await call('/admin/gifts', { admin: true });
    assert.deepEqual([g.mode, g.on, g.me.accounts, g.waiting, g.hook.secret], ['live', true, 4, 1, true]);
    assert.ok(!JSON.stringify(g).includes('ks_live') && !JSON.stringify(g).includes(SECRET));
    assert.equal((await call('/admin/gifts')).http, 401);
});

test('se quita la clave con un regalo en camino: se avisa que puede salir igual', async () => {
    const id = await order();
    await move(id, 'processing'); await settled(id, 'processing');
    process.env.KIDSTORE_API_KEY = '';
    assert.equal(await G.giftOrphans(), 1);
    assert.equal(await G.giftOrphans(), 0);
    await until(() => alerts().some((a) => /puede salir igual/.test(a)));
    assert.equal((await refund(id)).ask, 'gift_unknown');
});

test('otra clave que no conoce el pedido: no lo da por perdido ni lo vuelve a pedir', async () => {
    const id = await order();
    await move(id, 'processing'); await settled(id, 'processing');
    api.on = ({ path }) => (path.startsWith('/orders') ? api.fail(404, 'not_found', 'No existe.') : undefined);
    await run(3);
    assert.equal((await last(id)).status, 'processing');
    assert.equal(made().length, 1);
});

test('«Hacer la prueba»: recorre los casos del modo prueba sin tocar pedidos', async () => {
    process.env.KIDSTORE_API_KEY = 'ks_live_prueba_local';
    assert.equal((await post('/admin/gifts/test', {}, { admin: true })).http, 409);
    process.env.KIDSTORE_API_KEY = 'ks_test_prueba';
    const work = setInterval(() => void api.work(), 50);
    const a = await Test.startGiftTest({ pace: 0.02 });
    assert.equal((await Test.startGiftTest({ pace: 0.02 })).why, 'running');
    await a.done; clearInterval(work);
    const t = (await call('/admin/gifts', { admin: true })).test;
    assert.equal(t.state, 'done');
    assert.deepEqual(t.steps.filter((s) => s.ok !== true), []);
    assert.equal(t.steps.length, 13);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM supplier_orders')).rows[0].n, 0);
    assert.ok(api.orders.every((o) => o.test && o.external_id.startsWith('PRUEBA-')));
});
