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

// KS_SLOT: para correr una parte de las pruebas a la vez que otra (--test-name-pattern) sin pisarse los puertos.
const SLOT = Number(process.env.KS_SLOT) || 0, PORT = 5447 + SLOT, WEB = 3947 + SLOT, URL = `http://localhost:${WEB}`, SECRET = 'whsec_de_prueba_1', H = 3600_000;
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

let pool, G, A, Test, Health, limaWhen;
before(async () => {
    await pg.initialise(); await pg.start(); await pg.createDatabase('reg');
    pool = (await import('../src/db.js')).default;
    await import('../src/app.js');
    G = await import('../src/lib/gifts.js');
    A = await import('../src/lib/autoDelivery.js');
    Test = await import('../src/lib/giftTest.js');
    Health = await import('../src/lib/giftHealth.js');
    ({ limaWhen } = await import('../src/lib/giftRules.js'));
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
/** Con ese estado y sin una vuelta a medias: con la computadora cargada, la prueba se adelantaba al primer aviso. */
const settled = (id, status) => until(async () => { const r = await last(id); return r?.status === status && G.giftsIdle() && await last(id); });
const again = (id, row, o = {}) => post(`/admin/auto/orders/${id}/retry`, { row: Number(row.id), ...o }, { admin: true });
/** Confirma el pago y espera a que todos sus regalos estén en la cola del panel. */
const both = async (id) => { await move(id, 'processing'); return until(async () => { const rs = await rows(id); return rs.length > 1 && rs.every((r) => r.status === 'processing') && G.giftsIdle() && await rows(id); }); };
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

/* ── El panel caído del todo ── */
/** Como si el panel llevara `min` minutos sin contestar, con la web intentándolo todo ese rato. */
const downFor = (id, min) => pool.query(`UPDATE supplier_orders SET created_at = NOW() - make_interval(mins => $2::int), info = info || jsonb_build_object('lostAt', NOW() - make_interval(mins => $2::int)) WHERE order_id = $1`, [id, min]);
const mineOf = async (id) => call(`/orders/track/token_de_prueba_${(await pool.query('SELECT order_id FROM orders WHERE id = $1', [id])).rows[0].order_id}/messages`);
const slowSaid = async (id) => (await chat(id)).filter((m) => /más de lo normal/.test(m.body));

test('el panel caído del todo: se sigue pidiendo hasta que vuelva, se avisa una vez y sale uno solo, con su número y lo pagado', async () => {
    api.on = () => 'cut';
    const id = await order([gift('pico'), gift('traje')]);
    await move(id, 'processing');
    await until(async () => { const rs = await rows(id); return rs.length === 2 && rs.every((r) => r.status === 'queued' && r.info.lostAt) && G.giftsIdle(); });
    assert.match((await last(id)).reason, /no responde\. Este regalo aún no se pidió: sale solo cuando vuelva/);
    assert.deepEqual([alerts().length, (await slowSaid(id)).length, (await mineOf(id)).gift[0].slow], [0, 0, undefined], 'los primeros minutos no se dice nada');
    for (const min of [12, 50, 170]) { await downFor(id, min); await run(2); }
    assert.ok((await rows(id)).every((r) => r.status === 'queued'), 'casi tres horas después sigue en la cola');
    await until(async () => alerts().length && (await slowSaid(id)).length);
    assert.equal(alerts().filter((a) => /en pausa.*no responde: sale solo cuando vuelva\. Para enviarlo a mano, primero pulsa «Detener»\./.test(a)).length, 1, 'un aviso por el pedido, no uno por regalo');
    const said = await slowSaid(id);
    assert.equal(said.length, 1); assert.match(said[0].body, /Tu pago está confirmado y tu pedido está guardado: te enviamos tus regalos apenas se pueda/);
    assert.doesNotMatch(said[0].body, /panel|servidor|pavos|bot/i);
    assert.ok(said[0].body.split(/\s+/).length <= 50);
    assert.equal((await mineOf(id)).gift[0].slow, true);
    assert.equal(made().filter((c) => c.body.items).length, 0, 'no se llegó a pedir nada');
    api.on = null; api.calls.length = 0;
    await until(async () => (await rows(id)).every((r) => r.status === 'processing') || (await run(1), false));
    assert.equal(made().length, 1);
    const sent = made()[0].body, o = (await pool.query('SELECT order_id FROM orders WHERE id = $1', [id])).rows[0].order_id;
    assert.ok(sent.external_id.startsWith(`${o}-${id}-`)); assert.deepEqual(sent.items.map((i) => i.paid_cents).sort(), [1040, 1950]);
    assert.ok((await rows(id)).every((r) => r.info.lostAt === null));
    assert.equal((await mineOf(id)).gift[0].slow, undefined);
    await run(3);
    assert.equal((await slowSaid(id)).length, 1);
});

test('el panel caído: lo que ya no hace falta no se pide al volver, y el equipo puede detenerlo o entregarlo a mano', async () => {
    api.on = () => 'cut';
    const [a, b, c] = [await order(), await order(), await order()];
    for (const id of [a, b, c]) { await move(id, 'processing'); await until(async () => (await last(id))?.info.lostAt); await downFor(id, 40); }
    assert.equal((await post(`/admin/gifts/orders/${a}/stop`, { row: Number((await last(a)).id) }, { admin: true })).http, 200);
    assert.deepEqual([(await last(a)).status, await state(a)], ['held', 'processing']);
    const no = await move(b, 'delivered');
    assert.equal(no.http, 409); assert.equal(no.ask, 'gift_waiting');
    assert.equal((await move(b, 'delivered', { accept: ['gift_waiting'] })).http, 200);
    assert.equal((await refund(c)).http, 200);
    api.on = null;
    await run(4);
    assert.equal(made().length + api.orders.length, 0);
    assert.deepEqual([(await last(b)).status, (await last(c)).status], ['cancelled', 'cancelled']);
});

test('el panel caído: un día es el tope, una clave que no acepta no se espera, y si fue esta web la que estuvo apagada tampoco se pide sola', async () => {
    api.on = () => 'cut';
    const day = await order();
    await move(day, 'processing'); await until(async () => (await last(day))?.info.lostAt);
    await downFor(day, 25 * 60); await run(1);
    assert.deepEqual([(await last(day)).status, /durante un día/.test((await last(day)).reason)], ['held', true]);
    // Apagada esta web (nadie lo intentó en una hora) y el panel ya funciona: el equipo pudo enviarlo a mano mientras tanto.
    const off = await order();
    await move(off, 'processing'); await until(async () => (await last(off))?.info.lostAt && G.giftsIdle());
    await pool.query("UPDATE supplier_orders SET info = info || jsonb_build_object('since', NOW() - INTERVAL '1 hour', 'lostAt', NOW() - INTERVAL '1 hour') WHERE order_id = $1", [off]);
    api.on = null;
    await run(1);
    assert.deepEqual([(await last(off)).status, made().length], ['held', 0]);
    G.clearGiftCache();
    api.on = () => api.fail(401, 'key_revoked', 'Clave anulada.');
    const key = await order();
    await move(key, 'processing');
    await until(async () => /no acepta la clave/.test((await last(key))?.reason ?? ''));
    await pool.query("UPDATE supplier_orders SET created_at = NOW() - INTERVAL '31 minutes', info = info - 'since' WHERE order_id = $1", [key]);
    await run(1);
    assert.deepEqual([(await last(key)).status, (await last(key)).info.lostAt], ['held', null]);
});

test('ya estaba en la cola del panel y el panel se cae: al que espera su amistad no se le dice que tarda; al que ya salía, sí', async () => {
    api.players = { Ana: { status: 'waiting_friendship', readyAt: Date.now() + 30 * H } };
    const wait = await order(), go = await order([gift('pico', 'Beto')]);
    for (const id of [wait, go]) { await move(id, 'processing'); await settled(id, 'processing'); }
    api.on = () => 'cut';
    for (const id of [wait, go]) await downFor(id, 15);
    await run(2);
    await until(async () => (await slowSaid(go)).length);
    assert.deepEqual([(await slowSaid(wait)).length, (await slowSaid(go)).length, (await mineOf(wait)).gift[0].slow, (await mineOf(go)).gift[0].slow], [0, 1, undefined, true]);
});

test('¿funciona el panel?: se avisa a los diez minutos, una vez, y cuando vuelve; la clave no viaja', async () => {
    const T0 = Date.now() - 600 * 60_000, at = (min) => Health.watchPanel(T0 + min * 60_000), stopped = (min) => Health.giftsStopped(T0 + min * 60_000);
    const about = () => alerts().filter((a) => /[Tt]u panel de regalos (no responde|tiene un problema|ya funciona|ya está bien) — KidStore \|/.test(a));
    const COPY = 'Se detuvo: la copia de seguridad', SENDS = 'Se detuvo: el envío de los regalos programados', fails = (...problems) => () => ({ status: 503, json: { ok: false, problems } });
    await at(0);
    api.health = () => 'cut';
    await at(1); await at(9);
    assert.deepEqual([about().length, stopped(9)], [0, false]);
    await at(11); await at(12);
    assert.deepEqual([about().length, stopped(12)], [1, true]); assert.match(about()[0], /no responde .*quedan guardados y salen solos/);
    // Se reinicia esta web: ni lo repite ni pierde el «ya funciona».
    await Health.loadPanelWatch(); await at(30);
    assert.deepEqual([about().length, stopped(30)], [1, true]);
    // El que está comprando y no pudo comprobarse, lo sabe; si el panel contesta, vale lo que dice.
    api.on = ({ path }) => (path === '/customers/check' ? 'cut' : undefined);
    assert.deepEqual([(await check('Nueva')).status, (await check('Nueva')).slow], ['unavailable_api', true]);
    api.on = null;
    assert.deepEqual([(await check('Nueva')).status, (await check('Nueva')).slow], ['ready', undefined]);
    // Railway sin el panel publicado contesta 404: sigue caído. Una versión sin esa página, no es un fallo.
    api.health = () => ({ status: 404, json: { status: 'error', code: 404, message: 'Application not found' } });
    await at(31);
    assert.deepEqual([about().length, stopped(31)], [1, true]);
    api.health = () => ({ status: 404, json: {} });
    await at(32);
    assert.equal(about().length, 2); assert.match(about()[1], /ya funciona .*Los regalos que esperaban salen solos/);
    assert.equal(stopped(32), false);
    // Algo suyo se detuvo, pero los regalos siguen saliendo: lo sabe el equipo, no los clientes.
    api.health = fails(COPY);
    await at(100); await at(111);
    assert.equal(about().length, 3); assert.match(about()[2], /copia de seguridad.*Los regalos siguen saliendo/);
    // Un minuto sin contestar encima de eso no es «lleva diez minutos»; que se detengan los envíos, sí se avisa, y con su hora.
    api.health = () => 'cut'; await at(200);
    assert.equal(stopped(200), false);
    api.health = fails(COPY); await at(201);
    api.health = fails(COPY, SENDS); await at(300);
    assert.deepEqual([about().length, stopped(300)], [3, false]);
    await at(311);
    assert.deepEqual([about().length, stopped(311)], [4, true]); assert.match(about()[3], /el envío de los regalos programados.*quedan guardados/);
    // Vuelven los envíos y queda lo otro: un solo aviso; al arreglarse todo, no dice que los regalos estuvieron parados.
    api.health = fails(COPY); await at(320); await at(340);
    assert.equal(about().length, 5); assert.match(about()[4], /ya funciona .*salen solos\. Le queda algo menor: Se detuvo: la copia de seguridad/);
    api.health = null; await at(341); await at(342);
    assert.equal(about().length, 6); assert.match(about()[5], /ya está bien .*Ya se arregló: Se detuvo: la copia de seguridad\. Los regalos no se detuvieron/);
    assert.equal((await pool.query("SELECT 1 FROM supplier_config WHERE key = 'gifts-health'")).rowCount, 0);
    assert.ok(api.calls.filter((c) => c.path === '/health').every((c) => c.key === ''));
});

test('los envíos detenidos, pero la API contesta: el pedido se ve atrasado y al cliente se le dice una vez', async () => {
    const id = await order(); await move(id, 'processing'); await settled(id, 'processing');
    await pool.query("UPDATE supplier_orders SET sent_at = NOW() - INTERVAL '20 minutes'");
    await run(1);
    assert.deepEqual([(await last(id)).info.slowAt, (await slowSaid(id)).length], [null, 0]);
    api.health = () => ({ status: 503, json: { ok: false, problems: ['Se detuvo: el envío de los regalos programados'] } });
    await Health.watchPanel(Date.now() - 12 * 60_000); await Health.watchPanel();
    await run(2);
    assert.ok((await last(id)).info.slowAt); assert.equal((await slowSaid(id)).length, 1); assert.equal((await mineOf(id)).gift[0].slow, true);
    api.health = null; await Health.watchPanel(); await run(1);
    assert.deepEqual([(await last(id)).info.slowAt, (await slowSaid(id)).length, (await mineOf(id)).gift[0].slow], [null, 1, undefined]);
});

test('el panel caído: no se promete lo que el equipo detuvo, lo que quizá ya llegó ni lo que salió de la tienda', async () => {
    const ids = [];
    for (const [who, info] of [['Uno', { stop: true }], ['Dos', { check: true }], ['Tres', { leaves: new Date(Date.now() - 60_000).toISOString() }], ['Cuatro', { slotLate: true }]]) {
        const id = await order([gift('pico', who)]); await move(id, 'processing'); await settled(id, 'processing'); ids.push([id, info]);
    }
    await until(() => G.giftsIdle());
    api.on = () => 'cut';
    for (const [id, info] of ids) { await downFor(id, 15); await pool.query('UPDATE supplier_orders SET info = info || $2::jsonb WHERE order_id = $1', [id, info]); }
    await run(2);
    for (const [id, info] of ids) assert.deepEqual([(await slowSaid(id)).length, (await mineOf(id)).gift[0].slow], [0, undefined], JSON.stringify(info));
});

test('el panel vuelve a medias: lo que se avisó mientras esperaba no calla el aviso de que quizá ya se pidió', async () => {
    api.on = () => 'cut';
    const id = await order(); await move(id, 'processing'); await until(async () => (await last(id))?.info.lostAt);
    await downFor(id, 12); await run(1); await until(() => alerts().length === 1);
    api.on = ({ method, path }) => (method === 'POST' && path === '/orders' ? 'cut' : undefined);
    G.clearGiftCache();
    await until(async () => (await last(id)).status === 'sending' || (await run(1), false)); await until(() => G.giftsIdle());
    await pool.query("UPDATE supplier_orders SET sent_at = NOW() - INTERVAL '15 minutes'");
    await run(2); await until(() => alerts().length === 2);
    assert.match(alerts()[1], /No lo envíes a mano todavía/);
});

test('reintentar y que el panel no pueda guardarlo: no se repite sin fin en silencio', async () => {
    const id = await order(); await move(id, 'processing'); await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'failed'); const bad = await settled(id, 'failed'); await until(() => alerts().length);
    const before = alerts().length;
    api.on = ({ path }) => (path.endsWith('/retry') ? { status: 500, json: {} } : undefined);
    await again(id, bad); await until(async () => (await last(id)).info.lostAt && G.giftsIdle());
    await downFor(id, 15); await pool.query("UPDATE supplier_orders SET sent_at = NOW() - INTERVAL '15 minutes'"); await run(2);
    await until(async () => alerts().length > before && (await slowSaid(id)).length);
    assert.equal(alerts().length, before + 1); assert.equal((await last(id)).status, 'sending');
    api.on = null; await run(2);
    assert.equal((await settled(id, 'processing')).info.lostAt, null);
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
        await until(async () => ['held'].includes((await last(id))?.status) || (await run(1), false));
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

test('dos regalos del mismo pedido van en un solo pedido del panel; el que falla no arrastra al otro', async () => {
    const id = await order([gift('pico'), gift('gesto')]);
    await both(id);
    const [o] = api.orders, [a, b] = await rows(id);
    assert.equal(api.orders.length, 1);
    assert.deepEqual(o.items.map((i) => [i.offer_id, i.price_vbucks, i.price_cents]), [[OFFERS.pico, 800, 1040], [OFFERS.gesto, 500, 650]]);
    assert.deepEqual([o.external_id, a.supplier_order_id, b.supplier_order_id], [a.reference, o.id, o.id]);
    assert.notEqual(a.reference, b.reference);
    // Quien mire cualquiera de los dos en el panel ve el número con que de verdad están allá.
    const seen = (await call(`/admin/orders?ids=${id}`, { admin: true })).orders[0].auto;
    assert.deepEqual(seen.map((r) => r.reference), [o.external_id, o.external_id]);
    await api.finish(o, OFFERS.pico, 'sent');
    await api.finish(o, OFFERS.gesto, 'failed');
    await until(async () => (await last(id)).status === 'failed');
    assert.deepEqual((await rows(id)).map((r) => r.status), ['completed', 'failed']);
    assert.equal(await state(id), 'processing');
    await until(() => alerts().some((x) => /Un regalo no salió/.test(x)));
    // Reintentar usa el MISMO pedido del panel (nunca dos vivos a la vez).
    assert.equal((await again(id, await last(id))).queued, 1);
    await settled(id, 'processing');
    assert.equal(api.orders.length, 1);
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
    assert.match(m.body, /\*Tienda0001\* y \*Tienda0002\*\. \*Mejor si agregas todas/); assert.match(m.body, /Hazlo antes \*?de/);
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
    const far = Date.now() + 5 * 24 * H, [one, two] = api.orders[0].items;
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
        const o = api.orders[i], b = o.items[1];
        await api.finish(o, OFFERS.pico, 'sent');
        await until(async () => (await rows(id)).some((r) => r.status === 'completed'));
        if (ask === 'gift_check') { b.needs_check = true; await api.finish(o, OFFERS.gesto, 'failed'); await until(async () => (await rows(id)).some((r) => r.status === 'held')); }
        if (ask === 'gift_unknown') api.on = () => 'cut';
        if (ask === 'gift_sending') b.cancel_requested = true;
        const r = await call(`/admin/gifts/orders/${id}?to=refunded`, { admin: true });
        assert.deepEqual([r.ask, r.asks.map((x) => x.ask), r.waiting], ['gift_sent', ['gift_sent', ask], 0]);
        assert.ok(r.asks.every((x) => x.title && x.error && x.confirm));
        assert.equal((await refund(id, { accept: ['gift_sent', ask] })).http, 200);
        api.on = null;
    }
});

test('se cancela el pedido justo cuando el motor empieza a pedir el otro regalo: no queda ninguno suelto', async () => {
    api.players = { Ana: { status: 'not_added' }, Beto: { status: 'not_added' } };
    let full = true;
    api.on = ({ method, path, body }) => (full && method === 'POST' && path === '/orders' && body.items[0].offer_id === OFFERS.gesto ? { status: 409, json: { error: { code: 'shop_limit', message: 'Hay muchos en cola.' } } } : undefined);
    const id = await order([gift('pico'), gift('gesto', 'Beto')]);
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

/* ── «Ya lo entregué»: algo a mano y algo que sale solo ── */
const PAVOS = { product_id: 'pavos-800', name: '800 V-Bucks', price: 22.9, quantity: 1, details: { platform: 'Epic Games' } };
const items = async (id) => (await pool.query('SELECT id, name, done_at FROM order_items WHERE order_id = $1 ORDER BY id', [id])).rows;
const hand = (id, ids, extra = {}) => post(`/admin/orders/${id}/done`, { items: ids, ...extra }, { admin: true });
const shot = (seed) => ({ data: b64(jpg({ seed })) });
const token = async (id) => (await pool.query('SELECT access_token AS t FROM orders WHERE id = $1', [id])).rows[0].t;
const page = async (id) => call(`/orders/track/${await token(id)}/messages`);
const access = async (id, login = 'cliente@example.com') => post(`/orders/track/${await token(id)}/access`, { login, password: 'clave-de-prueba', platform: 'epic' });
const secrets = async (id) => (await pool.query("SELECT COUNT(*)::int AS n FROM order_messages WHERE order_id = $1 AND secret_enc IS NOT NULL", [id])).rows[0].n;
const partials = async (id) => (await chat(id)).filter((m) => m.meta?.auto === 'partial' || m.meta?.auto === 'hand_done').map((m) => m.body);

test('pavos a mano y un regalo que espera: se marcan con sus capturas, y el pedido se cierra solo cuando sale el regalo', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order([PAVOS, gift('pico')]);
    await move(id, 'processing'); await settled(id, 'processing');
    assert.equal((await access(id)).http, 201); assert.equal(await secrets(id), 1);
    const [v, g] = await items(id), before = await page(id);
    assert.deepEqual([before.kind, before.canSendAccess], ['access', true]);

    await pool.query("UPDATE orders SET customer_seen_at = NOW() - INTERVAL '1 hour', chat_emailed_at = NULL WHERE id = $1", [id]);
    const sent = mails('cliente').length, r = await hand(id, [v.id], { images: [shot(1), shot(2)] });
    assert.deepEqual([r.http, r.success, r.delivered, r.left], [200, true, false, ['Pico de ejemplo']], JSON.stringify(r));
    assert.equal(await state(id), 'processing', 'falta el regalo');
    assert.equal(api.orders[0].status, 'queued', 'el regalo sigue en su cola');
    const photos = (await pool.query("SELECT id, meta FROM order_messages WHERE order_id = $1 AND kind = 'image' ORDER BY id", [id])).rows;
    assert.deepEqual(photos.map((m) => m.meta.delivery), [true, true]);
    const [m] = await partials(id);
    assert.match(m, /^✅ \*Ya te entregamos:\* 800 V-Bucks\. 🔒 Ya borramos el acceso/);
    assert.match(m, /⏳ \*Aún falta:\* \*?Pico de ejemplo\*?\. Sale solo al cumplir \*48 horas de amistad\*[\s\S]*en la página de tu pedido dice cuáles\.$/);
    assert.ok(m.split(/\s+/).length <= 65, `${m.split(/\s+/).length} palabras`);
    // Sin la página abierta ni avisos en su celular, le llega por correo.
    assert.ok(await until(() => mails('cliente').length > sent), 'correo');
    assert.match(mails('cliente').at(-1).replace(/<[^>]+>/g, ' '), /Ya te entregamos/);
    // Ya no se le pide su cuenta, y la que mandó se borró.
    assert.equal(await secrets(id), 0);
    const now = await page(id);
    assert.deepEqual([now.kind, now.canSendAccess], ['gift', false]);
    assert.equal(now.gift.length, 1);
    assert.equal((await access(id)).http, 409);
    const mine = await call(`/orders/track/${await token(id)}`), panel = (await call(`/admin/orders?ids=${id}`, { admin: true })).orders[0];
    assert.deepEqual([mine.order.items.map((i) => i.done), panel.items.map((i) => i.done)], [[true, false], [true, false]]);
    // Dos toques: ni otro mensaje ni otras capturas.
    assert.deepEqual([(await hand(id, [v.id], { images: [shot(3)] })).again, (await partials(id)).length], [true, 1]);
    assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM order_messages WHERE order_id = $1 AND kind = 'image'", [id])).rows[0].n, 2);
    assert.equal((await hand(id, [g.id])).code, 'AUTO_IN_PROGRESS', 'el regalo sale solo: a mano le llegaría dos veces');

    api.players.Ana = { status: 'ready' };
    await run(1); await api.work();
    await until(async () => (await state(id)) === 'delivered');
    assert.equal(await state(id), 'delivered', 'se cierra solo');
    assert.ok(!(await chat(id)).some((x) => /resto de tu pedido/.test(x.body)));
    assert.equal(alerts().filter((a) => /a mano|falta/i.test(a) && /800/.test(a)).length, 0);
    const audit = (await pool.query("SELECT detail FROM admin_audit WHERE action = 'items_done' ORDER BY id DESC LIMIT 1")).rows[0].detail;
    assert.deepEqual([audit.items, audit.images], [['800 V-Bucks'], 2]);
});

test('ya entregado a mano: si faltan las 48 h se dice la hora, y si falta algo a mano no se promete que sale solo', async () => {
    const at = Date.now() + 40 * H;
    api.players = { Ana: { status: 'waiting_friendship', readyAt: at } };
    const id = await order([PAVOS, gift('pico')]);
    await move(id, 'processing'); await settled(id, 'processing');
    await until(async () => (await chat(id)).some((m) => /Ya somos amigos/.test(m.body)));
    await hand(id, [(await items(id))[0].id]);
    const [m] = await partials(id);
    assert.match(m, /Ya te entregamos:\* 800 V-Bucks\.\n\n⏳ [^\n]*Pico de ejemplo/, 'sin acceso guardado no dice que lo borró');
    assert.ok(/apenas Fortnite lo permita/.test(m) || m.includes(limaWhen(at)), m);

    const en = await order([PAVOS, BOOK, gift('pico', 'Beto')], { lang: 'EN' });
    api.players.Beto = { status: 'waiting_friendship', readyAt: at };
    await move(en, 'processing'); await settled(en, 'processing');
    await access(en);
    const r = await hand(en, [(await items(en))[0].id]), [t] = await partials(en);
    assert.deepEqual(r.left, ['Otra cosa', 'Pico de ejemplo']);
    assert.match(t, /^✅ \*Already delivered:\* 800 V-Bucks\.\n\n⏳ \*Still to go:\* \*Otra cosa\*\. We'll get to it[^\n]*\n\n⏳ [^\n]*Pico de ejemplo/);
    assert.equal(await secrets(en), 1, 'lo otro usa esa misma cuenta: su acceso se queda');
    assert.equal((await page(en)).kind, 'access');
});

test('el regalo salió primero: lo que quedaba a mano cierra el pedido; y con lo último marcado no se dice «falta»', async () => {
    const id = await order([PAVOS, gift('pico')]);
    await move(id, 'processing'); await settled(id, 'processing'); await api.work();
    await until(async () => (await partials(id)).length);
    assert.match((await partials(id))[0], /Seguimos con el resto de tu pedido/);
    await access(id);
    const n = mails('cliente').length, r = await hand(id, [(await items(id))[0].id], { images: [shot(4)] });
    assert.deepEqual([r.delivered, r.left, await state(id)], [true, [], 'delivered']);
    assert.equal((await partials(id)).length, 1);
    // Del regalo ya se le avisó: lo nuevo son sus pavos.
    const end = await ended(id); assert.match(end, /Ya borramos el acceso/); assert.doesNotMatch(end, /Ya te enviamos/);
    assert.doesNotMatch(await lastMail(n), /Te lo enviamos como regalo/);
});

test('marcado por error se deshace; reabrir o confirmar otra vez lo revisa de nuevo, y «Reintentar» no toca lo entregado', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order([PAVOS, gift('pico')]);
    await move(id, 'processing'); await settled(id, 'processing');
    const [v] = await items(id);
    await hand(id, [v.id]);
    assert.equal((await hand(id, [v.id], { undo: true })).http, 200);
    assert.equal((await items(id))[0].done_at, null);
    assert.equal((await page(id)).kind, 'access', 'otra vez hace falta su cuenta');
    assert.equal((await hand(id, [v.id], { undo: true })).http, 409);
    await hand(id, [v.id]);
    assert.equal((await move(id, 'payment_review', { accept: ['gift_waiting'] })).http, 200);
    assert.equal((await hand(id, [v.id], { undo: true })).http, 409);
    assert.equal((await call(`/admin/orders?ids=${id}`, { admin: true })).orders[0].items[0].done, false);
    await move(id, 'processing');
    assert.equal((await items(id))[0].done_at, null);
    await until(async () => (await last(id)).status === 'processing');

    // Un regalo que no salió y el equipo lo hizo por su cuenta.
    api.players = { Beto: { status: 'ready' } }; api.code = () => 'item_not_available';
    const two = await order([gift('pico', 'Beto'), gift('gesto', 'Beto'), PAVOS]);
    await move(two, 'processing');
    await pool.query("UPDATE supplier_orders SET status = 'held', reason = 'prueba', wake_at = NULL WHERE order_id = $1", [two]);
    api.code = null;
    const [a] = await items(two);
    assert.equal((await hand(two, [a.id])).http, 200);
    assert.deepEqual((await rows(two)).map((r) => r.status), ['manual', 'held']);
    await post(`/admin/auto/orders/${two}/retry`, { only: 'gifts' }, { admin: true });
    assert.equal((await rows(two)).filter((r) => r.item_id === a.id).length, 1, 'no se vuelve a pedir');
    await hand(two, [a.id], { undo: true });
    assert.equal((await rows(two)).find((r) => r.item_id === a.id).status, 'held', 'se puede reintentar');
});

test('«Ya lo entregué» no acepta lo que no es: otro pedido, sin confirmar el pago, sin chat, capturas de más o el enlace de un QR', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order([PAVOS, gift('pico')]), other = await order([PAVOS]), [v] = await items(id), [x] = await items(other);
    assert.equal((await hand(id, [v.id])).code, 'STATE_CHANGED', 'el pago no está confirmado');
    await move(id, 'processing'); await settled(id, 'processing');
    for (const bad of [[], [x.id], [v.id, x.id], ['1'], [0], undefined]) assert.ok([400, 409].includes((await hand(id, bad)).http), JSON.stringify(bad));
    assert.equal((await hand(id, [v.id], { images: Array.from({ length: 7 }, (_, i) => shot(i)) })).http, 400);
    assert.equal((await hand(id, [v.id], { images: [{ data: 'data:image/jpeg;base64,AAAA' }] })).http, 400);
    assert.equal((await hand(id, [v.id], { link: 'https://example.com/x' })).http, 400);
    assert.equal((await post(`/admin/orders/${id}/done`, { items: [v.id] })).http, 401);
    assert.equal((await items(id))[0].done_at, null);
    await pool.query('UPDATE orders SET proof_key = NULL WHERE id = $1', [id]);
    assert.match((await hand(id, [v.id], { images: [shot(1)] })).error, /no tiene chat/);
    const n = (await chat(id)).length;
    assert.equal((await hand(id, [v.id])).http, 200, 'sin chat se marca igual');
    assert.equal((await chat(id)).length, n);
});

test('monedas de TikTok y un regalo: se confirman las tres cosas y su recuadro desaparece', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order([{ product_id: 'tiktok-350-monedas', name: '350 monedas', price: 17.9, quantity: 1, details: { gameName: 'ana.tk' } }, gift('pico')]);
    await move(id, 'processing'); await settled(id, 'processing');
    const [v] = await items(id), listed = async () => (await call(`/admin/orders?ids=${id}`, { admin: true })).orders[0].tiktokStep;
    assert.equal(await listed(), 'start');
    assert.equal((await hand(id, [v.id])).code, 'TIKTOK_CHECKS');
    assert.equal((await hand(id, [v.id], { tiktok: { account: true, card: true, session: true } })).http, 200);
    assert.deepEqual([await listed(), (await page(id)).tiktok], [null, null]);
    const r = await move(id, 'delivered');
    assert.equal(r.ask, 'gift_waiting', 'no se vuelven a pedir');
});

test('Club con código y un regalo: el código cuenta como entregado y el pedido se cierra con el regalo', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const club = { product_id: 'club-turquia', name: 'Club de Fortnite', price: 19.9, quantity: 1, details: null };
    const id = await order([club, gift('pico')]);
    await move(id, 'processing'); await settled(id, 'processing');
    const r = await post(`/admin/orders/${id}/messages`, { clubCode: 'KS-TEST-AAAA-0001' }, { admin: true });
    assert.deepEqual([r.http, r.delivered], [201, false]);
    assert.ok((await items(id))[0].done_at);
    assert.equal((await page(id)).kind, 'gift');
    api.players.Ana = { status: 'ready' }; await run(1); await api.work();
    await until(async () => (await state(id)) === 'delivered');
    assert.equal(await state(id), 'delivered');
    // Al revés: el regalo ya llegó y faltaba el código.
    const two = await order([club, gift('pico', 'Beto')]); api.players.Beto = { status: 'ready' };
    await move(two, 'processing'); await settled(two, 'processing'); await api.work();
    await until(async () => (await partials(two)).length);
    assert.equal((await post(`/admin/orders/${two}/messages`, { clubCode: 'KS-TEST-AAAA-0002' }, { admin: true })).delivered, true);
    assert.equal(await state(two), 'delivered');
    const end = await ended(two); assert.match(end, /Canjear mi código/); assert.doesNotMatch(end, /Ya te enviamos|borramos el acceso/);
});

