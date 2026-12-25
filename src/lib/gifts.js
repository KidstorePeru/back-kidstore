// Regalos de la tienda de Fortnite con la API del panel del dueño (dic 2026, lib/giftApi.js): se comprueba al cliente antes
// de cobrarle y, al confirmar el pago, el regalo se pide solo y se sigue hasta que llega.
//
// Reglas de seguridad:
//  · Un objeto = una fila de supplier_orders (supplier 'gift') = un pedido en el panel de regalos, con su propio
//    external_id. Así cada uno se cancela, se corrige o se reintenta sin tocar los demás.
//  · Se anota ANTES de pedirlo. Sin respuesta se repite la MISMA petición con el MISMO número: nunca sale dos veces. Tras
//    un intento sin respuesta, un «no» tampoco se cree hasta buscar el pedido por su número.
//  · 'queued' = todavía no se pidió · 'sending' = pidiéndose o saliendo ahora · 'processing' = en la cola del panel (48 h,
//    cupo o pavos). Sigue vivo hasta que el PANEL diga enviado, fallido o cancelado.
//  · Los avisos (webhooks) solo despiertan al motor: lo que vale es lo que responde GET /orders/{id}.
//  · El interruptor solo decide si se piden regalos NUEVOS. Lo ya pedido se sigue siempre.
//  · needs_check = puede que sí haya llegado: nunca se vuelve a pedir ni se devuelve dinero sin que alguien lo acepte.
import pool from '../db.js';
import { badGiftKey, busy, giftCall, giftMode, giftReady, keyMark, locked, unsure } from './giftApi.js';
import {
    GIFT_GAME, PEN_PER_100, PLATFORMS, giftConfig, giftPlatform, giftPlayer, giftProblem, giftTarget, giftsOn, isGift, isPlayerId, limaWhen, paidEnough, sameGiftTarget, shopDay, tooLate, wouldGift,
} from './giftRules.js';
import { alertRow, finishOrder, loadConfig } from './autoDelivery.js';
import { giftStepText } from './giftTexts.js';
import { addMessage } from './chat.js';
import { notifyCustomer } from './chatNotice.js';
import { notifyOrder } from './chatBus.js';
import { publicName } from './productNames.js';

const LEASE_S = 120;                     // mientras una instancia trabaja una fila, otra no la toma
const GIVE_UP_MS = 30 * 60_000;          // sin poder pedirlo: queda para el equipo
const SLOW_MS = 10 * 60_000;             // pidiéndose sin saber cómo terminó: se avisa al equipo…
const SLOW_AGAIN_MS = 3 * 3600_000;      // …y se le recuerda
const SOON_MS = 10 * 60_000;             // sale de la tienda en menos de esto: no da tiempo de verificar el pago
const LIVE = ['queued', 'sending', 'processing'];
const OPEN = ['held', 'failed', 'cancelled'];
const NOW = Symbol('NOW()'), CLOCK = Symbol('clock_timestamp()');

