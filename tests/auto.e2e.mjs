// Entregas automáticas de punta a punta, con un Postgres temporal propio y el proveedor simulado (no compra nada).
// Uso:  npm run test:auto   (tarda ~20 s; no toca .localdb ni ninguna base real)
import { test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';

const PORT = 5439;
const dir = mkdtempSync(join(tmpdir(), 'ks-auto-pg-'));
const MAIL = mkdtempSync(join(tmpdir(), 'ks-auto-mail-'));
for (const k of Object.keys(process.env)) if (/^(RESEND|VAPID|RAILWAY|R2_|EYAD|KIDSTORE_)/.test(k)) delete process.env[k];
Object.assign(process.env, {
    DATABASE_URL: `postgresql://postgres:local@localhost:${PORT}/auto`, PGSSLMODE: 'disable', EYAD_SIMULADO: '1',
    MAIL_PREVIEW_DIR: MAIL, ADMIN_EMAIL: 'equipo.prueba@example.com', STORAGE_DRIVER: 'local', INTERNAL_API_KEY: 'x', ADMIN_SESSION_TOKEN: 'x',
});
const pg = new EmbeddedPostgres({ databaseDir: join(dir, 'db'), user: 'postgres', password: 'local', port: PORT, persistent: true, // la carpeta se borra abajo
    initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {} });

let pool, A, Sim, S;
before(async () => {
    await pg.initialise(); await pg.start(); await pg.createDatabase('auto');
    const db = await import('../src/db.js');
    pool = db.default;
    await db.initDB();
    await db.initDB(); // se puede repetir en cada arranque
    A = await import('../src/lib/autoDelivery.js');
    Sim = await import('../src/lib/eyadSim.js');
    S = await import('../src/lib/orderStatus.js');
}, { timeout: 90_000 });
after(async () => {
    await pool?.end(); await pg.stop();
    // Windows tarda un momento en soltar los archivos de la base: se reintenta (rmSync no lo hace, aunque se le pida).
    for (const d of [dir, MAIL]) await rm(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { suggestPackage, AUTO_GAMES } = await import('../src/lib/autoProducts.js');
await import('./juegoConServidor.mjs');
async function turnOn(extra = {}) {
    for (const [id, g] of Object.entries(AUTO_GAMES)) {
        const packs = await A.getPacks(g.api);
        await A.saveConfig(`game:${id}`, { on: true, packs: Object.fromEntries(g.products.map((p) => { const s = suggestPackage({ game: id, ...p }, packs); return [p.slug, { id: s.id, name: s.name }]; })) });
    }
    await A.saveConfig('main', { dailyLimitUsd: 500, ...extra });
}
let n = 1000;
const HOK = { product_id: 'tokens-240', name: '240 Tokens', price: 12.9, quantity: 1, details: { uid: '123456789' } };
const RBX = { product_id: 'usuario-1000-robux', name: '1.000 Robux', price: 37.9, quantity: 1, details: { gameName: '@Ana_123' } };
const PASS = { product_id: 'gamepass-1000', name: '1.000 Robux', price: 38.57, quantity: 1, details: { link: 'https://www.roblox.com/game-pass/123456789/Mi-Pase' } };
async function order(items = [HOK], o = {}) {
    const sum = items.reduce((a, i) => a + i.price * i.quantity, 0);
    const r = await pool.query(
        `INSERT INTO orders (order_id, user_email, total, currency, status, form_data, lang, proof_key, access_token, payment_method)
         VALUES ($1, 'cliente@example.com', $2, $3, $4, $5, $6, 'comprobante', $7, 'Yape') RETURNING id`,
        [String(++n), o.total ?? sum, o.currency || 'PEN', o.status || 'processing', JSON.stringify({ name: 'Ana', ...(o.form || {}) }), o.lang || 'ES', `tok${n}`]);
    const id = r.rows[0].id;
    for (const i of items) await pool.query('INSERT INTO order_items (order_id, product_id, name, price, quantity, details) VALUES ($1,$2,$3,$4,$5,$6)', [id, i.product_id, i.name, i.price, i.quantity, i.details || null]);
    return id;
}
const rows = async (id) => (await pool.query('SELECT * FROM supplier_orders WHERE order_id = $1 ORDER BY id', [id])).rows;
const status = async (id) => (await pool.query('SELECT status FROM orders WHERE id = $1', [id])).rows[0].status;
const chat = async (id) => (await pool.query('SELECT sender, kind, body FROM order_messages WHERE order_id = $1 ORDER BY id', [id])).rows;
const alerts = () => readdirSync(MAIL).filter((f) => f.includes('equipo.prueba')).map((f) => readFileSync(join(MAIL, f), 'utf8').match(/Asunto: (.*) -->/)[1]);
const customerMails = () => readdirSync(MAIL).filter((f) => f.includes('cliente@example.com')).length;
/** Avanza el reloj de las compras pendientes y da pasos hasta que no quede nada vivo (o se acaben los pasos). */
async function run(steps = 6) {
    for (let i = 0; i < steps; i++) {
        await pool.query("UPDATE supplier_orders SET next_at = NOW() - INTERVAL '1 second' WHERE status IN ('queued','sending','processing')");
        await A.tick();
        await sleep(15);
    }
}
beforeEach(async () => {
    await sleep(60); // que terminen los correos de la prueba anterior
    await pool.query('TRUNCATE orders, supplier_orders, supplier_config RESTART IDENTITY CASCADE');
    for (const f of readdirSync(MAIL)) rmSync(join(MAIL, f));
    A.clearCatalog();
    Sim.simReset({ delivery: 0 });
});

test('todo empieza apagado: confirmar un pago no compra nada', async () => {
    const id = await order();
    assert.deepEqual(await A.queueAutoDelivery(id), { queued: 0, held: 0, why: 'nothing' });
    await run(2);
    assert.equal(Sim.simOrders().length, 0);
    assert.equal(await status(id), 'processing');
});

test('compra, llega y el pedido queda Entregado con los avisos de siempre', async () => {
    await turnOn();
    const id = await order();
    assert.equal((await A.queueAutoDelivery(id)).queued, 1);
    await run();
    const [r] = await rows(id);
    assert.equal(r.status, 'completed');
    assert.equal(Number(r.charged_usd), 2.42);
    assert.equal(r.player_name, 'Jugador6789');
    assert.equal(r.simulated, true);
    assert.ok(r.announced_at);
    assert.equal(await status(id), 'delivered');
    const msgs = await chat(id);
    assert.ok(msgs.some((m) => m.kind === 'status' && m.body === 'delivered'));
    assert.equal(msgs.filter((m) => m.kind === 'status').length, 1);
    await sleep(100);
    assert.equal(customerMails(), 1);
    assert.equal(Sim.simOrders().length, 1);
    assert.deepEqual(Sim.simOrders()[0].body, { game: 'hok', package_id: r.package_id, user_id: '123456789', payment_reference: r.reference, max_charge_usd: 3.5, allow_fallback: false, fallback_max_pct: 30 });
});

test('varias unidades y productos: una compra por unidad y un solo aviso al final', async () => {
    await turnOn();
    const id = await order([{ ...HOK, quantity: 2 }, { product_id: 'lunita-60-uid', name: '60 Lunita', price: 4.99, quantity: 1, details: { uid: '900000001', server: 'América' } }]);
    await A.queueAutoDelivery(id);
    await run();
    assert.equal(Sim.simOrders().length, 3);
    assert.equal(Sim.simOrders().find((o) => o.body.game === 'wuthering').body.server, 'america');
    assert.equal(new Set(Sim.simOrders().map((o) => o.body.payment_reference)).size, 3);
    assert.equal(await status(id), 'delivered');
    assert.equal((await chat(id)).filter((m) => m.kind === 'status' && m.body === 'delivered').length, 1);
});

test('se corta la conexión DESPUÉS de que el proveedor aceptó: no compra dos veces', async () => {
    await turnOn();
    let cut = true;
    Sim.simReset({ delivery: 0, onCall: async (path, _b, go) => { const r = go(); if (path.endsWith('/order') && cut) { cut = false; return { http: 0, data: {} }; } return r; } });
    const id = await order();
    await A.queueAutoDelivery(id);
    await run();
    assert.equal(Sim.simOrders().length, 1);
    assert.equal(Sim.simBalance(), 97.58);
    assert.equal(await status(id), 'delivered');
});

test('se corta ANTES de llegar: repite la misma petición con la misma referencia', async () => {
    await turnOn();
    const sent = [];
    Sim.simReset({ delivery: 0, onCall: async (path, b, go) => { if (path.endsWith('/order')) { sent.push(JSON.stringify(b)); if (sent.length < 3) return { http: sent.length === 1 ? 0 : 503, data: {} }; } return go(); } });
    const id = await order();
    await A.queueAutoDelivery(id);
    await run(8);
    assert.equal(sent.length, 3);
    assert.equal(new Set(sent).size, 1, 'cuerpo idéntico');
    assert.equal(Sim.simOrders().length, 1);
    assert.equal(await status(id), 'delivered');
});

test('el servidor se reinicia justo antes de enviar: al volver la envía una sola vez', async () => {
    await turnOn();
    const id = await order();
    await A.queueAutoDelivery(id);
    let crash = true;
    Sim.simReset({ delivery: 0, onCall: async (path, _b, go) => { if (path.endsWith('/order') && crash) { crash = false; throw new Error('reinicio'); } return go(); } });
    await run();
    assert.equal(Sim.simOrders().length, 1);
    assert.equal(await status(id), 'delivered');
});

test('dos instancias a la vez no compran doble', async () => {
    await turnOn();
    const id = await order();
    const q = await Promise.all([A.queueAutoDelivery(id), A.queueAutoDelivery(id), A.queueAutoDelivery(id)]);
    assert.equal(q.reduce((a, x) => a + x.queued, 0), 1);
    await Promise.all([A.tick(), A.tick(), A.tick()]);
    await run();
    assert.equal(Sim.simOrders().length, 1);
    assert.equal((await chat(id)).filter((m) => m.body === 'delivered').length, 1);
});

test('la recarga falla: se avisa, no se marca entregado y se puede reintentar con otra referencia', async () => {
    await turnOn();
    const id = await order([{ ...HOK, details: { uid: '555501111' } }]);
    await A.queueAutoDelivery(id);
    await run();
    let r = await rows(id);
    assert.equal(r[0].status, 'failed');
    assert.equal(Number(r[0].charged_usd), 0);
    assert.equal(await status(id), 'processing');
    await sleep(60);
    assert.ok(alerts().some((a) => /falló/.test(a)), alerts().join());
    // Volver a confirmar solo no recompra; el botón Reintentar sí.
    assert.equal((await A.queueAutoDelivery(id)).queued, 0);
    await pool.query("UPDATE order_items SET details = '{\"uid\":\"555501234\"}' WHERE order_id = $1", [id]);
    assert.equal((await A.queueAutoDelivery(id, { retry: true })).queued, 1);
    await run();
    r = await rows(id);
    assert.notEqual(r[0].reference, r[1].reference);
    assert.equal(r[1].status, 'completed');
    assert.equal(await status(id), 'delivered');
});

test('ID inexistente, ID con letras, sin servidor o demasiadas unidades: no se compra y se avisa', async () => {
    await turnOn();
    const cases = [
        [{ ...HOK, details: { uid: '777700000' } }, /No existe un jugador/],
        [{ ...HOK, details: { uid: 'Pepe#12' } }, /ID de jugador no es válido: solo lleva números/],
        [{ ...RBX, details: { gameName: 'Ana0000' } }, /No existe una cuenta de Roblox con el usuario Ana0000/],
        [{ ...RBX, details: { gameName: 'Ana Pérez' } }, /usuario de Roblox no es válido/],
        [{ ...PASS, details: { link: 'https://www.roblox.com/games/123' } }, /enlace del Gamepass no es válido/],
        [{ ...PASS, details: { link: '123450000' } }, /No se encontró el Gamepass/],
        [{ ...PASS, details: { link: '123454444' } }, /cuesta 1529 Robux y debe costar 1429/],
        [{ ...PASS, details: { link: '123455555' } }, /no está a la venta/],
        [{ product_id: 'lunita-60-uid', name: '60 Lunita', price: 4.99, quantity: 1, details: { uid: '900000001' } }, /servidor/],
        [{ ...HOK, quantity: 6 }, /más de 5/],
    ];
    for (const [item, why] of cases) {
        const id = await order([item]);
        await A.queueAutoDelivery(id);
        await run(2);
        const r = await rows(id);
        assert.equal(r.length, 1);
        assert.equal(r[0].status, 'held');
        assert.match(r[0].reason, why);
        assert.equal(await status(id), 'processing');
    }
    assert.equal(Sim.simOrders().length, 0);
    await sleep(80);
    assert.ok(alerts().length >= 4);
});

test('no se puede comprobar el ID: insiste y a los 15 min lo deja para el equipo', async () => {
    await turnOn();
    const id = await order([{ ...HOK, details: { uid: '888803333' } }]);
    await A.queueAutoDelivery(id);
    await run(3);
    assert.equal((await rows(id))[0].status, 'queued');
    await pool.query("UPDATE supplier_orders SET created_at = NOW() - INTERVAL '16 minutes'");
    await run(1);
    assert.equal((await rows(id))[0].status, 'held');
    assert.equal(Sim.simOrders().length, 0);
});

test('precio alterado en el pedido: no se compra', async () => {
    await turnOn();
    const id = await order([{ product_id: 'tokens-8000', name: '8000 Tokens', price: 1, quantity: 1, details: { uid: '123456789' } }]);
    await A.queueAutoDelivery(id);
    await run(2);
    assert.match((await rows(id))[0].reason, /lo máximo para no perder/);
    assert.equal(Sim.simOrders().length, 0);
});

test('sin saldo, límite diario y pausa: se queda para el equipo sin gastar', async () => {
    await turnOn();
    Sim.simReset({ balance: 1, delivery: 0 });
    let id = await order(); await A.queueAutoDelivery(id); await run(2);
    assert.match((await rows(id))[0].reason, /saldo/);
    assert.equal(Sim.simOrders().length, 0);

    Sim.simReset({ delivery: 0 });
    await A.saveConfig('main', { dailyLimitUsd: 5 });
    const ids = [await order(), await order(), await order()];
    for (const i of ids) await A.queueAutoDelivery(i);
    await run();
    assert.equal(Sim.simOrders().length, 2, 'dos de $2.42 caben en $5; la tercera no, aunque salgan a la vez');
    assert.equal((await Promise.all(ids.map(rows))).flat().filter((r) => /límite de hoy/.test(r.reason || '')).length, 1);

    await A.saveConfig('main', { dailyLimitUsd: 500, paused: true });
    id = await order();
    assert.equal((await A.queueAutoDelivery(id)).why, 'paused');
    await A.saveConfig('main', { dailyLimitUsd: 500 });
    await A.queueAutoDelivery(id);
    await A.saveConfig('main', { dailyLimitUsd: 500, paused: true });
    await run(2);
    assert.match((await rows(id))[0].reason, /pausa/);
    assert.equal(Sim.simOrders().length, 2);
});

test('corregir el ID desde el panel: solo una recarga que no salió, y con un ID válido', async () => {
    await turnOn();
    const id = await order([{ ...HOK, details: { uid: '777700000', gameName: 'Ana' } }, { product_id: 'lunita-60-uid', name: '60 Lunita', price: 4.99, quantity: 1, details: { uid: '900000001', server: 'América' } }], { form: { uid: '777700000' } });
    await A.queueAutoDelivery(id);
    await run();
    const [bad, good] = await rows(id);
    assert.equal(bad.status, 'held'); assert.equal(good.status, 'completed');
    for (const [row, uid, why] of [[bad.id, 'hola', 'fix'], [good.id, '123456789', 'row'], [99999, '123456789', 'row'], [null, '123456789', 'row']]) {
        assert.equal((await A.queueAutoDelivery(id, { retry: true, row, fix: { uid } })).why, why);
    }
    assert.equal((await A.queueAutoDelivery(id, { retry: true, row: Number(bad.id), fix: { uid: '777 700 123' } })).queued, 1);
    await run();
    assert.equal(await status(id), 'delivered');
    assert.equal(Sim.simOrders().length, 2);
    assert.equal((await pool.query('SELECT form_data FROM orders WHERE id = $1', [id])).rows[0].form_data.uid, '777700123');
    const d = (await pool.query('SELECT details FROM order_items WHERE order_id = $1 ORDER BY id', [id])).rows.map((r) => r.details);
    assert.deepEqual(d, [{ uid: '777700123', gameName: 'Ana' }, { uid: '900000001', server: 'América' }]);
});

test('pedido mixto: avisa de lo que ya llegó y deja el resto al equipo', async () => {
    await turnOn();
    const id = await order([HOK, { product_id: 'pavos-1000', name: '1000 Pavos', price: 30, quantity: 1 }]);
    await A.queueAutoDelivery(id);
    await run();
    assert.equal(await status(id), 'processing');
    const partial = (await chat(id)).filter((m) => /Ya está en tu cuenta:\* 240 Tokens\.\n\nSeguimos/.test(m.body || ''));
    assert.equal(partial.length, 1);
    await sleep(60);
    assert.equal(alerts().filter((a) => /Falta una parte/.test(a)).length, 1);
    assert.ok(readdirSync(MAIL).some((f) => f.includes('equipo.prueba') && readFileSync(join(MAIL, f), 'utf8').includes('1000 Pavos · Global')));
});

test('pago confirmado con la tienda cerrada: dice cuándo, salvo que todo el pedido se entregue solo', async () => {
    const { adminUpdateStatusController } = await import('../src/controllers/admin.controller.js');
    await turnOn();
    const confirm = async (items, lang) => {
        const id = await order(items, { status: 'payment_review', lang }), res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; } };
        const num = (await pool.query('SELECT order_id FROM orders WHERE id = $1', [id])).rows[0].order_id;
        // El de este pedido: el que se entrega solo manda otro correo mientras tanto.
        const find = () => readdirSync(MAIL).map((f) => readFileSync(join(MAIL, f), 'utf8')).find((h) => h.includes(`Asunto: ${lang === 'EN' ? 'Payment confirmed — order' : 'Pago confirmado — pedido'} #${num} `) && h.includes('</html>'));
        await adminUpdateStatusController({ body: { id: String(id), status: 'processing', from: 'payment_review' } }, res);
        assert.equal(res.code, 200, res.body.error);
        for (let i = 0; i < 40 && !find(); i++) await sleep(25);
        const mail = find() ?? '';
        return { chat: (await chat(id)).find((m) => /confirmado|confirmed/.test(m.body)).body, mail };
    };
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-21T04:00:00Z') }); // domingo, 11:00 p. m. en Lima
    try {
        const alone = await confirm([HOK]);
        assert.ok(/Ya estamos cargando/.test(alone.chat) && /Ya estamos preparando/.test(alone.mail), alone.chat);
        for (const items of [[HOK, { ...HOK, product_id: 'grupo-1000-robux', name: '1.000 Robux' }], [{ ...HOK, details: { uid: 'abc' } }], [{ ...HOK, quantity: 6 }]]) {
            const o = await confirm(items);
            assert.ok(!/Ya estamos/.test(o.chat + o.mail) && o.mail.includes('mañana a las 9:00 a. m.'), o.chat);
        }
        await A.saveConfig('main', { dailyLimitUsd: 500, paused: true });
        const paused = await confirm([HOK], 'EN');
        assert.ok(paused.chat.includes('tomorrow at 9:00 AM') && paused.chat.includes('as soon as we open') && paused.mail.includes('tomorrow at 9:00 AM'), paused.chat);
        mock.timers.setTime(Date.parse('2026-12-21T14:00:00Z')); // lunes, 9:00 a. m.
        assert.match((await confirm([HOK])).chat, /Ya estamos cargando/);
    } finally { mock.timers.reset(); }
});

test('mientras se compra no se puede entregar a mano; si se fuerza y luego llega, avisa y no cambia el estado', async () => {
    await turnOn();
    Sim.simReset({ delivery: 1e9 });
    const id = await order();
    await A.queueAutoDelivery(id);
    await run(2);
    assert.equal((await rows(id))[0].status, 'processing');
    assert.equal(await A.releaseAutoDelivery(id), 'running');
    assert.equal(await A.releaseAutoDelivery(id, { accept: ['running'] }), 'ok');
    await S.applyOrderStatus({ id, from: 'processing', status: 'cancelled' });
    const live = Sim.simOrders()[0]; live.at = -1e12;
    await run();
    assert.equal((await rows(id))[0].status, 'completed');
    assert.equal(await status(id), 'cancelled');
    await sleep(60);
    assert.equal(alerts().filter((a) => /llegó igual/.test(a)).length, 1);
});

test('en cola todavía: cambiar el pedido a mano la anula; volver a confirmar la retoma', async () => {
    await turnOn();
    const id = await order();
    await pool.query("INSERT INTO supplier_orders (order_id, item_id, reference, game, product_id, user_id, status, simulated) SELECT $1, id, 'r1', 'hok', product_id, '123456789', 'queued', true FROM order_items WHERE order_id = $1", [id]);
    // Marcarlo Entregado dejaría al cliente sin esa recarga: se pregunta. Y si el pedido ya cambió, no se anula nada.
    assert.equal(await A.releaseAutoDelivery(id, { from: 'processing', to: 'delivered' }), 'queued');
    assert.equal(await A.releaseAutoDelivery(id, { from: 'payment_review', to: 'refunded' }), 'changed');
    assert.equal((await rows(id))[0].status, 'queued');
    assert.equal(await A.releaseAutoDelivery(id, { from: 'processing', to: 'cancelled' }), 'ok');
    assert.equal((await rows(id))[0].status, 'cancelled');
    await run(2);
    assert.equal(Sim.simOrders().length, 0);
    assert.equal((await A.queueAutoDelivery(id)).queued, 1);
    await run();
    assert.equal(await status(id), 'delivered');
    // Ya entregado: reabrirlo y volver a confirmar no compra otra vez, ni siquiera con Reintentar.
    await S.applyOrderStatus({ id, from: 'delivered', status: 'processing' });
    assert.equal((await A.queueAutoDelivery(id)).why, 'delivered');
    assert.equal((await A.queueAutoDelivery(id, { retry: true })).queued, 0);
    assert.equal(Sim.simOrders().length, 1);
});

test('entregado a mano y reabierto: confirmar otra vez no compra nada', async () => {
    await turnOn();
    const id = await order();
    await S.applyOrderStatus({ id, from: 'processing', status: 'delivered' });
    await S.applyOrderStatus({ id, from: 'delivered', status: 'processing' });
    assert.equal((await A.queueAutoDelivery(id)).queued, 0);
});

test('«sin confirmar»: espera, avisa una vez, lo recuerda a las 3 horas y nunca la da por perdida', async () => {
    await turnOn();
    const id = await order([{ ...HOK, details: { uid: '666602222' } }]);
    await A.queueAutoDelivery(id);
    await run(3);
    assert.equal((await rows(id))[0].status, 'processing');
    await pool.query("UPDATE supplier_orders SET sent_at = NOW() - INTERVAL '20 minutes'");
    await run(3);
    assert.equal((await rows(id))[0].status, 'processing');
    await sleep(60);
    assert.equal(alerts().filter((a) => /tardando/.test(a)).length, 1);
    await pool.query("UPDATE supplier_orders SET alerted_at = NOW() - INTERVAL '181 minutes'");
    await run(3);
    await sleep(60);
    assert.equal(alerts().filter((a) => /tardando/.test(a)).length, 2);
    assert.equal((await rows(id))[0].status, 'processing');
    assert.equal(Sim.simOrders().length, 1);
});

/* ── Lo que encontró la revisión del 22 dic ── */

const NO_STOCK = { http: 503, data: { success: false, error: 'This product cannot be filled right now.', code: 'SOURCE_UNAVAILABLE', no_order: true, retry_after_seconds: 30 } };

test('no había stock al enviar: vuelve a la cola, y si se cancela, se entrega a mano o se pausa, ya no se compra', async () => {
    for (const end of ['cancelled', 'refunded', 'delivered', 'pausa']) {
        await turnOn();
        let stock = false;
        Sim.simReset({ delivery: 0, onCall: async (path, _b, go) => (path.endsWith('/order') && !stock ? NO_STOCK : go()) });
        const id = await order();
        await A.queueAutoDelivery(id);
        await run(1);
        assert.equal((await rows(id))[0].status, 'queued');
        if (end === 'pausa') await A.saveConfig('main', { dailyLimitUsd: 500, paused: true });
        else {
            assert.equal(await A.releaseAutoDelivery(id, { accept: end === 'delivered' ? ['queued'] : [], from: 'processing', to: end }), 'ok');
            await S.applyOrderStatus({ id, from: 'processing', status: end });
        }
        stock = true;
        await run(4);
        assert.equal(Sim.simOrders().length, 0, end);
        assert.equal((await rows(id))[0].status, end === 'pausa' ? 'held' : 'cancelled');
    }
});

test('dos vueltas a la vez con la misma compra y sin stock: ninguna la anula, y se compra una sola vez cuando vuelve', async () => {
    const gate = () => { let open; const wait = new Promise((r) => { open = r; }); return { wait, open }; };
    for (let ms = 0; ms < 6; ms++) {
        await turnOn();
        const checks = [gate(), gate()], asked = gate();
        let n = 0, stock = false;
        Sim.simReset({ delivery: 0, onCall: async (path, _b, go) => {
            if (path.endsWith('/order') && !stock) { asked.open(); await sleep(ms); return NO_STOCK; }
            if (/validate/.test(path) && !stock && n < 2) await checks[n++].wait;
            return go();
        } });
        const id = await order();
        await A.queueAutoDelivery(id);
        const laps = [];
        for (let i = 0; i < 100 && n < 2; i++) {
            await pool.query("UPDATE supplier_orders SET next_at = NOW() - INTERVAL '1 second' WHERE status = 'queued'");
            laps.push(A.tick());
            await sleep(20);
        }
        assert.equal(n, 2, 'las dos comprueban el ID a la vez');
        checks[0].open();
        await asked.wait; // la primera ya la envió
        checks[1].open();
        await Promise.all(laps);
        await sleep(60);
        assert.notEqual((await rows(id))[0].status, 'cancelled', `${ms} ms`);
        stock = true;
        await run(5);
        assert.equal(await status(id), 'delivered');
        assert.equal(Sim.simOrders().length, 1);
    }
});

test('no había stock y vuelve: se compra una sola vez, con la misma referencia; si no vuelve en 15 min, al equipo', async () => {
    await turnOn();
    let sent = [], stock = false;
    Sim.simReset({ delivery: 0, onCall: async (path, b, go) => { if (path.endsWith('/order')) { sent.push(b.payment_reference); if (!stock) return NO_STOCK; } return go(); } });
    let id = await order();
    await A.queueAutoDelivery(id);
    await run(2);
    stock = true;
    await run(4);
    assert.equal(new Set(sent).size, 1);
    assert.equal(Sim.simOrders().length, 1);
    assert.equal(await status(id), 'delivered');
    stock = false;
    id = await order();
    await A.queueAutoDelivery(id);
    await run(1);
    await pool.query("UPDATE supplier_orders SET created_at = NOW() - INTERVAL '16 minutes' WHERE order_id = $1", [id]);
    await run(1);
    assert.equal((await rows(id))[0].status, 'held');
});

test('se cortó antes de llegar y el pedido se canceló a la fuerza: no se reenvía, y a las 24 h se cierra', async () => {
    await turnOn();
    let up = false;
    Sim.simReset({ delivery: 0, onCall: async (_p, _b, go) => (_p.endsWith('/order') && !up ? { http: 0, data: {} } : go()) });
    const id = await order();
    await A.queueAutoDelivery(id);
    await run(1);
    assert.equal((await rows(id))[0].status, 'sending');
    assert.equal(await A.releaseAutoDelivery(id, { from: 'processing', to: 'cancelled' }), 'running');
    await A.releaseAutoDelivery(id, { accept: ['running'] });
    await S.applyOrderStatus({ id, from: 'processing', status: 'cancelled' });
    up = true;
    await run(4);
    assert.equal(Sim.simOrders().length, 0);
    assert.equal((await rows(id))[0].status, 'sending');
    await pool.query("UPDATE supplier_orders SET sent_at = NOW() - INTERVAL '25 hours'");
    await run(1);
    assert.equal((await rows(id))[0].status, 'cancelled');
    await sleep(60);
    assert.equal(alerts().length, 0);
});

test('en pausa tampoco se reenvía lo que no llegó; al reanudar sale una sola vez', async () => {
    await turnOn();
    let up = false;
    Sim.simReset({ delivery: 0, onCall: async (p, _b, go) => (p.endsWith('/order') && !up ? { http: 0, data: {} } : go()) });
    const id = await order();
    await A.queueAutoDelivery(id);
    await run(1);
    await A.saveConfig('main', { dailyLimitUsd: 500, paused: true });
    up = true;
    await run(3);
    assert.equal(Sim.simOrders().length, 0);
    await A.saveConfig('main', { dailyLimitUsd: 500 });
    await run(3);
    assert.equal(Sim.simOrders().length, 1);
    assert.equal(await status(id), 'delivered');
});

test('se cancela justo mientras se comprueba el ID: queda anulada y no pide entregarla a mano', async () => {
    await turnOn();
    const id = await order([{ ...HOK, details: { uid: '777700000' } }]);
    Sim.simReset({ delivery: 0, onCall: async (path, _b, go) => {
        if (path.endsWith('/validate')) { await A.releaseAutoDelivery(id); await S.applyOrderStatus({ id, from: 'processing', status: 'cancelled' }); }
        return go();
    } });
    await A.queueAutoDelivery(id);
    await run(2);
    assert.equal((await rows(id))[0].status, 'cancelled');
    await sleep(60);
    assert.equal(alerts().length, 0);
});

test('reintentar o corregir UNA recarga no toca las demás; «ya la hice a mano» cuenta como entregada', async () => {
    await turnOn();
    const id = await order([{ ...HOK, details: { uid: '100000000' } }, { product_id: 'tokens-80', name: '80 Tokens', price: 4.99, quantity: 2, details: { uid: '777700000' } }]);
    await A.queueAutoDelivery(id);
    await run();
    let r = await rows(id);
    assert.deepEqual(r.map((x) => x.status), ['held', 'held', 'held']);
    assert.equal(await A.markManual(id, Number(r[0].id)), true);
    assert.equal(await A.markManual(id, Number(r[0].id)), false);
    assert.equal(await status(id), 'processing');
    // Corregir el ID del segundo producto vale para sus 2 unidades, y la que se hizo a mano no se vuelve a comprar.
    assert.equal((await A.queueAutoDelivery(id, { retry: true, row: Number(r[1].id), fix: { uid: '777700123' } })).queued, 2);
    await run();
    assert.deepEqual(Sim.simOrders().map((o) => o.body.user_id), ['777700123', '777700123']);
    assert.equal(await status(id), 'delivered');
    // Sin corregir: solo esa unidad.
    const two = await order([{ ...HOK, quantity: 2, details: { uid: '100000000' } }]);
    await A.queueAutoDelivery(two);
    await run();
    r = await rows(two);
    assert.equal((await A.queueAutoDelivery(two, { retry: true, row: Number(r[1].id) })).queued, 1);
    assert.deepEqual((await rows(two)).map((x) => [x.unit, x.status]), [[1, 'held'], [2, 'held'], [2, 'queued']]);
});

test('la recarga llega con el pedido fuera de sitio: avisa, y al volver a confirmarlo queda Entregado sin comprar otra vez', async () => {
    await turnOn();
    Sim.simReset({ delivery: 1e9 });
    const id = await order();
    await A.queueAutoDelivery(id);
    await run(2);
    await A.releaseAutoDelivery(id, { accept: ['running'] });
    await S.applyOrderStatus({ id, from: 'processing', status: 'payment_review' });
    Sim.simOrders()[0].at = -1e12;
    await run(2);
    await sleep(60);
    assert.equal(alerts().filter((a) => /llegó igual/.test(a)).length, 1);
    await S.applyOrderStatus({ id, from: 'payment_review', status: 'processing' });
    assert.equal((await A.queueAutoDelivery(id)).why, 'nothing');
    assert.equal(await status(id), 'delivered');
    assert.equal(Sim.simOrders().length, 1);
});

test('forzado a Entregado y la recarga llega después: avisa de la doble entrega (y no avisa cuando lo entregó solo)', async () => {
    await turnOn();
    Sim.simReset({ delivery: 1e9 });
    const id = await order();
    await A.queueAutoDelivery(id);
    await run(2);
    await A.releaseAutoDelivery(id, { accept: ['running'], from: 'processing', to: 'delivered' });
    await S.applyOrderStatus({ id, from: 'processing', status: 'delivered' });
    Sim.simOrders()[0].at = -1e12;
    await run(2);
    await sleep(60);
    assert.equal(alerts().filter((a) => /llegó igual/.test(a)).length, 1);
    // Entrega normal con dos recargas que llegan a la vez: ningún aviso al equipo.
    Sim.simReset({ delivery: 0 });
    const ok = await order([HOK, { product_id: 'tokens-80', name: '80 Tokens', price: 4.99, quantity: 2, details: { uid: '123456789' } }]);
    await A.queueAutoDelivery(ok);
    await run();
    await A.finishOrder(ok);
    await sleep(60);
    assert.equal(await status(ok), 'delivered');
    assert.equal(alerts().length, 1);
});

test('límite del día: tampoco se autoriza a cobrar más de lo que queda', async () => {
    await turnOn({ dailyLimitUsd: 3 });
    const id = await order();
    await A.queueAutoDelivery(id);
    await run();
    assert.equal(Sim.simOrders()[0].body.max_charge_usd, 3); // por el precio del pedido serían 3.50
    assert.equal(await status(id), 'delivered');
});

test('más de 5 unidades repartidas en varias líneas, y reintentar algo que no se puede: motivo claro sin más avisos', async () => {
    await turnOn();
    const line = { product_id: 'tokens-80', name: '80 Tokens', price: 4.99, quantity: 3, details: { uid: '123456789' } };
    const id = await order([line, line]);
    assert.deepEqual([(await A.queueAutoDelivery(id)).held, (await rows(id)).length], [2, 2]);
    await sleep(60);
    const before = alerts().length;
    for (let i = 0; i < 3; i++) {
        const r = await A.queueAutoDelivery(id, { retry: true });
        assert.equal(r.why, 'problem'); assert.match(r.reason, /Son 6 unidades/);
    }
    await sleep(60);
    assert.equal((await rows(id)).length, 2);
    assert.equal(alerts().length, before);
    assert.equal(Sim.simOrders().length, 0);
});

test('PayPal: el máximo se calcula con lo que queda después de su comisión', async () => {
    await turnOn();
    const id = await order([{ product_id: 'tokens-560', name: '560 Tokens', price: 25.9, quantity: 1, details: { uid: '123456789' } }], { currency: 'USD', total: 5.9 });
    await pool.query("UPDATE orders SET payment_method = 'paypal' WHERE id = $1", [id]);
    await A.queueAutoDelivery(id);
    await run(2);
    assert.match((await rows(id))[0].reason, /lo máximo para no perder es \$5\.01/); // (5.90 × 0.946 − 0.30) × 0.95; cuesta 5.60
    assert.equal(Sim.simOrders().length, 0);
});

test('servidor apagado mucho rato: lo que quedó en cola no se compra al volver', async () => {
    await turnOn();
    const id = await order();
    await pool.query("INSERT INTO supplier_orders (order_id, item_id, reference, game, product_id, user_id, status, simulated, created_at) SELECT $1, id, 'r9', 'hok', product_id, '123456789', 'queued', true, NOW() - INTERVAL '3 hours' FROM order_items WHERE order_id = $1", [id]);
    await run(2);
    assert.equal((await rows(id))[0].status, 'held');
    assert.equal(Sim.simOrders().length, 0);
});

test('se quita la clave con compras pendientes: lo que no salió queda para el equipo y lo enviado se avisa una vez al día', async () => {
    const id = await order([{ ...HOK, quantity: 2 }]);
    await pool.query("INSERT INTO supplier_orders (order_id, item_id, unit, reference, game, product_id, user_id, status, simulated) SELECT $1, id, u.n, 'k' || u.n, 'hok', product_id, '123456789', u.s, false FROM order_items, (VALUES (1, 'queued'), (2, 'processing')) AS u(n, s) WHERE order_id = $1", [id]);
    assert.equal(await A.closeOrphans(), 2);
    assert.equal(await A.closeOrphans(), 0);
    assert.deepEqual((await rows(id)).map((r) => r.status), ['held', 'processing']);
    await sleep(80);
    assert.equal(alerts().length, 2);
});

test('la recarga llegó pero el servidor se cayó antes de avisar: al volver se entrega', async () => {
    await turnOn();
    const id = await order();
    await pool.query("INSERT INTO supplier_orders (order_id, item_id, reference, game, product_id, user_id, status, simulated, finished_at) SELECT $1, id, 'r2', 'hok', product_id, '123456789', 'completed', true, NOW() FROM order_items WHERE order_id = $1", [id]);
    await A.tick();
    assert.equal(await status(id), 'delivered');
});

/* ── Lo que encontró la segunda revisión ── */

const LUNITA = { product_id: 'lunita-60-uid', name: '60 Lunita', price: 4.99, quantity: 1, details: { uid: '900000001', server: 'América' } };

test('no llegó a salir, se entregó a mano y el pedido se reabre: no se compra; si el equipo la pide otra vez, sí', async () => {
    for (const end of ['delivered', 'refunded']) {
        await turnOn();
        let up = false;
        Sim.simReset({ delivery: 0, onCall: async (p, _b, go) => (p.endsWith('/order') && !up ? { http: 0, data: {} } : go()) });
        const id = await order();
        await A.queueAutoDelivery(id);
        await run(1);
        await A.releaseAutoDelivery(id, { accept: ['running'], from: 'processing', to: end });
        await S.applyOrderStatus({ id, from: 'processing', status: end });
        up = true;
        await S.applyOrderStatus({ id, from: end, status: 'processing' });
        assert.equal((await A.queueAutoDelivery(id)).why, 'delivered');
        await run(4);
        assert.equal(Sim.simOrders().length, 0, end);
        assert.equal(await status(id), 'processing');
        await pool.query("UPDATE supplier_orders SET sent_at = NOW() - INTERVAL '25 hours' WHERE order_id = $1", [id]);
        await run(1);
        const [r] = await rows(id);
        assert.equal(r.status, 'held');
        assert.equal((await A.queueAutoDelivery(id, { retry: true, row: Number(r.id) })).queued, 1);
        await run();
        assert.equal(Sim.simOrders().length, 1);
        assert.equal(await status(id), 'delivered');
    }
});

test('una en curso y otra en cola: marcar Entregado pide aceptar los dos avisos, uno por uno', async () => {
    await turnOn();
    let stock = false;
    Sim.simReset({ delivery: 1e9, onCall: async (p, b, go) => (p.endsWith('/order') && b.game === 'wuthering' && !stock ? NO_STOCK : go()) });
    const id = await order([HOK, LUNITA]);
    await A.queueAutoDelivery(id);
    await run(1);
    assert.deepEqual((await rows(id)).map((r) => r.status), ['processing', 'queued']);
    const to = { from: 'processing', to: 'delivered' };
    assert.equal(await A.releaseAutoDelivery(id, to), 'running');
    assert.equal(await A.releaseAutoDelivery(id, { ...to, accept: ['running'] }), 'queued');
    assert.equal(await A.releaseAutoDelivery(id, { ...to, accept: ['queued'] }), 'running');
    assert.equal((await rows(id))[1].status, 'queued');
    assert.equal(await A.releaseAutoDelivery(id, { ...to, accept: ['running', 'queued'] }), 'ok');
    assert.equal((await rows(id))[1].status, 'cancelled');
});

test('corregir el ID también cambia las unidades que esperan en cola, aunque se estén comprobando en ese momento', async () => {
    await turnOn();
    let stock = false, n = 0;
    const slow = async (p, b, go) => {
        if (p.endsWith('/order')) return n++ === 0 ? { http: 200, data: { status: 'failed' } } : stock ? go() : NO_STOCK;
        return go();
    };
    Sim.simReset({ delivery: 0, onCall: slow });
    let id = await order([{ ...HOK, quantity: 2 }]);
    await A.queueAutoDelivery(id);
    await run(1);
    let r = await rows(id);
    assert.deepEqual(r.map((x) => x.status).sort(), ['failed', 'queued']);
    const bad = r.find((x) => x.status === 'failed'), waiting = r.find((x) => x.status === 'queued');
    assert.equal((await A.queueAutoDelivery(id, { retry: true, row: Number(bad.id), fix: { uid: '555666777' } })).queued, 1);
    r = await rows(id);
    assert.equal(r.find((x) => x.id === waiting.id).user_id, '555666777');
    assert.notEqual(r.find((x) => x.id === waiting.id).reference, waiting.reference);
    stock = true;
    await run();
    assert.deepEqual(Sim.simOrders().map((o) => o.body.user_id), ['555666777', '555666777']);
    assert.equal(await status(id), 'delivered');

    // La corrección llega justo mientras se comprueba el ID anterior.
    let fixed = false;
    Sim.simReset({ delivery: 0, onCall: async (p, b, go) => {
        if (p.endsWith('/validate') && b.user_id === '123456789' && !fixed) {
            fixed = true;
            const held = (await rows(id)).find((x) => x.status === 'held');
            await A.queueAutoDelivery(id, { retry: true, row: Number(held.id), fix: { uid: '555666777' } });
        }
        return go();
    } });
    id = await order([{ ...HOK, quantity: 2 }]);
    await A.queueAutoDelivery(id);
    await pool.query("UPDATE supplier_orders SET status = 'held' WHERE order_id = $1 AND unit = 1", [id]);
    await run();
    assert.equal(fixed, true);
    assert.deepEqual(Sim.simOrders().map((o) => o.body.user_id), ['555666777', '555666777']);
    assert.equal(await status(id), 'delivered');
});

test('«corregir» con el mismo ID mientras se comprueba la otra unidad: la referencia guardada es la que se compró', async () => {
    await turnOn();
    const id = await order([{ ...HOK, quantity: 2 }]);
    await A.queueAutoDelivery(id);
    await pool.query("UPDATE supplier_orders SET status = 'failed' WHERE order_id = $1 AND unit = 1", [id]);
    let once = false;
    Sim.simReset({ delivery: 0, onCall: async (p, _b, go) => {
        if (p.endsWith('/validate') && !once) {
            once = true;
            const bad = (await rows(id)).find((x) => x.status === 'failed');
            assert.equal((await A.queueAutoDelivery(id, { retry: true, row: Number(bad.id), fix: { uid: '123 456 789' } })).queued, 1);
        }
        return go();
    } });
    await run();
    const done = (await rows(id)).filter((r) => r.status === 'completed');
    assert.deepEqual(done.map((r) => r.reference).sort(), Sim.simOrders().map((o) => o.body.payment_reference).sort());
    assert.equal(done.length, 2);
    assert.equal(await status(id), 'delivered');
});

test('una unidad se cortó sin llegar y luego se corrige el ID: no se reenvía con el anterior', async () => {
    await turnOn();
    let up = false, n = 0;
    Sim.simReset({ delivery: 0, onCall: async (p, _b, go) => (p.endsWith('/order') && !up ? (n++ === 0 ? { http: 200, data: { status: 'failed' } } : { http: 0, data: {} }) : go()) });
    const id = await order([{ ...HOK, quantity: 2 }]);
    await A.queueAutoDelivery(id);
    await run(1);
    const r = await rows(id), bad = r.find((x) => x.status === 'failed'), cut = r.find((x) => x.status === 'sending');
    const q = await A.queueAutoDelivery(id, { retry: true, row: Number(bad.id), fix: { uid: '555666777' } });
    assert.deepEqual([q.queued, q.oldId], [1, 1]);
    up = true;
    await run();
    assert.deepEqual(Sim.simOrders().map((o) => o.body.user_id), ['555666777']);
    assert.equal(await status(id), 'processing');
    // Pasado un día queda para el equipo; Reintentar la compra con el ID bueno.
    await pool.query("UPDATE supplier_orders SET sent_at = NOW() - INTERVAL '25 hours' WHERE id = $1", [cut.id]);
    await run(1);
    assert.equal((await rows(id)).find((x) => x.id === cut.id).status, 'held');
    assert.equal((await A.queueAutoDelivery(id, { retry: true, row: Number(cut.id) })).queued, 1);
    await run();
    assert.deepEqual(Sim.simOrders().map((o) => o.body.user_id), ['555666777', '555666777']);
    assert.equal(await status(id), 'delivered');
});

test('corregir el ID cuando otra unidad ya salió con el anterior: lo dice', async () => {
    await turnOn();
    let first = true;
    Sim.simReset({ delivery: 0, onCall: async (p, _b, go) => { if (p.endsWith('/order') && first) { first = false; return { http: 200, data: { status: 'failed' } }; } return go(); } });
    const id = await order([{ ...HOK, quantity: 2 }]);
    await A.queueAutoDelivery(id);
    await run();
    const bad = (await rows(id)).find((x) => x.status === 'failed');
    const r = await A.queueAutoDelivery(id, { retry: true, row: Number(bad.id), fix: { uid: '555666777' } });
    assert.deepEqual([r.queued, r.oldId], [1, 1]);
});

test('sin stock y luego un rechazo sin «no_order»: se cierra con su motivo, no queda «recargando»', async () => {
    await turnOn();
    let n = 0;
    Sim.simReset({ delivery: 0, onCall: async (p, _b, go) => (p.endsWith('/order') ? (n++ === 0 ? NO_STOCK : { http: 400, data: { error: 'Insufficient balance. Your balance is $0.10.' } }) : go()) });
    const id = await order();
    await A.queueAutoDelivery(id);
    await run();
    const [r] = await rows(id);
    assert.equal(r.status, 'held');
    assert.match(r.reason, /No alcanza el saldo/);
    assert.equal(n, 2);
});

test('el proveedor comprueba al jugador pero no deja comprar (403): queda para el equipo con lo que dijo, sin insistir', async () => {
    await turnOn();
    let n = 0, closed = true;
    Sim.simReset({ delivery: 0, onCall: async (p, _b, go) => (p.endsWith('/order') && closed ? (n++, { http: 403, data: { error: 'Orders are not enabled for this account.' }, rid: 'req-9', plain: false }) : go()) });
    const id = await order();
    await A.queueAutoDelivery(id);
    await run();
    const [r] = await rows(id);
    assert.equal(r.status, 'held');
    assert.equal(r.reason, 'EyadStore rechazó la conexión de nuestra tienda (error 403). Dijo: «Orders are not enabled for this account». Código para su soporte: req-9.');
    assert.ok(r.player_name);
    assert.equal(n, 1); // una sola vez: no se repite sola
    assert.equal(await status(id), 'processing');
    assert.match((await A.testBuying()).reason, /Orders are not enabled/);
    closed = false;
    assert.equal((await A.testBuying()).state, 'open'); // la compra vacía no crea ningún pedido ni gasta
    assert.equal(await A.spentToday(), 0);
    await A.queueAutoDelivery(id, { retry: true, row: Number(r.id) });
    await run();
    const all = await rows(id);
    assert.equal(all.at(-1).status, 'completed');
    assert.notEqual(all.at(-1).reference, r.reference);
    assert.equal(await status(id), 'delivered');
});

test('varias unidades rechazadas (403), cada una con su código para soporte: un solo aviso, sin el código a medias', async () => {
    await turnOn();
    let n = 0;
    Sim.simReset({ delivery: 0, onCall: async (p, _b, go) => (p.endsWith('/order') ? { http: 403, data: { error: 'Access from this network is not authorized.' }, rid: `req-${++n}`, plain: false } : go()) });
    const id = await order([{ ...HOK, quantity: 3 }]), before = alerts().length;
    await A.queueAutoDelivery(id);
    await run();
    const rs = await rows(id);
    assert.deepEqual(rs.map((r) => r.status), ['held', 'held', 'held']);
    assert.equal(new Set(rs.map((r) => r.reason)).size, 3); // en el pedido, cada una con el suyo
    assert.equal(alerts().length - before, 1);
    const mail = readdirSync(MAIL).filter((f) => f.includes('equipo.prueba')).sort().map((f) => readFileSync(join(MAIL, f), 'utf8')).at(-1);
    assert.match(mail, /No acepta la dirección/); assert.doesNotMatch(mail, /Código para/);
});

test('un 403 que no contestó su API: se pregunta por la referencia antes de darla por no comprada', async () => {
    for (const known of [true, false, null]) { // sí la tiene · no la conoce · tampoco se puede preguntar
        await turnOn();
        let asked = 0;
        const web = { http: 403, data: {}, rid: '9abc-LIM', plain: true };
        Sim.simReset({ delivery: 0, onCall: async (p, _b, go) => {
            if (p.endsWith('/order')) { if (known) await go(); return web; }
            if (p.endsWith('/order/status')) { asked++; return known === null ? web : go(); }
            return go();
        } });
        const id = await order();
        await A.queueAutoDelivery(id);
        await run();
        const [r] = await rows(id);
        assert.equal(asked, 1);
        assert.equal(r.status, known ? 'completed' : 'held');
        if (known === false) assert.match(r.reason, /filtro de su web\. Código para su soporte: 9abc-LIM\.$/);
        if (known === null) assert.ok(r.reason.endsWith(`busca en EyadStore ${r.reference}. Código para su soporte: 9abc-LIM.`), r.reason);
    }
});

test('una sola fila por toda la línea: «ya la hice a mano» vale por todas sus unidades y cierra el pedido', async () => {
    await turnOn();
    const id = await order([{ ...HOK, quantity: 3, details: { uid: 'Pepe#12' } }, LUNITA]);
    await A.queueAutoDelivery(id);
    assert.equal((await rows(id)).length, 2);
    assert.equal(await A.markManual(id, Number((await rows(id))[0].id)), true);
    await run();
    assert.equal(await status(id), 'delivered');
    assert.equal((await chat(id)).filter((m) => /Seguimos con el resto/.test(m.body || '')).length, 0);
    // Al revés: primero llega la automática; al marcar la última hecha a mano, el pedido pasa a Entregado.
    const two = await order([{ ...HOK, details: { uid: '100000000' } }, LUNITA]);
    await A.queueAutoDelivery(two);
    await run();
    assert.equal(await status(two), 'processing');
    assert.equal(await A.markManual(two, Number((await rows(two))[0].id)), true);
    assert.equal(await status(two), 'delivered');
    assert.equal((await chat(two)).filter((m) => m.kind === 'status' && m.body === 'delivered').length, 1);
});

test('volver a confirmar en pausa un pedido cuya recarga ya llegó: queda Entregado sin comprar nada', async () => {
    await turnOn();
    Sim.simReset({ delivery: 1e9 });
    const id = await order();
    await A.queueAutoDelivery(id);
    await run(2);
    await A.releaseAutoDelivery(id, { accept: ['running'] });
    await S.applyOrderStatus({ id, from: 'processing', status: 'cancelled' });
    Sim.simOrders()[0].at = -1e12;
    await run(2);
    await A.saveConfig('main', { dailyLimitUsd: 500, paused: true });
    await S.applyOrderStatus({ id, from: 'cancelled', status: 'processing' });
    assert.equal((await A.queueAutoDelivery(id)).why, 'paused');
    assert.equal(await status(id), 'delivered');
    assert.equal(Sim.simOrders().length, 1);
});

test('entregado a mano, reabierto y la recarga llega después: avisa de la posible doble entrega', async () => {
    await turnOn();
    Sim.simReset({ delivery: 1e9 });
    const id = await order([HOK, { product_id: 'pavos-1000', name: '1000 Pavos', price: 30, quantity: 1 }]);
    await A.queueAutoDelivery(id);
    await run(2);
    await A.releaseAutoDelivery(id, { accept: ['running'], from: 'processing', to: 'delivered' });
    await S.applyOrderStatus({ id, from: 'processing', status: 'delivered' });
    await S.applyOrderStatus({ id, from: 'delivered', status: 'processing' });
    Sim.simOrders()[0].at = -1e12;
    await run(2);
    await sleep(60);
    assert.equal(alerts().filter((a) => /llegó igual/.test(a)).length, 1);
    assert.equal(await status(id), 'processing');
});

test('sin clave: lo enviado se avisa aunque ya se hubiera avisado de que tardaba, y se puede marcar hecho a mano', async () => {
    const id = await order([HOK, { product_id: 'pavos-1000', name: '1000 Pavos', price: 30, quantity: 1 }]);
    await pool.query("INSERT INTO supplier_orders (order_id, item_id, reference, game, product_id, user_id, status, simulated, alerted_at, sent_at) SELECT $1, id, 'k9', 'hok', product_id, '123456789', 'sending', false, NOW() - INTERVAL '1 hour', NOW() - INTERVAL '2 hours' FROM order_items WHERE order_id = $1 AND product_id = 'tokens-240'", [id]);
    assert.equal(await A.closeOrphans(), 1);
    assert.equal(await A.closeOrphans(), 0);
    const [r] = await rows(id);
    assert.match(r.reason, /Se quitó la clave/);
    assert.equal(await A.markManual(id, Number(r.id)), false); // con clave, una compra en curso no se puede cerrar a mano
    delete process.env.EYAD_SIMULADO;
    try { assert.equal(await A.markManual(id, Number(r.id)), true); } finally { process.env.EYAD_SIMULADO = '1'; }
    assert.equal((await rows(id))[0].status, 'manual');
    assert.equal(await status(id), 'processing');
});

test('una compra enviada hace más de un día que el proveedor no conoce: no se reenvía, queda para el equipo', async () => {
    await turnOn();
    const id = await order();
    await A.queueAutoDelivery(id);
    let up = false;
    Sim.simReset({ delivery: 0, onCall: async (p, _b, go) => (p.endsWith('/order') && !up ? { http: 0, data: {} } : go()) });
    await run(1);
    await pool.query("UPDATE supplier_orders SET sent_at = NOW() - INTERVAL '3 days'");
    up = true;
    await run(3);
    assert.equal(Sim.simOrders().length, 0);
    assert.equal((await rows(id))[0].status, 'held');
});

test('el catálogo del proveedor se cae: se compra con la última lectura, y el precio máximo sigue mandando', async () => {
    await turnOn();
    const real = Date.now;
    try {
        for (const [limit, end] of [[1, 'completed'], [0, 'held']]) {
            Sim.simReset({ delivery: 0, onCall: async (p, b, go) => (p.endsWith('/packages') ? { http: 504, data: {} }
                : p.endsWith('/order') && !limit ? { http: 200, data: { success: false, status: 'failed', no_order: true, error: 'Live price above max_charge_usd' } } : go()) });
            const id = await order();
            await A.queueAutoDelivery(id);
            Date.now = () => real() + 6 * 60_000; // la lectura guardada ya venció
            await run();
            Date.now = real;
            assert.equal((await rows(id))[0].status, end);
        }
    } finally { Date.now = real; }
});

test('el servidor se reinicia con el catálogo caído: usa la última lista de precios guardada', async () => {
    await turnOn();
    await sleep(100); // se guarda sin esperar
    Sim.simReset({ delivery: 0, onCall: async (p, _b, go) => (p.endsWith('/packages') ? { http: 504, data: {} } : go()) });
    A.clearCatalog();
    await A.restoreCatalog();
    assert.ok(A.catalogState('hok').packs.length > 5);
    const real = Date.now;
    const id = await order();
    await A.queueAutoDelivery(id);
    try { Date.now = () => real() + 6 * 60_000; await run(); } finally { Date.now = real; }
    assert.equal(await status(id), 'delivered');
});

test('el proveedor responde una lista vacía: cuenta como «no se pudo leer», no borra los precios guardados', async () => {
    await turnOn();
    await sleep(100);
    Sim.simReset({ delivery: 0, onCall: async (p, _b, go) => (p.endsWith('/packages') ? { http: 200, data: { success: true, packages: [] } } : go()) });
    const real = Date.now;
    try {
        Date.now = () => real() + 6 * 60_000;
        assert.equal(await A.getPacks('hok'), null);
        const c = A.catalogState('hok');
        assert.ok(c.packs.length > 5); assert.match(c.error, /no tiene nada disponible/);
        const id = await order();
        await A.queueAutoDelivery(id);
        await run();
        assert.equal(await status(id), 'delivered'); // con la última lista
    } finally { Date.now = real; }
    const saved = (await pool.query("SELECT value FROM supplier_config WHERE key = 'packs:sim:hok'")).rows[0].value;
    assert.ok(saved.packs.length > 5);
    await A.saveConfig('packs:sim:hok', { at: 1, packs: [] }); // guardada por una versión anterior
    A.clearCatalog();
    await A.restoreCatalog();
    assert.equal(A.catalogState('hok').packs, null);
});

test('varias unidades que fallan por lo mismo: un solo aviso al equipo', async () => {
    await turnOn();
    const before = alerts().length;
    const id = await order([{ ...RBX, quantity: 3, details: { gameName: 'nadie0000' } }]);
    await A.queueAutoDelivery(id);
    await run(2);
    assert.deepEqual((await rows(id)).map((r) => r.status), ['held', 'held', 'held']);
    await sleep(100);
    assert.equal(alerts().length - before, 1);
});

/** La unidad 1 termina con una hora ANTERIOR a las demás, pero se guarda después: así las dos podían creerse la primera. */
async function slowFirstUnit(fn) {
    await pool.query(`CREATE FUNCTION prueba_tarda() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.unit = 1 AND NEW.status IN ('held', 'failed') AND OLD.status <> NEW.status THEN
            NEW.finished_at := NEW.finished_at - INTERVAL '1 second';
            PERFORM pg_sleep(0.2);
        END IF;
        RETURN NEW; END $$`);
    await pool.query('CREATE TRIGGER prueba_tarda BEFORE UPDATE ON supplier_orders FOR EACH ROW EXECUTE FUNCTION prueba_tarda()');
    try { await fn(); } finally { await pool.query('DROP FUNCTION prueba_tarda CASCADE'); }
}

test('dos unidades fallan a la vez y la primera se guarda la última: un solo aviso', () => slowFirstUnit(async () => {
    await turnOn();
    const id = await order([{ ...RBX, quantity: 2, details: { gameName: 'nadie0000' } }]);
    await A.queueAutoDelivery(id);
    await run(2); await sleep(300);
    assert.deepEqual((await rows(id)).map((r) => r.status), ['held', 'held']);
    assert.equal(alerts().length, 1);
}));

test('ya marcado Entregado, dos unidades fallan a la vez y la primera se guarda la última: un solo aviso', () => slowFirstUnit(async () => {
    await turnOn();
    Sim.simReset({ delivery: 1e9 });
    const id = await order([{ ...HOK, quantity: 2 }]);
    await A.queueAutoDelivery(id); await run(2);
    assert.equal(await A.releaseAutoDelivery(id, { accept: ['running'], from: 'processing', to: 'delivered' }), 'ok');
    await S.applyOrderStatus({ id, from: 'processing', status: 'delivered' });
    await pool.query("UPDATE orders SET delivered_at = delivered_at - INTERVAL '1 minute' WHERE id = $1", [id]);
    for (const o of Sim.simOrders()) o.status = 'failed';
    await run(1); await sleep(300);
    assert.deepEqual((await rows(id)).map((r) => r.status), ['failed', 'failed']);
    assert.equal(alerts().filter((a) => /recarga automática falló/.test(a)).length, 1);
}));

/* ── Roblox ── */

test('Roblox con solo el usuario: se compra como las demás, sin la @', async () => {
    await turnOn();
    const id = await order([RBX], { form: { gameName: '@Ana_123' } });
    await A.queueAutoDelivery(id);
    await run();
    const [r] = await rows(id);
    assert.equal(r.status, 'completed');
    assert.equal(r.player_name, 'Ana_123');
    const { body } = Sim.simOrders()[0];
    assert.equal(body.game, 'roblox_username'); assert.equal(body.user_id, 'Ana_123'); assert.ok(!('server' in body));
    assert.equal(await status(id), 'delivered');
});

test('Roblox: la cuenta no pudo recibirlos → se avisa con qué hacer; se corrige el usuario y llega', async () => {
    await turnOn();
    const id = await order([{ ...RBX, details: { gameName: 'Ana1111' } }], { form: { gameName: 'Ana1111' } });
    await A.queueAutoDelivery(id);
    await run();
    const [r] = await rows(id);
    assert.equal(r.status, 'failed');
    assert.match(r.reason, /No te cobraron\. Puede ser porque la cuenta .* «Pasar a Vía Cuenta»/);
    assert.match((await A.queueAutoDelivery(id, { retry: true, row: Number(r.id), fix: { uid: 'Ana Pérez' } })).reason, /^Ese usuario de Roblox no es válido/);
    assert.equal((await A.queueAutoDelivery(id, { retry: true, row: Number(r.id), fix: { uid: '@Ana_2' } })).queued, 1);
    await run();
    assert.equal(await status(id), 'delivered');
    assert.equal(Sim.simOrders().at(-1).body.user_id, 'Ana_2');
    const o = (await pool.query('SELECT o.form_data, i.details FROM orders o JOIN order_items i ON i.order_id = o.id WHERE o.id = $1', [id])).rows[0];
    assert.equal(o.form_data.gameName, 'Ana_2'); assert.deepEqual(o.details, { gameName: 'Ana_2' }); // no aparece un «uid» que nadie usa
});

test('Roblox: pasar a Vía Cuenta lo que no se pudo enviar', async () => {
    const { deliveryKind } = await import('../src/lib/paymentProof.js');
    await turnOn();
    const ids = async (id) => (await pool.query('SELECT product_id FROM order_items WHERE order_id = $1 ORDER BY id', [id])).rows.map((r) => r.product_id);
    const id = await order([{ ...RBX, details: { gameName: 'Ana1111' } }, HOK]);
    await A.queueAutoDelivery(id);
    await run();
    assert.match((await A.moveToAccount(id)).text, /No pudimos enviar los Robux/);
    assert.deepEqual(await ids(id), ['cuenta-1000-robux', 'tokens-240']);
    assert.equal(deliveryKind(await ids(id)), 'roblox'); // ya puede enviar el acceso con el botón seguro
    assert.deepEqual((await rows(id)).map((r) => r.status), ['cancelled', 'completed']);
    const sent = Sim.simOrders().length;
    await A.queueAutoDelivery(id, { retry: true }); // ya no se compra solo
    await run(2);
    assert.equal(Sim.simOrders().length, sent);
    assert.equal((await A.moveToAccount(id)).why, 'nothing'); // otra pulsación no hace nada
    // Con la compra ya enviada hay que esperar; con todo entregado o sin pagar, tampoco.
    Sim.simReset({ delivery: 60_000 });
    const live = await order([RBX]);
    await A.queueAutoDelivery(live);
    await run(2);
    assert.equal((await rows(live))[0].status, 'processing');
    assert.equal((await A.moveToAccount(live)).why, 'running');
    assert.deepEqual(await ids(live), ['usuario-1000-robux']);
    assert.equal((await A.moveToAccount(await order([RBX], { status: 'payment_review' }))).why, 'status');
    assert.equal((await A.moveToAccount(await order([HOK]))).why, 'nothing');
    assert.equal((await A.moveToAccount(await order([RBX, { product_id: 'club-turquia', name: 'Club', price: 20, quantity: 1 }]))).why, 'club');
    // Sin haberse pedido nunca (automático apagado) también se puede.
    const off = await order([RBX]);
    assert.ok((await A.moveToAccount(off)).id);
});

test('Roblox: ya llegaron unas unidades y se pasa el resto a Vía Cuenta: nadie vuelve a entregar ni comprar lo que ya tiene', async () => {
    await turnOn();
    const id = await order([{ ...RBX, quantity: 3 }]);
    // Falla la primera; la segunda y la tercera llegan.
    Sim.simReset({ delivery: 0, onCall: async (p, b, go) => (p.endsWith('/order') && /-1-1-[0-9a-f]+$/.test(b.payment_reference) ? { http: 200, data: { success: false, status: 'failed', no_order: true, error: 'x' } } : go()) });
    await A.queueAutoDelivery(id);
    await run();
    assert.deepEqual((await rows(id)).map((r) => r.status === 'completed'), [false, true, true]);
    assert.match((await A.moveToAccount(id)).text, /Una parte de tus Robux ya llegó/);
    const items = (await pool.query('SELECT id, product_id, quantity, price, details FROM order_items WHERE order_id = $1 ORDER BY id', [id])).rows;
    assert.deepEqual(items.map((i) => [i.product_id, i.quantity]), [['usuario-1000-robux', 2], ['cuenta-1000-robux', 1]]);
    assert.deepEqual(items[1].details, RBX.details); assert.equal(Number(items[1].price), RBX.price);
    assert.deepEqual((await rows(id)).map((r) => [r.item_id, r.unit, r.status]), [[items[1].id, 1, 'cancelled'], [items[0].id, 1, 'completed'], [items[0].id, 2, 'completed']]);
    const sent = Sim.simOrders().length;
    await A.queueAutoDelivery(id, { retry: true }); await A.queueAutoDelivery(id);
    await run(2);
    assert.equal(Sim.simOrders().length, sent);
    assert.equal(await status(id), 'processing'); // falta la que se carga a mano
});

test('Roblox: corregir solo las mayúsculas del usuario no cuenta como otra cuenta', async () => {
    await turnOn();
    const id = await order([{ ...RBX, quantity: 2, details: { gameName: 'ana_123' } }]);
    Sim.simReset({ delivery: 0, onCall: async (p, b, go) => (p.endsWith('/order') && b.payment_reference.includes('-2-') && b.user_id === 'ana_123' ? { http: 200, data: { success: false, status: 'failed', no_order: true, error: 'x' } } : go()) });
    await A.queueAutoDelivery(id);
    await run();
    const all = await rows(id), bad = all.find((r) => ['held', 'failed'].includes(r.status));
    assert.deepEqual(all.map((r) => r.status === 'completed'), [true, false]);
    const out = await A.queueAutoDelivery(id, { retry: true, row: Number(bad.id), fix: { uid: 'Ana_123' } });
    assert.equal(out.queued, 1); assert.ok(!out.oldId);
});

test('Gamepass junto a otra entrega a mano: dice que lo compramos, no que los Robux ya están en su cuenta', async () => {
    await turnOn();
    const id = await order([PASS, HOK, { product_id: 'pavos-1000', name: '1000 Pavos', price: 30, quantity: 1 }]);
    await A.queueAutoDelivery(id);
    await run();
    assert.equal(await status(id), 'processing');
    const said = (await chat(id)).map((m) => m.body || '').filter((b) => /Seguimos con el resto/.test(b)).join(' | ');
    assert.match(said, /Ya compramos tu Gamepass\* \(1\.000 Robux\).*5 días/);
    assert.match(said, /Ya está en tu cuenta:\* 240 Tokens\./);
    assert.ok(!/en tu cuenta: [^.]*Robux/.test(said));
});

test('Gamepass: cotiza, comprueba el pase y lo compra al precio cotizado', async () => {
    await turnOn();
    const id = await order([PASS]);
    await A.queueAutoDelivery(id);
    await run();
    const [r] = await rows(id);
    assert.equal(r.status, 'completed');
    assert.equal(Number(r.charged_usd), 6.25);
    const { body } = Sim.simOrders()[0];
    assert.deepEqual(Object.keys(body), ['payment_reference', 'mode', 'amount', 'gamepass_link', 'quote_token', 'check_token']); // un campo de más y lo rechazan
    assert.equal(body.amount, 1000); assert.equal(body.gamepass_link, '123456789');
    assert.equal(await status(id), 'delivered');
    assert.match((await chat(id)).map((m) => m.body).join('\n'), /unos 5 días/);
});

test('Gamepass: se corta después de que lo aceptaron → no se compra dos veces, aunque la cotización ya venció', async () => {
    await turnOn();
    let cut = true;
    Sim.simReset({ delivery: 0, onCall: async (path, _b, go) => { const r = go(); if (path.endsWith('/order') && cut) { cut = false; Sim.simExpireQuotes(); return { http: 0, data: {} }; } return r; } });
    const id = await order([PASS]);
    await A.queueAutoDelivery(id);
    await run();
    assert.equal(Sim.simOrders().length, 1);
    assert.equal(Sim.simBalance(), 93.75);
    assert.equal(await status(id), 'delivered');
});

test('Gamepass: se corta ANTES de llegar y la cotización vence → se cotiza otra vez, con otra referencia, y se compra una sola vez', async () => {
    await turnOn();
    const refs = [];
    let cut = true;
    Sim.simReset({ delivery: 0, onCall: async (path, b, go) => {
        if (path.endsWith('/order')) { refs.push(b.payment_reference); if (cut) { cut = false; Sim.simExpireQuotes(); return { http: 0, data: {} }; } }
        return go();
    } });
    const id = await order([PASS]);
    await A.queueAutoDelivery(id);
    await run(8);
    assert.equal(refs[0], refs[1]); // primero se repite la misma, por si había llegado
    assert.notEqual(refs[1], refs[2]);
    assert.equal(refs.length, 3);
    assert.equal(Sim.simOrders().length, 1);
    assert.equal(await status(id), 'delivered');
});

test('Gamepass en revisión en el proveedor: se espera, nunca se vuelve a comprar', async () => {
    await turnOn();
    const id = await order([{ ...PASS, details: { link: '123452222' } }]);
    await A.queueAutoDelivery(id);
    await run(5);
    assert.equal((await rows(id))[0].status, 'processing');
    assert.equal(Sim.simOrders().length, 1);
    assert.equal(await status(id), 'processing');
});

test('Gamepass en pausa en el proveedor: no se compra, se dice por qué y la tienda no frena al cliente', async () => {
    await turnOn();
    Sim.simReset({ delivery: 0, onCall: async (path, _b, go) => (path.includes('robux-gamepass') ? { http: 503, data: { error: 'gamepass_paused' } } : go()) });
    const id = await order([PASS]);
    await A.queueAutoDelivery(id);
    await run(2);
    const [r] = await rows(id);
    assert.equal(r.status, 'held'); // sin esperar 15 minutos: la pausa puede durar días
    assert.match(r.reason, /en pausa los Robux por Gamepass/);
    assert.equal((await A.checkPlayer({ product: 'gamepass-1000', uid: '123456789' })).status, 'unavailable');
    A.clearCatalog();
    assert.equal(await A.getPacks(AUTO_GAMES.robloxpass.api), null);
    assert.match(A.catalogState(AUTO_GAMES.robloxpass.api).error, /en pausa/);
});

test('comprobar la cuenta y el Gamepass en la tienda', async () => {
    await turnOn();
    const user = (uid) => A.checkPlayer({ product: 'usuario-80-robux', uid });
    assert.deepEqual(await user('@Ana_123'), { enabled: true, status: 'valid', name: 'Ana_123' });
    assert.equal((await user('Ana0000')).status, 'invalid');
    assert.equal((await user('Ana Pérez')).status, 'format');
    const pass = (uid, n = 1000) => A.checkPlayer({ product: `gamepass-${n}`, uid });
    assert.equal((await pass('https://www.roblox.com/game-pass/123456789/x')).status, 'valid');
    assert.deepEqual(await pass('123454444'), { enabled: true, status: 'invalid', why: 'price', now: 1529, need: 1429 });
    assert.deepEqual(await pass('123454444', 500), { enabled: true, status: 'invalid', why: 'price', now: 815, need: 715 }); // depende de la cantidad
    assert.equal((await pass('123455555')).why, 'sale');
    assert.equal((await pass('123450000')).why, 'missing');
    assert.equal((await pass('https://www.roblox.com/games/123456789')).status, 'format');
});

test('Roblox: si el proveedor no responde pero Roblox confirma la cuenta, se le muestra al cliente igual', async () => {
    await A.saveConfig('game:roblox', { on: true, packs: { 'usuario-80-robux': { id: 'x', name: '80 Robux' } } });
    const real = globalThis.fetch;
    let exists = true;
    // Sin red: Roblox responde lo de la prueba y el proveedor está caído.
    globalThis.fetch = async (url) => {
        const u = String(url), ok = (b) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
        if (u.includes('users.roblox.com')) return ok({ data: exists ? [{ id: 7, name: 'Ana_123', displayName: 'Anita' }] : [] });
        if (u.includes('thumbnails.roblox.com')) return ok({ data: [{ imageUrl: 'https://tr.rbxcdn.com/abc/150/150/Png' }] });
        return new Response('{}', { status: 504 });
    };
    process.env.EYAD_SIMULADO = ''; process.env.EYAD_STORE_KEY = 'prueba';
    try {
        assert.deepEqual(await A.checkPlayer({ product: 'usuario-80-robux', uid: 'ana_123' }),
            { enabled: true, status: 'valid', name: 'Ana_123', display: 'Anita', avatar: 'https://tr.rbxcdn.com/abc/150/150/Png' });
        exists = false;
        assert.equal((await A.checkPlayer({ product: 'usuario-80-robux', uid: 'otra_1' })).status, 'unavailable');
    } finally { globalThis.fetch = real; process.env.EYAD_SIMULADO = '1'; delete process.env.EYAD_STORE_KEY; }
});

test('comprobar al jugador en la tienda', async () => {
    const hok = { product: 'tokens-240', uid: '123456789' };
    assert.deepEqual(await A.checkPlayer(hok), { enabled: false });
    await turnOn();
    assert.deepEqual(await A.checkPlayer(hok), { enabled: true, status: 'valid', name: 'Jugador6789' });
    assert.equal((await A.checkPlayer({ ...hok, uid: '100000000' })).status, 'invalid');
    assert.equal((await A.checkPlayer({ ...hok, uid: '100003333' })).status, 'unavailable');
    assert.equal((await A.checkPlayer({ ...hok, uid: 'abc' })).status, 'format');
    assert.equal((await A.checkPlayer({ product: 'lunita-60-uid', uid: '900000001' })).status, 'format');
    assert.equal((await A.checkPlayer({ product: 'lunita-60-uid', uid: '900000001', server: 'Asia' })).status, 'valid');
    assert.deepEqual(await A.checkPlayer({ product: 'pavos-1000', uid: '123456789' }), { enabled: false });
    await A.saveConfig('main', { paused: true });
    assert.deepEqual(await A.checkPlayer({ ...hok, uid: '123456780' }), { enabled: false });
});

/* ── Corregir el ID antes de confirmar el pago ─────────────────────────────── */

const target = async (id) => {
    const o = (await pool.query('SELECT form_data FROM orders WHERE id = $1', [id])).rows[0];
    const items = (await pool.query('SELECT product_id AS id, id AS "itemId", quantity, details FROM order_items WHERE order_id = $1 ORDER BY order_items.id', [id])).rows;
    const auto = (await pool.query(`SELECT ${A.AUTO_SUMMARY_SQL} AS a FROM orders o WHERE o.id = $1`, [id])).rows[0].a || [];
    return (await A.autoTargetsFor())(items, auto, o.form_data);
};
test('el cliente corrige su ID por el chat antes de que se confirme el pago: se ve, se cambia y se compra al bueno', async () => {
    const mixed = [HOK, { ...HOK, product_id: 'tokens-80', name: '80 Tokens', price: 5 }, { ...RBX }, { product_id: 'pavos-1000', name: '1000 Pavos', price: 30, quantity: 1 }];
    const off = await order(mixed, { status: 'payment_review' });
    assert.deepEqual(await target(off), [], 'con los juegos apagados no se promete nada');
    await turnOn();
    const id = await order(mixed, { status: 'payment_review', form: { uid: '123456789', phone: '999' } });
    const t = await target(id);
    assert.deepEqual(t.map((x) => [x.game, x.uid]), [['hok', '123456789'], ['hok', '123456789'], ['roblox', 'Ana_123']]);
    for (const [item, uid, why] of [[t[0].item, 'hola', 'fix'], [999999, '555666777', 'nothing']]) assert.equal((await A.correctTarget(id, item, { uid })).why, why);
    assert.deepEqual((await target(id)).map((x) => x.uid), ['123456789', '123456789', 'Ana_123'], 'un dato que no vale no cambia nada');
    // Los dos de Honor of Kings iban a la misma cuenta: se corrigen juntos. Roblox no se toca.
    assert.equal((await A.correctTarget(id, t[0].item, { uid: ' 555 666 777 ' })).items.length, 2);
    assert.deepEqual((await target(id)).map((x) => x.uid), ['555666777', '555666777', 'Ana_123']);
    assert.deepEqual((await pool.query('SELECT form_data FROM orders WHERE id = $1', [id])).rows[0].form_data, { name: 'Ana', uid: '555666777', phone: '999' });
    assert.equal((await rows(id)).length, 0, 'corregir no compra');
    await S.applyOrderStatus({ id, from: 'payment_review', status: 'processing' });
    await A.queueAutoDelivery(id);
    assert.equal((await A.correctTarget(id, t[0].item, { uid: '999888777' })).why, 'row', 'ya pedida: se corrige desde la recarga');
    await run();
    assert.deepEqual(Sim.simOrders().map((x) => x.body.user_id).sort(), ['555666777', '555666777', 'Ana_123']);
    assert.deepEqual(await target(id), [], 'lo comprado no se vuelve a ofrecer');
    await S.applyOrderStatus({ id, from: 'processing', status: 'delivered' });
    assert.equal((await A.correctTarget(id, t[0].item, { uid: '999888777' })).why, 'status');
});

const ML = { product_id: 'ml-257-diamantes', name: '257 Diamantes', price: 14.5, quantity: 1, details: { uid: '123456789', server: '2345' } };
test('Mobile Legends: el Zone ID se manda como zone_id; sin él no se compra y se corrige en el pedido', async () => {
    await turnOn();
    const check = { product: 'ml-257-diamantes', uid: '123456789' };
    assert.deepEqual(await A.checkPlayer({ ...check, server: '2345' }), { enabled: true, status: 'valid', name: 'Jugador6789' });
    assert.equal((await A.checkPlayer(check)).status, 'format');
    assert.equal((await A.checkPlayer({ ...check, server: 'América' })).status, 'format');
    // Una cuenta de otra región existe, pero la recarga no le sirve: se dice claro y no se compra.
    assert.deepEqual(await A.checkPlayer({ ...check, uid: '100004444', server: '2345' }), { enabled: true, status: 'invalid', why: 'region', now: undefined, need: undefined });
    const far = await order([{ ...ML, details: { uid: '100004444', server: '2345' } }]);
    await A.queueAutoDelivery(far); await run(1);
    assert.equal((await rows(far))[0].status, 'held');
    assert.match((await rows(far))[0].reason, /100004444 \(2345\) es de otra región \(NA\)/);
    assert.equal(Sim.simOrders().length, 0);
    let id = await order([ML, { ...ML, product_id: 'ml-pase-semanal', name: 'Pase Semanal', price: 6.2 }]);
    await A.queueAutoDelivery(id); await run();
    assert.equal(await status(id), 'delivered');
    for (const { body } of Sim.simOrders()) assert.deepEqual([body.game, body.user_id, body.zone_id, 'server' in body], ['mlbb', '123456789', '2345', false]);
    assert.equal(Sim.simOrders().length, 2);
    // Sin Zone ID (pedido viejo o alterado): se ve antes de confirmar y queda para el equipo.
    id = await order([{ ...ML, details: { uid: '123456789' } }], { status: 'payment_review' });
    const [t] = await target(id);
    assert.deepEqual([t.uid, t.server, t.noServer], ['123456789', null, true]);
    assert.match((await A.correctTarget(id, t.item, { uid: '123456789', server: 'América' })).reason, /Zone ID no es válido/);
    assert.equal((await A.correctTarget(id, t.item, { uid: '123456789', server: ' (6789) ' })).server, '6789');
    assert.equal((await target(id))[0].noServer, undefined);
    await S.applyOrderStatus({ id, from: 'payment_review', status: 'processing' });
    await A.queueAutoDelivery(id); await run();
    assert.equal(Sim.simOrders().at(-1).body.zone_id, '6789');
    id = await order([{ ...ML, details: { uid: '123456789' } }]);
    await A.queueAutoDelivery(id); await run(1);
    const [r] = await rows(id);
    assert.deepEqual([r.status, Sim.simOrders().length], ['held', 3]);
    assert.match(r.reason, /Falta el Zone ID/);
});

test('Stumble Guys: su ID no se puede comprobar, así que se compra sin esperar esa comprobación; Free Fire, siempre LATAM', async () => {
    await turnOn();
    const asked = [];
    Sim.simReset({ delivery: 0, onCall: async (path, body, go) => { if (path.endsWith('/validate')) asked.push(body.game); return go(); } });
    assert.deepEqual(await A.checkPlayer({ product: 'sg-800-gemas', uid: 'A1b2C3d4' }), { enabled: false });
    assert.equal((await A.checkPlayer({ product: 'sg-800-gemas', uid: 'mi nombre' })).status, 'format');
    const id = await order([
        { product_id: 'sg-1600-gemas', name: '1.600 Gemas', price: 12.9, quantity: 1, details: { uid: 'A1b2C3d4' } },
        { product_id: 'ff-110-diamantes', name: '110 Diamantes', price: 3.3, quantity: 1, details: { uid: '987654321' } },
        { product_id: 'bs-540-oro', name: '540 de Oro', price: 14.9, quantity: 1, details: { uid: '583000111222' } },
    ]);
    await A.queueAutoDelivery(id); await run();
    assert.equal(await status(id), 'delivered');
    const sent = Object.fromEntries(Sim.simOrders().map(({ body }) => [body.game, body.user_id]));
    assert.deepEqual(sent, { stumble_guys: 'A1b2C3d4', freefire_latam: '987654321', bloodstrike: '583000111222' });
    assert.ok(!asked.includes('stumble_guys') && asked.includes('freefire_latam'), String(asked));
});

test('un ID que no vale se ve antes de confirmar; dos cuentas distintas se corrigen por separado', async () => {
    await turnOn();
    const id = await order([{ ...HOK, details: { uid: 'mi nombre' } }, { ...HOK, details: { uid: '222333444' } }, { ...HOK, quantity: 1000 }], { status: 'pending' });
    let t = await target(id);
    assert.deepEqual(t.map((x) => [x.uid, x.raw]), [[null, 'mi nombre'], ['222333444', '222333444'], ['123456789', '123456789']]);
    assert.equal((await A.correctTarget(id, t[0].item, { uid: '777666555' })).items.length, 1);
    t = await target(id);
    assert.deepEqual(t.map((x) => x.uid), ['777666555', '222333444', '123456789']);
});

test('pagado con el juego apagado y encendido después: también se corrige antes de «Comprar ahora»', async () => {
    const id = await order();
    await A.queueAutoDelivery(id);
    await turnOn();
    const [t] = await target(id);
    assert.equal((await A.correctTarget(id, t.item, { uid: '555666777' })).items.length, 1);
    assert.equal((await A.queueAutoDelivery(id, { retry: true })).queued, 1);
    await run();
    assert.equal(Sim.simOrders()[0].body.user_id, '555666777');
});

test('corregir una recarga con el juego apagado: dice que no se guardó, y es verdad', async () => {
    await turnOn();
    const id = await order([{ ...HOK, details: { uid: '777700000' } }]);
    await A.queueAutoDelivery(id); await run(2);
    const [bad] = await rows(id);
    assert.equal(bad.status, 'held');
    const { hok } = (await A.loadConfig()).games;
    await A.saveConfig('game:hok', { ...hok, on: false });
    const r = await A.queueAutoDelivery(id, { retry: true, row: Number(bad.id), fix: { uid: '555666777' } });
    assert.equal(r.why, 'fix'); assert.match(r.reason, /No se guardó/);
    assert.equal((await pool.query('SELECT details FROM order_items WHERE order_id = $1', [id])).rows[0].details.uid, '777700000');
});

test('marcado Entregado con la recarga en curso y al final no llegó: se avisa una vez', async () => {
    for (const how of ['failed', 'no_order']) {
        await turnOn();
        for (const f of readdirSync(MAIL)) rmSync(join(MAIL, f));
        let stock = how === 'failed';
        Sim.simReset({ delivery: 1e9, onCall: async (path, _b, go) => {
            if (path.endsWith('/order') && how === 'no_order' && !stock) { stock = true; return { http: 0, data: {} }; }
            if (path.endsWith('/order') && how === 'no_order') return NO_STOCK;
            return go();
        } });
        const id = await order();
        await A.queueAutoDelivery(id); await run(1);
        assert.ok(['sending', 'processing'].includes((await rows(id))[0].status), how);
        assert.equal(await A.releaseAutoDelivery(id, { accept: ['running'], from: 'processing', to: 'delivered' }), 'ok');
        if (how === 'no_order') { await run(1); await pool.query("UPDATE supplier_orders SET status = 'queued' WHERE order_id = $1", [id]); }
        await S.applyOrderStatus({ id, from: 'processing', status: 'delivered' });
        if (how === 'failed') Object.assign(Sim.simOrders()[0], { status: 'failed', fail: true, at: -1e12 });
        await run(3);
        await sleep(80);
        assert.equal(await status(id), 'delivered', how);
        assert.ok(['failed', 'cancelled'].includes((await rows(id))[0].status), `${how}: ${(await rows(id))[0].status}`);
        assert.equal(alerts().filter((a) => /recarga automática falló/.test(a)).length, 1, how);
    }
});

test('una recarga más cara que todo el límite del día lo dice claro, y con el juego apagado no se dice «en pausa»', async () => {
    await turnOn({ dailyLimitUsd: 1 });
    let id = await order(); await A.queueAutoDelivery(id); await run(2);
    assert.match((await rows(id))[0].reason, /^Cuesta \$2\.42 y tu gasto máximo por día es \$1\.00/);
    await turnOn();
    Sim.simReset({ delivery: 0, onCall: async (p, _b, go) => (p.endsWith('/order') ? { http: 0, data: {} } : go()) });
    id = await order(); await A.queueAutoDelivery(id); await run(1);
    const { hok } = (await A.loadConfig()).games;
    await A.saveConfig('game:hok', { ...hok, on: false });
    await run(2);
    assert.match((await rows(id))[0].reason, /Honor of Kings está apagado: se enviará cuando lo enciendas/);
});

test('dos datos que no valen, de dos cuentas: corregir uno no toca el otro', async () => {
    await turnOn();
    const id = await order([{ ...RBX, details: { gameName: 'Ana Pérez' } }, { ...RBX, product_id: 'usuario-500-robux', details: { gameName: 'Luis Gómez' } }], { status: 'payment_review', form: { gameName: 'Ana Pérez' } });
    const [ana] = await target(id);
    const r = await A.correctTarget(id, ana.item, { uid: '@Ana_123' });
    assert.deepEqual([r.items, r.uid, r.oldId], [[ana.item], 'Ana_123', 0]);
    assert.deepEqual((await target(id)).map((t) => [t.uid, t.raw]), [['Ana_123', 'Ana_123'], [null, 'Luis Gómez']]);
});

test('llegó una unidad, se canceló y se corrige el ID: la que falta sale al bueno y se avisa de la que ya salió', async () => {
    await turnOn();
    const id = await order([{ ...HOK, quantity: 2 }]);
    // Con el candado del gasto tomado, el motor (que arranca solo) no llega a comprar antes de cancelar.
    const hold = await pool.connect();
    await hold.query('SELECT pg_advisory_lock(7202612)');
    await A.queueAutoDelivery(id);
    const [one] = await rows(id);
    await pool.query("UPDATE supplier_orders SET status = 'completed', finished_at = NOW(), announced_at = NOW() WHERE id = $1", [one.id]);
    assert.equal(await A.releaseAutoDelivery(id, { from: 'processing', to: 'cancelled' }), 'ok');
    await S.applyOrderStatus({ id, from: 'processing', status: 'cancelled' });
    await hold.query('SELECT pg_advisory_unlock(7202612)'); hold.release();
    await sleep(80);
    assert.deepEqual((await rows(id)).map((x) => x.status), ['completed', 'cancelled']);
    assert.equal(Sim.simOrders().length, 0);
    const [t] = await target(id);
    const r = await A.correctTarget(id, t.item, { uid: '555666777' });
    assert.deepEqual([r.items, r.oldId], [[t.item], 1]);
    await S.applyOrderStatus({ id, from: 'cancelled', status: 'processing' });
    assert.equal((await A.queueAutoDelivery(id)).queued, 1);
    await run();
    assert.deepEqual(Sim.simOrders().map((x) => x.body.user_id), ['555666777']);
    assert.equal(await status(id), 'delivered');
});

test('más de 5 unidades: se ve que va a mano, y corregir el ID desde la recarga no deja nada a medias', async () => {
    await turnOn();
    const id = await order([{ ...HOK, quantity: 3 }, { ...HOK, quantity: 3 }], { status: 'payment_review' });
    assert.deepEqual((await target(id)).map((t) => t.many), [true, true]);
    await S.applyOrderStatus({ id, from: 'payment_review', status: 'processing' });
    await A.queueAutoDelivery(id);
    const r = await A.queueAutoDelivery(id, { retry: true, row: Number((await rows(id))[0].id), fix: { uid: '555666777' } });
    assert.match(r.reason, /^No se guardó: son 6 unidades/);
    assert.ok((await pool.query('SELECT details FROM order_items WHERE order_id = $1', [id])).rows.every((x) => x.details.uid === '123456789'));
});

test('una unidad falló antes de marcar Entregado y otra después: se avisa de las dos', async () => {
    await turnOn();
    Sim.simReset({ delivery: 1e9 });
    const id = await order([{ ...HOK, quantity: 2 }]);
    await A.queueAutoDelivery(id); await run(2);
    const fell = () => alerts().filter((a) => /recarga automática falló/.test(a)).length;
    Object.assign(Sim.simOrders()[0], { status: 'failed' }); await run(1); await sleep(80);
    assert.equal(fell(), 1);
    assert.equal(await A.releaseAutoDelivery(id, { accept: ['running'], from: 'processing', to: 'delivered' }), 'ok');
    await S.applyOrderStatus({ id, from: 'processing', status: 'delivered' });
    Object.assign(Sim.simOrders()[1], { status: 'failed' }); await run(1); await sleep(80);
    assert.equal(fell(), 2);
});