const CREW = { product_id: 'club-turquia', name: 'Club de Fortnite', price: 19.9, quantity: 1, details: null };
const crewCode = (id, code) => post(`/admin/orders/${id}/messages`, { clubCode: code }, { admin: true });
const choose = async (id, choice) => post(`/orders/track/${await token(id)}/club`, { choice });

test('al salir el regalo el aviso lo nombra y dice que lo acepte, sin repetir lo que ya se le contó de los pavos', async () => {
    for (const lang of ['ES', 'EN']) {
        const who = `Ana${lang}`; api.players = { [who]: { status: 'not_added' } };
        const id = await order([PAVOS, gift('pico', who)], { lang });
        await move(id, 'processing'); await settled(id, 'processing'); await access(id);
        await hand(id, [(await items(id))[0].id]);
        const sent = mails('cliente').length;
        api.players[who] = { status: 'ready' }; await run(1); await api.work();
        const end = await until(async () => (await chat(id)).find((m) => m.meta?.auto === 'delivered'));
        assert.match(end.body, lang === 'ES' ? /^🎁 [\s\S]*Ya te enviamos \*?Pico de ejemplo\*?\. Acepta[\s\S]*Lo demás de tu pedido también está entregado/ : /^🎁 [\s\S]*Pico de ejemplo/);
        assert.doesNotMatch(end.body, /borramos el acceso|deleted the access/);
        assert.ok(await until(() => mails('cliente').length > sent)); assert.match(mails('cliente').at(-1), lang === 'ES' ? /Te lo enviamos como regalo/ : /We sent it as a gift/);
    }
});

test('lo que falta se cuenta por separado; y si el regalo ya no llega a tiempo no se le promete', async () => {
    const pico = api.offers.find((o) => o.offer_id === OFFERS.pico);
    api.players = { Ana: { status: 'not_added' } };
    const id = await order([PAVOS, BOOK, gift('pico')]);
    await move(id, 'processing'); await settled(id, 'processing'); await access(id);
    await hand(id, [(await items(id))[0].id]);
    const [m] = await partials(id);
    assert.match(m, /⏳ \*Aún falta:\* \*?Otra cosa\*?\. Seguimos con eso[^\n]*\n\n⏳ \*Aún falta:\* \*?Pico de ejemplo\*?\. Sale solo al cumplir/);
    // Se quedó sin tiempo mientras esperaba: su página ya lo dice.
    for (const [lang, no, yes] of [['ES', /Sale solo/, /⚠️ \*?Pico de ejemplo\*? puede salir de la tienda antes de que podamos enviártelo\. Escríbenos aquí/], ['EN', /on its own/, /⚠️ \*?Pico de ejemplo\*? may leave the shop/]]) {
        api.players = { Beto: { status: 'not_added' } };
        const two = await order([PAVOS, gift('pico', 'Beto')], { lang });
        await move(two, 'processing'); await settled(two, 'processing');
        await pool.query("UPDATE supplier_orders SET info = info || jsonb_build_object('leaves', NOW() + INTERVAL '30 hours') WHERE order_id = $1", [two]);
        await hand(two, [(await items(two))[0].id]);
        const [t] = await partials(two);
        assert.match(t, yes); assert.doesNotMatch(t, no);
    }
    assert.ok(pico);
});

test('LAN y LAS: se dice cuál se entregó, y la que falta se pide en vez de «seguimos con eso»', async () => {
    const rp = (server) => ({ product_id: 'lol-1380-rp', name: '1,380 RP', price: 40, quantity: 1, details: { server } });
    api.players = { Ana: { status: 'not_added' } };
    const id = await order([rp('LAN'), rp('LAS'), gift('pico')]);
    await move(id, 'processing'); await settled(id, 'processing');
    const t = await token(id), sent = await post(`/orders/track/${t}/access`, { login: 'invocador', password: 'clave-de-prueba', items: ['lol-1380-rp@LAN'] });
    assert.equal(sent.http, 201, JSON.stringify(sent));
    const before = await page(id); assert.equal(before.accesses.length, 1);
    await hand(id, [(await items(id))[0].id]);
    const [m] = await partials(id);
    assert.match(m, /entregamos:\* 1,380 RP · LAN\. 🔒/); assert.match(m, /falta:\* \*?1,380 RP · LAS\*?\. Para seguir necesitamos el acceso a tu cuenta/);
    // La página que ya estaba abierta se entera de que ese acceso se borró: tiene que pedir el otro.
    assert.deepEqual((await page(id)).accesses, []);
});

test('deshacer le avisa al cliente, le pide otra vez su acceso y sus capturas ya no pueden salir en la reseña', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order([PAVOS, gift('pico')]);
    await move(id, 'processing'); await settled(id, 'processing'); await access(id);
    const [v] = await items(id);
    await hand(id, [v.id], { images: [shot(1)] });
    await pool.query("UPDATE orders SET customer_seen_at = NOW() - INTERVAL '1 hour', chat_emailed_at = NULL WHERE id = $1", [id]);
    const sent = mails('cliente').length;
    assert.equal((await hand(id, [v.id], { undo: true })).http, 200);
    const said = (await partials(id)).at(-1);
    assert.match(said, /^🙏 \*Nos adelantamos:\* todavía no te entregamos \*?800 V-Bucks\*?\. Para hacerlo necesitamos el acceso a tu cuenta\. Si ya lo habías enviado, se borró/);
    assert.ok(await until(() => mails('cliente').length > sent), 'también por correo');
    assert.equal((await page(id)).kind, 'access');
    await access(id); await hand(id, [v.id], { images: [shot(2)] });
    assert.deepEqual((await photos(id)).map((m) => m.meta?.delivery ?? false), [false, true]);
    api.players.Ana = { status: 'ready' }; await run(1); await api.work();
    await until(async () => (await state(id)) === 'delivered');
    const all = (await pool.query("SELECT id FROM order_messages WHERE order_id = $1 AND kind = 'image' AND sender = 'admin' ORDER BY id", [id])).rows.map((r) => Number(r.id));
    assert.equal((await page(id)).deliveryShot, all[1], 'la captura buena');
});

test('si se deshace justo mientras llega la foto del regalo, el pedido no se cierra sin los pavos', async () => {
    api.players = { Ana: { status: 'not_added' } }; api.receipt = jpg({ seed: 11 });
    const id = await order([PAVOS, gift('pico')]);
    await move(id, 'processing'); await settled(id, 'processing');
    const [v] = await items(id);
    await hand(id, [v.id]);
    let asks = 0, undone = null;
    api.on = ({ path }) => { if (path === '/receipt' && !asks++) return (async () => { undone = await hand(id, [v.id], { undo: true }); })(); };
    api.players.Ana = { status: 'ready' }; await run(1); await api.work();
    await until(async () => undone && (await chat(id)).some((m) => m.meta?.auto === 'partial'));
    api.on = null;
    assert.deepEqual([undone.http, await state(id), (await items(id))[0].done_at], [200, 'processing', null]);
    assert.match((await chat(id)).at(-1).body, /Ya te enviamos como regalo:\* Pico de ejemplo[\s\S]*resto de tu pedido/);
    assert.equal((await hand(id, [v.id])).delivered, true);
});

test('si algo falla después de guardar la entrega, sus capturas no se pierden y repetir termina de cerrar el pedido', async () => {
    const id = await order([PAVOS, gift('pico')]);
    await move(id, 'processing'); await settled(id, 'processing'); await api.work();
    await until(async () => (await partials(id)).length);
    const [v] = await items(id), query = pool.query;
    pool.query = function (sql, ...a) { if (/^SELECT id, order_id, status, lang, proof_key, delivered_at/.test(sql)) throw new Error('corte de prueba'); return query.call(this, sql, ...a); };
    let r; try { r = await hand(id, [v.id], { images: [shot(5)] }); } finally { pool.query = query; }
    assert.deepEqual([r.http, r.delivered, await state(id)], [200, false, 'processing']);
    const key = (await pool.query("SELECT image_key AS k FROM order_messages WHERE order_id = $1 AND kind = 'image' AND sender = 'admin'", [id])).rows[0].k;
    assert.ok(readdirSync(join(dir, 'uploads'), { recursive: true }).some((f) => String(f).replaceAll('\\', '/').endsWith(key.split('/').at(-1))), 'la captura sigue guardada');
    assert.equal((await hand(id, [v.id])).again, true);
    assert.equal(await state(id), 'delivered');
});

test('Club con código, pavos y un regalo: «Deshacer» no toca el Club, su tarjeta sigue y el pedido se cierra solo', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order([CREW, PAVOS, gift('pico')]);
    await move(id, 'processing'); await settled(id, 'processing');
    await crewCode(id, 'KS-TEST-BBBB-0001');
    const [c, v] = await items(id);
    assert.ok((await page(id)).club.byCode, 'todavía le toca canjearlo');
    assert.equal((await call(`/admin/orders/${id}/messages`, { admin: true })).club, null, 'al panel ya no le pide otro código');
    await hand(id, [v.id]);
    assert.equal((await hand(id, [c.id, v.id], { undo: true })).http, 200);
    assert.deepEqual((await items(id)).map((i) => !!i.done_at), [true, false, false]);
    assert.equal((await hand(id, [c.id], { undo: true })).http, 409);
    await hand(id, [v.id]);
    api.players.Ana = { status: 'ready' }; await run(1); await api.work();
    await until(async () => (await state(id)) === 'delivered');
    assert.equal(await state(id), 'delivered');
});