const inSeconds = (s) => new Date(Date.now() + s * 1000);
const clip = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const iso = (v) => { const t = Date.parse(v ?? ''); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
const dot = (s) => (s && !/[.!?]$/.test(s) ? `${s}.` : s);

/* ── Cupo de peticiones ────────────────────────────────────────────────────── */
// La API deja 30 por minuto entre comprobar clientes y crear pedidos: los pedidos (ya pagados) tienen sitio reservado.
let used = [], pausedUntil = 0, refreshes = [];
const PER_MIN = 28, KEEP = 10, CHECKS_PER_IP = 6, REFRESH_PER_MIN = 5, REFRESH_PER_IP = 3, REFRESH_GAP_MS = 25_000;
/** Cuánto falta (ms) para tener sitio, si solo caben `max` por minuto. */
const freeIn = (list, max, now) => (list.length < max ? 0 : 60_000 - (now - list.at(-max).at));
const room = (keep = 0) => {
    const now = Date.now();
    used = used.filter((u) => now - u.at < 60_000);
    return now >= pausedUntil && used.length < PER_MIN - keep;
};
async function call(method, path, body, o) {
    const r = await giftCall(method, path, body, o);
    if (busy(r)) pausedUntil = Date.now() + (r.retryAfter || 60) * 1000;
    return r;
}

/* ── La tienda de hoy, según el panel ──────────────────────────────────────── */
let shop = null, reading = null;
/** @returns {Promise<null | { at: number, fresh: boolean, offers: Map<string, any> }>} fresh: ya es la de hoy (cambia a las
 *    00:00 UTC y el panel puede tardar unos minutos en leer la nueva) */
export function getShop(maxAgeMs = 120_000) {
    if (shop && shop.at >= shopDay() && Date.now() - shop.at < (shop.fresh ? maxAgeMs : Math.min(maxAgeMs, 20_000))) return Promise.resolve(shop);
    return (reading ??= (async () => {
        const r = await call('GET', '/shop', null, { timeoutMs: 15_000 });
        if (r.http !== 200 || !Array.isArray(r.data.offers) || !r.data.offers.length) return null;
        shop = { at: Date.now(), fresh: !(Date.parse(r.data.updated_at) < shopDay()), offers: new Map(r.data.offers.filter((o) => o?.offer_id).map((o) => [o.offer_id, o])) };
        return shop;
    })().finally(() => { reading = null; }));
}
export function clearGiftCache() { shop = null; checks.clear(); used = []; refreshes = []; pausedUntil = 0; cooled.clear(); }

/* ── Comprobar al cliente ANTES de cobrarle ────────────────────────────────── */
const checks = new Map(), asking = new Map(), cooled = new Map();
const STATUSES = ['ready', 'waiting_friendship', 'pending_acceptance', 'not_added', 'unavailable', 'unknown'];

function takeCheck(ip, team) {
    if (!room(team ? 0 : KEEP)) return false;
    const mine = ip ? used.filter((u) => u.ip === ip).length : 0;
    // Un solo visitante no gasta el cupo de todos.
    if (!team && (mine >= CHECKS_PER_IP || (mine > 0 && used.length >= PER_MIN - KEEP - 6))) return false;
    used.push({ at: Date.now(), ip });
    return true;
}

/** ¿Llega a tiempo? true · false (con su motivo) · null = no se puede saber ahora (no frena la compra). */
async function verdict(item, status) {
    const base = { id: item.offer_id, name: clip(item.name, 120), leavesAt: iso(item.leaves_at), from: iso(item.earliest_delivery_at) };
    if (item.deliverable === true) return { ...base, ok: true };
    if (item.reason === 'not_in_shop') {
        // Recién cambiada la tienda, el panel puede tener todavía la de ayer: solo vale si ya leyó la de hoy.
        const s = await getShop();
        return s?.fresh && !s.offers.has(item.offer_id) ? { ...base, ok: false, reason: 'gone' } : { ...base, ok: null };
    }
    return item.deliverable === false && status !== 'unknown' ? { ...base, ok: false, reason: 'leaves' } : { ...base, ok: null };
}

/**
 * @param {{ player: string, platform?: string, offers?: string[], refresh?: boolean, ip?: string, team?: boolean, paid?: boolean }} o
 *   refresh: el cliente dice que ya agregó la cuenta: se vuelve a preguntar a Fortnite · team: lo pide el panel
 *   paid: su regalo ya se pidió, y se sigue aunque se apague el interruptor
 * @returns {Promise<{ enabled: false } | { enabled: true, status: string, message?: string, player?: string, platform?: string,
 *   readyAt?: string|null, accounts?: string[], wait?: number, items?: { id: string, name: string, ok: boolean|null, reason?: 'gone'|'leaves'|'soon', leavesAt: string|null, from: string|null }[] }>}
 *   status: los de la API, más 'not_found' | 'ambiguous' | 'format' (el dato no puede ser un nombre) | 'unavailable_api' (no se
 *   pudo preguntar: la compra sigue como siempre) · wait: segundos para poder preguntar otra vez a Fortnite
 *   enabled: false = los regalos van a mano, como siempre.
 */
export async function checkGift({ player, platform, offers = [], refresh = false, ip = '', team = false, paid = false }) {
    if (team || paid ? !giftReady() : !(await giftsOn())) return { enabled: false };
    const name = giftPlayer(player), plat = giftPlatform(platform);
    if (!name) return { enabled: true, status: 'format' };
    const ids = [...new Set(offers.filter(isGift))].slice(0, 20), key = `${plat}|${name.toLowerCase()}`, now = Date.now();
    const hit = checks.get(key), fresh = hit && hit.at >= shopDay() && now - hit.at < hit.ttl && ids.every((id) => !hit.items || hit.items.some((i) => i.id === id));
    let wait = 0;
    if (refresh) {
        // Un sitio queda siempre para el equipo (regalos ya pagados) y un solo visitante no gasta los de todos.
        refreshes = refreshes.filter((r) => now - r.at < 60_000);
        wait = Math.ceil(Math.max(0, REFRESH_GAP_MS - (now - (cooled.get(key) ?? 0)), freeIn(refreshes, team ? REFRESH_PER_MIN : REFRESH_PER_MIN - 1, now),
            team || !ip ? 0 : freeIn(refreshes.filter((r) => r.ip === ip), REFRESH_PER_IP, now)) / 1000);
        if (wait) refresh = false;
    }
    // Quien pidió preguntar otra vez a Fortnite y no se pudo, siempre se entera: lo que recibe puede ser lo de hace un rato.
    const told = (p) => (wait ? p.then((r) => ({ ...r, wait })) : p);
    if (fresh && !refresh) return { ...show(hit, ids), ...(wait ? { wait } : {}) };
    const flight = `${key}|${ids.join()}|${refresh}`;
    if (asking.has(flight)) return told(asking.get(flight));
    if (!takeCheck(ip, team)) return { enabled: true, status: 'unavailable_api', ...(wait ? { wait } : {}) };
    if (refresh) { refreshes.push({ at: now, ip }); cooled.set(key, now); if (cooled.size > 2000) cooled.clear(); }
    const going = askCustomer({ name, plat, ids, refresh, key }).finally(() => asking.delete(flight));
    asking.set(flight, going);
    return told(going);
}

async function askCustomer({ name, plat, ids, refresh, key }) {
    const who = isPlayerId(name) ? { player_id: name.toLowerCase() } : { player_name: name, platform: plat };
    const r = await call('POST', '/customers/check', { ...who, ...(ids.length ? { offer_ids: ids } : {}), ...(refresh ? { refresh: true } : {}) }, { timeoutMs: 12_000 });
    const keep = (res, ttl) => {
        checks.set(key, { at: Date.now(), ttl, ...res });
        if (checks.size > 2000) for (const k of [...checks.keys()].slice(0, 1000)) checks.delete(k);
        return show(res, ids);
    };
    if (r.http === 200 && STATUSES.includes(r.data.status)) {
        const d = r.data, items = await Promise.all((Array.isArray(d.items) ? d.items : []).filter((i) => i && typeof i.offer_id === 'string').map((i) => verdict(i, d.status)));
        const firm = ['ready', 'waiting_friendship'].includes(d.status) && items.every((i) => i.ok);
        return keep({ status: d.status, message: clip(d.message, 400), player: clip(d.player?.name || name, 60), platform: PLATFORMS[d.player?.platform] ? d.player.platform : plat, readyAt: iso(d.ready_at),
            accounts: (Array.isArray(d.add_accounts) ? d.add_accounts : []).map((a) => clip(a?.name ?? a, 40)).filter(Boolean).slice(0, 6), items }, firm ? 120_000 : 20_000);
    }
    if (r.code === 'player_not_found' || r.code === 'player_ambiguous') return keep({ status: r.code === 'player_not_found' ? 'not_found' : 'ambiguous', message: r.message, player: name, platform: plat }, 60_000);
    if (r.http === 400) return { enabled: true, status: 'format', message: r.message };
    if (!unsure(r) && !busy(r)) console.error('❌ Regalos: no se pudo comprobar al cliente:', JSON.stringify({ http: r.http, code: r.code, message: r.message }));
    // Sin permiso o sin cuentas: el equipo los hace a mano, como siempre.
    if (locked(r) || r.code === 'no_accounts') return { enabled: false };
    return { enabled: true, status: 'unavailable_api' };
}
function show({ at: _a, ttl: _t, items, ...res }, ids) {
    return { enabled: true, ...res, ...(items ? { items: items.filter((i) => ids.includes(i.id)).map((i) => (i.ok && i.leavesAt && Date.parse(i.leavesAt) - Date.now() < SOON_MS ? { ...i, ok: false, reason: 'soon' } : i)) } : {}) };
}

/* ── Base de datos ─────────────────────────────────────────────────────────── */
async function tx(fn) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const out = await fn(client);
        await client.query('COMMIT');
        return out;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

/** Guarda SOLO si nadie más tomó la fila desde entonces (`attempts` sube cada vez que alguien la toma): una respuesta vieja
 *  no pisa a una nueva. `info` se mezcla con lo que había. Devuelve la fila guardada o null. */
async function save(row, fields = {}, info = {}, db = pool) {
    const values = [row.id, row.attempts, JSON.stringify(info)];
    const set = Object.entries(fields).map(([k, v]) => {
        if (v === NOW || v === CLOCK) return `${k} = ${v.description}`;
        values.push(k === 'request' && v ? JSON.stringify(v) : k === 'reason' && v ? v.slice(0, 300) : v);
        return `${k} = $${values.length}`;
    });
    const r = await db.query(`UPDATE supplier_orders SET ${[...set, "info = COALESCE(info, '{}'::jsonb) || $3::jsonb", 'updated_at = NOW()'].join(', ')}
                                WHERE id = $1 AND attempts = $2 RETURNING *`, values);
    return r.rows[0] ?? null;
}
const load = async (id) => (await pool.query('SELECT * FROM supplier_orders WHERE id = $1', [id])).rows[0];
/** Toma la fila para trabajarla ahora mismo desde el panel: lo que estuviera haciendo el motor con ella ya no se guarda. */
const take = async (id) => (await pool.query(
    `UPDATE supplier_orders SET attempts = attempts + 1, wake_at = CASE WHEN wake_at IS NULL THEN NULL ELSE NOW() + make_interval(secs => $2) END WHERE id = $1 RETURNING *`, [id, LEASE_S])).rows[0];

const IS_LAST = 'NOT EXISTS (SELECT 1 FROM supplier_orders n WHERE n.item_id = s.item_id AND n.unit = s.unit AND n.id > s.id)';
const isLast = async (row) => (await pool.query(`SELECT ${IS_LAST} AS yes FROM supplier_orders s WHERE s.id = $1`, [row.id])).rows[0]?.yes === true;
/** El último intento de cada regalo del pedido, con el nombre del objeto. */
const lastRows = async (orderId, db = pool) => (await db.query(
    `SELECT s.*, i.name FROM supplier_orders s JOIN order_items i ON i.id = s.item_id WHERE s.order_id = $1 AND s.supplier = 'gift' AND ${IS_LAST} ORDER BY s.item_id`, [orderId])).rows;

/** ¿Hace falta todavía? El pedido espera la entrega, no se entregó ni se reembolsó DESPUÉS de pedirlo (si luego se reabre,
 *  lo decide el equipo) y nadie lo detuvo. */
async function wanted(row, db = pool, lock = '') {
    const r = await db.query(
        `SELECT o.status = 'processing' AND COALESCE(GREATEST(o.delivered_at, o.refunded_at) <= s.created_at, TRUE) AND COALESCE(s.info->>'stop', '') <> 'true' AS yes
           FROM supplier_orders s JOIN orders o ON o.id = s.order_id WHERE s.id = $1 ${lock}`, [row.id]);
    return r.rows[0]?.yes === true;
}

/* ── Poner en cola ─────────────────────────────────────────────────────────── */
/** Número del regalo en el panel: el del pedido (lo ve el cliente), el interno (el otro lo elige el navegador y puede
 *  repetirse), el del producto y, si se vuelve a pedir, cuántas veces va. */
const newRef = (o, itemId, n) => `${o.order_id}-${o.id}-${itemId}${n > 1 ? `-${n}` : ''}`;

async function insertRow(c, o, it, { past, status = 'queued', reason = null, info = {} }) {
    const { player, platform } = giftTarget(it.details, o.form_data);
    const n = past.filter((r) => r.item_id === it.id).length + 1;
    const r = await c.query(
        `INSERT INTO supplier_orders (order_id, item_id, unit, reference, game, product_id, user_id, server, status, reason, simulated, supplier, info, next_at, wake_at, finished_at)
         VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8, $9, $10, 'gift', $11, 'infinity', ${status === 'queued' ? 'NOW(), NULL' : 'NULL, NOW()'}) ON CONFLICT DO NOTHING RETURNING *`,
        [o.id, it.id, newRef(o, it.id, n), GIFT_GAME, it.product_id, player, platform, status, reason, giftMode() === 'test', JSON.stringify(info)]);
    return r.rows[0] ?? null;
}

/**
 * Pago confirmado: se anotan los regalos del pedido y el motor los pide enseguida. Sola nunca repite algo que ya se entregó,
 * falló o quedó para el equipo (para eso: retryGift).
 * @returns {Promise<{ queued: number, held: number, why?: 'off'|'status'|'delivered'|'nothing' }>}
 */
export async function queueGifts(orderId, { retry = false } = {}) {
    if (!(await giftsOn())) return { queued: 0, held: 0, why: 'off' };
    const out = await tx(async (c) => {
        const o = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId])).rows[0];
        if (o?.status !== 'processing') return { why: 'status' };
        if (!retry && (o.delivered_at || o.refunded_at)) return { why: 'delivered' };
        const items = (await c.query('SELECT id, product_id, quantity, details FROM order_items WHERE order_id = $1 ORDER BY id', [orderId])).rows.filter((i) => isGift(i.product_id));
        const past = items.length ? (await c.query("SELECT item_id, status FROM supplier_orders WHERE order_id = $1 AND supplier = 'gift' ORDER BY id", [orderId])).rows : [];
        const queued = [], held = [];
        for (const it of items) {
            if (!wouldGift(past.filter((r) => r.item_id === it.id))) continue;
            const problem = giftProblem(it, o, items);
            const row = await insertRow(c, o, it, { past, ...(problem ? { status: 'held', reason: problem } : {}) });
            if (row) (problem ? held : queued).push(row);
        }
        return { queued, held };
    });
    if (out.why) return { queued: 0, held: 0, why: out.why };
    for (const row of out.held) await alertRow(row, 'held');
    if (out.queued.length || out.held.length) notifyOrder(orderId);
    if (out.queued.length) giftKick();
    return { queued: out.queued.length, held: out.held.length, ...(out.queued.length || out.held.length ? {} : { why: 'nothing' }) };
}

/* ── Paso a paso ───────────────────────────────────────────────────────────── */
/** Termina sin haberlo enviado. Avisa al equipo, salvo que lo haya parado él mismo (`quiet`). */
async function close(row, status, reason, info = {}, { quiet = false, fields = {} } = {}) {
    const out = await tx(async (c) => {
        const state = (await c.query('SELECT status FROM orders WHERE id = $1 FOR UPDATE', [row.order_id])).rows[0]?.status;
        const saved = await save(row, { ...fields, status, reason, finished_at: state === 'delivered' ? CLOCK : NOW, wake_at: null }, info, c);
        return saved && { saved, state };
    });
    if (!out) return load(row.id);
    notifyOrder(row.order_id);
    if (!quiet && status !== 'cancelled') {
        if (out.state === 'processing') await alertRow(out.saved, status, reason);
        else if (out.state === 'delivered' && row.sent_at) await alertRow(out.saved, 'failed', `Ya lo marcaste Entregado, pero este regalo no salió: si no lo enviaste a mano, el cliente no lo tiene. ${reason}`);
    }
    return out.saved;
}

/** Seguro que no se pidió nada: vuelve a la cola, hasta media hora. */
async function later(row, reason, seconds = 45, info = {}) {
    if (Date.now() - new Date(row.created_at).getTime() > GIVE_UP_MS) return close(row, 'held', `${dot(reason)} Se intentó durante media hora.`);
    return await save(row, { status: 'queued', reason, request: null, wake_at: inSeconds(seconds) }, info) ?? load(row.id);
}

const sentAge = (row) => Date.now() - new Date(row.sent_at || row.created_at).getTime();

/** El panel no contestó (o ya no reconoce la clave o el pedido): no se sabe cómo va. NUNCA se da por no enviado. */
async function lost(row, r) {
    if (!LIVE.includes(row.status)) return { ...(await save(row, { wake_at: null }) ?? row), unknown: true };
    const gone = locked(r) || r.http === 404;
    const why = locked(r) ? `Tu panel de regalos ya no acepta la clave de la web${r.message ? ` («${clip(r.message, 90)}»)` : ''}.`
        : r.http === 404 ? 'Tu panel de regalos no encuentra este pedido con la clave de ahora.'
        : 'Tu panel de regalos no responde.';
    const since = row.info?.lostAt ? Date.parse(row.info.lostAt) : Date.now(), age = Date.now() - since;
    const due = !row.alerted_at || Date.now() - new Date(row.alerted_at).getTime() > (gone ? 24 * 3600_000 : SLOW_AGAIN_MS);
    const tellTeam = due && (gone || (row.status === 'sending' ? sentAge(row) > SLOW_MS : age > SLOW_AGAIN_MS)) && await wanted(row);
    const wait = busy(r) ? r.retryAfter || 60 : gone ? 1800 : Math.min(300, 15 * 2 ** Math.min(5, Number(row.info?.misses) || 0));
    const saved = await save(row, { wake_at: inSeconds(wait), ...(gone ? { reason: why } : {}), ...(tellTeam ? { alerted_at: new Date() } : {}) },
        { lostAt: new Date(since).toISOString(), misses: (Number(row.info?.misses) || 0) + 1 });
    if (saved && tellTeam) await alertRow(saved, 'slow', `${why} El regalo puede salir igual: míralo en tu panel antes de enviarlo a mano o devolver el dinero. Pedido ${row.reference}.`);
    return { ...(saved ?? row), unknown: true };
}

const itemOf = (data, row) => (Array.isArray(data?.items) ? data.items.find((i) => i?.offer_id === row.product_id) : null);
/** ¿Está en el panel con ese número? { order } · { none } · { unknown, r } */
async function seek(row) {
    const r = await call('GET', `/orders?external_id=${encodeURIComponent(row.reference)}`, null, { timeoutMs: 10_000 });
    if (r.http !== 200 || !Array.isArray(r.data.orders)) return { unknown: true, r };
    const order = r.data.orders.find((o) => o?.external_id === row.reference);
    return order ? { order } : { none: true };
}
/** Ese número ya lo tiene otro pedido del panel (no debería pasar): se pide con uno nuevo, una sola vez. */
async function renumber(row) {
    if (row.info?.renamed) return close(row, 'held', `Tu panel de regalos ya tenía otro pedido con el número ${row.reference}: envíalo a mano.`);
    return await save(row, { status: 'queued', request: null, reference: `${row.reference}-r${Date.now().toString(36)}`, wake_at: new Date() }, { renamed: true, unsure: null }) ?? load(row.id);
}
async function adopt(row, order, opts) {
    if (!itemOf(order, row)) return renumber(row);
    const saved = await save(row, { supplier_order_id: clip(order.id, 80), player_name: clip(order.player?.name, 80) || null }, { unsure: null });
    return saved ? settle(saved, order, opts) : load(row.id);
}

async function create(row) {
    if (!(await wanted(row))) return close(row, 'cancelled', 'El pedido cambió antes de enviarlo.');
    // El servidor estuvo apagado (o sin clave) un buen rato: para entonces el equipo ya pudo enviarlo a mano.
    if (Date.now() - new Date(row.created_at).getTime() > GIVE_UP_MS + 5 * 60_000) return close(row, 'held', 'Pasó demasiado tiempo sin poder pedirse. Si no lo enviaste a mano, pulsa Reintentar.');
    if (!(await giftConfig()).on && !row.info?.byTeam) return close(row, 'held', 'Los regalos automáticos están apagados: envíalo a mano, o enciéndelos y pulsa Reintentar.');
    const today = await getShop();
    if (!today) return later(row, 'Tu panel de regalos no respondió.', 30);
    const offer = today.offers.get(row.product_id);
    if (!offer) {
        if (!today.fresh) return later(row, 'Esperando a que tu panel lea la tienda de hoy.', 45);
        return close(row, 'held', 'Este objeto ya no está en la tienda de Fortnite: ofrécele otro al cliente o devuélvele su dinero.');
    }
    const vbucks = Number(offer.price_vbucks);
    const { rate } = await loadConfig();
    const sent = await tx(async (c) => {
        const o = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [row.order_id])).rows[0];
        if (!(await wanted(row, c))) return { cancelled: true };
        const items = (await c.query('SELECT id, price, quantity FROM order_items WHERE order_id = $1', [row.order_id])).rows, it = items.find((i) => i.id === row.item_id);
        const pay = { price: it.price, currency: o.currency, total: o.total, sum: items.reduce((a, i) => a + Number(i.price) * i.quantity, 0), method: o.payment_method, rate };
        if (!row.info?.force && !paidEnough(pay, vbucks)) {
            const cost = (vbucks / 100) * PEN_PER_100, low = Number(it.price) + 0.02 < cost;
            return { low: low ? `Cuesta ${vbucks} pavos (S/ ${cost.toFixed(2)}) y el pedido lleva S/ ${Number(it.price).toFixed(2)}.` : `El total del pedido no cubre este regalo (${vbucks} pavos).` };
        }
        const request = {
            external_id: row.reference, ...(isPlayerId(row.user_id) ? { player_id: row.user_id.toLowerCase() } : { player_name: row.user_id, platform: row.server || 'epic' }),
            items: [{ offer_id: row.product_id, expected_price_vbucks: vbucks, paid_cents: Math.round(Number(it.price) * 100) }],
            message: o.lang === 'EN' ? 'Thanks for shopping at KidStore Peru! Enjoy it.' : '¡Gracias por tu compra en KidStore Perú! Disfrútalo.',
        };
        return { row: await save(row, { status: 'sending', request, reason: null, sent_at: new Date(), wake_at: inSeconds(LEASE_S) }, { key: keyMark(), posted: new Date().toISOString(), unsure: null, lostAt: null }, c) };
    });
    if (sent.cancelled) return close(row, 'cancelled', 'El pedido cambió antes de enviarlo.');
    if (sent.low) return close(row, 'held', `${sent.low} Revisa el pago: si está bien, pulsa «Enviar igual».`, { low: true });
    if (!sent.row) return load(row.id); // otra vuelta la tomó
    notifyOrder(row.order_id);
    return post(sent.row, true);
}