test('Club y un regalo que se envió a mano: puede elegir cómo activarlo, y los dos botones funcionan', async () => {
    api.players = { Ana: { status: 'ready' } }; api.code = () => 'item_not_available';
    const id = await order([CREW, gift('pico')]);
    await move(id, 'processing');
    await pool.query("UPDATE supplier_orders SET status = 'held', reason = 'prueba', wake_at = NULL WHERE order_id = $1", [id]);
    api.code = null;
    assert.equal((await page(id)).club.option, false);
    assert.equal((await choose(id, 'code')).http, 409, 'con el regalo por hacer se activa con su cuenta');
    await hand(id, [(await items(id))[1].id]);
    assert.equal((await page(id)).club.option, true);
    for (const c of ['code', 'access']) assert.deepEqual([(await choose(id, c)).http, (await page(id)).club.choice], [200, c]);
    // Activado a mano, sin código: ya no se le ofrece elegir.
    api.players = { Beto: { status: 'not_added' } };
    const two = await order([CREW, gift('pico', 'Beto')]);
    await move(two, 'processing'); await settled(two, 'processing');
    await hand(two, [(await items(two))[0].id]);
    assert.equal((await page(two)).club, null);
    assert.equal((await choose(two, 'access')).http, 409);
    assert.ok((await items(two))[0].done_at);
});

test('el código del Club es lo último: el pedido se cierra con la foto del regalo', async () => {
    api.receipt = jpg({ seed: 12 });
    const id = await order([CREW, gift('pico')]);
    await move(id, 'processing'); await settled(id, 'processing'); await api.work();
    await until(async () => (await partials(id)).length);
    assert.equal((await crewCode(id, 'KS-TEST-CCCC-0001')).delivered, true);
    assert.deepEqual([await state(id), (await photos(id)).length], ['delivered', 1]);
});

const lastMail = (n) => until(() => mails('cliente').length > n && mails('cliente').at(-1).replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '));
const ended = async (id) => until(async () => (await chat(id)).find((m) => m.meta?.auto === 'delivered')?.body);
const RP = (server) => ({ product_id: 'lol-1380-rp', name: '1,380 RP', price: 40, quantity: 1, details: { server } });

test('dos regalos: al salir el último, el aviso nombra solo ese (del otro ya se le avisó)', async () => {
    api.players = { Ana: { status: 'waiting_friendship', readyAt: Date.now() + 30 * H }, Beto: { status: 'ready' } };
    const id = await order([PAVOS, gift('pico'), gift('gesto', 'Beto')]);
    await move(id, 'processing'); await until(async () => (await rows(id)).every((r) => r.status === 'processing')); await access(id);
    await hand(id, [(await items(id))[0].id]);
    await api.finish(api.orders.find((o) => o.items.some((i) => i.offer_id === OFFERS.gesto)), null, 'sent');
    assert.ok(await until(async () => (await partials(id)).some((m) => /Gesto de ejemplo\. Acéptalo/.test(m))), 'del primero ya se le avisó');
    api.players.Ana = { status: 'ready' }; await run(1); await api.work();
    const end = await ended(id);
    assert.match(end, /Ya te enviamos \*?Pico de ejemplo\*?\. Acepta el regalo/); assert.doesNotMatch(end, /Gesto/);
});

test('con dos cuentas en el pedido: al deshacer se pide otra vez la que se borró, aunque la otra siga guardada', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order([RP('LAN'), RP('LAS'), gift('pico')]);
    await move(id, 'processing'); await settled(id, 'processing');
    const t = await token(id);
    for (const s of ['LAN', 'LAS']) assert.equal((await post(`/orders/track/${t}/access`, { login: `cuenta${s}`, password: 'clave-de-prueba', items: [`lol-1380-rp@${s}`] })).http, 201);
    const [a] = await items(id);
    await hand(id, [a.id]);
    const [m] = await partials(id);
    assert.doesNotMatch(m, /necesitamos el acceso/, 'la de LAS ya la tenemos'); assert.equal((await page(id)).accesses.length, 1);
    await hand(id, [a.id], { undo: true });
    assert.match((await partials(id)).at(-1), /todavía no te entregamos \*1,380 RP · LAN\*\. Para hacerlo necesitamos el acceso a tu cuenta/);
    const back = await post(`/orders/track/${t}/access`, { login: 'cuentaLAN', password: 'clave-de-prueba', items: ['lol-1380-rp@LAN'] });
    assert.equal(back.http, 201); assert.match((await chat(id)).at(-1).body, /Recibimos/); assert.equal((await page(id)).accesses.length, 2);
});

test('el código del Club no da por enviada la cuenta de otro juego', async () => {
    const POKE = { product_id: 'pokecoins-550', name: '550 Pokemonedas', price: 20, quantity: 1, details: null };
    const id = await order([CREW, POKE]);
    await move(id, 'processing');
    const send = async (item) => post(`/orders/track/${await token(id)}/access`, { login: 'cliente@example.com', password: 'clave-de-prueba', items: [item] });
    assert.equal((await send('club-turquia')).http, 201);
    assert.match((await until(async () => (await chat(id)).find((m) => m.meta?.auto === 'access'))).body, /550 Pokemonedas/);
    assert.equal((await crewCode(id, 'KS-TEST-DDDD-0001')).delivered, false);
    assert.deepEqual((await page(id)).accesses, [], 'el del Club ya no hace falta');
    assert.equal((await send('pokecoins-550')).http, 201);
    const said = await until(async () => { const l = (await chat(id)).filter((m) => m.meta?.auto === 'access'); return l.length > 1 && l.at(-1).body; });
    assert.doesNotMatch(said, /de nuevo|otra vez/);
    // Con los pavos es la misma cuenta: sigue valiendo.
    const two = await order([CREW, PAVOS]);
    await move(two, 'processing'); await post(`/orders/track/${await token(two)}/access`, { login: 'cliente@example.com', password: 'clave-de-prueba', items: ['club-turquia'] });
    await crewCode(two, 'KS-TEST-DDDD-0002');
    assert.equal((await page(two)).accesses.length, 1);
});

test('si falta que elija cómo activar su Club, se le dice; y deshacer un Club ya enviado con código explica por qué no', async () => {
    api.players = { Ana: { status: 'ready' } };
    for (const lang of ['ES', 'EN']) {
        const id = await order([CREW, gift('pico')], { lang });
        await move(id, 'processing');
        await pool.query("UPDATE supplier_orders SET status = 'held', reason = 'prueba', wake_at = NULL WHERE order_id = $1", [id]);
        await hand(id, [(await items(id))[1].id]);
        assert.match((await partials(id)).at(-1), lang === 'ES' ? /Elige en la página de tu pedido cómo activar tu Club: con un código o con tu cuenta\.$/ : /Choose on your order page how to activate your Crew: with a code or with your account\.$/);
    }
    api.players = { Beto: { status: 'not_added' } };
    const two = await order([CREW, gift('pico', 'Beto')]);
    await move(two, 'processing'); await settled(two, 'processing'); await crewCode(two, 'KS-TEST-EEEE-0001');
    const r = await hand(two, [(await items(two))[0].id], { undo: true });
    assert.equal(r.http, 409); assert.match(r.error, /ya se entregó con un código/);
});

test('el regalo que el panel rechazó por falta de tiempo no se promete', async () => {
    for (const code of ['cannot_deliver_in_time', 'item_not_in_shop']) {
        api.players = { Ana: { status: 'not_added' } };
        api.on = ({ method, path }) => (method === 'POST' && path === '/orders' ? api.fail(409, code, 'No.') : undefined);
        const id = await order([PAVOS, gift('pico')]);
        await move(id, 'processing');
        await until(async () => (await last(id)).status === 'held' || (await run(1), false));
        api.on = null;
        await hand(id, [(await items(id))[0].id]);
        const m = (await partials(id)).at(-1);
        assert.match(m, /⚠️ \*?Pico de ejemplo\*? puede salir de la tienda[\s\S]*Escríbenos aquí/, code); assert.doesNotMatch(m, /Seguimos con eso|Sale solo/);
    }
});

test('Gamepass y Nitro marcados a mano: se dice que Roblox tarda y que el link vence, y al final no se repite un link vencido', async () => {
    const PASS = { product_id: 'gamepass-1000', name: '1.000 Robux', price: 40, quantity: 1, details: null }, NITRO = { product_id: 'discord-nitro-boost-3-meses', name: 'Discord Nitro de 3 meses', price: 30, quantity: 1, details: null };
    for (const lang of ['ES', 'EN']) {
        const who = `Ana${lang}`; api.players = { [who]: { status: 'not_added' } };
        const id = await order([PASS, PAVOS, gift('pico', who)], { lang });
        await move(id, 'processing'); await settled(id, 'processing');
        const [p, v] = await items(id);
        await hand(id, [p.id]);
        const m = (await partials(id)).at(-1);
        assert.match(m, lang === 'ES' ? /^🎟️ \*Ya compramos tu Gamepass\*[^\n]*unos 5 días/ : /^🎟️ \*We bought your Gamepass\*[^\n]*about 5 days/); assert.doesNotMatch(m, /Ya te entregamos|Already delivered/);
        await hand(id, [v.id]);
        const two = await order([NITRO, gift('pico', who)], { lang });
        await move(two, 'processing'); await settled(two, 'processing');
        const r = await hand(two, [(await items(two))[0].id], { link: 'https://promos.discord.gg/abcDEF123' });
        assert.equal(r.http, 200, JSON.stringify(r)); assert.match((await partials(two)).at(-1), lang === 'ES' ? /vale 24 horas/ : /valid for 24 hours/);
        const n = mails('cliente').length;
        api.players[who] = { status: 'ready' }; await run(1); await api.work();
        const end = await ended(two); assert.match(end, /Pico de ejemplo/); assert.doesNotMatch(end, /24 h/);
        await until(async () => (await state(id)) === 'delivered' && (await state(two)) === 'delivered');
        assert.ok(await lastMail(n + 1)); for (const h of mails('cliente').slice(n)) assert.doesNotMatch(h.replace(/<[^>]+>/g, ' '), /24 h/);
    }
});