/** Manda el pedido. `first`: seguro que aún no hay nada con ese número, así que un «no» prueba que no se creó. */
async function post(row, first) {
    if (!room()) return first ? later(row, 'Muchos regalos a la vez: sale en un momento.', 8) : await save(row, { wake_at: inSeconds(8) }) ?? load(row.id);
    used.push({ at: Date.now() });
    const r = await call('POST', '/orders', row.request, { timeoutMs: 25_000 });
    if ((r.http === 200 || r.http === 201) && r.data.id) return adopt(row, r.data);
    console.error('❌ Regalos: el panel no aceptó el pedido:', JSON.stringify({ http: r.http, code: r.code, message: r.message, why: r.why, external_id: row.reference }));
    if (unsure(r) || r.http < 400) {
        const slow = sentAge(row) > SLOW_MS && (!row.alerted_at || Date.now() - new Date(row.alerted_at).getTime() > SLOW_AGAIN_MS);
        const n = Number(row.info?.misses) || 0;
        const saved = await save(row, { reason: 'Tu panel de regalos no respondió: se repite con el mismo número, así no sale dos veces.', wake_at: inSeconds(Math.min(300, 8 * 2 ** Math.min(5, n))), ...(slow ? { alerted_at: new Date() } : {}) }, { unsure: true, misses: n + 1, lostAt: row.info?.lostAt ?? new Date().toISOString() });
        if (saved && slow) await alertRow(saved, 'slow', `Tu panel de regalos lleva más de 10 minutos sin responder. No lo envíes a mano todavía: podría llegar dos veces. Pedido ${row.reference}.`);
        return saved ?? load(row.id);
    }
    if (busy(r)) return first ? later(row, 'Muchos regalos a la vez: sale en un momento.', r.retryAfter || 60) : await save(row, { wake_at: inSeconds(r.retryAfter || 60) }) ?? load(row.id);
    if (!first || r.code === 'external_id_conflict') {
        // Un intento anterior pudo crearlo aunque no contestara: se busca antes de creer que no.
        const s = await seek(row);
        if (s.order) return adopt(row, s.order);
        if (s.unknown) return lost(row, s.r);
    }
    return refuse(row, r);
}

const NAMED = (row) => `«${row.user_id}»${row.server && row.server !== 'epic' ? ` en ${PLATFORMS[row.server]}` : ''}`;
/** El panel dijo que no, y seguro que no lo creó. */
async function refuse(row, r) {
    const said = r.message ? ` Tu panel dijo: «${clip(r.message, 120).replace(/[.\s]+$/, '')}».` : '';
    const hold = (text, info) => close(row, 'held', text, info);
    switch (r.code) {
        case 'external_id_conflict': return renumber(row);
        case 'price_changed':
            shop = null;
            if ((Number(row.info?.prices) || 0) < 2) return later(row, 'El precio cambió: se revisa otra vez.', 3, { prices: (Number(row.info?.prices) || 0) + 1 });
            return hold(`El precio de este objeto está cambiando.${said}`);
        case 'cannot_deliver_in_time': {
            // Puede ser con lo que Fortnite dijo hace rato: antes de dar la venta por perdida se le pregunta otra vez.
            if (!row.info?.rechecked) {
                const c = await checkGift({ player: row.user_id, platform: row.server, offers: [row.product_id], refresh: true, team: true });
                if (c.items?.some((i) => i.ok !== false) || c.wait || c.status === 'unavailable_api') return later(row, 'Se vuelve a comprobar la amistad con el cliente.', c.wait ? c.wait + 1 : 10, { rechecked: !c.wait && c.status !== 'unavailable_api' });
            }
            return hold(`Sale de la tienda antes de poder enviarlo (faltan las 48 horas de amistad): ofrécele otro objeto o devuélvele su dinero.`);
        }
        case 'item_not_in_shop': return hold('Este objeto ya no está en la tienda de Fortnite: ofrécele otro al cliente o devuélvele su dinero.');
        case 'player_not_found': return hold(`Fortnite no encuentra a ${NAMED(row)}: pídele su usuario exacto por el chat y corrígelo.`);
        case 'player_ambiguous': return hold(`Hay varios jugadores llamados ${NAMED(row)}: pregúntale si es de Epic, PlayStation o Xbox y corrígelo.`);
        case 'no_accounts': return hold('Tu panel de regalos no tiene cuentas conectadas.');
        case 'shop_limit': return later(row, `Tu panel tiene demasiados regalos en cola.${said}`, 300);
        case 'test_limit': return hold('Se llegó al tope de pedidos de prueba de hoy.');
        default: return hold(locked(r) ? `Tu panel de regalos no acepta la clave de la web.${said}` : `Tu panel no aceptó el regalo.${said || ` (error ${r.http})`}`);
    }
}

/** Se pidió y no se sabe si entró: primero se busca; si no está, se repite igual (o se cierra, si ya no hace falta). */
async function stepSending(row, opts = {}) {
    const s = await seek(row);
    if (s.order) return adopt(row, s.order, opts);
    if (s.unknown) return lost(row, s.r);
    if (opts.stop || !(await wanted(row))) {
        // La última petición aún podría estar llegando: se vuelve a mirar antes de darlo por no pedido.
        if (Date.now() - Date.parse(row.info?.posted ?? 0) < 90_000) return { ...(await save(row, { wake_at: inSeconds(20) }) ?? row), unknown: true };
        return close(row, row.info?.stop ? 'held' : 'cancelled', row.info?.stop ? STOPPED : 'Se cambió el pedido a mano antes de enviarlo.', {}, { quiet: true });
    }
    if (row.info?.key && row.info.key !== keyMark()) return lost(row, { http: 404 });
    const mine = await save(row, {}, { posted: new Date().toISOString() });
    return mine ? post(mine, false) : load(row.id);
}

const STOPPED = 'Lo detuviste: ya no saldrá solo.';
const CHECK = 'Puede que SÍ haya llegado: Fortnite no contestó claro. Confírmalo con el cliente o en el historial de tu panel antes de reenviarlo o devolver el dinero.';

async function look(row, opts = {}) {
    const r = await call('GET', `/orders/${encodeURIComponent(row.supplier_order_id)}`, null, { timeoutMs: opts.timeoutMs ?? 15_000 });
    const item = r.http === 200 && itemOf(r.data, row);
    if (!item) return lost(row, r.http === 200 ? { http: 404 } : r);
    if (row.info?.again && item.status === 'failed' && !item.needs_check && !opts.stop) {
        const again = await call('POST', `/orders/${encodeURIComponent(row.supplier_order_id)}/retry`, {}, { timeoutMs: 15_000 });
        if (unsure(again) || busy(again)) return await save(row, { wake_at: inSeconds(again.retryAfter || 20) }, unsure(again) ? { lostAt: row.info?.lostAt ?? new Date().toISOString() } : {}) ?? load(row.id);
        const now = await call('GET', `/orders/${encodeURIComponent(row.supplier_order_id)}`);
        const it = now.http === 200 && itemOf(now.data, row);
        if (!it) return lost(row, now);
        const saved = await save(row, {}, { again: null });
        // Responde bien aunque el objeto ya no esté en la tienda: lo que vale es cómo quedó.
        return saved ? settle(saved, now.data, opts) : load(row.id);
    }
    return settle(row, r.data, opts);
}

/** Cancela en el panel lo que ya no hace falta. Su respuesta no basta: se vuelve a leer cómo quedó.
 *  Antes se anota que lo cancelamos nosotros: el aviso del panel despierta al motor enseguida, con el pedido todavía sin
 *  cambiar, y si no, lo tomaría por algo cancelado allá («Regalo por revisar»). */
async function cancelThere(stale, opts) {
    const row = await save(stale, {}, { ours: new Date().toISOString() });
    if (!row) return load(stale.id);
    const path = `/orders/${encodeURIComponent(row.supplier_order_id)}`;
    const c = await call('POST', `${path}/cancel`, {}, { timeoutMs: opts.timeoutMs ?? 12_000 });
    const g = await call('GET', path, null, { timeoutMs: opts.timeoutMs ?? 12_000 });
    if (g.http === 200 && itemOf(g.data, row)) return settle(row, g.data, { ...opts, tried: true });
    if (c.http === 200 && itemOf(c.data, row)) return settle(row, c.data, { ...opts, tried: true });
    return lost(row, g.http === 200 ? c : g);
}

/** Cuándo mirar otra vez. Con los avisos funcionando es solo por si uno se pierde. */
function nextLook(row, item, delivery) {
    if (item.status === 'sending' || item.cancel_requested) return inSeconds(8);
    const age = sentAge(row), s = age < 3 * 60_000 ? 10 : age < 20 * 60_000 ? 45 : 600;
    const due = [delivery?.ready_at, item.next_attempt_at].map((t) => (Date.parse(t ?? '') - Date.now()) / 1000 + 20).filter((x) => x > 20);
    return inSeconds(Math.max(8, Math.min(s, ...due)));
}

/** Aplica lo que dice el panel. @param {{ stop?: boolean, tried?: boolean }} opts stop: el equipo lo quiere parar · tried: ya
 *  se intentó cancelar */
async function settle(row, data, opts = {}) {
    const item = itemOf(data, row), d = data.delivery && typeof data.delivery === 'object' ? data.delivery : null;
    const live = LIVE.includes(row.status), last = live || await isLast(row), mine = live || (last && row.status !== 'manual');
    const info = {
        check: item.needs_check === true, cancelling: item.cancel_requested === true, wait: clip(item.waiting_reason, 200) || null, next: iso(item.next_attempt_at), leaves: iso(item.leaves_at),
        from: clip(item.sent_from, 60) || null, sentAt: iso(item.sent_at), seen: new Date().toISOString(), lostAt: null, misses: 0,
        // «unknown» = Fortnite no contestó esta vez: no borra lo que ya se sabía (a qué cuentas agregar, cuándo sale).
        ...(d && STATUSES.includes(d.status) && !(d.status === 'unknown' && row.info?.friend) ? { friend: d.status, readyAt: iso(d.ready_at), message: clip(d.message, 400), accounts: (Array.isArray(d.add_accounts) ? d.add_accounts : []).map((a) => clip(a?.name ?? a, 40)).filter(Boolean).slice(0, 6) } : {}),
    };
    const again = async (saved) => saved ?? load(row.id);
    if (row.status === 'completed') return again(await save(row, { wake_at: null }));

    switch (item.status) {
        case 'queued': case 'sending': {
            const want = mine && !opts.stop && await wanted(row);
            if (!want && !opts.tried && !item.cancel_requested) return cancelThere(row, opts);
            if (!mine) {
                // Otro intento lo reemplazó (o se hizo a mano) y alguien lo volvió a poner en cola en el otro panel.
                const saved = await save(row, { wake_at: inSeconds(60) }, { ...info, ...(row.info?.lateTold ? {} : { lateTold: true }) });
                if (saved && !row.info?.lateTold) await alertRow(saved, 'late', `Este regalo volvió a la cola de tu panel (pedido ${row.reference}) y aquí ya se había resuelto: cancélalo allá para que no llegue dos veces.`);
                return again(saved);
            }
            const status = item.status === 'sending' ? 'sending' : 'processing';
            // Se pidió cancelarlo y sigue en la cola como si nada: se insiste enseguida, y nadie lo da por detenido.
            const stuck = opts.tried && status === 'processing' && !item.cancel_requested;
            const saved = await save(row, { status, reason: info.wait, finished_at: null, wake_at: stuck ? inSeconds(20) : nextLook(row, item, d) }, info);
            if (!saved) return load(row.id);
            if (status !== row.status || info.friend !== row.info?.friend || info.readyAt !== row.info?.readyAt) notifyOrder(row.order_id);
            if (want && status === 'processing') await tell(saved).catch((err) => console.error('❌ Regalos (aviso al cliente):', err.message));
            // No nos agregó a tiempo: el equipo se entera ahora, no cuando el objeto salga de la tienda.
            if (want && status === 'processing' && !saved.info?.noTime && tooLate(saved.info)) {
                const told = await save(saved, {}, { noTime: true });
                if (told) await alertRow(told, 'held', 'El objeto sale de la tienda antes de cumplir las 48 horas de amistad: ofrécele otro o devuélvele su dinero.');
            }
            return stuck ? { ...saved, unknown: true } : saved;
        }
        case 'sent': {
            if (mine) {
                const saved = await save(row, { status: 'completed', reason: null, finished_at: NOW, wake_at: null, player_name: clip(data.player?.name, 80) || row.player_name }, { ...info, check: false, cancelling: false });
                if (saved) await finishOrder(row.order_id);
                return again(saved);
            }
            const saved = await save(row, { wake_at: null }, { ...info, lateTold: true });
            if (saved && !row.info?.lateSent) {
                await save(saved, {}, { lateSent: true });
                await alertRow(saved, 'late', `Un intento anterior de este regalo (pedido ${row.reference}) salió igual. Si también se envió otra vez o a mano, avísale al cliente.`);
            }
            return again(saved);
        }
        case 'failed': case 'cancelled': {
            if (!live) return again(await save(row, { wake_at: null }, info));
            const why = item.status === 'failed' ? dot(clip(item.error, 170)) || 'Fortnite no dejó enviarlo.' : '';
            const stopped = opts.stop || Date.now() - Date.parse(row.info?.ours ?? 0) < 60_000 || !(await wanted(row));
            if (info.check) return close(row, 'held', `${CHECK} ${why}`.trim(), info, { quiet: opts.stop });
            if (item.status === 'cancelled') {
                if (row.info?.stop) return close(row, 'held', STOPPED, info, { quiet: true });
                if (stopped) return close(row, 'cancelled', 'Se cambió el pedido a mano antes de enviarlo.', info, { quiet: true });
                return close(row, 'held', 'Se canceló desde tu panel de regalos: envíalo a mano o pulsa Reintentar.', info);
            }
            return close(row, stopped ? 'cancelled' : 'failed', why, info, { quiet: stopped });
        }
        default: // un estado que no conocemos: se espera
            return again(await save(row, { wake_at: inSeconds(120) }, info));
    }
}