test('el correo que quedó citado no sale si mientras tanto el pedido se entregó', async () => {
    const { sweepChatNotices } = await import('../src/lib/chatNotice.js');
    api.players = { Ana: { status: 'not_added' } };
    const id = await order([PAVOS, gift('pico')]);
    await move(id, 'processing'); await settled(id, 'processing');
    // Hace poco ya le llegó otro correo del chat: este se cita para dentro de un rato.
    await pool.query("UPDATE orders SET customer_seen_at = NOW() - INTERVAL '1 hour', chat_emailed_at = NOW() - INTERVAL '10 minutes' WHERE id = $1", [id]);
    await hand(id, [(await items(id))[0].id]);
    await until(async () => (await pool.query('SELECT chat_notice_at AS t FROM orders WHERE id = $1', [id])).rows[0].t);
    const n = mails('cliente').length;
    api.players.Ana = { status: 'ready' }; await run(1); await api.work();
    await ended(id); await lastMail(n);
    const after = mails('cliente').length;
    await pool.query("UPDATE orders SET chat_emailed_at = NOW() - INTERVAL '2 hours', chat_notice_at = NOW() - INTERVAL '1 minute' WHERE id = $1", [id]);
    await pool.query("UPDATE order_messages SET created_at = NOW() - INTERVAL '1 hour' WHERE order_id = $1", [id]);
    await sweepChatNotices(); await sleep(150);
    assert.equal(mails('cliente').length, after);
    assert.equal((await pool.query('SELECT chat_notice_at AS t FROM orders WHERE id = $1', [id])).rows[0].t, null);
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

/* ── Varios regalos en un mismo pedido del panel ── */
const FULL = ['pico', 'gesto'];
test('juntos por jugador: un pedido del panel para cada uno, y se entrega cuando llega todo', async () => {
    const id = await order([gift('pico'), gift('traje', 'Beto'), gift('gesto', 'ana'), gift('hoy')]);
    await both(id);
    assert.deepEqual(api.orders.map((o) => [o.player.name, o.items.length]).sort(), [['Ana', 3], ['Beto', 1]]);
    assert.equal(new Set((await rows(id)).map((r) => r.reference)).size, 4);
    // Con avisos o sin ellos, los tres se preguntan de una sola vez.
    api.calls.length = 0;
    await run(1);
    assert.equal(api.calls.filter((c) => c.method === 'GET' && c.path.startsWith('/orders/')).length, 2);
    await api.work();
    await until(async () => (await state(id)) === 'delivered');
    assert.equal(made().length, 0, 'nada se volvió a pedir');
    assert.equal((await rows(id)).filter((r) => r.status === 'completed').length, 4);
});

test('el panel rechaza un objeto: ese queda para el equipo y el otro sale igual', async () => {
    const no = {
        item_not_in_shop: [{ offer_id: OFFERS.pico }, /ya no está en la tienda/], price_changed: [{ offer_id: OFFERS.pico, price_vbucks: 900 }, /está cambiando/],
        cannot_deliver_in_time: [{ offer_ids: [OFFERS.pico] }, /Sale de la tienda antes/], invalid_request: [{}, /no aceptó el regalo/],
    };
    for (const [code, [details, reason]] of Object.entries(no)) {
        await pool.query('TRUNCATE orders, supplier_orders RESTART IDENTITY CASCADE');
        G.clearGiftCache(); api.orders.length = 0;
        api.on = ({ method, path, body }) => (method === 'POST' && path === '/orders' && body.items.some((i) => i.offer_id === OFFERS.pico) ? api.fail(code === 'invalid_request' ? 400 : 409, code, 'Texto de la API.', details)
            : path === '/customers/check' ? { status: 200, json: { status: 'waiting_friendship', items: [{ offer_id: OFFERS.pico, deliverable: false, reason: 'leaves_before_delivery' }] } } : undefined);
        const id = await order(FULL.map((k) => gift(k)));
        await move(id, 'processing');
        await until(async () => { const rs = await rows(id); return (rs[0]?.status === 'held' && rs[1].status === 'processing') || (await run(1), false); });
        const [a, b] = await rows(id);
        assert.deepEqual([code, a.status, b.status, api.orders.length, api.orders[0]?.items.map((i) => i.offer_id)], [code, 'held', 'processing', 1, [OFFERS.gesto]]);
        assert.match(a.reason, reason, code);
    }
});

test('detener uno de dos: el otro sigue, aunque el panel cancele el pedido completo', async () => {
    for (const partial of [false, true]) {
        api.players = { Ana: { status: 'not_added' } };
        api.partial = partial; api.orders.length = 0;
        const id = await order(FULL.map((k) => gift(k)));
        const [a] = await both(id);
        await pool.query("UPDATE supplier_orders SET created_at = NOW() - INTERVAL '40 hours' WHERE order_id = $1", [id]); // llevaba tiempo esperando
        await pool.query("UPDATE supplier_config SET value = '{\"on\": false}' WHERE key = 'gifts'"); // y apagado: ya estaba pedido
        const before = alerts().length;
        const r = await post(`/admin/gifts/orders/${id}/stop`, { row: Number(a.id) }, { admin: true });
        assert.deepEqual([r.http, r.stopped], [200, 1]);
        await until(async () => (await rows(id))[1].status === 'processing' && (partial || api.orders.length === 2));
        await run(2);
        const [x, y] = await rows(id);
        assert.deepEqual([x.status, x.reason, y.status], ['held', 'Lo detuviste: ya no saldrá solo.', 'processing']);
        assert.deepEqual(api.orders.map((o) => o.items.map((i) => i.status)), partial ? [['cancelled', 'queued']] : [['cancelled', 'cancelled'], ['queued']]);
        assert.equal(api.orders.at(-1).items.at(-1).offer_id, OFFERS.gesto);
        assert.equal(new Set(api.orders.map((o) => o.external_id)).size, api.orders.length);
        assert.equal(alerts().length, before, 'nadie recibe un aviso por eso');
        // Y se le puede volver a enviar el que se detuvo.
        assert.equal((await again(id, x)).queued, 1);
        await until(async () => (await last(id)).status === 'processing');
        await pool.query("UPDATE supplier_config SET value = '{\"on\": true}' WHERE key = 'gifts'");
        api.players.Ana = { status: 'ready' };
        await api.work();
        await until(async () => (await state(id)) === 'delivered');
    }
});

test('detenerlos todos, cancelar o reembolsar: ninguno se vuelve a pedir, ni con el motor en marcha', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const acts = {
        stop: (id) => post(`/admin/gifts/orders/${id}/stop`, {}, { admin: true }), refunded: (id) => refund(id), cancelled: (id) => move(id, 'cancelled'),
        delivered: (id) => move(id, 'delivered', { accept: ['gift_waiting'] }),
    };
    for (const [what, act] of Object.entries(acts)) {
        const id = await order([...FULL, 'traje'].map((k) => gift(k))), num = n;
        await both(id);
        const made0 = made().length;
        api.on = ({ path }) => (path.startsWith('/orders/') ? sleep(60) : undefined);
        const spin = setInterval(() => { void pool.query('UPDATE supplier_orders SET wake_at = NOW() WHERE order_id = $1 AND wake_at IS NOT NULL', [id]).then(() => G.giftKick()); }, 150);
        const r = await act(id);
        clearInterval(spin); api.on = null;
        assert.equal(r.http, 200, `${what}: ${JSON.stringify(r)}`);
        await run(3);
        assert.deepEqual([what, (await rows(id)).map((x) => x.status), made().length - made0], [what, Array(3).fill(what === 'stop' ? 'held' : 'cancelled'), 0]);
        assert.ok(api.orders.at(-1).items.every((i) => i.status === 'cancelled'), what);
        assert.ok(!alerts().some((a) => a.includes(`#${num} `)), `${what}: sin avisos`);
    }
});

test('sin respuesta al pedir dos: la repetición es idéntica, y si uno se detiene ya no se repite con él', async () => {
    let mode = 'cut';
    api.on = ({ method, path }) => (method === 'POST' && path === '/orders' && mode ? mode : undefined);
    const id = await order(FULL.map((k) => gift(k)));
    await move(id, 'processing');
    await until(async () => made().length === 1 && (await rows(id)).every((r) => r.info.unsure));
    await run(1);
    assert.equal(new Set(made().map((c) => JSON.stringify(c.body))).size, 1);
    assert.equal(made().length, 2, 'una sola petición por vuelta para los dos');
    const [a] = await rows(id), stop = () => post(`/admin/gifts/orders/${id}/stop`, { row: Number(a.id) }, { admin: true });
    assert.equal((await stop()).http, 409, 'aún podría estar llegando');
    mode = '';
    await run(2);
    assert.equal(made().length, 2, 'no se repite con el que se detuvo');
    await pool.query(`UPDATE supplier_orders SET info = info || jsonb_build_object('posted', NOW() - INTERVAL '2 minutes') WHERE order_id = $1`, [id]);
    await run(3);
    const [x, y] = await rows(id);
    assert.deepEqual([x.status, y.status, api.orders.map((o) => o.items.map((i) => i.offer_id))], ['held', 'processing', [[OFFERS.gesto]]]);
    assert.equal(api.orders[0].external_id, made()[0].body.external_id, 'mismo número: el panel notaría la petición vieja');
});

test('el pedido de dos entró sin respuesta y uno se detuvo: se cancela allá y el otro se pide de nuevo', async () => {
    let first = true;
    api.partial = false; // un panel que cancela el pedido completo
    api.players = { Ana: { status: 'not_added' } };
    api.on = ({ method, path }) => { if (method === 'POST' && path === '/orders' && first) { first = false; return 'cut-after'; } };
    const id = await order(FULL.map((k) => gift(k)));
    await move(id, 'processing');
    await until(async () => { const rs = await rows(id); return rs.length === 2 && rs.every((r) => r.info.unsure); });
    const [a] = await rows(id);
    assert.equal((await post(`/admin/gifts/orders/${id}/stop`, { row: Number(a.id) }, { admin: true })).http, 200);
    await until(async () => api.orders.length === 2 && (await rows(id))[1].status === 'processing');
    assert.deepEqual(api.orders.map((o) => o.items.map((i) => [i.offer_id, i.status])), [[[OFFERS.pico, 'cancelled'], [OFFERS.gesto, 'cancelled']], [[OFFERS.gesto, 'queued']]]);
    assert.equal((await rows(id))[0].status, 'held');
});

test('fallaron los dos: reintentar uno no vuelve a enviar el otro', async () => {
    const id = await order(FULL.map((k) => gift(k)));
    await both(id);
    for (const k of FULL) await api.finish(api.orders[0], OFFERS[k], 'failed', k === 'gesto' ? { needs_check: true } : {});
    await until(async () => (await rows(id)).every((r) => ['failed', 'held'].includes(r.status)));
    assert.equal((await again(id, (await rows(id))[0])).queued, 1);
    await settled(id, 'processing');
    assert.ok(!api.calls.some((c) => c.path.endsWith('/retry')));
    assert.deepEqual(api.orders.map((o) => o.items.map((i) => [i.offer_id, i.status])), [[[OFFERS.pico, 'failed'], [OFFERS.gesto, 'failed']], [[OFFERS.pico, 'queued']]]);
});

test('usuario equivocado en los dos: con «también los demás» salen juntos; sin eso, solo el elegido', async () => {
    api.players = { Mal: null, Bien: { status: 'not_added' }, Otra: { status: 'not_added' } };
    const id = await order(FULL.map((k) => gift(k, 'Mal'))), num = n;
    await move(id, 'processing');
    await until(async () => (await rows(id)).filter((r) => r.status === 'held').length === 2);
    await sleep(120);
    assert.equal(alerts().filter((a) => a.includes(`#${num} `)).length, 1, 'un solo aviso por lo mismo');
    assert.equal((await again(id, (await rows(id))[0], { uid: 'Bien', server: 'epic', all: true })).queued, 2);
    await until(async () => (await rows(id)).filter((r) => r.status === 'processing').length === 2);
    assert.deepEqual(api.orders.map((o) => [o.player.name, o.items.length]), [['Bien', 2]]);
    // Ya en la cola: se corrige solo uno, y el otro sigue con el usuario que tenía.
    const live = async () => (await rows(id)).filter((r) => r.status === 'processing');
    assert.equal((await again(id, (await live())[0], { uid: 'Otra', server: 'epic' })).queued, 1);
    await until(async () => (await live()).length === 2 && api.orders.length === 3);
    assert.deepEqual((await live()).map((r) => [r.product_id, r.user_id]).sort(), [[OFFERS.gesto, 'Bien'], [OFFERS.pico, 'Otra']].sort());
    // Y ahora los dos, desde la cola: vuelven a quedar en un solo pedido.
    api.players.Final = { status: 'not_added' };
    const g = (await live()).find((r) => r.product_id === OFFERS.gesto);
    assert.equal((await again(id, g, { uid: 'Otra', server: 'epic', all: true })).queued, 1);
    await until(async () => (await live()).length === 2 && (await live()).every((r) => r.user_id === 'Otra'));
    assert.equal((await again(id, (await live())[0], { uid: 'Final', server: 'epic', all: true })).queued, 2);
    await until(async () => (await live()).length === 2 && api.orders.at(-1).player.name === 'Final');
    assert.deepEqual(api.orders.at(-1).items.map((i) => i.offer_id).sort(), [OFFERS.pico, OFFERS.gesto].sort());
    assert.ok(api.orders.slice(0, -1).every((o) => o.status === 'cancelled'));
});

test('ya es amigo, pero sin cupo hoy: no molesta al equipo, y al cliente se le dice si de verdad va a esperar', async () => {
    api.players = { Ana: { status: 'unavailable' } };
    const id = await order(FULL.map((k) => gift(k))), num = n, mine = () => alerts().filter((a) => a.includes(`#${num} `));
    await both(id); await run(2);
    assert.equal((await chat(id)).filter((m) => m.meta?.auto === 'gift_wait').length, 0);
    await pool.query("UPDATE supplier_orders SET sent_at = NOW() - INTERVAL '15 minutes'");
    await run(3); await sleep(120);
    assert.equal(mine().length, 0);
    const said = (await chat(id)).filter((m) => m.meta?.auto === 'gift_wait');
    assert.equal(said.length, 1); assert.match(said[0].body, /siguen en la cola[\s\S]*Tenemos muchos pedidos/);
});

const complete = (n) => Array.from({ length: n }, (_, i) => ({ name: `Tienda000${i + 1}`, friendship: 'complete', ready_at: null, problem: '', missing_vbucks: 0 }));
const waits = async (id) => (await chat(id)).filter((m) => m.meta?.auto === 'gift_wait').map((m) => m.body);
const later15 = () => pool.query("UPDATE supplier_orders SET sent_at = NOW() - INTERVAL '15 minutes'");
const setInfo = (o) => pool.query("UPDATE supplier_orders SET info = info || $1::jsonb", [JSON.stringify(o)]);

test('sus bots ya usaron sus envíos: se le dice por qué y a qué hora se libera otro; si esa hora pasa, se le dice la nueva', async () => {
    const at = Date.now() + 3 * H;
    api.players = { Ana: { status: 'unavailable', readyAt: at, friends: complete(1) } };
    const id = await order(), num = n; await move(id, 'processing'); await settled(id, 'processing');
    let said = await until(async () => { const w = await waits(id); return w.length && w; }); // enseguida: ya se sabe que faltan horas
    await later15(); await run(3); said = await waits(id);
    assert.equal(said.length, 1);
    assert.match(said[0], /Tenemos muchos pedidos y el bot que agregaste ya no tiene envíos: Fortnite permite \*5 regalos cada 24 horas\*[\s\S]*Solo tienes \*1 de nuestros 30 bots\*/);
    assert.ok(said[0].includes(`Se libera otro *${limaWhen(at)}* (hora de Perú)`), said[0]);
    // Aunque el panel cambie la hora antes de que llegue, no se le escribe otra vez.
    api.players.Ana.readyAt = Date.now() + 5 * H; await run(3); assert.equal((await waits(id)).length, 1);
    // Pasó la hora y otro pedido usó ese envío.
    await setInfo({ toldAt: new Date(Date.now() - 10 * 60_000).toISOString() }); await run(3);
    said = await waits(id); assert.equal(said.length, 2);
    assert.match(said[1], /Disculpa la espera:/); assert.ok(said[1].includes(limaWhen(api.players.Ana.readyAt)), said[1]);
    assert.equal(alerts().filter((a) => a.includes(`#${num} `)).length, 0, 'sale solo: el equipo no tiene que hacer nada');
    for (let i = 0; i < 4; i++) { await setInfo({ toldAt: new Date(Date.now() - 10 * 60_000).toISOString() }); await run(1); }
    assert.equal((await waits(id)).length, 4, 'como mucho cuatro');
});

test('al que solo se le dijo «no podemos enviarte» (antes del 27 dic) se le explica una vez; le toca al equipo: sin hora ni detalles', async () => {
    api.players = { Ana: { status: 'unavailable', friends: complete(2) } };
    const id = await order(); await move(id, 'processing'); await settled(id, 'processing');
    await later15(); await setInfo({ told: 4 }); await run(3);
    assert.equal((await waits(id)).length, 0, 'sin un motivo nuevo no se repite');
    api.players = { Ana: { status: 'unavailable', owner: [{ ...complete(1)[0], problem: 'vbucks', missing_vbucks: 900 }] } }; await run(3);
    let said = await waits(id); assert.equal(said.length, 1);
    assert.match(said[0], /Estamos preparando el bot que agregaste[\s\S]*Nuestro equipo ya está avisado/); assert.doesNotMatch(said[0], /900|recarg|24 horas|\d:\d\d/);
    // Se arregló y ahora sí es el límite del día: ya hay una hora que decirle.
    api.players = { Ana: { status: 'unavailable', readyAt: Date.now() + 2 * H, friends: complete(2) } }; await run(3); await run(2);
    said = await waits(id); assert.equal(said.length, 2); assert.match(said[1], /los bots que agregaste ya no tienen envíos[\s\S]*Se libera otro/); assert.doesNotMatch(said[1], /Disculpa/);
});

test('salen unos y falta uno: el mismo aviso dice por qué y desde cuándo puede salir, sin repetirlo en otro', async () => {
    const at = Date.now() + 16 * H, wait = { name: 'Tienda0009', friendship: 'waiting', ready_at: new Date(Date.now() + 40 * H).toISOString(), problem: '', missing_vbucks: 0 };
    api.players = { Ana: { status: 'unavailable', readyAt: at, friends: [...complete(1), wait, wait] } };
    const names = ['pico', 'gesto', 'traje'], id = await order(names.map((g) => gift(g, 'Ana')));
    api.code = (i) => (i.offer_id === OFFERS.traje ? 'no_slots' : '');
    await move(id, 'processing'); await until(async () => { const rs = await rows(id); return rs.length === 3 && rs.every((r) => r.status === 'processing'); });
    const partial = async () => (await chat(id)).filter((m) => m.meta?.auto === 'partial').map((m) => m.body);
    await api.finish(api.orders[0], OFFERS.pico, 'sent'); await until(async () => (await rows(id)).some((r) => r.status === 'completed')); await run(2);
    assert.equal((await partial()).length, 0, 'el siguiente está por salir: se avisa de los dos juntos');
    await api.finish(api.orders[0], OFFERS.gesto, 'sent'); await until(async () => (await partial()).length); await run(2);
    const [two] = await partial(); assert.equal((await partial()).length, 1);
    assert.match(two, /Ya te enviamos como regalo:\* Pico de ejemplo, Gesto de ejemplo\.[\s\S]*Falta \*[^*]+\*\. Tenemos muchos pedidos y el bot que cumplió sus 48 horas ya no tiene envíos/);
    assert.ok(two.includes(`Se libera otro *${limaWhen(at)}* (hora de Perú)`), two); assert.match(two, /Tienes \*3 de nuestros 30 bots\*/);
    await later15(); await run(3); assert.equal((await waits(id)).length, 0, 'ya se le explicó');
    const g = (await post(`/orders/track/token_de_prueba_${n}/gift`, {})).gift[0]; assert.equal(g.added, 3);
    api.code = null;
});

test('se libera otro envío cuando el objeto ya no estará en la tienda: no se le promete, y el equipo se entera a tiempo', async () => {
    api.players = { Ana: { status: 'unavailable', readyAt: Date.now() + 20 * H, friends: complete(1) } };
    const id = await order(), num = n, mine = () => alerts().filter((a) => a.includes(`#${num} `)); await move(id, 'processing'); await settled(id, 'processing');
    api.orders[0].items[0].leaves_at = new Date(Date.now() + 6 * H).toISOString();
    await later15(); await run(3); await until(() => mine().length); await run(2); await sleep(80);
    assert.equal(mine().length, 1); assert.match(mine()[0], /no pueden enviarlo hasta .* y sale de la tienda .*devuélvele su dinero\./);
    const said = (await waits(id)).slice(1); assert.equal(said.length, 1); // el primero le dio una hora: ya no vale
    assert.match(said[0], /podría irse de la tienda antes de que se libere otro: nuestro equipo ya está avisado/); assert.doesNotMatch(said[0], /Se libera otro \*/);
    const g = (await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift[0];
    assert.deepEqual([g.status, g.readyAt, g.message, g.slotLate], ['unavailable', null, '', true]);
});

const leaves = (x, h) => { const i = api.orders[0].items.find((y) => y.offer_id === OFFERS[x]); i.leaves_at = new Date(Date.now() + h * H).toISOString(); };
const young = (h) => ({ name: 'Tienda0008', friendship: 'waiting', ready_at: new Date(Math.floor(Date.now() / 1000) * 1000 + h * H).toISOString(), problem: '', missing_vbucks: 0 });

test('faltan dos y los dos salen de la tienda antes del próximo envío: se dice igual que con uno', async () => {
    api.players = { Ana: { status: 'unavailable', readyAt: Date.now() + 20 * H, friends: complete(1) } };
    const id = await order(['pico', 'gesto', 'traje'].map((g) => gift(g, 'Ana'))), num = n;
    api.code = (i) => (i.offer_id === OFFERS.pico ? '' : 'no_slots');
    await move(id, 'processing'); await until(async () => { const rs = await rows(id); return rs.length === 3 && rs.every((r) => r.status === 'processing'); });
    leaves('gesto', 6); leaves('traje', 6); await api.finish(api.orders[0], OFFERS.pico, 'sent');
    const part = await until(async () => (await chat(id)).find((m) => m.meta?.auto === 'partial'));
    assert.match(part.body, /Faltan \*2 regalos\*[\s\S]*Alguno podría irse de la tienda antes de que se libere otro/); assert.doesNotMatch(part.body, /Se libera otro|\?tab=bots/);
    await run(2); await later15(); await run(3); await until(() => alerts().filter((a) => a.includes(`#${num} `)).length);
    assert.equal((await waits(id)).length, 0, 'ya se le dijo');
    const g = (await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift[0]; assert.deepEqual([g.readyAt, g.slotLate], [null, true]);
});

test('dos regalos y solo uno sale antes de la tienda: un mensaje, no uno por cada motivo', async () => {
    api.players = { Ana: { status: 'unavailable', readyAt: Date.now() + 20 * H, friends: complete(1) } };
    const id = await order([gift('pico', 'Ana'), gift('gesto', 'Ana')]); await move(id, 'processing');
    await until(async () => { const rs = await rows(id); return rs.length === 2 && rs.every((r) => r.status === 'processing'); });
    leaves('pico', 6); await later15(); await run(5);
    const said = (await waits(id)).filter((b) => /Alguno podría irse/.test(b)); assert.equal(said.length, 1);
    assert.ok((await waits(id)).length <= 2); assert.match((await waits(id)).at(-1), /Alguno podría irse/, 'no vuelve a prometer la hora');
});

test('otro bot cumple sus 48 horas antes de que se libere un envío: esa es la hora que se le da, en el chat y en la página', async () => {
    const y = young(3), at = Date.parse(y.ready_at);
    for (const p of [{ readyAt: Date.now() + 20 * H, friends: [...complete(1), y] }, { friends: [...complete(1), y] }]) {
        api.players = { Ana: { status: 'unavailable', ...p } };
        const id = await order(), num = n; await move(id, 'processing'); await settled(id, 'processing');
        const said = await until(async () => { const w = await waits(id); return w.length && w; });
        assert.match(said[0], /el bot que cumplió sus 48 horas no puede enviarlo ahora\.[\s\S]*Otro de los que agregaste cumple las suyas/); assert.ok(said[0].includes(`*${limaWhen(at)}* (hora de Perú)`), said[0]); assert.doesNotMatch(said[0], /recarg|Se libera/);
        const g = (await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift[0]; assert.deepEqual([g.status, Date.parse(g.readyAt), g.bots, g.added], ['waiting_friendship', at, 1, 2]);
        await later15(); await run(3); assert.equal((await waits(id)).length, 1);
        await move(id, 'refunded', { accept: ['gift_waiting', 'gift_sent', 'gift_check'] }); api.orders.length = 0;
    }
    const c = await check('Ana'); assert.equal(c.status, 'waiting_friendship'); assert.equal(Date.parse(c.readyAt), at);
});

test('quizá ya le llegó (needs_check): no se le pide al equipo que devuelva el dinero por falta de envíos', async () => {
    api.players = { Ana: { status: 'unavailable', readyAt: Date.now() + 20 * H, friends: complete(1) } };
    const id = await order(), num = n; await move(id, 'processing'); await settled(id, 'processing');
    Object.assign(api.orders[0].items[0], { needs_check: true, waiting_code: 'epic_unavailable' }); leaves('pico', 6);
    await later15(); await run(3); await sleep(60);
    assert.ok(!alerts().some((a) => a.includes(`#${num} `) && /no pueden enviarlo hasta/.test(a))); assert.equal((await waits(id)).filter((b) => /podría irse/.test(b)).length, 0);
});

test('el panel no lo acepta porque no habrá un envío libre a tiempo: al equipo y al cliente se les dice eso, no «48 horas»', async () => {
    api.players = { Ana: { status: 'unavailable', readyAt: Date.now() + 20 * H, friends: complete(1) } };
    const v = (await check('Ana', [OFFERS.hoy])); assert.deepEqual([v.items[0].ok, v.items[0].reason], [false, 'slots']);
    const id = await order([gift('hoy', 'Ana')]), num = n; await move(id, 'processing');
    const r = await settled(id, 'held'); assert.match(r.reason, /^Sus bots no pueden enviarlo hasta .* y sale de la tienda antes: /); assert.doesNotMatch(r.reason, /48 horas/);
    const said = await until(async () => { const w = await waits(id); return w.length && w; }); assert.equal(said.length, 1);
    assert.match(said[0], /el bot que agregaste ya no tiene envíos[\s\S]*podría irse de la tienda antes de que se libere otro: nuestro equipo ya está avisado/);
    assert.equal(alerts().filter((a) => a.includes(`#${num} `) && /no pueden enviarlo hasta/.test(a)).length, 1);
    // «Mi pedido» dice lo mismo que el chat, no «si ya nos tenías agregados, te llega hoy».
    const g = (await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift[0]; assert.deepEqual([g.status, g.slotLate, g.items[0].state, g.bots], ['unavailable', true, 'waiting', 1]);
    await post(`/admin/auto/orders/${id}/retry`, { row: Number(r.id) }, { admin: true }); await sleep(150); assert.equal((await waits(id)).length, 1, 'al reintentar no se le repite');
});

test('hay otro bot con envíos y sin pavos (o en descanso): al dueño se le pide eso, no que devuelva el dinero; al cliente, sin detalles', async () => {
    const rest = { ...complete(2)[1], problem: 'paused' };
    for (const [code, friends, must] of [['no_vbucks', complete(2), /Te toca recargar pavos en uno de los bots que agregó\. Sigue en la cola y sale solo después de eso/], ['account_unavailable', [...complete(1), rest], /Te toca quitarle el descanso a Tienda0002\./],
        ['no_vbucks', [...complete(1), young(12)], /Te toca recargar pavos en uno de los bots que agregó/]]) {
        api.players = { Ana: { status: 'unavailable', readyAt: Date.now() + 20 * H, friends } };
        api.offers.find((o) => o.offer_id === OFFERS.pico).leaves = Date.now() + 40 * H; G.clearGiftCache();
        const id = await order(), num = n, mine = () => alerts().filter((a) => a.includes(`#${num} `)); api.code = () => code;
        await move(id, 'processing'); await settled(id, 'processing'); leaves('pico', 6); await setInfo({ told: 0, toldWhy: null, toldN: null }); await later15(); await run(3); await until(() => mine().length); await run(2); await sleep(60);
        assert.equal(mine().length, 1, code); assert.match(mine()[0], must); assert.doesNotMatch(mine()[0], /devuélvele/);
        const said = (await waits(id)).at(-1); assert.match(said, /Estamos preparando/); assert.doesNotMatch(said, /recarg|pavos|descanso|podría irse|\d:\d\d/);
        const g = (await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift[0]; assert.deepEqual([g.status, g.readyAt, g.slotLate], ['unavailable', null, undefined]);
        api.code = null; await move(id, 'refunded', { accept: ['gift_waiting', 'gift_sent', 'gift_check'] }); api.orders.length = 0;
    }
});

test('el bot que cumple antes no tiene pavos para este objeto (el panel espera un envío libre): no se le promete esa hora', async () => {
    const at = Date.now() + 20 * H; api.players = { Ana: { status: 'unavailable', readyAt: at, friends: [...complete(1), young(3)] } }; api.code = () => 'no_slots';
    const id = await order(), num = n; await move(id, 'processing'); await settled(id, 'processing');
    const said = await until(async () => { const w = await waits(id); return w.length && w; }); assert.ok(said[0].includes(`Se libera otro *${limaWhen(at)}*`), said[0]); assert.doesNotMatch(said[0], /Otro de los que agregaste/);
    // Y si el objeto se va antes de ese envío, el equipo se entera.
    leaves('pico', 12); await later15(); await run(3); await until(() => alerts().some((a) => a.includes(`#${num} `) && /no pueden enviarlo hasta/.test(a))); api.code = null;
});

test('recién cumplidas las 48 h, unos salen ya y otros no: no se le dice «mañana» por los que están saliendo', async () => {
    const at = Date.now() + 23 * H; api.players = { Ana: { status: 'waiting_friendship', readyAt: Date.now() + 2 * H, friends: [young(2)] } };
    const id = await order(['pico', 'gesto', 'traje'].map((g) => gift(g, 'Ana'))); api.code = () => 'waiting_friendship';
    await move(id, 'processing'); await until(async () => { const rs = await rows(id); return rs.length === 3 && rs.every((r) => r.status === 'processing'); });
    for (const i of api.orders[0].items) i.next_attempt_at = new Date(Date.now() + 10_000).toISOString();
    await until(async () => (await waits(id)).length); assert.match((await waits(id))[0], /sal[a-z]+ solos? cuando se cumplan las 48 horas/);
    api.players = { Ana: { status: 'unavailable', first: [OFFERS.pico, OFFERS.gesto], readyAt: at, friends: complete(1) } };
    await pool.query("UPDATE supplier_orders SET sent_at = NOW() - INTERVAL '48 hours'"); await setInfo({ toldOn: new Date(Date.now() - 48 * H).toISOString() }); await run(4); await sleep(60);
    assert.equal((await waits(id)).length, 1, 'el panel está por intentarlo');
    // Lo intentó: salen dos y el tercero espera de verdad.
    for (const i of api.orders[0].items) delete i.next_attempt_at;
    api.code = (i) => (i.offer_id === OFFERS.traje ? 'no_slots' : '');
    await api.finish(api.orders[0], OFFERS.pico, 'sent'); await api.finish(api.orders[0], OFFERS.gesto, 'sent');
    const part = await until(async () => { const m = (await chat(id)).filter((x) => x.meta?.auto === 'partial'); return m.length && m; });
    assert.match(part.at(-1).body, /Falta \*[^*]+\*\. Tenemos muchos pedidos/); assert.ok(part.at(-1).body.includes(limaWhen(at))); await run(3); assert.equal((await waits(id)).length, 1); api.code = null;
});

test('el más barato puede salir antes desde otra cuenta: la fecha del más caro no lo da por perdido', async () => {
    api.players = { Ana: { status: 'unavailable', readyAt: Date.now() + 20 * H, friends: complete(2) } }; api.code = () => 'no_slots';
    const id = await order([gift('gesto', 'Ana'), gift('traje', 'Ana')]), num = n; await move(id, 'processing');
    await until(async () => { const rs = await rows(id); return rs.length === 2 && rs.every((r) => r.status === 'processing'); });

    leaves('gesto', 10); api.players.Ana.each = { [OFFERS.gesto]: { status: 'unavailable', at: Date.now() + H } }; // el panel da la hora de cada uno
    await later15(); await run(4); await sleep(60);
    assert.equal(alerts().filter((a) => a.includes(`#${num} `)).length, 0); assert.ok(!(await waits(id)).some((b) => /podría irse/.test(b)));
    assert.ok(Date.parse((await rows(id))[0].info.readyAt) < Date.now() + 2 * H);
    // Otros regalos se pusieron antes en la cola: ese sí se pierde.
    api.players.Ana.each = null; leaves('gesto', 5); await run(3); await until(() => alerts().some((a) => a.includes(`#${num} `) && /no pueden enviarlo hasta/.test(a))); api.code = null;
});

test('uno espera al dueño y sale hoy de la tienda; el otro, a otro bot: la hora es solo la de ese, y la página no dice «ya no da tiempo»', async () => {
    const y = young(20), at = Date.parse(y.ready_at); api.players = { Ana: { status: 'unavailable', friends: [...complete(1), y] } };
    const id = await order([gift('traje', 'Ana'), gift('gesto', 'Ana')]), num = n, mine = () => alerts().filter((a) => a.includes(`#${num} `)); api.code = (i) => (i.offer_id === OFFERS.traje ? 'no_vbucks' : 'waiting_friendship');
    await move(id, 'processing'); await until(async () => { const rs = await rows(id); return rs.length === 2 && rs.every((r) => r.status === 'processing' && r.info.friend) && G.giftsIdle(); });
    leaves('traje', 9); await setInfo({ told: 0, toldWhy: null, toldN: null }); const before = (await waits(id)).length; await later15(); await run(4); await until(async () => (await waits(id)).length > before && mine().length); await run(3); await sleep(60);
    const said = (await waits(id)).slice(before); assert.equal(said.length, 1); assert.match(said[0], /Tu regalo sigue en la cola[\s\S]*Otro de los que agregaste/); assert.ok(said[0].includes(limaWhen(at)) && said[0].includes('Gesto de ejemplo') && !said[0].includes('tus regalos'), said[0]);
    assert.match(mine()[0], /Traje de ejemplo.*Te toca recargar pavos/); assert.equal(mine().length, 1);
    const g = (await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift[0];
    assert.deepEqual([g.status, Date.parse(g.readyAt), g.message, g.items.some((i) => i.late)], ['waiting_friendship', at, '', false]); api.code = null;
});

test('con un solo bot, el más barato no «sale antes por otra cuenta»: el equipo se entera ya', async () => {
    api.players = { Ana: { status: 'unavailable', readyAt: Date.now() + 24 * H, friends: complete(1) } }; api.code = () => 'no_slots';
    const id = await order([gift('gesto', 'Ana'), gift('traje', 'Ana')]), num = n; await move(id, 'processing');
    await until(async () => { const rs = await rows(id); return rs.length === 2 && rs.every((r) => r.status === 'processing'); });
    leaves('gesto', 14); await run(3); await until(() => alerts().some((a) => a.includes(`#${num} `) && /Gesto de ejemplo.*no pueden enviarlo hasta/.test(a))); api.code = null;
});

test('con el bot que corre no llega, pero el desconectado sí llegaría: se pide volver a vincularlo, no devolver el dinero', async () => {
    const off = { ...young(5), name: 'Tienda0001', problem: 'disconnected' };
    api.players = { Ana: { status: 'waiting_friendship', readyAt: Date.now() + 20 * H, friends: [off, young(20)] } };
    const id = await order(), num = n, mine = () => alerts().filter((a) => a.includes(`#${num} `)); await move(id, 'processing'); await settled(id, 'processing');
    leaves('pico', 9); await run(3); await until(() => mine().length); await run(2); await sleep(60);
    assert.equal(mine().length, 1); assert.match(mine()[0], /Te toca volver a vincular Tienda0001 antes de que el objeto salga de la tienda \(.*p?\. m\.\)/); assert.doesNotMatch(mine()[0], /devuélvele/);
});

test('se fue de la tienda sin un envío libre: ningún aviso de más, y «Mi pedido» sigue diciendo que el equipo lo ve', async () => {
    api.players = { Ana: { status: 'unavailable', readyAt: Date.now() + 20 * H, friends: complete(1) } };
    const id = await order(), num = n, mine = () => alerts().filter((a) => a.includes(`#${num} `)); await move(id, 'processing'); await settled(id, 'processing');
    leaves('pico', 6); await later15(); await run(3); await until(() => mine().length);
    // Salió de la tienda y el panel todavía no lo cierra.
    leaves('pico', -0.01); api.code = () => 'no_slots'; api.players.Ana.owner = [{ ...complete(1)[0], problem: 'vbucks', missing_vbucks: 1000 }]; await setInfo({ ownerTold: null }); await run(3); await sleep(60); assert.equal(mine().length, 1);
    api.code = null; await api.finish(api.orders[0], null, 'failed', { error_code: 'item_not_in_shop' }); await settled(id, 'failed');
    const g = (await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift[0]; assert.deepEqual([g.status, g.slotLate, g.items[0].state], ['unavailable', true, 'waiting']);
});

test('su único bot está en descanso y no cumple las 48 h a tiempo: no se le da esa hora, y el equipo se entera', async () => {
    api.players = { Ana: { status: 'unavailable', owner: [{ name: 'Tienda0001', friendship: 'waiting', ready_at: new Date(Date.now() + 20 * H).toISOString(), problem: 'paused', missing_vbucks: 0 }] } };
    const id = await order(), num = n; await move(id, 'processing'); await settled(id, 'processing'); const before = (await waits(id)).length;
    leaves('pico', 10); await later15(); await run(3); await until(() => alerts().some((a) => a.includes(`#${num} `) && /antes de cumplir las 48 horas de amistad/.test(a)));
    assert.equal((await waits(id)).length, before);
});

test('faltan pavos para todos, pero ni recargando sale a tiempo: al dueño se le dice que no llega', async () => {
    api.players = { Ana: { status: 'unavailable', owner: [{ ...complete(1)[0], problem: 'vbucks', missing_vbucks: 1000 }] } }; api.code = () => 'no_slots';
    const id = await order(), num = n, mine = () => alerts().filter((a) => a.includes(`#${num} `)); await move(id, 'processing'); await settled(id, 'processing');
    await until(() => mine().length); assert.match(mine()[0], /recargar 1,000 pavos/);
    api.players.Ana.readyAt = Date.now() + 20 * H; leaves('pico', 6); await later15(); await run(3); await until(() => mine().length > 1); await run(2); await sleep(60);
    assert.equal(mine().length, 2); assert.match(mine()[1], /no pueden enviarlo hasta/); assert.match((await waits(id)).at(-1), /podría irse de la tienda/); api.code = null;
});

/* ── Los regalos que van antes en la cola y el aviso «sigue en espera» (2026-12-27) ── */
test('no llega a tiempo por los regalos que van antes: no se cobra, y se muestra lo que dice el panel', async () => {
    api.players = { Ana: { status: 'ready', friends: complete(1), each: { [OFFERS.hoy]: { status: 'unavailable', at: Date.now() + 20 * H } } } };
    const one = await check('Ana', [OFFERS.hoy]);
    assert.deepEqual([one.items[0].ok, one.items[0].reason, one.message], [false, 'slots', 'Ese objeto sale de la tienda de Fortnite antes de que podamos enviártelo.']);
    G.clearGiftCache();
    const two = await check('Ana', [OFFERS.hoy, OFFERS.pico]);
    assert.deepEqual([two.items.map((i) => i.ok), two.message], [[false, true], 'Podemos enviarte una parte ahora y el resto en 19 h 59 min.']);
    // El panel los contó juntos: si quita uno, se pregunta de nuevo por el que queda (puede tomar el envío del otro).
    const asked = () => api.calls.filter((c) => c.path === '/customers/check').length, before = asked();
    const left = await check('Ana', [OFFERS.hoy]); assert.deepEqual([left.items[0].ok, left.message, asked()], [false, one.message, before + 1]);
    api.players.Ana.each = null; G.clearGiftCache(); await check('Ana', [OFFERS.hoy, OFFERS.pico]); const now = asked();
    const free = await check('Ana', [OFFERS.hoy]); assert.deepEqual([free.items[0].ok, free.message, asked()], [true, '¡Todo listo! Ya podemos enviarte tu regalo.', now], 'todo listo: vale lo que ya se sabía');
});

test('«deliverable: false» siempre frena la compra, diga lo que diga lo demás', async () => {
    const say = (status, item) => { G.clearGiftCache(); api.on = ({ path }) => (path === '/customers/check' ? { status: 200, json: { test: false, player: { id: 'a'.repeat(32), name: 'Ana', platform: 'epic' }, status, friend_accounts: [], add_accounts: [], ready_at: null, message: 'Lo dice el panel.', items: [{ offer_id: OFFERS.pico, name: 'Pico', earliest_delivery_at: null, leaves_at: new Date(Date.now() + 5 * H).toISOString(), ...item }] } } : undefined); };
    for (const [status, reason, want] of [['unknown', 'leaves_before_delivery', 'leaves'], ['ready', 'not_in_shop', 'gone'], ['unknown', 'not_in_shop', 'gone'], ['not_added', 'algo_nuevo', 'leaves'], ['ready', 'gifts_disabled', 'off']]) {
        say(status, { deliverable: false, reason });
        const r = await check('Ana'); assert.deepEqual([r.items[0].ok, r.items[0].reason, r.message], [false, want, 'Lo dice el panel.'], `${status} ${reason}`);
    }
    // Sin ese dato no se frena la venta (lo decide el equipo, como siempre).
    say('ready', {}); assert.equal((await check('Ana')).items[0].ok, null);
    api.on = null;
});

test('aviso «sigue en espera»: se guardan su motivo y su hora y el cliente la ve; no cancela, no devuelve dinero ni avisa de más', async () => {
    const at = Math.floor(Date.now() / 1000) * 1000 + 30 * H; api.players = { Ana: { status: 'waiting_friendship', readyAt: at, friends: [young(30)] } };
    const id = await order(), num = n; await move(id, 'processing'); await settled(id, 'processing'); await until(async () => (await waits(id)).length);
    const page = async () => (await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift[0];
    assert.equal(Date.parse((await page()).items[0].readyAt), at);
    await api.tellWaits(); await sleep(120);
    // Otros regalos se pusieron antes: el panel manda la hora nueva y no hace falta esperar a la siguiente vuelta.
    await pool.query("UPDATE supplier_orders SET wake_at = NOW() + INTERVAL '1 hour'"); const later = at + 6 * H; api.players.Ana.each = { [OFFERS.pico]: { status: 'unavailable', at: later } };
    assert.equal(await api.tellWaits(), 1); const ev = api.events.at(-1);
    assert.deepEqual([ev.type, ev.data.item.waiting_code, Date.parse(ev.data.item.ready_at), ev.data.order.delivery.needs_owner], ['order.item.waiting', 'waiting_friendship', later, false]);
    const r = await until(async () => { const x = await last(id); return Date.parse(x.info.readyAt) === later && x; });
    assert.deepEqual([r.status, r.info.code, r.info.behind], ['processing', 'waiting_friendship', true]);
    const g = await page(); assert.deepEqual([g.status, g.behind, Date.parse(g.readyAt), Date.parse(g.items[0].readyAt)], ['waiting_friendship', true, later, later]);
    // Repetido, de un tipo que no conocemos o sin datos: siempre 200 y nada cambia.
    const seen = (await pool.query('SELECT COUNT(*)::int AS n FROM gift_events')).rows[0].n;
    assert.equal(await api.deliver(ev), 200); assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM gift_events')).rows[0].n, seen);
    assert.equal(await api.deliver({ ...ev, id: 'evt_nuevo_1', type: 'order.item.algo_que_no_existe_todavia_y_ademas_es_muy_largo' }), 200);
    assert.equal(await api.deliver({ id: 'evt_nuevo_2', type: 'shop.updated', test: false }), 200);
    await run(2); await sleep(80);
    assert.equal(await state(id), 'processing'); assert.equal((await rows(id)).length, 1); assert.equal(made().length, 1);
    assert.ok(!api.calls.some((c) => /cancel/.test(c.path)), 'no se cancela nada'); assert.equal(alerts().filter((a) => a.includes(`#${num} `)).length, 0);
    assert.equal((await waits(id)).length, 1, 'la hora nueva se ve en «Mi pedido»: no se le escribe por cada cambio');
});

test('aviso con needs_owner: se entera solo el equipo; el cliente no ve nada de eso', async () => {
    const at = Math.floor(Date.now() / 1000) * 1000 + 30 * H; api.players = { Ana: { status: 'waiting_friendship', readyAt: at, friends: [young(30)] } };
    const id = await order(), num = n, mine = () => alerts().filter((a) => a.includes(`#${num} `)); await move(id, 'processing'); await settled(id, 'processing'); await until(async () => (await waits(id)).length); await api.tellWaits(); await sleep(120);
    await pool.query("UPDATE supplier_orders SET wake_at = NOW() + INTERVAL '1 hour'"); const before = (await chat(id)).length;
    api.players.Ana.owner = [{ ...young(30), problem: 'vbucks', missing_vbucks: 700 }];
    assert.equal(await api.tellWaits(), 1); assert.equal(api.events.at(-1).data.order.delivery.needs_owner, true);
    await until(() => mine().length); assert.match(mine()[0], /Sale solo .*, pero antes te toca .*recargar 700 pavos/);
    await run(3); await sleep(80); assert.equal(mine().length, 1); assert.equal((await chat(id)).length, before);
    const g = JSON.stringify((await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift); assert.doesNotMatch(g, /pavos|recarg|owner|700|problem/i); assert.ok(g.includes(new Date(at).toISOString()));
    assert.equal(await state(id), 'processing');
});

test('cumple las 48 horas, pero antes van otros regalos: se le da la hora de verdad, una sola vez', async () => {
    const y = young(5), at = Date.parse(y.ready_at) + 4 * H; api.players = { Ana: { status: 'waiting_friendship', readyAt: at, friends: [y] } };
    const id = await order(), num = n; await move(id, 'processing'); await settled(id, 'processing');
    const [said] = await until(async () => { const w = await waits(id); return w.length && w; });
    assert.ok(said.includes(`sale solo *${limaWhen(at)}* (hora de Perú): las 48 horas se cumplen antes, pero recién ahí se libera un envío (Fortnite permite 5 cada 24 horas por cuenta).`), said);
    // Ya las cumplió y sigue siendo a esa hora: ya lo sabe.
    api.players = { Ana: { status: 'unavailable', readyAt: at, friends: complete(1) } }; await later15(); await run(3); assert.equal((await waits(id)).length, 1);
    const g = (await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift[0]; assert.deepEqual([g.status, Date.parse(g.readyAt)], ['unavailable', at]);
    // Y si se corre tanto que el objeto ya no estará en la tienda, el equipo se entera a tiempo.
    leaves('pico', 7); await run(3); await until(() => alerts().some((a) => a.includes(`#${num} `) && /no pueden enviarlo hasta/.test(a)));
});

test('el panel aclara el motivo sin que cambie la hora: se guarda enseguida y nadie recibe otro mensaje', async () => {
    // Cumple las 48 h dentro de 20 h, y para entonces su bot no tendrá un envío libre hasta 10 h después: «no_slots», y lo intentará a esa hora.
    const y = young(20), at = Date.parse(y.ready_at) + 10 * H; api.players = { Ana: { status: 'waiting_friendship', readyAt: at, friends: [y] } };
    const id = await order(), num = n; await move(id, 'processing'); await settled(id, 'processing'); await until(async () => (await waits(id)).length); await api.tellWaits(); await sleep(120);
    const before = await last(id); assert.equal(before.info.code, 'waiting_friendship'); assert.ok(Math.abs(Date.parse(before.info.next) - at - 30_000) < 5_000, 'la hora del intento puede ser dentro de más de 6 horas');
    // Aunque falte un día, la web lo sigue mirando por si se pierde un aviso.
    assert.ok(Date.parse(before.wake_at) - Date.now() < 15 * 60_000);
    await pool.query("UPDATE supplier_orders SET wake_at = NOW() + INTERVAL '1 hour'"); api.code = () => 'no_slots';
    assert.equal(await api.tellWaits(), 1); const r = await until(async () => { const x = await last(id); return x.info.code === 'no_slots' && x; });
    assert.deepEqual([r.status, r.info.friend, r.info.behind, Date.parse(r.info.readyAt), r.info.slotLate], ['processing', 'waiting_friendship', true, at, null]);
    await run(3); await sleep(80); assert.equal((await waits(id)).length, 1); assert.equal(alerts().filter((a) => a.includes(`#${num} `)).length, 0);
    const g = (await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift[0];
    assert.deepEqual([g.status, g.behind, Date.parse(g.readyAt)], ['waiting_friendship', true, at]); assert.ok(!JSON.stringify(g).includes(r.info.next), 'la hora del intento no se le enseña al cliente');
    api.code = null;
});

test('agrega otro bot que sí llega y el panel todavía dice el motivo de antes: vale la hora, no se da por perdido', async () => {
    // Visto en el panel de verdad: recién agregado, el motivo y el último intento son los de antes hasta 5 minutos; la hora ya es la nueva.
    const y = young(8), at = Date.parse(y.ready_at); api.code = () => 'no_slots';
    const { mine, id } = await waiting([gift('pico')], { status: 'waiting_friendship', readyAt: at, friends: [young(5), y] }, () => { leaves('pico', 10); api.orders[0].items[0].next_attempt_at = new Date(Date.now() + 10 * H - 3 * 60_000).toISOString(); });
    await run(3); await sleep(80); const r = await last(id);
    assert.deepEqual([r.info.slotLate, r.info.friend, Date.parse(r.info.readyAt)], [null, 'waiting_friendship', at]); assert.equal(mine().length, 0); api.code = null;
});

test('varios regalos, cada uno a su hora: el chat dice desde cuándo van saliendo y «Mi pedido» la de cada uno', async () => {
    const y = young(5), a = Date.parse(y.ready_at), b = a + 24 * H; api.players = { Ana: { status: 'waiting_friendship', readyAt: a, friends: [y], each: { [OFFERS.gesto]: { status: 'unavailable', at: b } } } };
    const id = await order([gift('pico', 'Ana'), gift('gesto', 'Ana')]), num = n; await both(id);
    const said = await until(async () => { const w = await waits(id); return w.length && w; }); await run(3); assert.equal((await waits(id)).length, 1);
    assert.ok(said[0].includes(`Tus regalos van saliendo solos desde *${limaWhen(a)}* (hora de Perú), al cumplirse las 48 horas.`), said[0]);
    const g = (await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift[0];
    assert.deepEqual([g.status, Date.parse(g.readyAt), g.items.map((i) => Date.parse(i.readyAt))], ['waiting_friendship', a, [a, b]]);
});

/** Un pedido en espera; después cambia lo que dice el panel. */
async function waiting(items, start, later) {
    const id = await order(items), num = n; api.players = { Ana: start }; await move(id, 'processing');
    await until(async () => { const rs = await rows(id); return rs.length === items.length && rs.every((r) => r.status === 'processing'); });
    later?.(); await run(3); await sleep(80);
    return { id, mine: () => alerts().filter((a) => a.includes(`#${num} `)), page: async () => (await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift[0] };
}
const acc = (name, o = {}) => ({ name, friendship: 'complete', ready_at: null, problem: '', missing_vbucks: 0, ...o });
const PENDING = acc('Tienda0002', { friendship: 'pending' }), PAUSED = acc('Tienda0001', { problem: 'paused' });

test('el panel no pide al dueño porque cuenta con una cuenta llena: si solo sale recargando o vinculando, se le avisa igual', async () => {
    api.code = () => 'no_vbucks';
    const a = await waiting([gift('pico')], { status: 'unavailable', needs: false, friends: [acc('Tienda0001'), PENDING] });
    await until(() => a.mine().length); assert.equal(a.mine().length, 1); assert.match(a.mine()[0], /Te toca recargar pavos en uno de los bots que agregó\. Sigue en la cola y sale solo después de eso/);
    api.code = () => 'account_unavailable';
    const b = await waiting([gift('pico')], { status: 'pending_acceptance', full: true, needs: false, friends: [acc('Tienda0001', { problem: 'disconnected' }), PENDING] });
    await until(() => b.mine().length); await run(2); await sleep(60); assert.equal(b.mine().length, 1); assert.match(b.mine()[0], /Te toca volver a vincular Tienda0001\. Sigue en la cola y sale solo después de eso/);
    assert.doesNotMatch(JSON.stringify([await chat(a.id), await a.page(), await b.page()]), /recarg|vincular|owner/i);
    // Fortnite no contesta: con eso no se inventa nada que hacer.
    api.players = { Ana: { status: 'unknown', needs: false, friends: [acc('Tienda0001')] } }; api.code = () => 'no_vbucks';
    const c = await waiting([gift('pico')], { status: 'unknown', needs: false, friends: [acc('Tienda0001')] }); assert.equal(c.mine().length, 0); api.code = null;
});

test('sale pronto de la tienda y una cuenta que ya es su amiga está en descanso: se pide quitárselo, no devolver el dinero', async () => {
    api.code = () => 'account_unavailable';
    const { mine, page } = await waiting([gift('pico')], { status: 'pending_acceptance', full: true, owner: [PAUSED, { ...PENDING, problem: 'vbucks', missing_vbucks: 800 }] }, () => leaves('pico', 10));
    await until(() => mine().length); await run(2); await sleep(60);
    assert.equal(mine().length, 1); assert.match(mine()[0], /Te toca quitarle el descanso a Tienda0001\. Sigue/); assert.doesNotMatch(mine()[0], /devuélvele|Tienda0002/);
    const g = await page(); assert.deepEqual([g.status, g.items[0].late, g.message], ['unavailable', undefined, '']); api.code = null;
});

test('el bot que cumple las 48 h no tiene envíos a tiempo, pero otro en descanso sí llegaría: se pide ese', async () => {
    api.code = () => 'waiting_friendship';
    const { mine } = await waiting([gift('pico')], { status: 'waiting_friendship', readyAt: Date.now() + 10.5 * H, needs: false, friends: [PAUSED, { ...young(1), name: 'Tienda0003' }] }, () => { api.orders[0].items[0].leaves_at = new Date(Date.now() + 4 * H).toISOString(); });
    await until(() => mine().length); await run(2); await sleep(60);
    assert.equal(mine().length, 1); assert.match(mine()[0], /Te toca quitarle el descanso a Tienda0001\./); assert.doesNotMatch(mine()[0], /devuélvele|no pueden enviarlo/); api.code = null;
});

test('un bot en descanso llegaría a tiempo y otra solicitud sigue pendiente: se pide el descanso, no devolver el dinero', async () => {
    const rest = { ...young(10), name: 'Tienda0001', problem: 'paused' };
    api.code = () => 'account_unavailable';
    const a = await waiting([gift('pico')], { status: 'pending_acceptance', needs: false, friends: [rest, PENDING] }, () => leaves('pico', 20));
    await until(() => a.mine().length); await run(2); await sleep(60);
    assert.equal(a.mine().length, 1); assert.match(a.mine()[0], /Te toca quitarle el descanso a Tienda0001 antes de que el objeto salga de la tienda/); assert.doesNotMatch(a.mine()[0], /devuélvele/);
    api.code = () => 'no_vbucks'; api.orders.length = 0;
    const b = await waiting([gift('pico')], { status: 'pending_acceptance', needs: false, friends: [young(10), PENDING] }, () => leaves('pico', 20));
    await until(() => b.mine().length); assert.match(b.mine()[0], /Te toca recargar pavos en uno de los bots que agregó antes de que el objeto salga/);
    // Ninguno llega: ahí sí, otro objeto o su dinero.
    api.code = () => 'pending_acceptance'; api.orders.length = 0;
    const c = await waiting([gift('pico')], { status: 'pending_acceptance', needs: false, friends: [PENDING] }, () => leaves('pico', 20));
    await until(() => c.mine().length); assert.match(c.mine()[0], /antes de cumplir las 48 horas de amistad: ofrécele otro o devuélvele/); api.code = null;
});

test('volvió a vincular la cuenta y ahora le faltan pavos: se le avisa también, una vez', async () => {
    const { mine } = await waiting([gift('pico')], { status: 'unavailable', owner: [acc('Tienda0001', { problem: 'disconnected' })] });
    await until(() => mine().length); assert.match(mine()[0], /Te toca volver a vincular Tienda0001\./);
    api.players.Ana.owner = [acc('Tienda0001', { problem: 'vbucks', missing_vbucks: 700 })]; await run(3); await until(() => mine().length > 1); await run(3); await sleep(60);
    assert.equal(mine().length, 2); assert.match(mine()[1], /Te toca recargar 700 pavos en Tienda0001\./);
    // Cambia solo la cantidad: ya lo sabe.
    api.players.Ana.owner = [acc('Tienda0001', { problem: 'vbucks', missing_vbucks: 300 })]; await run(3); await sleep(60); assert.equal(mine().length, 2);
});

test('sin hora y sin un envío libre antes de que salga: el aviso lo dice sin inventar una fecha', async () => {
    api.code = () => 'no_slots';
    const { mine, id } = await waiting([gift('pico')], { status: 'unavailable', owner: [acc('Tienda0001', { problem: 'vbucks', missing_vbucks: 700 })] }, () => { leaves('pico', 5); api.orders[0].items[0].next_attempt_at = new Date(Date.now() + 5 * H - 3 * 60_000).toISOString(); });
    await until(() => mine().some((a) => /no tendrán un envío libre antes de que salga de la tienda \(/.test(a))); const r = await last(id);
    assert.deepEqual([r.info.slotLate, r.info.readyAt, r.info.owner], [true, null, null]); api.code = null;
});

test('el turno del regalo que ya habrá salido de la tienda es para el siguiente: ese no se da por perdido', async () => {
    const a = Math.floor(Date.now() / 1000) * 1000 + 7.8 * H, b = a + 14 * H;
    const { mine, page } = await waiting([gift('traje'), gift('pico')], { status: 'unavailable', friends: complete(1), readyAt: a, each: { [OFFERS.traje]: { status: 'unavailable', at: a }, [OFFERS.pico]: { status: 'unavailable', at: b } } }, () => { leaves('traje', 4); leaves('pico', 20); });
    await until(() => mine().length); await run(2); await sleep(60);
    assert.equal(mine().length, 1); assert.match(mine()[0], /Traje de ejemplo/); assert.doesNotMatch(mine()[0], /Pico de ejemplo/);
    const g = await page(); assert.deepEqual([g.slotLate, g.items.map((i) => i.readyAt && Date.parse(i.readyAt))], [true, [undefined, a]]);
});

test('de dos regalos, uno no llega a tiempo: al que sí llega se le da su hora y del otro se dice la verdad, en el chat y en «Mi pedido»', async () => {
    const y = young(5), a = Date.parse(y.ready_at), p = { status: 'waiting_friendship', readyAt: a, friends: [y], each: { [OFFERS.gesto]: { status: 'waiting_friendship', at: a + 24 * H } } };
    api.offers.find((o) => o.offer_id === OFFERS.gesto).leaves = Date.now() + 20 * H;
    const { id, page } = await waiting([gift('pico'), gift('gesto')], p); const [first] = await until(async () => { const w = await waits(id); return w.length && w; });
    assert.ok(first.includes(`*Pico de ejemplo* sale solo cuando se cumplan las 48 horas: *${limaWhen(a)}*`), first);
    const g = await page(); assert.deepEqual([g.status, Date.parse(g.readyAt), g.items.map((i) => !!i.late)], ['waiting_friendship', a, [false, true]]);
    await later15(); await run(3); const all = await until(async () => { const w = await waits(id); return w.length > 1 && w; });
    assert.equal(all.length, 2); assert.match(all[1], /Tu regalo sigue en la cola[\s\S]*Gesto de ejemplo\* podría irse de la tienda/); assert.doesNotMatch(all[1], /Pico/);
});

test('nos agrega tarde y uno ya no llega: en cualquier orden, al que sí llega se le dice su hora, y «Mi pedido» marca el otro', async () => {
    for (const items of [['pico', 'gesto'], ['gesto', 'pico']]) {
        api.offers.find((o) => o.offer_id === OFFERS.gesto).leaves = Date.now() + 60 * H; api.orders.length = 0;
        const { id, page } = await waiting(items.map((k) => gift(k)), { status: 'not_added' }); await until(async () => (await chat(id)).length > 1); await later15();
        const y = young(47), a = Date.parse(y.ready_at); api.players = { Ana: { status: 'waiting_friendship', readyAt: a, friends: [y], each: { [OFFERS.gesto]: { status: 'waiting_friendship', at: a + 23 * H } } } };
        await run(4); const said = await until(async () => { const w = await waits(id); return w.length > 1 && w; }); await run(2); assert.equal((await waits(id)).length, 2, items.join());
        assert.ok(said.some((m) => m.includes('*Pico de ejemplo* sale solo') && m.includes(limaWhen(a))), said.join('\n')); assert.ok(said.some((m) => /Gesto de ejemplo\* podría irse/.test(m)), said.join('\n'));
        const g = await page(); assert.deepEqual([g.status, g.slotLate, Date.parse(g.readyAt), g.items.map((i) => [i.name.slice(0, 5), !!i.late]).sort()], ['waiting_friendship', undefined, a, [['Gesto', true], ['Pico ', false]]]);
    }
});

test('mismo momento para los dos y uno ya no estará en la tienda: «Mi pedido» dice cuál, sin importar el orden', async () => {
    for (const items of [['pico', 'traje'], ['traje', 'pico']]) {
        api.offers.find((o) => o.offer_id === OFFERS.traje).leaves = Date.now() + 60 * H; api.orders.length = 0;
        const y = young(46), at = Date.parse(y.ready_at) + 24 * H, st = { status: 'waiting_friendship', at };
        const { page } = await waiting(items.map((k) => gift(k)), { status: 'waiting_friendship', readyAt: Date.parse(y.ready_at), friends: [y], each: { [OFFERS.pico]: st, [OFFERS.traje]: st } });
        const g = await page(); assert.deepEqual([g.slotLate, Date.parse(g.readyAt), g.items.map((i) => [i.name.slice(0, 5), !!i.late]).sort()], [undefined, at, [['Pico ', false], ['Traje', true]]], items.join());
    }
});

test('uno sale con el bot que ya corre y el otro espera a una solicitud pendiente: a cada uno lo suyo', async () => {
    for (const items of [['traje', 'gesto'], ['gesto', 'traje']]) {
        api.orders.length = 0; const y = young(20), a = Date.parse(y.ready_at);
        const { id, page } = await waiting(items.map((k) => gift(k)), { status: 'pending_acceptance', friends: [y, PENDING], each: { [OFFERS.gesto]: { status: 'waiting_friendship', at: a } } });
        const said = await until(async () => { const w = await waits(id); return w.length > 1 && w; }); assert.equal(said.length, 2, said.join('\n'));
        assert.ok(said.some((m) => m.includes(`*Gesto de ejemplo* sale solo cuando se cumplan las 48 horas: *${limaWhen(a)}*`)), said.join('\n')); assert.ok(said.some((m) => /Recibimos tu solicitud[\s\S]*Traje de ejemplo/.test(m)), said.join('\n'));
        const g = await page(); assert.deepEqual([g.status, g.message, Date.parse(g.readyAt)], ['waiting_friendship', '', a]);
        const z = young(48), b = Date.parse(z.ready_at); api.players = { Ana: { status: 'waiting_friendship', readyAt: b, friends: [y, { ...z, name: 'Tienda0002' }], each: { [OFFERS.gesto]: { status: 'waiting_friendship', at: a } } } }; await run(3);
        const last = (await until(async () => { const w = await waits(id); return w.length > 2 && w; })).at(-1); assert.ok(last.includes('*Traje de ejemplo* sale solo') && last.includes(limaWhen(b)), last);
    }
});

test('la hora se corre un par de minutos: no se le escribe otra vez', async () => {
    const y = young(5), at = Date.parse(y.ready_at) + 4 * H, { id } = await waiting([gift('pico')], { status: 'waiting_friendship', readyAt: at, friends: [y] });
    await until(async () => (await waits(id)).length);
    api.players = { Ana: { status: 'unavailable', readyAt: at + 2 * 60_000, friends: complete(1) } }; await later15(); await run(3); await sleep(80); assert.equal((await waits(id)).length, 1);
    // Tres horas más tarde sí es otra cosa.
    api.players.Ana.readyAt = at + 3 * H; await run(3); await until(async () => (await waits(id)).length > 1); assert.ok((await waits(id)).at(-1).includes(limaWhen(at + 3 * H)));
});

test('dos avisos «sigue en espera», uno detrás de otro: el chat da la hora del primero que sale, no la de uno cualquiera', async () => {
    for (const first of [OFFERS.pico, OFFERS.gesto]) {
        api.players = { Ana: { status: 'pending_acceptance', friends: [acc('Tienda0008', { friendship: 'pending' })] } };
        const id = await order([gift('pico'), gift('gesto')]); await both(id); await until(async () => (await waits(id)).length === 1); await sleep(80);
        await pool.query("UPDATE supplier_orders SET wake_at = NOW() + INTERVAL '1 hour'");
        const y = young(47), a = Date.parse(y.ready_at); api.players = { Ana: { status: 'waiting_friendship', readyAt: a, friends: [y], each: { [OFFERS.gesto]: { status: 'waiting_friendship', at: a + 24 * H } } } };
        const o = api.orders.at(-1); o.items.sort((x) => (x.offer_id === first ? -1 : 1)); await api.tellWaits();
        const said = (await until(async () => { const w = await waits(id); return w.length > 1 && w; })).at(-1);
        assert.ok(said.includes(`Tus regalos van saliendo solos desde *${limaWhen(a)}*`), said);
    }
});

test('el panel todavía no da la hora de cada uno: se usa la del pedido', async () => {
    api.old = true; const at = Math.floor(Date.now() / 1000) * 1000 + 30 * H; api.players = { Ana: { status: 'waiting_friendship', readyAt: at, friends: [young(30)] } };
    const id = await order(); await move(id, 'processing'); await settled(id, 'processing');
    assert.deepEqual([(await last(id)).info.friend, Date.parse((await last(id)).info.readyAt)], ['waiting_friendship', at]);
});

/* ── Lo que el panel sabe hacer desde el 2026-12-25 ── */
test('API nueva: le falta algo que solo hace el dueño: se entera ya y otra vez cuando toca enviarlo; el cliente, nunca', async () => {
    const low = (friendship) => [{ name: 'Tienda0001', friendship, ready_at: null, problem: 'vbucks', missing_vbucks: 1500 }, { name: 'Tienda0002', friendship: 'pending', ready_at: null, problem: '', missing_vbucks: 0 }];
    api.players = { Ana: { status: 'waiting_friendship', readyAt: Date.now() + 30 * H, owner: low('waiting') } };
    const id = await order(FULL.map((k) => gift(k))), num = n, mine = () => alerts().filter((a) => a.includes(`#${num} `));
    await both(id); await until(() => mine().length); await run(3); await sleep(120);
    assert.equal(mine().length, 1); assert.match(mine()[0], /Regalo por revisar.*Sale solo .*, pero antes te toca recargar 1,500 pavos en Tienda0001\./);
    api.players = { Ana: { status: 'unavailable', owner: low('complete') } };
    await run(3); await until(() => mine().length === 2); await run(2); await sleep(120);
    assert.equal(mine().length, 2); assert.match(mine()[1], /Te toca recargar 1,500 pavos en Tienda0001\. Sigue en la cola y sale solo después de eso: no lo envíes a mano\./);
    assert.equal((await last(id)).info.owner, 'recargar 1,500 pavos en Tienda0001');
    const seen = JSON.stringify([await chat(id), await call(`/orders/track/token_de_prueba_${num}`), await call(`/orders/track/token_de_prueba_${num}/messages`), await post(`/orders/track/token_de_prueba_${num}/gift`, {})]);
    assert.doesNotMatch(seen, /recargar|1,?500 pavos en|missing|owner/i);
    // Se recargó: ya no hay nada pendiente.
    api.players = { Ana: { status: 'ready' } };
    await run(2);
    assert.equal((await last(id)).info.owner, null); assert.equal(mine().length, 2);
});

test('API nueva: antes de cobrar se mira si ya lo tiene, si va en camino o si no acepta regalos; después de comprar, no', async () => {
    api.players = { Ana: { status: 'ready', eligible: { [OFFERS.pico]: 'already_owned', [OFFERS.gesto]: 'not_checked' } }, Beto: { status: 'ready', eligible: { [OFFERS.pico]: 'gifts_disabled' } } };
    const asked = () => api.calls.filter((c) => c.path === '/customers/check').map((c) => c.body.check_eligibility === true);
    assert.deepEqual((await check('Ana', [OFFERS.pico, OFFERS.gesto, OFFERS.traje])).items.map((i) => [i.ok, i.reason]), [[false, 'owned'], [true, undefined], [true, undefined]]);
    assert.deepEqual((await check('Beto')).items.map((i) => [i.ok, i.reason]), [[false, 'off']]);
    assert.deepEqual(asked(), [true, true]);
    api.players = { Carla: { status: 'waiting_friendship', readyAt: Date.now() + 9 * H } }; api.calls.length = 0;
    const id = await order([gift('pico', 'Carla')]), num = n;
    const page = await post(`/orders/track/token_de_prueba_${num}/gift`, {});
    assert.equal(page.gift[0].status, 'waiting_friendship');
    await move(id, 'processing'); await settled(id, 'processing');
    await post(`/orders/track/token_de_prueba_${num}/gift`, { refresh: true });
    assert.deepEqual(asked(), [false, false], 'su propio pedido no puede salir como «ya va en camino»');
    assert.deepEqual((await check('Carla')).items.map((i) => [i.ok, i.reason]), [[false, 'coming']]);
});

test('API nueva: quedó en duda y el panel lo aclara sin avisar: no llegó, el equipo se entera y se reenvía sin preguntas', async () => {
    const id = await order(), num = n, mine = () => alerts().filter((a) => a.includes(`#${num} `));
    await move(id, 'processing'); await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'failed', { needs_check: true });
    const held = await settled(id, 'held');
    assert.ok(held.info.check && held.wake_at > new Date(), 'se sigue mirando');
    assert.equal((await again(id, held)).ask, 'gift_check');
    await until(() => mine().length);
    api.orders[0].items[0].needs_check = false; // sin webhook
    await run(1); await until(() => mine().length === 2); await run(2); await sleep(80);
    const now = await last(id);
    assert.deepEqual([now.status, now.info.check, now.wake_at], ['held', false, null]); assert.match(now.reason, /^No le llegó: tu panel lo comprobó/);
    assert.equal(mine().length, 2); assert.match(mine()[1], /No le llegó: tu panel lo comprobó.*Puedes enviarlo otra vez/);
    assert.equal((await again(id, now)).queued, 1);
});

test('API nueva: en duda y al final sí llegó, o ya estaba Entregado y no llegó', async () => {
    const a = await order(); await move(a, 'processing'); await settled(a, 'processing');
    await api.finish(api.orders[0], null, 'failed', { needs_check: true }); await settled(a, 'held');
    await api.finish(api.orders[0], null, 'sent', { needs_check: false, quiet: true });
    await run(1);
    assert.equal(await until(async () => (await state(a)) === 'delivered'), true);
    const b = await order([gift('traje', 'Beto')]), num = n; await move(b, 'processing'); await settled(b, 'processing');
    await api.finish(api.orders[1], null, 'failed', { needs_check: true }); await settled(b, 'held');
    assert.equal((await move(b, 'delivered')).http, 200);
    api.orders[1].items[0].needs_check = false;
    await run(1);
    assert.match(await until(() => alerts().find((x) => x.includes(`#${num} `) && /comprobó que este regalo no le llegó/.test(x))), /Ya lo marcaste Entregado/);
});

test('API nueva: en la cola y en duda, devolver el dinero pregunta antes', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order(); await move(id, 'processing'); await settled(id, 'processing');
    api.orders[0].items[0].needs_check = true;
    const r = await refund(id);
    assert.deepEqual([r.http, r.ask], [409, 'gift_check']); assert.match(r.error, /Tu panel lo está comprobando/);
    assert.equal(api.orders[0].items[0].status, 'queued', 'no se cancela sin aceptarlo');
});

test('API nueva: enviado a mano desde el panel: el pedido se entrega solo, y si aquí ya estaba marcado no hay aviso falso', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order(); await move(id, 'processing'); await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'sent', { sent_by_hand: true });
    await until(async () => (await state(id)) === 'delivered');
    assert.equal((await last(id)).info.byHand, true);
    const two = await order(FULL.map((k) => gift(k))), num = n; await both(two);
    await api.finish(api.orders[1], OFFERS.pico, 'failed'); const [bad] = await until(async () => { const rs = await rows(two); return rs[0].status === 'failed' && rs; });
    assert.equal((await post(`/admin/auto/orders/${two}/manual`, { row: Number(bad.id) }, { admin: true })).http, 200);
    const before = alerts().filter((x) => x.includes(`#${num} `)).length;
    await api.finish(api.orders[1], OFFERS.pico, 'sent', { sent_by_hand: true }); await run(2); await sleep(120);
    assert.equal(alerts().filter((x) => x.includes(`#${num} `)).length, before);
    assert.equal((await rows(two))[0].status, 'manual');
});

test('API nueva: por qué falló se dice con lo que hay que hacer; si cambió el precio, se pide otra vez con el de hoy', async () => {
    const id = await order([gift('pico', 'Ana', { price: 12 })]); await move(id, 'processing'); await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'failed', { error_code: 'already_owned' });
    assert.match((await settled(id, 'failed')).reason, /ya tiene este objeto.*ofrécele otro/);
    const other = await order([gift('pico', 'Beto', { price: 12 })]); await move(other, 'processing'); await settled(other, 'processing');
    await api.finish(api.orders[1], null, 'failed', { error_code: 'price_changed' });
    const row = await settled(other, 'failed'); assert.match(row.reason, /pulsa Reintentar/);
    api.offers.find((o) => o.offer_id === OFFERS.pico).price_vbucks = 900; G.clearGiftCache();
    try {
        assert.equal((await again(other, row)).queued, 1);
        await until(async () => api.orders.length === 3);
        assert.deepEqual(made().at(-1).body.items.map((i) => i.expected_price_vbucks), [900]);
    } finally { api.offers.find((o) => o.offer_id === OFFERS.pico).price_vbucks = 800; }
});

test('API nueva: «ya lo tiene» después de un envío en duda no manda a devolver el dinero, y el reembolso pregunta', async () => {
    const id = await order(); await move(id, 'processing'); await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'failed', { needs_check: true, error_code: 'already_owned' });
    const held = await settled(id, 'held');
    assert.match(held.reason, /^Puede que SÍ haya llegado.*lo más probable es que sí le llegó\.$/); assert.doesNotMatch(held.reason, /devuélvele|ofrécele/);
    // El cliente dice que no le llegó: se envía otra vez, y resulta que el primero sí había llegado.
    assert.equal((await again(id, held, { accept: ['gift_check'] })).queued, 1); await settled(id, 'processing');
    const dry = () => call(`/admin/gifts/orders/${id}?to=refunded`, { admin: true });
    await api.finish(api.orders[1], null, 'failed', { error_code: 'already_owned' });
    const two = await settled(id, 'failed');
    assert.match(two.reason, /seguramente le llegó con un intento anterior/); assert.doesNotMatch(two.reason, /devuélvele/);
    assert.deepEqual((await dry()).asks.map((a) => a.ask), ['gift_check'], 'el primero sigue en duda');
    await api.finish(api.orders[0], null, 'sent', { needs_check: false });
    await until(async () => (await rows(id))[0].info.lateSent);
    assert.deepEqual((await dry()).asks.map((a) => a.ask), ['gift_sent']);
    assert.equal((await refund(id)).http, 409);
});

test('API nueva: se aclara la duda, pero el objeto ya salió de la tienda: no se le dice que lo envíe otra vez', async () => {
    const id = await order(), num = n; await move(id, 'processing'); await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'failed', { needs_check: true, error_code: 'item_not_in_shop' });
    assert.match((await settled(id, 'held')).reason, /El objeto ya salió de la tienda\.$/);
    api.orders[0].items[0].needs_check = false; await run(1);
    const said = await until(() => alerts().find((x) => x.includes(`#${num} `) && /No le llegó/.test(x)));
    assert.match(said, /ofrécele otro o devuélvele su dinero/); assert.doesNotMatch((await last(id)).reason, /enviarlo otra vez/);
});

test('API nueva: el aviso de lo que falta nombra al regalo que espera; si se arregla y vuelve a fallar, avisa otra vez', async () => {
    const owner = (problem) => [{ name: 'Tienda0001', friendship: 'complete', ready_at: null, problem, missing_vbucks: problem === 'vbucks' ? 700 : 0 }];
    api.players = { Ana: { status: 'unavailable', owner: owner('vbucks') } };
    const id = await order([gift('traje'), gift('pico')]), num = n, mine = () => alerts().filter((a) => a.includes(`#${num} `));
    api.code = (i) => (i.offer_id === OFFERS.traje ? '' : 'no_vbucks'); // para el traje sí alcanza: está por salir
    await both(id); await run(2); await until(() => mine().length); await sleep(100);
    assert.equal(mine().length, 1); assert.match(mine()[0], /Pico de ejemplo.*Te toca recargar 700 pavos/);
    // Recargó; más tarde se desconecta la cuenta.
    api.players = { Ana: { status: 'unavailable' } }; await run(2);
    api.players = { Ana: { status: 'unavailable', owner: owner('disconnected') } }; await run(2); await sleep(80);
    assert.equal(mine().length, 1, 'enseguida no insiste');
    await pool.query("UPDATE supplier_orders SET info = jsonb_set(info, '{ownerAt}', to_jsonb(NOW() - INTERVAL '4 hours')) WHERE info->>'ownerTold' IS NOT NULL");
    await run(3); await until(() => mine().length > 1); await run(2); await sleep(80);
    assert.equal(mine().length, 2); assert.match(mine()[1], /Te toca volver a vincular Tienda0001/);
});

test('API nueva: mientras el panel mira si llegó, los pavos gastados no se piden otra vez', async () => {
    const id = await order(), num = n; await move(id, 'processing'); await settled(id, 'processing');
    api.players = { Ana: { status: 'unavailable', owner: [{ name: 'Tienda0001', friendship: 'complete', problem: 'vbucks', missing_vbucks: 600 }] } };
    Object.assign(api.orders[0].items[0], { needs_check: true, waiting_code: 'epic_unavailable' });
    await run(3); await sleep(80);
    assert.equal(alerts().filter((a) => a.includes(`#${num} `)).length, 0);
});

test('API nueva: cuenta desconectada con las 48 h corriendo: se dice cuándo sale de verdad, al equipo y al cliente', async () => {
    const at = Date.now() + 38 * H;
    api.players = { Ana: { status: 'unavailable', owner: [{ name: 'Tienda0001', friendship: 'waiting', ready_at: new Date(at).toISOString(), problem: 'disconnected', missing_vbucks: 0 }] } };
    assert.equal((await check('Ana')).status, 'waiting_friendship');
    const id = await order(), num = n; await move(id, 'processing'); await settled(id, 'processing');
    const said = await until(() => alerts().find((a) => a.includes(`#${num} `)));
    assert.match(said, /Sale solo .*, pero antes te toca volver a vincular Tienda0001\./);
    const g = (await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift[0];
    assert.deepEqual([g.status, Math.abs(Date.parse(g.readyAt) - at) < 2000], ['waiting_friendship', true]);
});

test('API nueva: la cuenta que agregó está llena: se le pide agregar otra, y antes de cuándo', async () => {
    api.players = { Ana: { status: 'pending_acceptance' } };
    const id = await order(), num = n, auto = async () => (await chat(id)).filter((m) => /^gift_/.test(m.meta?.auto ?? ''));
    await move(id, 'processing'); await settled(id, 'processing'); await until(async () => (await auto()).length === 1);
    api.players.Ana.full = true; await run(3);
    const said = await auto();
    assert.deepEqual(said.map((m) => m.meta.auto), ['gift_wait', 'gift_add']); assert.match(said[1].body, /ya no admite más amigos.*agrega también a \*Tienda0001\* o \*Tienda0002\*[\s\S]*Hazlo antes/);
    const g = (await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift[0];
    assert.deepEqual([g.status, g.accounts.length, !!g.addBefore], ['pending_acceptance', 2, true]);
});

test('API nueva: detener un regalo que se estaba reintentando: mirar el reembolso no lo vuelve a poner en la cola', async () => {
    const id = await order(); await move(id, 'processing'); await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'failed'); const bad = await settled(id, 'failed');
    api.on = ({ path }) => (path.endsWith('/retry') ? api.fail(429, 'rate_limited', 'Espera.', {}, { 'Retry-After': '30' }) : undefined);
    await again(id, bad); await until(async () => api.calls.some((c) => c.path.endsWith('/retry')));
    await until(async () => (await post(`/admin/gifts/orders/${id}/stop`, { row: Number(bad.id) }, { admin: true })).http === 200 || !['sending', 'processing'].includes((await last(id)).status));
    api.on = null; api.calls.length = 0;
    await call(`/admin/gifts/orders/${id}?to=refunded`, { admin: true }); await run(2);
    assert.deepEqual([api.calls.filter((c) => c.path.endsWith('/retry')).length, api.orders[0].items[0].status], [0, 'failed']);
});

test('API nueva: lo envió a mano después de marcarlo Entregado: no dice que lo recibió dos veces', async () => {
    const id = await order(), num = n; await move(id, 'processing'); await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'failed'); await settled(id, 'failed'); await until(() => alerts().some((a) => a.includes(`#${num} `)));
    assert.equal((await move(id, 'delivered')).http, 200);
    const before = alerts().length;
    await api.finish(api.orders[0], null, 'sent', { sent_by_hand: true }); await settled(id, 'completed'); await run(1); await sleep(120);
    assert.equal(alerts().length, before);
});

test('API nueva: dos regalos y el primero sale ya: no se le dice al equipo que no da tiempo', async () => {
    api.players = { Ana: { status: 'waiting_friendship', readyAt: Date.now() + 15 * H } };
    const id = await order([gift('hoy'), gift('pico')]), num = n; let first = true;
    // Se acepta con una cuenta que puede enviar uno ahora; el resto espera a otra cuenta.
    api.on = ({ method, path }) => { if (method === 'POST' && path === '/orders' && first) { first = false; api.players.Ana = { status: 'ready' }; } else { api.players.Ana = { status: 'waiting_friendship', readyAt: Date.now() + 15 * H }; for (const i of api.orders[0]?.items ?? []) i.waiting_code = i.offer_id === OFFERS.hoy ? '' : 'waiting_friendship'; } };
    await both(id); await run(3); await sleep(80);
    assert.equal(alerts().filter((a) => a.includes(`#${num} `)).length, 0);
    // El cliente tampoco ve «ya no da tiempo», y el panel no lo pone en la lista del equipo.
    const g = (await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift[0];
    assert.deepEqual(g.items.map((i) => [i.state, !!i.late]), [['waiting', false], ['waiting', false]]);
    assert.deepEqual((await rows(id)).map((r) => r.info.goes), [true, false]);
    // Y el mensaje con la fecha de la espera es solo para el que espera.
    const said = (await chat(id)).filter((m) => m.meta?.auto === 'gift_wait').map((m) => m.body);
    assert.equal(said.length, 1); assert.match(said[0], /Pico de ejemplo/); assert.doesNotMatch(said[0], /Tus regalos|Sale hoy/);
});

test('API nueva: dos regalos, y el panel les pone a los dos la espera del más caro: el que sale por la otra cuenta no «ya no da tiempo»', async () => {
    const at = Date.now() + 15 * H;
    api.players = { Ana: { status: 'waiting_friendship', readyAt: at, first: [OFFERS.hoy] } }; api.code = () => 'waiting_friendship';
    api.players.Ana.friends = [{ name: 'Tienda0001', friendship: 'complete', ready_at: null, problem: '' }, { name: 'Tienda0002', friendship: 'waiting', ready_at: new Date(at).toISOString(), problem: '' }];
    // Antes de confirmar el pago, «Mi pedido» tampoco lo dice: el panel contesta que ese le puede llegar.
    const id = await order([gift('hoy'), gift('pico')]), num = n;
    const mine = async () => (await post(`/orders/track/token_de_prueba_${num}/gift`, {})).gift[0].items.map((i) => !!i.late);
    assert.deepEqual(await mine(), [false, false]);
    await both(id); await run(3); await sleep(80);
    assert.equal(alerts().filter((a) => a.includes(`#${num} `)).length, 0);
    assert.deepEqual([(await rows(id)).map((r) => r.info.goes), await mine()], [[true, false], [false, false]]);
});

test('API nueva: a uno le faltan pavos y el otro sale ya: el aviso nombra siempre al que espera', async () => {
    const owner = [{ name: 'Tienda0002', friendship: 'waiting', ready_at: new Date(Date.now() + 15 * H).toISOString(), problem: 'vbucks', missing_vbucks: 700 }];
    for (let k = 0; k < 4; k++) {
        api.players = { Ana: { status: 'waiting_friendship', readyAt: Date.now() + 15 * H, owner } }; api.code = (i) => (i.offer_id === OFFERS.traje ? '' : 'waiting_friendship');
        const id = await order([gift('traje'), gift('pico')]), num = n, mine = () => alerts().filter((a) => a.includes(`#${num} `));
        await both(id); await until(() => mine().length); await run(2); await sleep(50);
        assert.equal(mine().length, 1); assert.match(mine()[0], /Pico de ejemplo.*pero antes te toca recargar 700 pavos/);
    }
});

test('API nueva: en duda y el panel no contesta: devolver el dinero pregunta igual', async () => {
    const id = await order(); await move(id, 'processing'); await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'failed', { needs_check: true }); await settled(id, 'held');
    for (const bad of [() => api.fail(500, 'internal'), () => api.fail(429, 'rate_limited', 'Espera.', {}, { 'Retry-After': '1' }), () => api.fail(404, 'not_found')]) {
        api.on = ({ method, path }) => (method === 'GET' && path.startsWith('/orders/') ? bad() : undefined);
        assert.deepEqual((await call(`/admin/gifts/orders/${id}?to=refunded`, { admin: true })).asks.map((a) => a.ask), ['gift_check']);
        const no = await refund(id); assert.deepEqual([no.http, no.ask], [409, 'gift_check']);
    }
});

test('API nueva: figura fallado, se envió desde el otro panel y no contesta: devolver el dinero pregunta', async () => {
    const id = await order(); await move(id, 'processing'); await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'failed'); await settled(id, 'failed');
    api.on = ({ method, path }) => (method === 'GET' && path.startsWith('/orders/') ? api.fail(500, 'internal') : undefined);
    await api.finish(api.orders[0], null, 'sent', { sent_by_hand: true });
    assert.deepEqual((await call(`/admin/gifts/orders/${id}?to=refunded`, { admin: true })).asks.map((a) => a.ask), ['gift_unknown']);
    assert.deepEqual([(await refund(id)).http, (await refund(id, { accept: ['gift_unknown'] })).http], [409, 200]);
});

test('API nueva: ya recargó y el envío quedó en duda: no se le sigue pidiendo recargar', async () => {
    api.players = { Ana: { status: 'waiting_friendship', readyAt: Date.now() + 9 * H, owner: [{ name: 'Tienda0001', friendship: 'waiting', ready_at: new Date(Date.now() + 9 * H).toISOString(), problem: 'vbucks', missing_vbucks: 700 }] } };
    const id = await order(), num = n, mine = () => alerts().filter((a) => a.includes(`#${num} `));
    await move(id, 'processing'); await settled(id, 'processing'); await until(() => mine().length === 1);
    assert.match((await last(id)).info.owner, /recargar 700 pavos/);
    api.players.Ana.status = 'unavailable'; api.players.Ana.owner[0].friendship = 'complete';
    Object.assign(api.orders[0].items[0], { needs_check: true, waiting_code: 'epic_unavailable' });
    await run(3); await sleep(80);
    assert.deepEqual([(await last(id)).info.owner, mine().length], [null, 1]);
});

test('API nueva: lo envió a mano desde su panel y esa lectura se cortó: se vuelve a mirar y el pedido se entrega', async () => {
    const id = await order(); await move(id, 'processing'); await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'failed', { error_code: 'already_owned' }); await settled(id, 'failed');
    let cut = 1; api.on = ({ method, path }) => (method === 'GET' && path.startsWith('/orders/') && cut-- > 0 ? api.fail(429, 'rate_limited', 'Espera.', {}, { 'Retry-After': '1' }) : undefined);
    await api.finish(api.orders[0], null, 'sent', { sent_by_hand: true }); await until(async () => (await last(id)).info.misses === 1);
    assert.ok((await last(id)).wake_at, 'queda pendiente de mirar');
    // Aunque antes se hubiera rendido tras un corte muy largo, la cuenta empieza de nuevo.
    api.on = ({ method, path }) => (method === 'GET' && path.startsWith('/orders/') ? api.fail(500, 'internal') : undefined);
    await pool.query("UPDATE supplier_orders SET wake_at = NOW(), info = info || '{\"misses\": 15}' WHERE order_id = $1", [id]); await run(1);
    const gave = await last(id); assert.deepEqual([gave.wake_at, gave.info.misses], [null, 0]);
    cut = 1; api.on = ({ method, path }) => (method === 'GET' && path.startsWith('/orders/') && cut-- > 0 ? api.fail(500, 'internal') : undefined);
    await api.finish(api.orders[0], null, 'sent', { sent_by_hand: true }); await until(async () => (await last(id)).info.misses === 1);
    await run(2); await settled(id, 'completed');
    assert.equal(await until(async () => { const o = (await pool.query('SELECT status FROM orders WHERE id = $1', [id])).rows[0].status; return o === 'delivered' && o; }), 'delivered');
});

test('API nueva: dos intentos en duda; llegó el primero: no se manda a devolver el dinero', async () => {
    const id = await order(); await move(id, 'processing'); await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'failed', { needs_check: true }); const held = await settled(id, 'held');
    await again(id, held, { accept: ['gift_check'] }); await settled(id, 'processing');
    await api.finish(api.orders[1], null, 'failed', { needs_check: true, error_code: 'already_owned' }); await settled(id, 'held');
    await api.finish(api.orders[0], null, 'sent', { needs_check: false }); await until(async () => (await rows(id))[0].info.lateSent);
    api.orders[1].items[0].needs_check = false; await run(2);
    const r = await until(async () => { const x = await last(id); return !x.info.check && x; });
    assert.match(r.reason, /seguramente le llegó con un intento anterior/); assert.doesNotMatch(r.reason, /No le llegó|devuélvele/);
});

test('API nueva: lo mismo con el pedido ya Entregado: no se avisa que el cliente no lo tiene', async () => {
    const id = await order(), num = n; await move(id, 'processing'); await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'failed', { needs_check: true }); const held = await settled(id, 'held');
    await again(id, held, { accept: ['gift_check'] }); await settled(id, 'processing');
    await api.finish(api.orders[1], null, 'failed', { needs_check: true, error_code: 'already_owned' }); await settled(id, 'held');
    assert.equal((await move(id, 'delivered', { accept: ['gift_check', 'gift_unknown'] })).http, 200);
    await api.finish(api.orders[0], null, 'sent', { needs_check: false }); await until(async () => (await rows(id))[0].info.lateSent);
    api.orders[1].items[0].needs_check = false; await until(async () => !(await last(id)).info.check || (await pool.query('UPDATE supplier_orders SET wake_at = NOW() WHERE order_id = $1', [id]), await run(1), false)); await sleep(100);
    assert.doesNotMatch(alerts().filter((a) => a.includes(`#${num} `)).join(' '), /el cliente no lo tiene/);
});

test('API nueva: el panel está dibujando otras fotos: se espera un poco y la foto va igual', async () => {
    api.receipt = jpg({ seed: 9 }); let busy = 0;
    api.on = ({ path }) => (path === '/receipt' && !busy++ ? api.fail(429, 'rate_limited', 'Ocupado.', {}, { 'Retry-After': '1' }) : undefined);
    const id = await order(); await move(id, 'processing'); await settled(id, 'processing');
    await api.finish(api.orders[0], null, 'sent');
    await until(async () => (await state(id)) === 'delivered');
    assert.equal(busy, 2);
    // (La foto se guarda un instante después de pasar a «Entregado».)
    const photos = async () => Number((await pool.query("SELECT COUNT(*) FROM order_messages WHERE order_id = $1 AND kind = 'image'", [id])).rows[0].count);
    await until(photos); assert.equal(await photos(), 1);
});

test('por qué falló: se ve lo que dijo Epic, no la lista de causas posibles', () => {
    const long = `Epic no permitió el regalo después de 3 intentos. Revisa la cuenta. Epic no permitió este regalo (purchase_not_allowed). Puede ser porque: ${'el jugador ya tiene el objeto, no acepta regalos o la cuenta llegó a su límite; '.repeat(3)}Detalle de Epic: The user already owns this item`;
    const t = G.shortReason(long);
    assert.ok(t.length <= 230, String(t.length));
    assert.match(t, /^Epic no permitió el regalo después de 3 intentos\..*Detalle de Epic: The user already owns this item$/);
    assert.equal(G.shortReason('Sin pavos.'), 'Sin pavos.');
    assert.equal(G.shortReason('x'.repeat(500)).length, 230);
    assert.equal(G.shortReason(null), '');
});

test('tres regalos con fechas distintas: el primer mensaje ya dice la fecha del que sale antes', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const soon = Date.now() + 70 * 3600_000, { limaWhen } = await import('../src/lib/giftRules.js');
    api.offers.find((o) => o.offer_id === OFFERS.traje).leaves = soon;
    const id = await order([gift('pico'), gift('gesto'), gift('traje')]);
    await both(id);
    const said = await until(async () => { const m = (await chat(id)).filter((x) => x.meta?.auto === 'gift_add'); return m.length && m; });
    assert.equal(said.length, 1);
    assert.ok(said[0].body.includes(limaWhen(soon - 48 * 3600_000).replace(/^el /, '')), said[0].body);
});

/* ── Lo que encontró la revisión: nada se pide dos veces ni se queda sin avisar ── */
/** Llega tarde una petición que ya se daba por perdida. */
const late = (c) => fetch(`${api.url}/orders`, { method: 'POST', headers: { Authorization: `Bearer ${c.key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(c.body) }).then((r) => r.status);
const alive = (key) => api.orders.flatMap((o) => o.items).filter((i) => i.offer_id === OFFERS[key] && ['queued', 'sending', 'sent'].includes(i.status)).length;
const aged = (id, min) => pool.query(`UPDATE supplier_orders SET info = info || jsonb_build_object('posted', NOW() - make_interval(mins => $2)), sent_at = NOW() - make_interval(mins => $2) WHERE order_id = $1`, [id, min]);

test('el panel rechaza uno y, mientras se decide qué hacer con él, se abre la hoja de reembolso: el otro no se pide dos veces', async () => {
    let no = true;
    api.players = { Ana: { status: 'not_added' } };
    api.on = async ({ method, path, body }) => {
        if (method === 'POST' && path === '/orders' && no && body.items.length > 1) return api.fail(409, 'cannot_deliver_in_time', 'No llega.', { offer_ids: [OFFERS.pico] });
        if (path === '/customers/check') await sleep(500);
    };
    const id = await order(FULL.map((k) => gift(k)));
    await move(id, 'processing');
    await until(async () => (await rows(id))[1]?.supplier_order_id || api.calls.some((c) => c.path === '/customers/check' && c.body.refresh));
    no = false; // desde aquí lo aceptaría
    await call(`/admin/gifts/orders/${id}?to=refunded`, { admin: true });
    await sleep(700);
    await run(3);
    assert.equal(alive('gesto'), 1, JSON.stringify(made().map((c) => [c.body.external_id, c.body.items.length])));
    assert.ok(alive('pico') <= 1);
});

test('un intento sin respuesta y luego un «no» para uno: si el primero llega tarde, el panel lo descarta', async () => {
    let step = 'cut';
    api.on = ({ method, path, body }) => (method === 'POST' && path === '/orders' ? (step === 'cut' ? 'cut' : body.items.some((i) => i.offer_id === OFFERS.pico) && api.fail(409, 'item_not_in_shop', 'Ya no está.', { offer_id: OFFERS.pico })) || undefined : undefined);
    const id = await order(FULL.map((k) => gift(k)));
    await move(id, 'processing');
    await until(async () => made().length && (await rows(id)).every((r) => r.info.unsure));
    const [first] = made();
    step = 'no';
    await run(3);
    await until(async () => (await rows(id))[1].status === 'processing');
    api.on = null;
    assert.equal(await late(first), 409);
    assert.deepEqual([alive('gesto'), alive('pico'), (await rows(id))[0].status], [1, 0, 'held']);
});

test('se detuvo uno sin saber si el pedido entró, y el otro tuvo que esperar su turno: conserva el número', async () => {
    const answers = ['cut', { status: 429, json: { error: { code: 'rate_limited', message: 'Espera.' } }, headers: { 'Retry-After': '1' } }];
    api.on = ({ method, path }) => (method === 'POST' && path === '/orders' ? answers.shift() : undefined);
    const id = await order(FULL.map((k) => gift(k)));
    await move(id, 'processing');
    await until(async () => made().length && (await rows(id)).every((r) => r.info.unsure));
    const [first] = made(), [a] = await rows(id);
    await aged(id, 2);
    assert.equal((await post(`/admin/gifts/orders/${id}/stop`, { row: Number(a.id) }, { admin: true })).http, 200);
    await until(async () => (await rows(id))[1].status === 'processing' || (await run(1), false));
    assert.deepEqual(made().map((c) => [c.body.external_id, c.body.items.length]), [[first.body.external_id, 2], [first.body.external_id, 1], [first.body.external_id, 1]]);
    assert.equal(await late(first), 409);
    assert.deepEqual([alive('pico'), alive('gesto')], [0, 1]);
});

test('el panel no contesta a los pedidos: abrir la hoja de reembolso no los repite una y otra vez', async () => {
    api.on = ({ method, path }) => (method === 'POST' && path === '/orders' ? { status: 502, json: { error: { code: 'epic_unavailable', message: 'Sin respuesta.' } } } : undefined);
    for (const keys of [['pico'], [...FULL, 'traje']]) {
        const id = await order(keys.map((k) => gift(k)));
        await move(id, 'processing');
        await until(async () => { const rs = await rows(id); return rs.length === keys.length && rs.every((r) => r.info.unsure); });
        api.calls.length = 0;
        const r = await call(`/admin/gifts/orders/${id}?to=refunded`, { admin: true });
        assert.equal(r.asks[0].ask, 'gift_unknown');
        for (const k of keys) assert.ok(r.asks[0].error.includes(gift(k).name), r.asks[0].error);
        assert.equal(made().length, 1);
        assert.ok((await rows(id)).every((x) => x.info.misses <= 2));
    }
});

test('falló uno y se detiene el otro: «Reintentar» lo pide de nuevo a la primera, sin avisos falsos', async () => {
    const id = await order(FULL.map((k) => gift(k)));
    await both(id);
    await api.finish(api.orders[0], OFFERS.pico, 'failed');
    await until(async () => (await rows(id))[0].status === 'failed');
    assert.equal((await post(`/admin/gifts/orders/${id}/stop`, { row: Number((await rows(id))[1].id) }, { admin: true })).http, 200);
    assert.deepEqual(api.orders[0].items.map((i) => i.status), ['failed', 'cancelled']);
    const before = alerts().length;
    assert.equal((await again(id, (await rows(id))[0])).queued, 1);
    await until(async () => (await rows(id))[0].status === 'processing');
    assert.deepEqual(api.orders.map((o) => o.items.map((i) => i.status)), [['queued', 'cancelled']], 'en el mismo pedido del panel');
    assert.equal(alerts().length, before);
});

test('corregir los dos y el panel falla en uno: se dice cuál quedó, se avisa, y se puede corregir después', async () => {
    api.players = { Mal: { status: 'not_added' }, Bien: { status: 'not_added' } };
    // Uno ya está saliendo en el panel y aquí todavía no se sabe.
    const id = await order(FULL.map((k) => gift(k, 'Mal'))), num = n;
    const [a] = await both(id);
    await api.finish(api.orders[0], OFFERS.gesto, 'sending', { quiet: true });
    const r = await again(id, a, { uid: 'Bien', server: 'epic', all: true });
    assert.deepEqual([r.http, r.queued], [200, 1]);
    assert.match(r.note, /No se cambió el usuario de «Gesto de ejemplo»: mira cómo quedó/);
    await until(() => alerts().some((x) => x.includes(`#${num} `) && /No se cambió el usuario/.test(x)));
    await api.finish(api.orders[0], OFFERS.gesto, 'cancelled');
    await until(async () => (await rows(id)).find((x) => x.product_id === OFFERS.gesto).status === 'held');
    const g = (await rows(id)).find((x) => x.product_id === OFFERS.gesto);
    assert.deepEqual([g.user_id, g.info.who], ['Mal', true], 'sigue contando como usuario por corregir');
    // Y si la cancelación falla una vez, nada queda a medias sin decirlo; la segunda vez salen los dos juntos.
    const other = await order(FULL.map((k) => gift(k, 'Mal')));
    const [x] = await both(other);
    let bad = 2;
    api.on = ({ path }) => (path.endsWith('/cancel') && bad-- > 0 ? { status: 500, json: {} } : undefined);
    const first = await again(other, x, { uid: 'Bien', server: 'epic', all: true });
    assert.match(first.note ?? first.error ?? '', /No se cambió el usuario de/);
    api.on = null;
    await run(3);
    const wrong = async () => { const all = await rows(other); return all.filter((r1) => r1.user_id === 'Mal' && !all.some((r2) => r2.item_id === r1.item_id && Number(r2.id) > Number(r1.id))); };
    const w = await wrong();
    if (w.length) assert.equal((await again(other, w[0], { uid: 'Bien', server: 'epic', all: true })).queued, w.length);
    await until(async () => (await rows(other)).filter((r1) => r1.user_id === 'Bien' && r1.status === 'processing').length === 2);
    assert.deepEqual(await wrong(), []);
});

test('corregir los dos, pero el elegido ya salió o no se puede: al otro no se le toca', async () => {
    api.players = { Mal: { status: 'not_added' }, Bien: { status: 'not_added' }, Ana: { status: 'not_added' }, Beto: { status: 'not_added' } };
    const id = await order(FULL.map((k) => gift(k, 'Mal')));
    const [a] = await both(id);
    await api.finish(api.orders[0], OFFERS.pico, 'sent', { quiet: true });
    const r = await again(id, a, { uid: 'Bien', server: 'epic', all: true });
    assert.equal(r.http, 409); assert.match(r.error, /ya se envió/); assert.doesNotMatch(r.error, /No se cambió/);
    assert.deepEqual([(await rows(id))[1].status, api.orders[0].items[1].status], ['processing', 'queued']);
    const id2 = await order([gift('pico', 'Ana'), gift('pico', 'Beto'), gift('gesto', 'Beto')]);
    await both(id2);
    const r2 = await again(id2, (await rows(id2))[1], { uid: 'Ana', server: 'epic', all: true });
    assert.equal(r2.http, 409); assert.match(r2.error, /Ese mismo objeto ya va/);
    assert.ok((await rows(id2)).every((x) => x.status === 'processing'));
});

test('el panel estuvo caído casi una hora y al volver rechaza uno: el otro sale igual', async () => {
    for (const [code, details] of [['item_not_in_shop', { offer_id: OFFERS.pico }], ['invalid_request', {}], ['price_changed', { offer_id: OFFERS.pico }]]) {
        api.orders.length = 0;
        let down = true;
        api.on = ({ method, path, body }) => (method !== 'POST' || path !== '/orders' ? undefined : down ? 'cut' : body.items.some((i) => i.offer_id === OFFERS.pico) ? api.fail(409, code, 'No.', details) : undefined);
        const id = await order(FULL.map((k) => gift(k)));
        await move(id, 'processing');
        await until(async () => { const rs = await rows(id); return rs.length === 2 && rs.every((r) => r.info.unsure); });
        await pool.query("UPDATE supplier_orders SET created_at = NOW() - INTERVAL '50 minutes' WHERE order_id = $1", [id]);
        await aged(id, 50);
        down = false;
        await until(async () => (await rows(id)).map((r) => r.status).join() === 'held,processing' || (await run(1), false));
        assert.deepEqual([code, (await rows(id)).map((r) => r.status), api.orders.length], [code, ['held', 'processing'], 1]);
    }
});

test('el segundo falla más tarde por lo mismo: también se avisa', async () => {
    const id = await order([...FULL, 'traje'].map((k) => gift(k))), num = n, mine = () => alerts().filter((x) => x.includes(`#${num} `));
    await both(id);
    await api.finish(api.orders[0], OFFERS.pico, 'failed');
    await until(() => mine().length === 1);
    // Resuelto a mano: ya no dice nada del que falla después, aunque sea enseguida.
    assert.equal((await post(`/admin/auto/orders/${id}/manual`, { row: Number((await rows(id))[0].id) }, { admin: true })).http, 200);
    await api.finish(api.orders[0], OFFERS.gesto, 'failed');
    await until(() => mine().length === 2);
    assert.equal(mine().length, 2);
    await pool.query(`UPDATE supplier_orders SET info = jsonb_set(info, '{said,at}', to_jsonb(NOW() - INTERVAL '1 minute')) WHERE info ? 'said'`);
    await api.finish(api.orders[0], OFFERS.traje, 'failed');
    await until(() => mine().length === 3);
    assert.equal(mine().length, 3);
});

test('el motor ya estaba leyendo al otro cuando se detuvo uno: igual se vuelve a pedir', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order(FULL.map((k) => gift(k)));
    const [a] = await both(id), before = alerts().length;
    api.hookUrl = ''; // el panel de verdad manda sus avisos cada 10 segundos: aquí taparían el cruce
    await sleep(60);
    // La lectura del motor sale antes de cancelar y se contesta después; la respuesta de la cancelación llega aún más tarde.
    let cancelled; const done = new Promise((ok) => { cancelled = ok; });
    const read = await fetch(`${api.url}/orders/${api.orders[0].id}`, { headers: { Authorization: 'Bearer ks_live_prueba_local' } }).then((r) => r.json());
    let held = true;
    api.on = async ({ method, path }) => {
        if (method === 'GET' && path === `/orders/${api.orders[0].id}` && held) { held = false; await done; return { status: 200, json: { ...read, status: 'cancelled', items: read.items.map((i) => ({ ...i, status: 'cancelled' })) } }; }
        if (path.endsWith('/cancel')) { for (const i of api.orders[0].items) i.status = 'cancelled'; api.orders[0].status = 'cancelled'; cancelled(); await sleep(150); return { status: 200, json: { ...read, status: 'cancelled', items: read.items.map((i) => ({ ...i, status: 'cancelled' })) } }; }
    };
    await pool.query("UPDATE supplier_orders SET wake_at = CASE WHEN product_id = $1 THEN NOW() ELSE NOW() + INTERVAL '1 hour' END", [OFFERS.gesto]);
    const tick = G.giftTick();
    await until(() => !held);
    assert.equal((await post(`/admin/gifts/orders/${id}/stop`, { row: Number(a.id) }, { admin: true })).http, 200);
    await tick; api.on = null;
    await until(async () => api.orders.length === 2 && (await rows(id))[1].status === 'processing' || (await run(1), false));
    assert.deepEqual([(await rows(id)).map((r) => r.status), api.orders.length, alerts().length], [['held', 'processing'], 2, before]);
});

test('se detuvo uno y el panel dejó de contestar un buen rato: al volver, el otro se pide igual', async () => {
    api.players = { Ana: { status: 'not_added' } }; api.partial = false; // un panel que cancela el pedido completo
    const id = await order(FULL.map((k) => gift(k)));
    const [a] = await both(id), before = alerts().length;
    let down = false;
    api.on = ({ path }) => { if (path.endsWith('/cancel') && !down) { down = true; return 'cut-after'; } return down ? 'cut' : undefined; };
    api.hookUrl = '';
    assert.equal((await post(`/admin/gifts/orders/${id}/stop`, { row: Number(a.id) }, { admin: true })).http, 409);
    await pool.query("UPDATE supplier_orders SET info = jsonb_set(info, '{regroup}', to_jsonb(NOW() - INTERVAL '40 minutes')) WHERE info->>'regroup' IS NOT NULL");
    api.on = null;
    await until(async () => (await rows(id)).map((r) => r.status).join() === 'held,processing' || (await run(1), false));
    assert.deepEqual([(await rows(id)).map((r) => r.status), api.orders.length, alerts().length], [['held', 'processing'], 2, before]);
});

test('falló uno y se «corrige» con el mismo usuario, junto con el que esperaba: salen los dos', async () => {
    api.players = { Ana: { status: 'not_added' } };
    const id = await order(FULL.map((k) => gift(k)));
    await both(id);
    await api.finish(api.orders[0], OFFERS.pico, 'failed');
    await until(async () => (await rows(id))[0].status === 'failed');
    const before = alerts().length, [a, b] = await rows(id);
    const r = await again(id, a, { uid: 'ana', server: 'epic', all: [Number(b.id)] });
    assert.deepEqual([r.http, r.queued, r.note], [200, 2, undefined]);
    await until(async () => (await rows(id)).filter((x) => x.status === 'processing').length === 2);
    assert.deepEqual(api.orders.map((o) => o.items.map((i) => i.status)), [['failed', 'cancelled'], ['queued', 'queued']]);
    assert.equal(alerts().length, before);
});

test('se aceptó corregir los dos y, mientras se confirmaba, uno salió: se dice', async () => {
    api.players = { Mal: { status: 'not_added' }, Bien: { status: 'not_added' } };
    const id = await order(FULL.map((k) => gift(k, 'Mal')));
    const [a, b] = await both(id);
    await api.finish(api.orders[0], OFFERS.gesto, 'sent');
    await until(async () => (await rows(id))[1].status === 'completed');
    const r = await again(id, a, { uid: 'Bien', server: 'epic', all: [Number(b.id)] });
    assert.deepEqual([r.http, r.queued], [200, 1]);
    assert.match(r.note, /No se cambió el usuario de «Gesto de ejemplo»/);
});

test('el que se detuvo se vuelve a enviar con el número que se había guardado: el intento viejo no lo cancela', async () => {
    for (const how of ['directo', 'sin respuesta']) {
        const answers = ['cut', { status: 429, json: { error: { code: 'rate_limited', message: 'Espera.' } }, headers: { 'Retry-After': '1' } }];
        api.players = { Ana: { status: 'not_added' } };
        api.calls.length = 0; api.orders.length = 0;
        api.on = ({ method, path }) => (method === 'POST' && path === '/orders' ? answers.shift() : undefined);
        const id = await order(FULL.map((k) => gift(k)));
        await move(id, 'processing');
        await until(async () => made().length && (await rows(id)).every((r) => r.info.unsure));
        const [a] = await rows(id);
        await aged(id, 2);
        await post(`/admin/gifts/orders/${id}/stop`, { row: Number(a.id) }, { admin: true });
        await until(() => made().length === 2);
        if (how === 'sin respuesta') answers.push('cut-after');
        assert.equal((await again(id, (await rows(id))[0])).queued, 1);
        const live = async () => (await rows(id)).filter((r) => r.status === 'processing').length === 2;
        await until(async () => (await live()) || (await run(1), false));
        await run(3);
        assert.deepEqual([how, api.orders.length, api.orders[0].items.map((i) => i.status)], [how, 1, ['queued', 'queued']]);
        assert.ok(!api.calls.some((c) => c.path.endsWith('/cancel')), how);
    }
});

/* ── La foto del panel ── */
const photos = async (id) => (await pool.query("SELECT meta FROM order_messages WHERE order_id = $1 AND kind = 'image' AND sender = 'admin' ORDER BY id", [id])).rows;
const asked = () => api.calls.filter((c) => c.path === '/receipt');
test('la foto del panel va con el aviso de entrega: una por jugador, con todos sus regalos', async () => {
    api.receipt = jpg({ seed: 7 });
    const id = await order([gift('pico'), gift('gesto'), gift('traje', 'Beto')], { currency: 'USD', total: 20 });
    await both(id);
    await api.work();
    await until(async () => (await state(id)) === 'delivered');
    await until(async () => (await photos(id)).length === 2); // se guardan justo después del cambio de estado
    assert.deepEqual((await photos(id)).map((m) => m.meta), [{ delivery: true }, { delivery: true }]);
    assert.ok(await until(async () => (await chat(id)).some((m) => /las capturas/.test(m.body)))); // el mensaje sale justo después del cambio de estado
    assert.deepEqual(asked().map((c) => [c.query.get('order_ids'), c.query.get('prices')]).sort(), api.orders.map((o) => [o.id, 'vbucks']).sort());
    assert.match(asked()[0].query.get('reference'), /^#\d+$/);
});

test('entregado a mano: la foto también va, salvo que el equipo ya adjunte la suya', async () => {
    for (const own of [false, true]) {
        api.receipt = jpg({ seed: 8 }); api.calls.length = 0;
        const id = await order([gift('pico'), BOOK]);
        await move(id, 'processing'); await settled(id, 'processing');
        await api.finish(api.orders.at(-1), null, 'sent');
        await settled(id, 'completed');
        assert.equal((await move(id, 'delivered', own ? { images: [{ data: b64(jpg({ seed: 9 })) }] } : {})).http, 200);
        assert.deepEqual([(await photos(id)).length, asked().length], [1, own ? 0 : 1]);
        assert.equal(asked()[0]?.query.get('prices') ?? null, null);
    }
});

test('sin foto, con algo que no es una imagen o sin respuesta: el pedido se entrega igual', async () => {
    for (const how of ['nada', 'rara', 'cut']) {
        api.receipt = how === 'nada' ? null : Buffer.from('<html>no soy una foto</html>'.repeat(20));
        api.on = ({ path }) => (path === '/receipt' && how === 'cut' ? 'cut' : undefined);
        const id = await order([gift('pico', `Ana ${how}`)]);
        await move(id, 'processing'); await settled(id, 'processing');
        await api.work();
        await until(async () => (await state(id)) === 'delivered');
        assert.equal((await photos(id)).length, 0);
        assert.ok(!(await chat(id)).some((m) => /captura/.test(m.body)), how);
    }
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
    const work = setInterval(() => void api.tellWaits().then(api.work), 50), sale = api.work;
    // El de «espera» sale a los 5 minutos: aquí, cuando ya avisó que espera y la prueba lo vio en la cola.
    const since = {}, seen = (o) => api.calls.some((c) => c.method === 'GET' && c.path === `/orders/${o.id}`) && Date.now() - (since[o.id] ??= Date.now()) > 250;
    api.work = async () => { for (const o of api.orders) for (const i of o.items) if (/espera/.test(o.player.name) && i.status === 'queued') if (i._told_at && seen(o)) i._at = 0; return sale(); };
    const a = await Test.startGiftTest({ pace: 0.02 });
    assert.equal((await Test.startGiftTest({ pace: 0.02 })).why, 'running');
    await a.done; clearInterval(work); api.work = sale;
    const t = (await call('/admin/gifts', { admin: true })).test;
    assert.equal(t.state, 'done');
    assert.deepEqual(t.steps.filter((s) => s.ok !== true), []);
    assert.equal(t.steps.length, 15);
    assert.deepEqual(api.orders.filter((o) => /sinpavos/.test(o.player.name)).map((o) => o.status), ['cancelled'], 'no queda nada en la cola del panel');
    assert.match(t.steps.find((s) => s.id === 'espera2').note, /^Sale (hoy|mañana|el) .*\(hora de Perú\)/);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM supplier_orders')).rows[0].n, 0);
    assert.ok(api.orders.every((o) => o.test && o.external_id.startsWith('PRUEBA-')));
});