/* ── Contarle al cliente en qué va ─────────────────────────────────────────── */
const RANK = { not_added: 1, pending_acceptance: 2, waiting_friendship: 3, unavailable: 4 };
/** Un mensaje por paso y por jugador, y nunca hacia atrás: aunque Fortnite vaya y venga, no se le escribe dos veces lo mismo. */
async function tell(row) {
    const rank = RANK[row.info?.friend];
    // Sin cupo hoy: suele resolverse en minutos. Solo se le escribe si de verdad va a esperar.
    if (!rank || rank <= (row.info.told ?? 0) || (row.info.friend === 'unavailable' && sentAge(row) < SLOW_MS)) return;
    const out = await tx(async (c) => {
        const o = (await c.query('SELECT id, order_id, status, lang, access_token, proof_key, customer_seen_at FROM orders WHERE id = $1 FOR UPDATE', [row.order_id])).rows[0];
        if (o?.status !== 'processing') return null;
        const rows = (await c.query(
            `SELECT s.id, s.status, s.info, i.name, i.product_id, ${IS_LAST} AS last FROM supplier_orders s JOIN order_items i ON i.id = s.item_id
              WHERE s.order_id = $1 AND s.supplier = 'gift' AND lower(s.user_id) = lower($2) AND s.server = $3 ORDER BY s.item_id`, [row.order_id, row.user_id, row.server])).rows;
        if (rows.some((r) => (r.info?.told ?? 0) >= rank)) return null;
        // Lo que ya no le puede llegar no se le promete: de eso habla el equipo con él.
        const live = rows.filter((r) => r.last && LIVE.includes(r.status) && !tooLate({ friend: row.info.friend, readyAt: row.info.readyAt, leaves: r.info?.leaves }));
        if (!live.length) return null;
        await c.query("UPDATE supplier_orders SET info = COALESCE(info, '{}'::jsonb) || $2::jsonb WHERE id = ANY($1)", [rows.map((r) => r.id), JSON.stringify({ told: rank })]);
        if (!o.proof_key) return null; // sin chat
        const leaves = live.map((r) => Date.parse(r.info?.leaves ?? '')).filter(Number.isFinite);
        // El primer paso también va por correo, y el nombre lo manda el navegador: publicName no deja pasar enlaces ni textos raros.
        const text = giftStepText(row.info.friend, { lang: o.lang, items: live.map((r) => publicName({ id: r.product_id, name: r.name }, o.lang)), accounts: row.info.accounts ?? [], readyAt: row.info.readyAt, leavesAt: leaves.length ? Math.min(...leaves) : null });
        await addMessage(o.id, { sender: 'admin', kind: 'text', body: text, meta: { auto: rank === 1 ? 'gift_add' : 'gift_wait' } }, c);
        return { o, text };
    });
    if (!out) return;
    notifyOrder(row.order_id);
    notifyCustomer(out.o, { text: out.text, fmt: true, auto: true, image: false }).catch((err) => console.error('❌ Aviso de chat al cliente:', err?.message || err));
}

/** Lo que ve el cliente en «Mi pedido»: por cada jugador, en qué va y qué le toca hacer.
 * @returns {Promise<null | { player: string, platform: string, status: string, message: string, readyAt: string|null, accounts: string[], addBefore: string|null, wait?: number, unsure?: true,
 *    items: { name: string, state: 'sent'|'sending'|'waiting'|'team', late?: true }[] }[]>} null = ese pedido va a mano, como siempre ·
 *    unsure: pidió comprobar y no se pudo · late: sale de la tienda antes de poder enviárselo */
export async function giftForCustomer(order, { refresh = false, ip = '' } = {}) {
    if (!['payment_review', 'processing'].includes(order.status)) return null;
    const { form_data: form } = (await pool.query('SELECT form_data FROM orders WHERE id = $1', [order.id])).rows[0] ?? {};
    const items = (await pool.query('SELECT id, product_id, name, quantity, details FROM order_items WHERE order_id = $1 ORDER BY id', [order.id])).rows.filter((i) => isGift(i.product_id));
    if (!items.length) return null;
    const rows = await lastRows(order.id), paid = order.status === 'processing';
    if (paid ? !rows.some((r) => [...LIVE, 'completed'].includes(r.status)) : !(await giftsOn())) return null;
    const groups = new Map();
    for (const it of items) {
        const t = giftTarget(it.details, form), row = rows.find((r) => r.item_id === it.id);
        if (!t.player) return null;
        const key = `${t.platform}|${t.player.toLowerCase()}`, g = groups.get(key) ?? { ...t, rows: [], items: [], offers: [] };
        const state = !paid ? 'waiting' : ['completed', 'manual'].includes(row?.status) ? 'sent' : row?.status === 'sending' && row.supplier_order_id ? 'sending' : LIVE.includes(row?.status) ? 'waiting' : 'team';
        g.items.push({ name: it.name, state, offer: it.product_id, leaves: LIVE.includes(row?.status) ? row.info?.leaves : null });
        if (row) g.rows.push(row);
        if (state === 'waiting') g.offers.push(it.product_id);
        groups.set(key, g);
    }
    return (await Promise.all([...groups.values()].map(async (g) => {
        const base = { player: g.player, platform: g.platform, items: [], status: 'checking', message: '', readyAt: null, accounts: [], addBefore: null };
        const live = g.rows.find((r) => r.info?.friend && r.status === 'processing');
        let out = live ? { ...base, status: live.info.friend, message: live.info.message ?? '', readyAt: live.info.readyAt ?? null, accounts: live.info.accounts ?? [] } : base;
        if (g.offers.length && (refresh || (!paid && !live))) {
            const c = await checkGift({ player: g.player, platform: g.platform, offers: g.offers, refresh, ip, paid });
            const clear = STATUSES.includes(c.status);
            if (clear && !(live && c.status === 'unknown')) out = { ...base, status: c.status, message: c.message, readyAt: c.readyAt, accounts: c.accounts };
            else if (!paid && !live) return null; // sin respuesta clara: la página se queda como siempre
            if (c.wait) out.wait = c.wait;
            else if (refresh && (!clear || c.status === 'unknown')) out.unsure = true;
            for (const i of g.items) i.leaves ??= c.items?.find((x) => x.id === i.offer)?.leavesAt; // todavía sin pagar
            // Si de verdad se le preguntó a Fortnite, el motor mira ya mismo: el cliente no espera a la siguiente vuelta.
            if (refresh && paid && clear && !c.wait) { await pool.query("UPDATE supplier_orders SET wake_at = LEAST(wake_at, NOW()) WHERE id = ANY($1) AND status = 'processing'", [g.rows.map((r) => r.id)]); giftKick(); }
        }
        // Cada objeto tiene su fecha: que uno ya no llegue no quita que los demás sí.
        const late = (i) => i.state === 'waiting' && tooLate({ friend: out.status, readyAt: out.readyAt, leaves: i.leaves });
        const leaves = g.items.filter((i) => i.state === 'waiting' && !late(i)).map((i) => Date.parse(i.leaves ?? '')).filter(Number.isFinite);
        if (out.status === 'not_added' && leaves.length) out.addBefore = new Date(Math.min(...leaves) - 48 * 3600_000).toISOString();
        return { ...out, items: g.items.map((i) => ({ name: i.name, state: i.state, ...(late(i) ? { late: true } : {}) })) };
    }))).filter(Boolean);
}

/* ── Antes de cambiar el pedido a mano (o de devolver dinero) ──────────────── */
/** Vuelve a leer del panel cómo va cada regalo que podría moverse. `unknown`: no se pudo saber. */
async function refreshRows(rows, opts = {}) {
    await Promise.all(rows.map(async (r) => {
        if (['completed', 'manual'].includes(r.status) || (!r.supplier_order_id && r.status !== 'sending')) return;
        if (!giftReady() || r.simulated !== (giftMode() === 'test')) { r.unknown = LIVE.includes(r.status); return; }
        for (let i = 0; i < 4; i++) {
            const mine = await take(r.id);
            if (!LIVE.includes(mine.status) && i) { Object.assign(r, mine, { unknown: false }); break; }
            const out = mine.supplier_order_id ? await look(mine, { timeoutMs: 8_000, ...opts }) : await stepSending(mine, opts);
            const now = await load(r.id);
            Object.assign(r, now, { unknown: !!out?.unknown });
            // Un aviso del panel despertó al motor justo ahora (al cancelar llega uno) y tomó la fila: lo de aquí no se guardó.
            // Se vuelve a leer, que ya se sabe cómo quedó.
            if (now.attempts === mine.attempts || !LIVE.includes(now.status) || out?.unknown) break;
            await new Promise((ok) => { setTimeout(ok, 250); });
        }
    }));
    return rows;
}

const names = (rows) => rows.map((r) => `«${r.name}»`).join(', ');
/** Los avisos que faltan aceptar para pasar el pedido a `to`. El panel los muestra tal cual y reenvía sus `ask`. */
function conflictsOf(rows, to, accept) {
    const money = ['refunded', 'cancelled', 'rejected'].includes(to);
    const live = (r) => LIVE.includes(r.status);
    const unknown = rows.filter((r) => r.unknown && live(r)), sending = rows.filter((r) => !r.unknown && live(r) && (r.status === 'sending' || r.info?.cancelling));
    const sent = money ? rows.filter((r) => r.status === 'completed') : [], check = money ? rows.filter((r) => r.info?.check && !live(r) && !['completed', 'manual'].includes(r.status)) : [];
    const waiting = to === 'delivered' ? rows.filter((r) => !r.unknown && ['queued', 'processing'].includes(r.status) && !r.info?.cancelling) : [];
    const from = sent.find((r) => r.info?.sentAt)?.info;
    return [
        sent.length && { ask: 'gift_sent', title: sent.length > 1 ? 'Esos regalos ya le llegaron' : 'Ese regalo ya le llegó', confirm: 'Seguir igual',
            error: `${names(sent)} ya se envió${from?.sentAt ? ` ${limaWhen(from.sentAt)}` : ''}${from?.from ? ` desde ${from.from}` : ''}. Si le devuelves el dinero, el cliente se queda con las dos cosas.` },
        check.length && { ask: 'gift_check', title: 'Puede que el regalo sí haya llegado', confirm: 'Ya lo comprobé',
            error: `Fortnite no contestó claro al enviar ${names(check)}. Pregúntale al cliente o mira el historial de tu panel de regalos antes de seguir.` },
        unknown.length && { ask: 'gift_unknown', title: 'No sabemos cómo va el regalo', confirm: 'Seguir igual',
            error: `Tu panel de regalos no nos confirma cómo va ${names(unknown)}. Míralo allá antes de seguir: si no se cancela, el regalo puede salir igual.` },
        sending.length && { ask: 'gift_sending', title: 'El regalo está saliendo ahora mismo', confirm: 'Seguir igual',
            error: `${names(sending)} se está enviando en este momento. Espera un minuto y vuelve a intentarlo: terminará enviado o cancelado.` },
        waiting.length && { ask: 'gift_waiting', title: 'Ese regalo todavía no sale', confirm: 'Sí, ya lo envié a mano',
            error: `${names(waiting)} está en la cola de tu panel y saldrá solo. Si marcas el pedido como Entregado se cancela ese envío: hazlo solo si ya se lo enviaste a mano.` },
    ].filter((a) => a && !accept.includes(a.ask));
}

/**
 * Antes de cambiar el estado de un pedido a mano: mira cómo va cada regalo y cancela en el panel lo que aún no sale.
 * @param {{ accept?: string[], from?: string, to: string, dry?: boolean }} o dry: solo mirar (hoja de reembolso), sin cancelar
 * @returns {Promise<{ ok: true, gifts: number } | { changed: true } | { ask: string, title: string, error: string, confirm: string }>}
 *   con `dry`, además `asks` (todos los avisos a la vez: el dinero se devuelve antes de guardar) y `waiting` (cuántos se pueden detener)
 */
export async function releaseGifts(orderId, { accept = [], from, to, dry = false }) {
    if (to === 'processing') return { ok: true, gifts: 0 };
    let rows = await lastRows(orderId);
    if (!rows.length) return { ok: true, gifts: 0 };
    const state = async () => (await pool.query('SELECT status FROM orders WHERE id = $1', [orderId])).rows[0]?.status;
    if (from && await state() !== from) return { changed: true };
    rows = await refreshRows(rows);
    if (from && await state() !== from) return { changed: true }; // acaba de llegar y el pedido pasó solo a «Entregado»
    const asks = conflictsOf(rows, to, accept), first = asks[0], stoppable = (r) => !r.unknown && ['queued', 'processing'].includes(r.status) && !r.info?.cancelling;
    // Lo que aún se puede detener se dice siempre, también si otro regalo del pedido ya llegó.
    if (dry) return { ...(first ?? { ok: true, gifts: rows.length }), asks, waiting: rows.filter(stoppable).length };
    if (first) return first;
    const live = rows.filter((r) => LIVE.includes(r.status));
    // Se decide con la fila recién tomada: el motor pudo empezar a pedirlo hace un instante.
    await Promise.all(live.filter((r) => r.status === 'queued').map(async (r) => { const mine = await take(r.id); Object.assign(r, mine.status === 'queued' ? await close(mine, 'cancelled', 'Se cambió el pedido a mano antes de enviarlo.') : mine); }));
    await refreshRows(live.filter((r) => LIVE.includes(r.status) && !r.unknown), { stop: true });
    for (const r of live) if (stoppable(r)) r.unknown = true; // el panel no aceptó cancelarlo: todavía puede salir
    if (from && await state() !== from) return { changed: true };
    // Pudo salir justo mientras se cancelaba.
    return conflictsOf(rows, to === 'delivered' ? '' : to, accept)[0] ?? { ok: true, gifts: rows.length };
}

const WAIT_TEXT = 'Ese regalo está saliendo ahora mismo: espera un minuto y mira cómo termina.';
/** El equipo lo para (para enviarlo a mano, corregir el usuario o devolver el dinero). El pedido sigue en curso.
 *  @returns {Promise<{ status: string, error?: string }>} status: cómo quedó la fila ('held' = ya no saldrá solo) */
export async function stopGift(orderId, rowId) {
    const row = (await lastRows(orderId)).find((r) => Number(r.id) === rowId && LIVE.includes(r.status));
    if (!row) return { status: 'gone', error: 'Ese regalo ya cambió: mira cómo quedó.' };
    const mine = await take(row.id);
    if (mine.status === 'queued') { await close(mine, 'held', STOPPED, { stop: true }, { quiet: true }); return { status: 'held' }; }
    const saved = await save(mine, { wake_at: inSeconds(30) }, { stop: true });
    if (saved) await refreshRows([saved], { stop: true });
    const now = await load(row.id);
    notifyOrder(orderId);
    if (now.status === 'completed') return { status: 'completed', error: 'No se pudo detener: ese regalo acaba de enviarse.' };
    if (LIVE.includes(now.status)) return { status: now.status, error: now.status === 'sending' ? WAIT_TEXT : 'Tu panel de regalos no respondió. Lo seguimos intentando: no lo envíes a mano hasta que aquí diga que está detenido.' };
    return { status: now.status, ...(now.info?.check ? { error: CHECK } : {}) };
}

/* ── Corregir el usuario, reintentar ───────────────────────────────────────── */
/** Guarda el usuario corregido en la línea (y en los datos generales, si era el mismo). El pedido ya está bloqueado. */
async function saveTarget(c, o, itemId, { player, platform }) {
    const old = (await c.query('SELECT details FROM order_items WHERE id = $1', [itemId])).rows[0]?.details || {}, before = giftTarget(old, o.form_data).raw;
    await c.query("UPDATE order_items SET details = COALESCE(details, '{}'::jsonb) || $2::jsonb WHERE id = $1", [itemId, JSON.stringify({ gameName: player, platform: PLATFORMS[platform] })]);
    const form = o.form_data || {}, next = { ...form };
    for (const k of ['epicUser', 'gameName']) if (form[k] && form[k] === before) next[k] = player;
    if (JSON.stringify(next) !== JSON.stringify(form)) await c.query('UPDATE orders SET form_data = $2 WHERE id = $1', [o.id, JSON.stringify(next)]);
    o.form_data = next;
}
const readTarget = (fix) => ({ player: giftPlayer(fix.uid), platform: giftPlatform(fix.server) });
const BAD_NAME = 'Ese usuario no es válido: escríbelo tal como sale en Fortnite.';

/** El cliente dio otro usuario y todavía no se pidió nada (antes de confirmar el pago). Vale para todos los regalos del
 *  pedido que iban a ese mismo jugador. Mismas respuestas que correctTarget (autoDelivery.js). */
export async function correctGift(orderId, itemId, fix) {
    const t = readTarget(fix);
    if (!t.player) return { why: 'fix', reason: BAD_NAME };
    const out = await tx(async (c) => {
        const o = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId])).rows[0];
        if (!o || ['delivered', 'refunded'].includes(o.status)) return { why: 'status' };
        const items = (await c.query('SELECT id, product_id, details FROM order_items WHERE order_id = $1 ORDER BY id', [orderId])).rows.filter((i) => isGift(i.product_id)), it = items.find((i) => i.id === itemId);
        if (!it) return { why: 'nothing' };
        const past = (await c.query("SELECT item_id, status FROM supplier_orders WHERE order_id = $1 AND supplier = 'gift' ORDER BY id", [orderId])).rows;
        const taken = (i) => { const rs = past.filter((r) => r.item_id === i.id); return o.status === 'processing' ? rs.length > 0 : !wouldGift(rs); };
        if (taken(it)) return { why: 'row' };
        const before = giftTarget(it.details, o.form_data), same = items.filter((i) => !taken(i) && sameGiftTarget(giftTarget(i.details, o.form_data), before) && (before.player || i.id === it.id));
        for (const i of same) await saveTarget(c, o, i.id, t);
        return { items: same.map((i) => i.id), uid: t.player, server: t.platform, oldId: 0 };
    });
    if (out.items) notifyOrder(orderId);
    return out;
}

const ROW_WHY = { completed: 'Ese regalo ya se envió: el cliente ya lo tiene.', manual: 'Ese regalo ya lo hiciste a mano.', sending: WAIT_TEXT, queued: 'Ese regalo ya se está pidiendo.', processing: 'Ese regalo ya está en la cola de tu panel: saldrá solo.' };
/**
 * Botones del panel: volver a enviar lo que no salió, o cambiarle el usuario (también si todavía espera en la cola).
 * @param {{ fix?: { uid: string, server?: string }|null, force?: boolean, accept?: string[] }} o force: enviarlo aunque el pago no cubra el precio
 * @returns {Promise<{ queued: number } | { why: string, reason?: string } | { ask: string, title: string, error: string, confirm: string }>}
 */
export async function retryGift(orderId, rowId, { fix = null, force = false, accept = [] } = {}) {
    if (!giftReady()) return { why: 'off', reason: badGiftKey() ? 'La clave de tu panel de regalos no es válida.' : 'El servidor no tiene la clave de tu panel de regalos.' };
    const target = fix && readTarget(fix);
    if (target && !target.player) return { why: 'fix', reason: BAD_NAME };
    let [row] = (await lastRows(orderId)).filter((r) => Number(r.id) === rowId);
    if (!row) return { why: 'row' };
    // Cómo está AHORA en el panel: pudo salir, o volver a la cola, sin que aquí se viera todavía.
    if (row.supplier_order_id && row.status !== 'queued') [row] = await refreshRows([row]);
    if (row.unknown) return { why: 'row', reason: 'Tu panel de regalos no respondió y ese regalo podría salir. Inténtalo en un momento.' };
    if (row.info?.check && !LIVE.includes(row.status) && !accept.includes('gift_check')) return { ask: 'gift_check', title: 'Puede que ese regalo sí haya llegado', confirm: 'Ya lo comprobé: enviarlo otra vez',
        error: `Fortnite no contestó claro al enviar «${row.name}». Pregúntale al cliente si lo recibió, o mira el historial de tu panel de regalos: si lo tiene, no lo envíes otra vez.` };
    if (LIVE.includes(row.status)) {
        if (!fix || row.status === 'sending') return { why: 'row', reason: ROW_WHY[row.status] };
        const s = await stopGift(orderId, rowId);
        if (s.status !== 'held' || s.error) return { why: 'row', reason: s.error };
        row = { ...row, ...await load(row.id) };
    }
    if (!OPEN.includes(row.status)) return { why: 'row', reason: ROW_WHY[row.status] };
    const out = await tx(async (c) => {
        const o = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId])).rows[0];
        if (o?.status !== 'processing') return { why: 'status' };
        const now = (await c.query(`SELECT s.* FROM supplier_orders s WHERE s.id = $1 AND s.status = ANY($2) AND ${IS_LAST} FOR UPDATE`, [row.id, OPEN])).rows[0];
        if (!now) return { why: 'row' };
        if (target) await saveTarget(c, o, row.item_id, target);
        const items = (await c.query('SELECT id, product_id, quantity, details FROM order_items WHERE order_id = $1 ORDER BY id', [orderId])).rows.filter((i) => isGift(i.product_id)), it = items.find((i) => i.id === row.item_id);
        const problem = giftProblem(it, o, items);
        if (problem) return { why: 'problem', reason: problem };
        const same = sameGiftTarget({ player: now.user_id, platform: now.server }, giftTarget(it.details, o.form_data));
        // El mismo pedido del panel, si ahí figura como fallido: así nunca hay dos vivos para el mismo regalo.
        if (now.status === 'failed' && now.supplier_order_id && same) {
            await c.query(`UPDATE supplier_orders SET status = 'sending', reason = NULL, finished_at = NULL, alerted_at = NULL, created_at = NOW(), sent_at = NOW(), updated_at = NOW(), wake_at = NOW(), attempts = attempts + 1,
                                  info = COALESCE(info, '{}'::jsonb) || '{"again": true, "stop": null}'::jsonb WHERE id = $1`, [now.id]);
            return { queued: 1 };
        }
        const past = (await c.query("SELECT item_id, status FROM supplier_orders WHERE order_id = $1 AND supplier = 'gift' ORDER BY id", [orderId])).rows;
        return { queued: await insertRow(c, o, it, { past, info: { byTeam: true, ...(force ? { force: true } : {}) } }) ? 1 : 0 };
    });
    if (out.queued) { notifyOrder(orderId); giftKick(); }
    return out;
}

/* ── Motor ─────────────────────────────────────────────────────────────────── */
async function step(row) {
    if (row.supplier_order_id) return look(row);
    if (row.status === 'sending') return stepSending(row);
    if (row.status === 'queued') return create(row);
    return save(row, { wake_at: null });
}

/** Una vuelta: atiende lo que toca mirar. Exportado para las pruebas. */
export async function giftTick() {
    if (!giftReady()) return 0;
    const test = giftMode() === 'test';
    const due = await pool.query(
        `UPDATE supplier_orders SET wake_at = NOW() + make_interval(secs => $2), attempts = attempts + 1
          WHERE id IN (SELECT id FROM supplier_orders WHERE supplier = 'gift' AND simulated = $1 AND wake_at <= NOW() ORDER BY wake_at LIMIT 8 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [test, LEASE_S]);
    await Promise.all(due.rows.map(async (row) => {
        try {
            await step(row);
        } catch (err) {
            console.error(`❌ Regalo ${row.reference}:`, err.message);
            await save(row, { wake_at: inSeconds(30) }).catch(() => {});
        }
    }));
    // Llegó, pero el aviso no salió (p. ej. el servidor se reinició en ese momento).
    const left = await pool.query("SELECT DISTINCT order_id FROM supplier_orders WHERE supplier = 'gift' AND status = 'completed' AND announced_at IS NULL AND simulated = $1 LIMIT 20", [test]);
    for (const r of left.rows) await finishOrder(r.order_id).catch((err) => console.error('❌ Regalos (aviso):', err.message));
    return due.rows.length;
}

let running = false, more = false;
export function giftKick() {
    if (running) { more = true; return; }
    running = true;
    (async () => { do { more = false; await giftTick(); } while (more); })()
        .catch((err) => console.error('❌ Regalos automáticos:', err.message)).finally(() => { running = false; });
}

/** Regalos reales que nadie sigue (se quitó la clave, o se dejó la de prueba): se avisa una vez al día. Pueden salir igual. */
export async function giftOrphans() {
    const NO_KEY = 'El servidor ya no tiene la clave de tu panel de regalos';
    const held = await pool.query(
        `UPDATE supplier_orders SET status = 'held', reason = $1, finished_at = NOW(), wake_at = NULL, attempts = attempts + 1, updated_at = NOW()
          WHERE supplier = 'gift' AND NOT simulated AND status = 'queued' RETURNING *`, [`${NO_KEY} y este no se llegó a pedir: envíalo a mano.`]);
    const open = await pool.query(
        `UPDATE supplier_orders SET alerted_at = NOW() WHERE supplier = 'gift' AND NOT simulated AND status = ANY($1)
            AND (alerted_at IS NULL OR alerted_at < NOW() - INTERVAL '24 hours') RETURNING *`, [LIVE]);
    for (const row of [...held.rows, ...open.rows]) {
        if ((await pool.query('SELECT status FROM orders WHERE id = $1', [row.order_id])).rows[0]?.status !== 'processing') continue;
        await alertRow(row, row.status === 'held' ? 'held' : 'slow', row.status === 'held' ? row.reason
            : `${NO_KEY} y este sigue en su cola: puede salir igual. Míralo allá antes de enviarlo a mano (pedido ${row.reference}).`);
    }
    return held.rows.length + open.rows.length;
}

export function startGifts() {
    if (badGiftKey()) console.error('❌ KIDSTORE_API_KEY no parece una clave de tu panel de regalos (empieza por ks_live_ o ks_test_): los regalos siguen a mano.');
    if (giftMode() !== 'live') {
        const check = () => giftOrphans().catch((err) => console.error('❌ Regalos (sin clave):', err.message));
        check();
        setInterval(check, 3600_000).unref();
    }
    if (giftReady()) {
        console.log(giftMode() === 'test' ? '🧪 Regalos automáticos en modo PRUEBA (no se envía nada)' : '🎁 Regalos automáticos listos');
        giftKick();
        setInterval(giftKick, 4_000).unref();
    }
    setInterval(() => pool.query("DELETE FROM gift_events WHERE received_at < NOW() - INTERVAL '30 days'").catch(() => {}), 12 * 3600_000).unref();
}
