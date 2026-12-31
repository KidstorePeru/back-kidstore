// Regalos de la tienda de Fortnite con la API del panel del dueño (dic 2026, lib/giftApi.js): se comprueba al cliente antes
// de cobrarle y, al confirmar el pago, el regalo se pide solo y se sigue hasta que llega.
//
// Reglas de seguridad:
//  · Un objeto = una fila de supplier_orders (supplier 'gift'). Los de un mismo pedido que van al mismo jugador se piden
//    JUNTOS: un solo pedido en el panel, que los envía seguidos y los pone en una sola foto. Las filas comparten entonces
//    `supplier_order_id` y el número (`info.ref`, ver refOf); lo demás sigue siendo de cada una.
//  · Si el panel no acepta uno, ese queda para el equipo y los demás se piden igual. Al cancelar uno, el panel deja en la cola
//    a los demás; si alguna vez cancelara el pedido completo, se vuelven a pedir solos con otro número (`regroup` → requeue).
//  · Se anota ANTES de pedirlo. Sin respuesta se repite la MISMA petición con el MISMO número: nunca sale dos veces. Tras
//    un intento sin respuesta, un «no» tampoco se cree hasta buscar el pedido por su número.
//  · 'queued' = todavía no se pidió · 'sending' = pidiéndose o saliendo ahora · 'processing' = en la cola del panel (48 h,
//    cupo o pavos). Sigue vivo hasta que el PANEL diga enviado, fallido o cancelado.
//  · Los avisos (webhooks) solo despiertan al motor: lo que vale es lo que responde GET /orders/{id}. También el de «sigue en
//    espera» (order.item.waiting): enseguida se guardan su motivo y su hora, y no es un fallo (no cancela ni devuelve nada).
//  · Las horas son las del panel, regalo por regalo (`ready_at`): ya cuentan los que van antes en la cola. Aquí no se calculan.
//  · El interruptor solo decide si se piden regalos NUEVOS. Lo ya pedido se sigue siempre.
//  · needs_check = puede que sí haya llegado: nunca se vuelve a pedir ni se devuelve dinero sin que alguien lo acepte. El panel
//    lo aclara solo con el historial de Fortnite: aunque aquí ya esté cerrado, se sigue mirando un día (doubtAt).
import pool from '../db.js';
import { badGiftKey, busy, giftCall, giftMode, giftReady, keyMark, locked, unsure } from './giftApi.js';
import {
    GIFT_GAME, PEN_PER_100, PLATFORMS, giftConfig, giftPlatform, giftPlayer, giftProblem, giftTarget, giftsOn, isGift, isPlayerId, limaWhen, paidEnough, sameGiftTarget, shopDay, tooLate, wouldGift,
} from './giftRules.js';
import { alertRow, finishOrder, loadConfig } from './autoDelivery.js';
import { giftLeftText, giftSlowText, giftStepText } from './giftTexts.js';
import { giftsStopped, startPanelWatch } from './giftHealth.js';
import { addMessage } from './chat.js';
import { notifyCustomer } from './chatNotice.js';
import { notifyOrder } from './chatBus.js';
import { publicName } from './productNames.js';

const LEASE_S = 120;                     // mientras una instancia trabaja una fila, otra no la toma
const GIVE_UP_MS = 30 * 60_000;          // sin poder pedirlo: queda para el equipo
const DOWN_MS = 24 * 3600_000;           // el panel caído: cuánto se sigue intentando antes de dejárselo al equipo
const REGROUP_MS = 3 * 3600_000;         // se canceló en el panel por culpa de otro regalo: hasta cuándo se vuelve a pedir solo (aunque el panel tarde en volver)
const MAX_ITEMS = 20;                    // objetos por pedido del panel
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
/** El panel explica todas las causas posibles antes de decir la que dio Epic: se deja el principio y el final. */
export function shortReason(raw, max = 230) {
    const s = clip(raw, 2000), at = s.search(/ Puede ser porque/i), end = s.lastIndexOf('Detalle de Epic:');
    const t = at > 0 && end > at ? `${s.slice(0, at)} ${s.slice(end)}` : s;
    return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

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
let shop = null, reading = null, noShop = null; // noShop: qué contestó el panel la última vez que no la dio
/** @returns {Promise<null | { at: number, fresh: boolean, offers: Map<string, any> }>} fresh: ya es la de hoy (cambia a las
 *    00:00 UTC y el panel puede tardar unos minutos en leer la nueva) */
export function getShop(maxAgeMs = 120_000) {
    if (shop && shop.at >= shopDay() && Date.now() - shop.at < (shop.fresh ? maxAgeMs : Math.min(maxAgeMs, 20_000))) return Promise.resolve(shop);
    return (reading ??= (async () => {
        const r = await call('GET', '/shop', null, { timeoutMs: 15_000 });
        if (r.http !== 200 || !Array.isArray(r.data.offers) || !r.data.offers.length) { noShop = r; return null; }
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

/** Le toca agregar a otra cuenta: ninguna lo tiene, o la que agregó está llena y no lo va a aceptar. */
const mustAdd = (status, accounts) => status === 'not_added' || (status === 'pending_acceptance' && accounts?.length > 0);
/** Varios regalos y alguno sale ya: la fecha del panel es la del último. Si no sale ninguno, es la del primero que se pueda. */
const inPart = (d) => /una parte ahora/i.test(d?.message ?? '');
/** Lo que espera ese regalo no se arregla solo (faltan pavos, hay que volver a vincular una cuenta), o no antes de que el objeto
 *  salga de la tienda: así lo dice el panel, regalo por regalo. */
const FIX = ['no_vbucks', 'account_unavailable'];
/** Lo que espera no lo retiene: lo está enviando, o lo intenta otra vez enseguida. */
const GOING = ['', 'epic_unavailable', 'retrying'];
const friendsOf = (d) => (Array.isArray(d?.friend_accounts) ? d.friend_accounts : []).filter(Boolean);
/** Cuándo cumplen las 48 h las que todavía no. `works`: solo las que pueden enviar (ni desconectadas ni en descanso). */
const youngOf = (d, works = false) => friendsOf(d).filter((a) => a.friendship === 'waiting' && !(works && ['disconnected', 'paused'].includes(a.problem))).map((a) => Date.parse(a.ready_at ?? '')).filter(Number.isFinite);
/** «Ahora no se puede» (unavailable, sin hora) porque la única cuenta que agregó está desconectada o en descanso, y además le
 *  faltan las 48 h: arreglarla no basta. */
function friendOf(d) {
    const young = youngOf(d);
    if (d?.status !== 'unavailable' || d.ready_at || inPart(d) || !young.length || friendsOf(d).some((a) => a.friendship === 'complete')) return d;
    return { ...d, message: '', status: 'waiting_friendship', ready_at: new Date(Math.min(...young)).toISOString() };
}
/** En qué está ESE regalo de un pedido. El panel da la hora de cada uno (`ready_at`: null = ya puede salir, o no se sabe
 *  cuándo); la amistad la dice del pedido entero: si no sale ninguno, la del más caro; si una parte sale ya, la del último.
 *  @returns {{ friend: string, readyAt: string|null, goes?: true, behind?: true }} goes: sale ya · behind: a esa hora ya habrá
 *    cumplido las 48 h, pero recién ahí hay un envío libre: sus bots ya usaron los suyos (`waiting_code` «no_slots»), o los usan los que
 *    van antes en la cola */
function stateOf(d, item) {
    const code = item.waiting_code ?? '?', now = Date.now(), at = item.ready_at === undefined && !(inPart(d) && GOING.includes(code)) ? d.ready_at : item.ready_at, t = Date.parse(at ?? '');
    const young = youngOf(d), old = friendsOf(d).some((a) => a.friendship === 'complete');
    if (t > now) {
        // ¿De quién es esa hora? Si es justo cuando otra cumple las 48 h, de esa; si no, de la que libera un envío.
        const own = young.some((y) => Math.abs(y - t) < 60_000), wait = own || (!old && (young.length > 0 || d.status === 'waiting_friendship'));
        return { friend: wait ? 'waiting_friendship' : 'unavailable', readyAt: iso(at), ...(wait && !own && young.length ? { behind: true } : {}) };
    }
    const next = Date.parse(item.next_attempt_at ?? ''), soon = next > now - 120_000 && next < now + 90_000;
    // Una parte sale ya: si el último de los que esperan tiene hora, los que no la tienen son los que salen. Si no la tiene (faltan
    // pavos…), lo dice el motivo de cada uno, que es de la última vez que se intentó: si está por intentarlo otra vez, no vale.
    if (d.status === 'ready' || Number.isFinite(t) || (inPart(d) && (d.ready_at || GOING.includes(code) || soon))) return { friend: 'ready', readyAt: null, goes: true };
    if (['not_added', 'pending_acceptance'].includes(code) && !old && !young.length) return { friend: code, readyAt: null };
    const all = friendOf(d);
    if (all !== d) return { friend: all.status, readyAt: all.ready_at };
    return { friend: ['not_added', 'pending_acceptance', 'unknown'].includes(d.status) ? d.status : 'unavailable', readyAt: null };
}
/** Cuántos de nuestros bots agregó, y cuántos ya cumplieron las 48 h. */
function botsOf(d) {
    const list = friendsOf(d);
    return { bots: list.filter((a) => a.friendship === 'complete').length, added: list.length };
}
/** Ese jugador no lo puede recibir, llegue cuando llegue: ya lo tiene, ya va en camino o no acepta regalos. */
const CANNOT = { already_sent: 'owned', already_owned: 'owned', already_queued: 'coming', gifts_disabled: 'off' };
/** ¿Le puede llegar? true · false (con su motivo) · null = el panel no lo dijo (no frena la compra). Si dice que no
 *  (`deliverable: false`), no se cobra, sea cual sea el motivo: ya cuenta los regalos que van antes en la cola. */
function verdict(item, d) {
    const base = { id: item.offer_id, name: clip(item.name, 120), leavesAt: iso(item.leaves_at), from: iso(item.earliest_delivery_at) };
    if (item.deliverable !== false) return { ...base, ok: item.deliverable === true ? true : null };
    if (CANNOT[item.reason]) return { ...base, ok: false, reason: CANNOT[item.reason] };
    if (item.reason === 'not_in_shop') return { ...base, ok: false, reason: 'gone' };
    // Sale de la tienda antes: ¿por las 48 h de amistad o, ya cumplidas, porque no hay un envío libre a tiempo?
    const old = friendsOf(d).some((a) => a.friendship === 'complete'), friends = old ? Date.now() : Math.min(Date.now() + 48 * 3600_000, ...youngOf(d));
    return { ...base, ok: false, reason: friends < Date.parse(item.leaves_at ?? '') ? 'slots' : 'leaves' };
}

/**
 * @param {{ player: string, platform?: string, offers?: string[], refresh?: boolean, ip?: string, team?: boolean, paid?: boolean, buying?: boolean }} o
 *   refresh: el cliente dice que ya agregó la cuenta: se vuelve a preguntar a Fortnite · team: lo pide el panel
 *   paid: su regalo ya se pidió, y se sigue aunque se apague el interruptor
 *   buying: todavía no compra: se mira además si puede recibir cada objeto (con el pedido hecho, el panel diría «ya va en camino»)
 * @returns {Promise<{ enabled: false } | { enabled: true, status: string, message?: string, player?: string, platform?: string,
 *   readyAt?: string|null, accounts?: string[], bots?: number, added?: number, wait?: number, items?: { id: string, name: string, ok: boolean|null, reason?: 'gone'|'leaves'|'slots'|'soon'|'owned'|'coming'|'off', leavesAt: string|null, from: string|null }[] }>}
 *   status: los de la API, más 'not_found' | 'ambiguous' | 'format' (el dato no puede ser un nombre) | 'unavailable_api' (no se
 *   pudo preguntar: la compra sigue como siempre) · wait: segundos para poder preguntar otra vez a Fortnite
 *   slow: los envíos están detenidos desde hace rato: su regalo va a tardar
 *   message: del panel, para mostrárselo tal cual; si ninguno de los objetos le puede llegar, dice por qué
 *   enabled: false = los regalos van a mano, como siempre.
 */
export async function checkGift({ player, platform, offers = [], refresh = false, ip = '', team = false, paid = false, buying = false }) {
    if (team || paid ? !giftReady() : !(await giftsOn())) return { enabled: false };
    const name = giftPlayer(player), plat = giftPlatform(platform);
    if (!name) return { enabled: true, status: 'format' };
    const ids = [...new Set(offers.filter(isGift))].slice(0, 20), key = `${plat}|${name.toLowerCase()}`, memo = buying ? `${key}|b` : key, now = Date.now();
    // El panel cuenta juntos los objetos que se le preguntan (cada uno gasta un envío): si ahora son menos, su respuesta solo vale si
    // a todos se los puede enviar ya.
    const same = (h) => !h.items || (ids.every((id) => h.items.some((i) => i.id === id)) && (h.items.length === ids.length || (h.status === 'ready' && h.items.every((i) => i.ok))));
    const hit = checks.get(memo), fresh = hit && hit.at >= shopDay() && now - hit.at < hit.ttl && same(hit);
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
    const flight = `${memo}|${ids.join()}|${refresh}`;
    if (asking.has(flight)) return told(asking.get(flight));
    if (!takeCheck(ip, team)) return { enabled: true, status: 'unavailable_api', ...(wait ? { wait } : {}) };
    if (refresh) { refreshes.push({ at: now, ip }); cooled.set(key, now); if (cooled.size > 2000) cooled.clear(); }
    const going = askCustomer({ name, plat, ids, refresh, key: memo, buying }).finally(() => asking.delete(flight));
    asking.set(flight, going);
    return told(going);
}

async function askCustomer({ name, plat, ids, refresh, key, buying }) {
    const who = isPlayerId(name) ? { player_id: name.toLowerCase() } : { player_name: name, platform: plat };
    const r = await call('POST', '/customers/check', { ...who, ...(ids.length ? { offer_ids: ids, ...(buying ? { check_eligibility: true } : {}) } : {}), ...(refresh ? { refresh: true } : {}) }, { timeoutMs: buying ? 14_000 : 12_000 });
    const keep = (res, ttl) => {
        checks.set(key, { at: Date.now(), ttl, ...res });
        if (checks.size > 2000) for (const k of [...checks.keys()].slice(0, 1000)) checks.delete(k);
        return show(res, ids);
    };
    if (r.http === 200 && STATUSES.includes(r.data.status)) {
        const d = friendOf(r.data), items = (Array.isArray(d.items) ? d.items : []).filter((i) => i && typeof i.offer_id === 'string').map((i) => verdict(i, d));
        // Si ninguno se puede enviar, su mensaje dice por qué: ese es el que se le muestra.
        const none = items.length > 0 && items.every((i) => i.ok === false);
        const firm = ['ready', 'waiting_friendship'].includes(d.status) && items.every((i) => i.ok || ['owned', 'coming'].includes(i.reason));
        return keep({ status: d.status, message: clip(none ? r.data.message : d.message, 400), none, player: clip(d.player?.name || name, 60), platform: PLATFORMS[d.player?.platform] ? d.player.platform : plat, readyAt: iso(d.ready_at), ...botsOf(d),
            accounts: (Array.isArray(d.add_accounts) ? d.add_accounts : []).map((a) => clip(a?.name ?? a, 40)).filter(Boolean).slice(0, 6), items }, firm ? 120_000 : 20_000);
    }
    if (r.code === 'player_not_found' || r.code === 'player_ambiguous') return keep({ status: r.code === 'player_not_found' ? 'not_found' : 'ambiguous', message: r.message, player: name, platform: plat }, 60_000);
    if (r.http === 400) return { enabled: true, status: 'format', message: r.message };
    if (!unsure(r) && !busy(r)) console.error('❌ Regalos: no se pudo comprobar al cliente:', JSON.stringify({ http: r.http, code: r.code, message: r.message }));
    // Sin permiso o sin cuentas: el equipo los hace a mano, como siempre.
    if (locked(r) || r.code === 'no_accounts') return { enabled: false };
    return { enabled: true, status: 'unavailable_api', ...(giftsStopped() ? { slow: true } : {}) };
}
function show({ at: _a, ttl: _t, none, items: all, ...res }, ids) {
    if (!all) return { enabled: true, ...res };
    const items = all.filter((i) => ids.includes(i.id)).map((i) => (i.ok && i.leavesAt && Date.parse(i.leavesAt) - Date.now() < SOON_MS ? { ...i, ok: false, reason: 'soon' } : i));
    // «¡Todo listo!» no vale si lo que pregunta ahora ya no le puede llegar (acaba de vencer).
    return { enabled: true, ...res, ...(!none && items.length && items.every((i) => i.ok === false) ? { message: '' } : {}), items };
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
/** Su número en el panel: el del pedido en que va junto con otros o, si va solo, el suyo. */
export const refOf = (row) => row.info?.ref || row.reference;
const REF = "COALESCE(info->>'ref', reference)";
/** Desde cuándo se está intentando pedir (al volver a pedirlo se empieza de nuevo). */
const bornAt = (row) => Date.parse(row.info?.since ?? '') || new Date(row.created_at).getTime();
const load = async (id) => (await pool.query('SELECT * FROM supplier_orders WHERE id = $1', [id])).rows[0];
/** Toma la fila para trabajarla ahora mismo desde el panel: lo que estuviera haciendo el motor con ella ya no se guarda. */
const take = async (id) => (await pool.query(
    `UPDATE supplier_orders SET attempts = attempts + 1, wake_at = CASE WHEN wake_at IS NULL THEN NULL ELSE NOW() + make_interval(secs => $2) END WHERE id = $1 RETURNING *`, [id, LEASE_S])).rows[0];

/** Lo mismo con varias a la vez, dentro de una operación. */
const takeAll = async (c, rows, info = {}) => (await c.query(
    `UPDATE supplier_orders SET attempts = attempts + 1, wake_at = NOW() + make_interval(secs => $2), info = COALESCE(info, '{}'::jsonb) || $3::jsonb WHERE id = ANY($1) RETURNING *`,
    [rows.map((r) => r.id), LEASE_S, JSON.stringify(info)])).rows.sort((a, b) => a.item_id - b.item_id);

const IS_LAST = 'NOT EXISTS (SELECT 1 FROM supplier_orders n WHERE n.item_id = s.item_id AND n.unit = s.unit AND n.id > s.id)';
const isLast = async (row) => (await pool.query(`SELECT ${IS_LAST} AS yes FROM supplier_orders s WHERE s.id = $1`, [row.id])).rows[0]?.yes === true;
/** El último intento de cada regalo del pedido, con el nombre del objeto. `past`: con un intento anterior sí le llegó ('sent') o
 *  puede que sí ('check'). */
const PAST = `(SELECT CASE WHEN bool_or(p.info->>'lateSent' = 'true') THEN 'sent' WHEN bool_or(p.info->>'check' = 'true') THEN 'check' END
    FROM supplier_orders p WHERE p.item_id = s.item_id AND p.unit = s.unit AND p.id < s.id)`;
const lastRows = async (orderId, db = pool) => (await db.query(
    `SELECT s.*, i.name, ${PAST} AS past FROM supplier_orders s JOIN order_items i ON i.id = s.item_id WHERE s.order_id = $1 AND s.supplier = 'gift' AND ${IS_LAST} ORDER BY s.item_id`, [orderId])).rows;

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
/** Otro número para el mismo regalo: el de antes ya lo tiene un pedido del panel. */
const otherRef = (row) => `${row.reference.replace(/-r[0-9a-z]+$/, '')}-r${Date.now().toString(36)}`;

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
        const items = (await c.query('SELECT id, product_id, quantity, details, done_at FROM order_items WHERE order_id = $1 ORDER BY id', [orderId])).rows.filter((i) => isGift(i.product_id));
        const past = items.length ? (await c.query("SELECT item_id, status FROM supplier_orders WHERE order_id = $1 AND supplier = 'gift' ORDER BY id", [orderId])).rows : [];
        const queued = [], held = [];
        for (const it of items) {
            if (it.done_at || !wouldGift(past.filter((r) => r.item_id === it.id))) continue;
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
/** Avisa al equipo. Si a los que van juntos les pasa lo mismo a la vez, basta un aviso: el pedido los muestra todos. */
async function alertGift(row, kind, reason = row.reason) {
    if (row.info?.ref && kind !== 'late') {
        const told = await tx(async (c) => {
            await c.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [row.order_id]);
            const what = `${kind}: ${reason}`.slice(0, 300);
            const r = await c.query(`SELECT 1 FROM supplier_orders s WHERE order_id = $1 AND supplier = 'gift' AND id <> $2 AND ${REF} = $3 AND info->'said'->>'what' = $4
                AND (info->'said'->>'at')::timestamptz > NOW() - INTERVAL '30 seconds' AND status NOT IN ('completed', 'manual', 'cancelled') AND ${IS_LAST}`, [row.order_id, row.id, refOf(row), what]);
            if (!r.rowCount) await c.query("UPDATE supplier_orders SET info = info || jsonb_build_object('said', jsonb_build_object('what', $2::text, 'at', NOW())) WHERE id = $1", [row.id, what]);
            return r.rowCount > 0;
        });
        if (told) return;
    }
    await alertRow(row, kind, reason);
}

/** Termina sin haberlo enviado. Avisa al equipo, salvo que lo haya parado él mismo (`quiet`). */
async function close(row, status, reason, info = {}, { quiet = false, fields = {} } = {}) {
    const out = await tx(async (c) => {
        const state = (await c.query('SELECT status FROM orders WHERE id = $1 FOR UPDATE', [row.order_id])).rows[0]?.status;
        const saved = await save(row, { ...fields, status, reason, finished_at: state === 'delivered' ? CLOCK : NOW, wake_at: info.check ? inSeconds(180) : null }, info, c);
        return saved && { saved, state };
    });
    if (!out) return load(row.id);
    notifyOrder(row.order_id);
    if (!quiet && status !== 'cancelled') {
        if (out.state === 'processing') await alertGift(out.saved, status, reason);
        else if (out.state === 'delivered' && row.sent_at) await alertGift(out.saved, 'failed', `Ya lo marcaste Entregado, pero este regalo no salió: si no lo enviaste a mano, el cliente no lo tiene. ${reason}`);
    }
    return out.saved;
}

/** Seguro que no se pidió nada: vuelve a la cola, hasta media hora. */
async function later(row, reason, seconds = 45, info = {}) {
    if (Date.now() - bornAt(row) > GIVE_UP_MS) return close(row, 'held', `${dot(reason)} Se intentó durante media hora.`);
    return await save(row, { status: 'queued', reason, request: null, wake_at: inSeconds(seconds) }, { ref: null, lostAt: null, ...info }) ?? load(row.id);
}

/** El panel no funciona y de este no se pidió nada: se intenta cada pocos minutos hasta que vuelva, aunque tarde horas. A los
 *  diez minutos lo saben el equipo y el cliente. */
async function waitPanel(row, reason) {
    const now = new Date().toISOString(), lostAt = row.info?.lostAt ?? now, age = Date.now() - Date.parse(lostAt), n = Number(row.info?.misses) || 0;
    if (age > DOWN_MS) return close(row, 'held', `${reason} Se intentó durante un día: envíalo a mano o, cuando tu panel funcione, pulsa Reintentar.`);
    const slow = age > SLOW_MS && (!row.alerted_at || Date.now() - new Date(row.alerted_at).getTime() > SLOW_AGAIN_MS);
    // `since`: mientras se está intentando, su media hora no corre (la del servidor apagado sí: ver create).
    const saved = await save(row, { status: 'queued', reason: `${reason} Este regalo aún no se pidió: sale solo cuando vuelva.`, request: null, wake_at: inSeconds(Math.min(120, 30 * 2 ** Math.min(2, n))), ...(slow ? { alerted_at: new Date() } : {}) },
        { ref: null, lostAt, since: now, misses: n + 1 });
    if (saved && !n) notifyOrder(row.order_id);
    // A todos los del pedido les pasa lo mismo: avisa el primero.
    const first = saved && slow && !(await pool.query("SELECT 1 FROM supplier_orders WHERE order_id = $1 AND supplier = 'gift' AND status = 'queued' AND id < $2 AND info->>'lostAt' IS NOT NULL", [row.order_id, row.id])).rowCount;
    if (first) await alertGift(saved, 'paused', `${reason.replace(/\.$/, '')}: sale solo cuando vuelva. Para enviarlo a mano, primero pulsa «Detener».`);
    if (saved && delayed(saved)) await tellSlow(saved);
    return saved ?? load(row.id);
}

/** Se cerró sin saber si llegó: cuándo volver a mirar si el panel ya lo aclaró (null = ya no hace falta, o pasó un día). */
function doubtAt(row, check = row.info?.check) {
    const age = Date.now() - new Date(row.finished_at ?? row.created_at).getTime();
    return check && age < 24 * 3600_000 ? inSeconds(age < 2 * 3600_000 ? 600 : 3600) : null;
}
const sentAge = (row) => Date.now() - new Date(row.sent_at || row.created_at).getTime();

/** El panel no contestó (o ya no reconoce la clave o el pedido): no se sabe cómo va. NUNCA se da por no enviado. */
async function lost(row, r) {
    if (!LIVE.includes(row.status)) {
        // Algo hizo mirarlo (un aviso del panel, un botón): si solo fue un corte, se vuelve a mirar un rato más.
        const n = Number(row.info?.misses) || 0, soon = (unsure(r) || busy(r)) && n < 15 ? inSeconds(Math.max(r.retryAfter || 0, Math.min(1800, 60 * 2 ** Math.min(5, n)))) : null;
        return { ...(await save(row, { wake_at: soon ?? doubtAt(row) }, { misses: soon ? n + 1 : 0 }) ?? row), unknown: true };
    }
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
    if (saved && delayed(saved)) await tellSlow(saved);
    if (saved && tellTeam) await alertGift(saved, 'slow', `${why} El regalo puede salir igual: míralo en tu panel antes de enviarlo a mano o devolver el dinero. Pedido ${refOf(row)}.`);
    return { ...(saved ?? row), unknown: true };
}

const itemOf = (data, row) => (Array.isArray(data?.items) ? data.items.find((i) => i?.offer_id === row.product_id) : null);
/** En una vuelta del motor, lo que se pregunta por un pedido del panel vale para todos los regalos que van en él. */
const once = (map, key, ask) => (map ? map.get(key) ?? map.set(key, ask()).get(key) : ask());
/** ¿Está en el panel con ese número? { order } · { none } · { unknown, r } */
async function seek(row, got) {
    const ref = refOf(row), r = await once(got, `ref ${ref}`, () => call('GET', `/orders?external_id=${encodeURIComponent(ref)}`, null, { timeoutMs: 10_000 }));
    if (r.http !== 200 || !Array.isArray(r.data.orders)) return { unknown: true, r };
    const order = r.data.orders.find((o) => o?.external_id === ref);
    return order ? { order } : { none: true };
}
/** Ese número ya lo tiene otro pedido del panel (no debería pasar): se pide con uno nuevo, una sola vez. */
async function renumber(row) {
    if (row.info?.renamed) return close(row, 'held', `Tu panel de regalos ya tenía otro pedido con el número ${refOf(row)}: envíalo a mano.`);
    return await save(row, { status: 'queued', request: null, reference: otherRef(row), wake_at: new Date() }, { ref: null, keep: null, renamed: true, unsure: null }) ?? load(row.id);
}
/** Se canceló en el panel (o no se puede reintentar allá) sin que nadie lo quisiera parar: se pide otra vez, con otro
 *  número. Ya estaba pedido, así que sigue aunque se haya apagado el interruptor. */
async function requeue(row, info = {}) {
    const saved = await save(row, { status: 'queued', reason: 'Se vuelve a pedir: iba junto con otro regalo que se cambió.', request: null, reference: otherRef(row), supplier_order_id: null, sent_at: null, finished_at: null, wake_at: new Date() },
        { ...info, ref: null, keep: null, regroup: null, again: null, renamed: null, unsure: null, posted: null, cancelling: false, byTeam: true, since: new Date().toISOString() });
    if (saved) { notifyOrder(row.order_id); giftKick(); }
    return saved ?? load(row.id);
}
/** El pedido está en el panel. También es de los demás regalos que se pidieron con ese número, incluso de uno que se
 *  detuvo sin saber si había entrado: al mirarlo, se cancela allá. (Si ese regalo se volvió a pedir con el mismo número, el
 *  pedido es del intento nuevo.) */
async function adoptAll(rows, order, opts) {
    await pool.query(
        `UPDATE supplier_orders s SET supplier_order_id = $1, wake_at = NOW() WHERE order_id = $2 AND supplier = 'gift' AND supplier_order_id IS NULL AND ${REF} = $3 AND product_id = ANY($4) AND NOT id = ANY($5)
            AND NOT EXISTS (SELECT 1 FROM supplier_orders n WHERE n.item_id = s.item_id AND n.id > s.id AND COALESCE(n.info->>'ref', n.reference) = $3)`,
        [clip(order.id, 80), rows[0].order_id, refOf(rows[0]), (Array.isArray(order.items) ? order.items : []).map((i) => String(i?.offer_id)), rows.map((r) => r.id)]);
    // Primero se anotan todos, con su fecha límite: el mensaje al cliente habla de los que van juntos.
    const saved = await Promise.all(rows.map((r) => { const item = itemOf(order, r); return item ? save(r, { supplier_order_id: clip(order.id, 80), player_name: clip(order.player?.name, 80) || null }, { unsure: null, leaves: iso(item.leaves_at) }) : 'no'; }));
    return Promise.all(rows.map((r, i) => (saved[i] === 'no' ? renumber(r) : saved[i] ? settle(saved[i], order, opts) : load(r.id))));
}

const TWIN = 'Ese mismo objeto ya va en este pedido para el mismo jugador y Fortnite solo deja tenerlo una vez: pregúntale para quién es.';
/** Pide un regalo y, con él, los demás del pedido que esperan pedirse para ese mismo jugador: el primero que llega se lleva
 *  a todos. Lo que no se puede pedir queda aparte, con su motivo. */
async function create(row) {
    const today = await getShop(), { on } = await giftConfig(), { rate } = await loadConfig();
    const out = await tx(async (c) => {
        const o = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [row.order_id])).rows[0];
        const waiting = (await c.query(
            `SELECT * FROM supplier_orders WHERE order_id = $1 AND supplier = 'gift' AND status = 'queued' AND supplier_order_id IS NULL AND simulated = $2 ORDER BY item_id FOR UPDATE`, [row.order_id, row.simulated])).rows;
        const me = waiting.find((r) => r.id === row.id), to = (r) => ({ player: r.user_id, platform: r.server });
        if (me?.attempts !== row.attempts) return null; // otra vuelta la tomó
        const rows = await takeAll(c, me.info?.apart ? [me] : waiting.filter((r) => r.id === me.id || (!r.info?.apart && sameGiftTarget(to(r), to(me)))));
        const items = (await c.query('SELECT id, price, quantity FROM order_items WHERE order_id = $1', [row.order_id])).rows, sum = items.reduce((a, i) => a + Number(i.price) * i.quantity, 0);
        const go = [], no = [];
        for (const r of rows) {
            const say = (why, x = {}) => no.push({ r, why, ...x });
            if (!(await wanted(r, c))) { say(r.info?.stop ? STOPPED : 'El pedido cambió antes de enviarlo.', { status: r.info?.stop ? 'held' : 'cancelled' }); continue; }
            // El servidor estuvo apagado (o sin clave) un buen rato: para entonces el equipo ya pudo enviarlo a mano.
            if (Date.now() - bornAt(r) > GIVE_UP_MS + 5 * 60_000) { say('Pasó demasiado tiempo sin poder pedirse. Si no lo enviaste a mano, pulsa Reintentar.'); continue; }
            if (!on && !r.info?.byTeam) { say('Los regalos automáticos están apagados: envíalo a mano, o enciéndelos y pulsa Reintentar.'); continue; }
            // (Que no acepte la clave no se arregla esperando: a la media hora queda para el equipo.)
            if (!today) { locked(noShop) ? say('Tu panel de regalos no acepta la clave de la web.', { wait: 30 }) : say(noShop.code ? 'Tu panel de regalos no pudo leer la tienda de Fortnite.' : 'Tu panel de regalos no responde.', { down: true }); continue; }
            const offer = today.offers.get(r.product_id);
            if (!offer) { today.fresh ? say('Este objeto ya no está en la tienda de Fortnite: ofrécele otro al cliente o devuélvele su dinero.', { gone: true }) : say('Esperando a que tu panel lea la tienda de hoy.', { wait: 45 }); continue; }
            if (go.some((g) => g.r.product_id === r.product_id)) { say(TWIN); continue; }
            const it = items.find((i) => i.id === r.item_id), vbucks = Number(offer.price_vbucks), cost = (vbucks / 100) * PEN_PER_100;
            if (!r.info?.force && !paidEnough({ price: it.price, currency: o.currency, total: o.total, sum, method: o.payment_method, rate }, vbucks)) {
                say(`${Number(it.price) + 0.02 < cost ? `Cuesta ${vbucks} pavos (S/ ${cost.toFixed(2)}) y el pedido lleva S/ ${Number(it.price).toFixed(2)}.` : `El total del pedido no cubre este regalo (${vbucks} pavos).`} Revisa el pago: si está bien, pulsa «Enviar igual».`, { low: true });
                continue;
            }
            go.length < MAX_ITEMS ? go.push({ r, vbucks, cents: Math.round(Number(it.price) * 100) }) : say('Son muchos regalos: van en otro pedido.', { wait: 5 });
        }
        if (!go.length) return { no, sent: [] };
        const first = go[0].r, ref = go.map((g) => g.r.info?.keep).find(Boolean) ?? first.reference;
        const request = {
            external_id: ref, ...(isPlayerId(first.user_id) ? { player_id: first.user_id.toLowerCase() } : { player_name: first.user_id, platform: first.server || 'epic' }),
            items: go.map((g) => ({ offer_id: g.r.product_id, expected_price_vbucks: g.vbucks, paid_cents: g.cents })),
            message: o.lang === 'EN' ? 'Thanks for shopping at KidStore Peru! Enjoy it.' : '¡Gracias por tu compra en KidStore Perú! Disfrútalo.',
        };
        const sent = [];
        for (const g of go) {
            sent.push(await save(g.r, { status: 'sending', request, reason: null, sent_at: new Date(), alerted_at: null, wake_at: inSeconds(LEASE_S) },
                { ref: go.length > 1 || ref !== g.r.reference ? ref : null, key: keyMark(), posted: new Date().toISOString(), unsure: null, lostAt: null, misses: 0 }, c));
        }
        return { no, sent };
    });
    if (!out) return;
    await Promise.all(out.no.map((n) => (n.down ? waitPanel(n.r, n.why) : n.wait ? later(n.r, n.why, n.wait) : close(n.r, n.status ?? 'held', n.why, n.low ? { low: true } : n.gone ? { late: true } : {}, { quiet: n.why === STOPPED }))));
    if (!out.sent.length) return;
    notifyOrder(row.order_id);
    await post(out.sent, true);
}

/** Manda el pedido, con todos los regalos que van juntos. `first`: seguro que aún no hay nada con ese número, así que un
 *  «no» prueba que no se creó. Devuelve cómo quedó cada uno, en el mismo orden. */
async function post(rows, first) {
    const hold = (s) => Promise.all(rows.map(async (r) => (first ? later(r, 'Muchos regalos a la vez: sale en un momento.', s) : await save(r, { wake_at: inSeconds(s) }) ?? load(r.id))));
    if (!room()) return hold(8);
    used.push({ at: Date.now() });
    const r = await call('POST', '/orders', rows[0].request, { timeoutMs: 25_000 });
    if ((r.http === 200 || r.http === 201) && r.data.id) return adoptAll(rows, r.data);
    console.error('❌ Regalos: el panel no aceptó el pedido:', JSON.stringify({ http: r.http, code: r.code, message: r.message, why: r.why, external_id: refOf(rows[0]) }));
    if (unsure(r) || r.http < 400) {
        return Promise.all(rows.map(async (row) => {
            const slow = sentAge(row) > SLOW_MS && (!row.alerted_at || Date.now() - new Date(row.alerted_at).getTime() > SLOW_AGAIN_MS);
            const n = Number(row.info?.misses) || 0;
            const saved = await save(row, { reason: 'Tu panel de regalos no respondió: se repite con el mismo número, así no sale dos veces.', wake_at: inSeconds(Math.min(300, 8 * 2 ** Math.min(5, n))), ...(slow ? { alerted_at: new Date() } : {}) }, { unsure: true, misses: n + 1, lostAt: row.info?.lostAt ?? new Date().toISOString() });
            if (saved && slow) await alertGift(saved, 'slow', `Tu panel de regalos lleva más de 10 minutos sin responder. No lo envíes a mano todavía: podría llegar dos veces. Pedido ${refOf(row)}.`);
            if (saved && delayed(saved)) await tellSlow(saved);
            return saved ?? load(row.id);
        }));
    }
    if (busy(r)) return hold(r.retryAfter || 60);
    if (!first || r.code === 'external_id_conflict') {
        // Un intento anterior pudo crearlo aunque no contestara: se busca antes de creer que no.
        const s = await seek(rows[0]);
        if (s.order) return adoptAll(rows, s.order);
        if (s.unknown) return Promise.all(rows.map((row) => lost(row, s.r)));
    }
    return refuse(rows, r, first);
}

/** Para el dueño: ya son amigos, pero ninguno de sus bots tiene un envío libre a tiempo. */
const lateSlots = (readyAt, leaves) => `Sus bots no ${readyAt ? `pueden enviarlo hasta ${limaWhen(readyAt)} y sale de la tienda ${leaves ? limaWhen(leaves) : 'antes'}` : `tendrán un envío libre antes de que salga de la tienda${leaves ? ` (${limaWhen(leaves)})` : ''}`}: envíalo desde otra cuenta amiga, ofrécele otro o devuélvele su dinero.`;
const NAMED = (row) => `«${row.user_id}»${row.server && row.server !== 'epic' ? ` en ${PLATFORMS[row.server]}` : ''}`;
/** Lo que vale para todo el pedido. Con cualquier otro «no» se culpa solo al objeto que diga el panel. */
const FOR_ALL = ['external_id_conflict', 'price_changed', 'player_not_found', 'player_ambiguous', 'no_accounts', 'shop_limit', 'test_limit'];
/** El panel dijo que no. Con varios objetos rechaza el pedido entero: el que tiene el problema se queda y los demás se
 *  piden ya, sin él. Si antes hubo un intento sin respuesta (`first` = false), se piden con el mismo número (`keep`): si
 *  aquel llegara tarde, el panel lo diría en vez de enviar dos veces. */
async function refuse(rows, r, first) {
    const said = r.message ? ` Tu panel dijo: «${clip(r.message, 120).replace(/[.\s]+$/, '')}».` : '', [row] = rows;
    const ids = [r.details?.offer_id, ...(Array.isArray(r.details?.offer_ids) ? r.details.offer_ids : [])], named = rows.filter((x) => ids.includes(x.product_id));
    const bad = named.length ? named : rows, rest = rows.filter((x) => !bad.includes(x));
    const hold = (text, info) => Promise.all(bad.map((x) => close(x, 'held', text, info)));
    const same = (x) => (first ? {} : { keep: refOf(x) });
    const wait = (list, reason, s, info = {}) => Promise.all(list.map((x) => later(x, reason, s, { ...same(x), ...(typeof info === 'function' ? info(x) : info) })));
    // Estos no tienen ningún problema: su media hora de intentos empieza de nuevo.
    const now = async (list, info = {}, s = 0) => {
        await Promise.all(list.map((x) => save(x, { status: 'queued', reason: null, request: null, wake_at: inSeconds(s) }, { ref: null, ...same(x), since: new Date().toISOString(), byTeam: true, ...info })));
        if (list.length && !s) giftKick();
    };
    // No dice cuál es: de uno en uno se sabe.
    if (rows.length > 1 && !named.length && !FOR_ALL.includes(r.code) && !locked(r)) return now(rows, { apart: true });
    if (r.code === 'price_changed') {
        shop = null;
        const tries = (x) => Number(x.info?.prices) || 0;
        if (bad.every((x) => tries(x) < 2)) {
            await now(rest, {}, 3);
            return wait(bad, 'El precio cambió: se revisa otra vez.', 3, (x) => ({ prices: tries(x) + 1 }));
        }
    }
    await now(rest);
    switch (r.code) {
        case 'external_id_conflict': return Promise.all(rows.map(renumber));
        case 'price_changed': return hold(`El precio de este objeto está cambiando.${said}`);
        case 'cannot_deliver_in_time': {
            // Puede ser con lo que Fortnite dijo hace rato: antes de dar la venta por perdida se le pregunta otra vez.
            const c = bad.some((x) => !x.info?.rechecked) ? await checkGift({ player: row.user_id, platform: row.server, offers: bad.map((x) => x.product_id), refresh: true, team: true }) : {};
            // ¿Y por qué no llega? Si ya es amigo de algún bot hace 48 h, es que no tiene envíos libres hasta después.
            const del = r.details?.delivery && typeof r.details.delivery === 'object' ? friendOf(r.details.delivery) : null, cur = STATUSES.includes(c.status) && c.status !== 'unknown' ? c : { status: del?.status, readyAt: iso(del?.ready_at) };
            const full = del && cur.readyAt && already({ friend: cur.status, bots: botsOf(del).bots });
            const blind = !!c.wait || c.status === 'unavailable_api', fine = (x) => c.items?.some((i) => i.id === x.product_id && i.ok !== false);
            const lost = bad.filter((x) => x.info?.rechecked || !(blind || fine(x)));
            const out = await Promise.all(bad.map((x) => (!lost.includes(x)
                ? later(x, 'Se vuelve a comprobar la amistad con el cliente.', c.wait ? c.wait + 1 : 10, { ...same(x), rechecked: !blind, ...(rest.length ? { apart: true } : {}) })
                : close(x, 'held', full ? lateSlots(cur.readyAt) : 'Sale de la tienda antes de poder enviarlo (faltan las 48 horas de amistad): ofrécele otro objeto o devuélvele su dinero.', full ? { slotLate: true, ...botsOf(del) } : { late: true }))));
            if (full && lost.length) await tellLate(lost, botsOf(del)).catch((err) => console.error('❌ Regalos (aviso al cliente):', err.message));
            return out;
        }
        case 'item_not_in_shop': return hold('Este objeto ya no está en la tienda de Fortnite: ofrécele otro al cliente o devuélvele su dinero.', { late: true });
        case 'player_not_found': return hold(`Fortnite no encuentra a ${NAMED(row)}: pídele su usuario exacto por el chat y corrígelo.`, { who: true });
        case 'player_ambiguous': return hold(`Hay varios jugadores llamados ${NAMED(row)}: pregúntale si es de Epic, PlayStation o Xbox y corrígelo.`, { who: true });
        case 'no_accounts': return hold('Tu panel de regalos no tiene cuentas conectadas.');
        case 'shop_limit': return wait(rows, `Tu panel tiene demasiados regalos en cola.${said}`, 300);
        case 'test_limit': return hold('Se llegó al tope de pedidos de prueba de hoy.');
        default: return hold(locked(r) ? `Tu panel de regalos no acepta la clave de la web.${said}` : `Tu panel no aceptó el regalo.${said || ` (error ${r.http})`}`);
    }
}

/** Se pidió y no se sabe si entró: primero se busca; si no está, se repite igual, con los mismos regalos. Si alguno ya no
 *  hace falta, no se repite: ese se cierra y los demás se piden sin él. */
async function stepSending(row, opts = {}) {
    const s = await seek(row, opts.got);
    if (s.order) return (await adoptAll([row], s.order, opts))[0];
    if (s.unknown) return lost(row, s.r);
    const mine = (list) => list.find((r) => r?.id === row.id);
    const out = await tx(async (c) => {
        await c.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [row.order_id]);
        const rows = (await c.query(`SELECT * FROM supplier_orders WHERE order_id = $1 AND supplier = 'gift' AND status = 'sending' AND supplier_order_id IS NULL AND ${REF} = $2 ORDER BY item_id FOR UPDATE`, [row.order_id, refOf(row)])).rows;
        if (mine(rows)?.attempts !== row.attempts) return {};
        const drop = [];
        for (const r of rows) if ((opts.stop && (opts.all || r.id === row.id)) || !(await wanted(r, c))) drop.push(r.id);
        // Si alguno de los que se pidieron ya salió del grupo (se rechazó, o se está pidiendo aparte), repetirla lo pediría dos veces.
        const whole = (row.request?.items ?? []).every((i) => rows.some((r) => r.product_id === i.offer_id));
        if (drop.length || !whole) {
            // La última petición aún podría estar llegando: se vuelve a mirar antes de darlo por no pedido.
            if (Date.now() - Math.max(...rows.map((r) => Date.parse(r.info?.posted ?? 0) || 0)) < 90_000) return { wait: true };
            return { split: await takeAll(c, rows), drop };
        }
        if (row.info?.key && row.info.key !== keyMark()) return { lost: true };
        return { again: await takeAll(c, rows, { posted: new Date().toISOString() }) };
    });
    if (out.wait) return { ...(await save(row, { wake_at: inSeconds(20) }) ?? row), unknown: true };
    if (out.lost) return lost(row, { http: 404 });
    if (out.again) { const r = mine(await post(out.again, false) ?? []); return r && { ...r, posted: true, unknown: r.status === 'sending' && !r.supplier_order_id }; } // unknown: sigue sin contestar
    if (!out.split) return load(row.id); // otra vuelta los tomó
    const done = await Promise.all(out.split.map((r) => (out.drop.includes(r.id)
        ? close(r, r.info?.stop ? 'held' : 'cancelled', r.info?.stop ? STOPPED : 'Se cambió el pedido a mano antes de enviarlo.', {}, { quiet: true })
        // Con el mismo número: si aquella petición llegara tarde, el panel lo diría en vez de enviarlo dos veces.
        : save(r, { status: 'queued', reason: null, request: null, wake_at: new Date() }, { ref: null, keep: refOf(r), since: new Date().toISOString(), byTeam: true }))));
    if (out.split.length > out.drop.length) giftKick();
    return mine(done);
}

const STOPPED = 'Lo detuviste: ya no saldrá solo.';
const NOT_THERE = 'No le llegó: tu panel lo comprobó en el historial de Fortnite.';
const CHECK = 'Puede que SÍ haya llegado: Fortnite no contestó claro. Confírmalo con el cliente o en el historial de tu panel antes de reenviarlo o devolver el dinero.';
/** Otros objetos de ese pedido del panel que también fallaron (`info.mates`; también vale si este se canceló allá): el que se
 *  reintenta se pide aparte, con otro número, y así nunca se vuelve a enviar uno que nadie pidió reintentar. */
const matesFailed = (data, row) => (Array.isArray(data?.items) ? data.items : []).some((i) => i?.offer_id !== row.product_id && i?.status === 'failed');

async function look(row, opts = {}) {
    const path = `/orders/${encodeURIComponent(row.supplier_order_id)}`;
    const r = await once(opts.got, path, () => call('GET', path, null, { timeoutMs: opts.timeoutMs ?? 15_000 }));
    const item = r.http === 200 && itemOf(r.data, row);
    if (!item) return lost(row, r.http === 200 ? { http: 404 } : r);
    if (row.info?.again && LIVE.includes(row.status) && item.status === 'failed' && !item.needs_check && !opts.stop && await wanted(row)) {
        if (matesFailed(r.data, row)) return requeue(row);
        const again = await call('POST', `${path}/retry`, { offer_ids: [row.product_id] }, { timeoutMs: 15_000 });
        if (unsure(again)) return lost(row, again);
        if (busy(again)) return await save(row, { wake_at: inSeconds(again.retryAfter || 20) }) ?? load(row.id);
        const now = await call('GET', path);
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
 *  cambiar, y si no, lo tomaría por algo cancelado allá («Regalo por revisar»).
 *  A los demás regalos que van en ese pedido se les anota que no fue por ellos: si el panel los cancelara también, se vuelven a
 *  pedir (ver settle). Con `opts.all` se paran todos. */
async function cancelThere(stale, opts) {
    const now = new Date().toISOString(), row = await save(stale, {}, { ours: now, regroup: null });
    if (!row) return load(stale.id);
    const others = (set, safe = []) => pool.query(`UPDATE supplier_orders SET ${set}info = CASE WHEN product_id = ANY($5) THEN info - 'regroup' ELSE COALESCE(info, '{}'::jsonb) || $3::jsonb END
        WHERE supplier = 'gift' AND supplier_order_id = $1 AND id <> $2 AND status = ANY($4) AND COALESCE(info->>'stop', '') <> 'true'`,
        [row.supplier_order_id, row.id, JSON.stringify(opts.all ? { ours: now, regroup: null } : { regroup: now }), LIVE, safe]);
    // Sube `attempts`: una lectura de los demás que venga en camino no sabe todavía que el pedido se está cancelando.
    await others(opts.all ? '' : 'attempts = attempts + 1, ');
    const path = `/orders/${encodeURIComponent(row.supplier_order_id)}`;
    const c = await call('POST', `${path}/cancel`, opts.all ? {} : { offer_ids: [row.product_id] }, { timeoutMs: opts.timeoutMs ?? 12_000 });
    // Contestó que a esos no los tocó: si más tarde alguien los cancela allá, ya es cosa suya.
    const safe = (c.http === 200 && Array.isArray(c.data.items) ? c.data.items : []).filter((i) => i && !['cancelled', 'failed'].includes(i.status) && !i.cancel_requested).map((i) => String(i.offer_id));
    // Lo que se hubiera leído de los demás antes de cancelar ya no vale: se miran de nuevo.
    if (!opts.all && (await others('attempts = attempts + 1, wake_at = NOW(), ', safe)).rowCount) giftKick();
    const g = await call('GET', path, null, { timeoutMs: opts.timeoutMs ?? 12_000 });
    if (g.http === 200 && itemOf(g.data, row)) return settle(row, g.data, { ...opts, tried: true });
    if (c.http === 200 && itemOf(c.data, row)) return settle(row, c.data, { ...opts, tried: true });
    return lost(row, g.http === 200 ? c : g);
}

const DO = { vbucks: (n, a) => `recargar ${a.missing_vbucks > 0 ? `${Number(a.missing_vbucks).toLocaleString('en-US')} ` : ''}pavos en ${n}`, disconnected: (n) => `volver a vincular ${n}`, paused: (n) => `quitarle el descanso a ${n}` };
/** Lo que tiene que hacer el dueño para que ese regalo salga, según las cuentas que el cliente ya agregó (con arreglar una
 *  basta). `code`: qué espera el regalo. Saldrá solo, pero tarde, y otra cuenta llegaría a tiempo con más pavos: entonces el
 *  panel no dice a cuál le faltan. */
function ownerMust(d, code) {
    const all = friendsOf(d).filter((a) => Object.hasOwn(DO, a.problem) && (d.needs_owner === true || code !== 'no_vbucks')), old = all.filter((a) => a.friendship === 'complete');
    // Arreglar una que ya cumplió las 48 h lo envía enseguida: solo se le nombran esas.
    const list = (old.length ? old : all).slice(0, 2).map((a) => DO[a.problem](clip(a.name, 40), a));
    return list.join(' o ') || (code === 'no_vbucks' ? 'recargar pavos en uno de los bots que agregó' : 'revisar tus cuentas');
}
/** Por qué no salió, cuando el panel lo dice con un código que tiene una salida clara. Con los demás, su propio texto. */
const FAILED = {
    already_owned: 'El jugador ya tiene este objeto y Fortnite solo deja tenerlo una vez: ofrécele otro o devuélvele su dinero.',
    item_not_in_shop: 'El objeto salió de la tienda antes de poder enviarlo: ofrécele otro o devuélvele su dinero.',
    price_changed: 'El objeto cambió de precio en la tienda: pulsa Reintentar para pedirlo con el de hoy.',
};
/** Lo mismo cuando puede que sí le haya llegado: nada de devolver el dinero todavía. */
const DOUBT = { already_owned: 'Fortnite dice que el jugador ya lo tiene: lo más probable es que sí le llegó.', item_not_in_shop: 'El objeto ya salió de la tienda.', price_changed: '' };
const OWNED_BEFORE = 'Fortnite dice que el jugador ya lo tiene: seguramente le llegó con un intento anterior. Confírmalo con el cliente antes de ofrecerle otro o devolverle el dinero.';
const whyFailed = async (row, item, code) => (code === 'already_owned' && (await pool.query(`SELECT ${PAST} AS past FROM supplier_orders s WHERE s.id = $1`, [row.id])).rows[0]?.past ? OWNED_BEFORE
    : FAILED[code] ?? (dot(shortReason(item.error)) || 'Fortnite no dejó enviarlo.'));

/** La hora de un regalo que espera se cuenta desde ahora y se mueve unos segundos en cada lectura: eso no es un cambio. */
const sameHour = (a, b) => (a && b ? Math.abs(Date.parse(a) - Date.parse(b)) < 60_000 : !a === !b);
/** Cuándo mirar otra vez. Con los avisos funcionando es solo por si uno se pierde. */
function nextLook(row, item) {
    if (item.status === 'sending' || item.cancel_requested) return inSeconds(8);
    const age = sentAge(row), s = age < 3 * 60_000 ? 10 : age < 20 * 60_000 ? 45 : 600;
    const due = [item.ready_at, item.next_attempt_at].map((t) => (Date.parse(t ?? '') - Date.now()) / 1000 + 20).filter((x) => x > 20);
    // Lo está intentando justo ahora (mira su cola cada 30 s): enseguida dirá otra cosa.
    if (Math.abs(Date.parse(item.next_attempt_at ?? '') - Date.now() + 60_000) < 60_000) due.push(20);
    return inSeconds(Math.max(8, Math.min(s, ...due)));
}

/** Su mensaje, para enseñarlo más tarde: «en 5 h» ya no sería cierto (se muestra la hora, `readyAt`). */
const savedText = (d) => (inPart(d) ? clip(d.message, 400).replace(/ y el resto en \d[^,.]*/i, ' y el resto después') : ['waiting_friendship', 'unavailable'].includes(d.status) ? '' : clip(d.message, 400));
/** A qué hora le toca de verdad. El panel le guarda su turno a cada regalo del pedido, también al que para entonces ya habrá
 *  salido de la tienda: ese turno será del siguiente. */
function turnOf(queue, item) {
    const list = queue.map((i) => ({ i, t: Date.parse(i.ready_at ?? ''), leaves: Date.parse(i.leaves_at ?? '') })).filter((x) => Number.isFinite(x.t)).sort((a, b) => a.t - b.t), wait = [...list];
    for (const { t } of list) {
        const n = wait.findIndex((x) => !(x.leaves <= t));
        if (n >= 0 && wait.splice(n, 1)[0].i === item) return new Date(t).toISOString();
    }
    return null;
}
/** Lo que dice el panel de ese regalo, como se guarda en `info`: por qué espera (`code`) y a qué hora sale (`readyAt`). */
function readRow(data, row) {
    const item = itemOf(data, row), d = data.delivery && typeof data.delivery === 'object' ? data.delivery : null, code = item.waiting_code ?? '?';
    const queue = data.items.filter((i) => i?.status === 'queued'), waits = item.status === 'queued' && d, now = Date.now(), leaves = Date.parse(item.leaves_at ?? ''), next = Date.parse(item.next_attempt_at ?? '');
    const info = {
        check: item.needs_check === true, cancelling: item.cancel_requested === true, mates: item.status === 'cancelled' || matesFailed(data, row), wait: shortReason(item.waiting_reason, 290) || null, next: iso(item.next_attempt_at), leaves: iso(item.leaves_at),
        from: clip(item.sent_from, 60) || null, sentAt: iso(item.sent_at), seen: new Date().toISOString(), lostAt: null, misses: 0,
        code: clip(item.status === 'failed' ? item.error_code : item.waiting_code, 40) || null, byHand: item.sent_by_hand === true,
        ...(row.info?.again && item.status !== 'failed' ? { again: null } : {}), // el reintento ya entró
    };
    if (!waits || !STATUSES.includes(d.status)) return { item, info };
    const s = stateOf(d, item), slots = already({ friend: s.friend, ...botsOf(d) }) || youngOf(d, true).some((y) => y < leaves);
    if (Date.parse(s.readyAt ?? '') >= leaves) s.readyAt = turnOf(queue, item) ?? s.readyAt;
    // Tarde: a esa hora ya no estará en la tienda. O sin hora y sin un envío libre antes (el panel deja su último intento para minutos
    // antes de que salga).
    const late = Date.parse(s.readyAt ?? '') >= leaves, never = !s.readyAt && !s.goes && code === 'no_slots' && next > leaves - 4 * 60_000;
    // …o esperar las 48 h con la cuenta que falta ya no da tiempo.
    const far = late || tooLate({ ...s, leaves: item.leaves_at });
    // Una cuenta desconectada o en descanso que sí llegaría a tiempo.
    const off = (far || never) && friendsOf(d).find((a) => ['disconnected', 'paused'].includes(a.problem) && (a.friendship === 'complete' || Date.parse(a.ready_at ?? '') < leaves));
    // Solo sale (o solo sale a tiempo) si el dueño hace algo, aunque `needs_owner` diga que no: el panel también cuenta con una cuenta
    // que está llena, o con un envío que llega tarde.
    const stuck = !s.goes && s.friend !== 'unknown' && (late || never ? slots && (FIX.includes(code) || (!!off && !info.check)) : !s.readyAt && FIX.includes(code) && botsOf(d).bots > 0);
    // Otro regalo del pedido es el que no sale sin el dueño: este sí tiene su hora.
    const other = !!item.ready_at && queue.some((i) => i !== item && !i.ready_at && !stateOf(d, i).goes);
    // Un envío del pedido quedó en duda y el panel está leyendo el historial: si llegó, los pavos ya se gastaron. No «faltan».
    const looking = queue.some((i) => i.needs_check === true && i.waiting_code === 'epic_unavailable');
    // (Al que sale ya, o al que está en duda porque ya se intentó enviar, no le falta nada.)
    if (s.goes || (looking && item.needs_check === true)) info.owner = null;
    else if (!looking && typeof d.needs_owner === 'boolean' && (d.needs_owner || s.friend !== 'unknown')) info.owner = (d.needs_owner && !other) || stuck ? ownerMust(d, code) : null;
    // «unknown» = Fortnite no contestó esta vez: no borra lo que ya se sabía (a qué cuentas agregar, cuándo sale).
    // (Ya salió de la tienda: queda lo último que se supo. El panel lo cierra en segundos.)
    if ((s.friend === 'unknown' || leaves <= now) && row.info?.friend) return { item, info };
    Object.assign(info, { friend: s.friend, readyAt: s.readyAt, goes: !!s.goes, behind: !!s.behind, soon: !!s.goes && next < now + 90_000, slotLate: null, rescue: null, ...botsOf(d),
        message: inPart(d) || d.status === s.friend ? savedText(d) : '', accounts: (Array.isArray(d.add_accounts) ? d.add_accounts : []).map((a) => clip(a?.name ?? a, 40)).filter(Boolean).slice(0, 6) });
    if (leaves <= now) return { item, info };
    // Llega a tiempo si el dueño hace algo: esa hora (o volver a esperar las 48 h con otra cuenta) no le sirve.
    if (stuck && (far || never)) Object.assign(info, { friend: 'unavailable', readyAt: null, message: '' });
    // Con la amistad que corre ya no llega, pero esa otra cuenta que también agregó sí llegaría.
    else if (far && !(slots && (late || never))) {
        if (off) info.rescue = DO[off.problem](clip(off.name, 40));
        else if (code === 'no_vbucks' && youngOf(d, true).some((y) => y < leaves)) info.rescue = 'recargar pavos en uno de los bots que agregó';
    }
    // Ya son amigos (o lo serán a tiempo) y ninguno de sus bots tiene un envío libre antes de que el objeto salga de la tienda. Poner
    // pavos tampoco lo salvaría. (Si quizá ya le llegó, no se dice nada: primero hay que saberlo.)
    else if (slots && !info.check && (late || never)) Object.assign(info, { friend: 'unavailable', slotLate: true, owner: null });
    return { item, info };
}

/** Aplica lo que dice el panel. @param {{ stop?: boolean, tried?: boolean }} opts stop: el equipo lo quiere parar · tried: ya
 *  se intentó cancelar */
async function settle(row, data, opts = {}) {
    const { item, info } = readRow(data, row);
    const live = LIVE.includes(row.status), last = live || await isLast(row), mine = live || (last && row.status !== 'manual');
    const again = async (saved) => saved ?? load(row.id);
    if (row.status === 'completed') return again(await save(row, { wake_at: null }));

    switch (item.status) {
        case 'queued': case 'sending': {
            const want = mine && !opts.stop && await wanted(row);
            if (!want && !opts.tried && !item.cancel_requested) return cancelThere(row, opts);
            if (!mine) {
                // Otro intento lo reemplazó (o se hizo a mano) y alguien lo volvió a poner en cola en el otro panel.
                const saved = await save(row, { wake_at: inSeconds(60) }, { ...info, ...(row.info?.lateTold ? {} : { lateTold: true }) });
                if (saved && !row.info?.lateTold) await alertGift(saved, 'late', `Este regalo volvió a la cola de tu panel (pedido ${refOf(row)}) y aquí ya se había resuelto: cancélalo allá para que no llegue dos veces.`);
                return again(saved);
            }
            const status = item.status === 'sending' ? 'sending' : 'processing';
            // Se pidió cancelarlo y sigue en la cola como si nada: se insiste enseguida, y nadie lo da por detenido.
            const stuck = opts.tried && status === 'processing' && !item.cancel_requested;
            // Se canceló otro regalo de este pedido y este sigue en la cola: pasado un minuto, cancelarlo allá ya es cosa del equipo.
            const kept = row.info?.regroup && status === 'processing' && !item.cancel_requested, past = kept && Date.now() - Date.parse(row.info.regroup) > 60_000;
            if (info.owner === null && row.info?.ownerTold) info.ownerOk = true; // se arregló: si vuelve a pasar, se avisa otra vez
            // El panel contesta, pero tiene detenidos los envíos (`slowAt`): el pedido se ve atrasado, no como si estuviera saliendo.
            const slowAt = want && delayed({ ...row, status, info: { ...row.info, ...info } }) ? row.info?.slowAt ?? new Date().toISOString() : null;
            const saved = await save(row, { status, reason: info.wait, finished_at: null, wake_at: stuck ? inSeconds(20) : kept && !past ? inSeconds(65) : nextLook(row, item) }, { ...info, slowAt, ...(past ? { regroup: null } : {}) });
            if (!saved) return load(row.id);
            const was = row.info ?? {}, now = saved.info ?? {};
            if (status !== row.status || ['friend', 'goes', 'slotLate', 'owner', 'code', 'wait', 'slowAt'].some((k) => (now[k] || null) !== (was[k] || null)) || !sameHour(now.readyAt, was.readyAt)) notifyOrder(row.order_id);
            if (want && status === 'processing') await tell(saved, data).catch((err) => console.error('❌ Regalos (aviso al cliente):', err.message));
            if (slowAt) await tellSlow(saved);
            // Le falta algo que solo puede hacer el dueño (pavos, volver a vincular la cuenta): se avisa al saberlo, aunque
            // falten horas de amistad, y otra vez cuando ya tendría que salir. Sin motivo de espera, el panel está por enviarlo.
            const must = saved.info?.owner, fix = FIX.includes(saved.info?.code), early = ['waiting_friendship', 'pending_acceptance', 'not_added'].includes(saved.info?.friend) && !(fix && saved.info.bots > 0 && !saved.info.readyAt), stage = !must ? 0 : early ? 1 : saved.info.code ? 2 : 0;
            // (Si ya salió de la tienda, el panel lo cierra en segundos y de eso sí se avisa.)
            const left = !(Date.parse(saved.info?.leaves ?? '') <= Date.now()), back = saved.info?.ownerOk && Date.now() - Date.parse(saved.info.ownerAt) > SLOW_AGAIN_MS;
            // Hizo lo que se le pidió y ahora le falta otra cosa (volvió a vincular la cuenta y no tiene pavos: el panel dice un problema por
            // cuenta). `ownerFor`: todo lo que ya se le pidió, sin la cantidad de pavos.
            const asks = String(must ?? '').replace(/[\d,]+ (?=pavos)/g, '').split(' o '), known = saved.info?.ownerFor;
            const other = fix && !saved.info.ownerOk && !!known && !asks.some((a) => known.some((b) => a === b || (/uno de los bots/.test(a + b) && a[0] === b[0])));
            if (want && left && status === 'processing' && stage && !saved.info.slotLate && (back || other || stage > (saved.info.ownerTold ?? 0)) && !tooLate(saved.info)) {
                const told = await save(saved, {}, { ownerTold: stage, ownerAt: new Date().toISOString(), ownerOk: null, ownerFor: [...(back ? [] : known ?? []), ...asks].slice(-8) });
                if (told) await alertGift(told, 'held', early || (Date.parse(saved.info.readyAt ?? '') > Date.now() && !fix) ? `Sale solo ${saved.info.readyAt ? limaWhen(saved.info.readyAt) : 'al cumplirse las 48 horas de amistad'}, pero antes te toca ${must}.` : `Te toca ${must}. Sigue en la cola y sale solo ${saved.info.code === 'no_slots' ? 'cuando se libere un envío' : 'después de eso'}: no lo envíes a mano.`);
                return stuck ? { ...(told ?? saved), unknown: true } : told ?? load(row.id);
            }
            // No nos agregó a tiempo: el equipo se entera ahora, no cuando el objeto salga de la tienda.
            if (want && left && status === 'processing' && !saved.info?.noTime && !saved.info?.slotLate && tooLate(saved.info)) {
                const told = await save(saved, {}, { noTime: true });
                if (told) await alertGift(told, 'held', told.info.rescue ? `Te toca ${told.info.rescue} antes de que el objeto salga de la tienda (${limaWhen(told.info.leaves)}): con la otra cuenta que agregó ya no llega.`
                    : 'El objeto sale de la tienda antes de cumplir las 48 horas de amistad: ofrécele otro o devuélvele su dinero.');
            }
            if (want && left && status === 'processing' && saved.info?.slotLate && !saved.info.slotTold) {
                const told = await save(saved, {}, { slotTold: new Date().toISOString() });
                if (told) await alertGift(told, 'held', lateSlots(saved.info.readyAt, saved.info.leaves));
            }
            return stuck ? { ...saved, unknown: true } : saved;
        }
        case 'sent': {
            if (mine) {
                const saved = await save(row, { status: 'completed', reason: null, finished_at: NOW, wake_at: null, player_name: clip(data.player?.name, 80) || row.player_name }, { ...info, check: false, cancelling: false });
                if (saved) await finishOrder(row.order_id, (o, missing) => whatIsLeft(o, missing, data));
                return again(saved);
            }
            const saved = await save(row, { wake_at: null }, { ...info, lateTold: true });
            // «Ya lo envié a mano» aquí, y se envió desde el otro panel: es ese mismo envío, no hay nada que avisar.
            if (saved && !row.info?.lateSent && !(info.byHand && row.status === 'manual')) {
                await save(saved, {}, { lateSent: true });
                await alertGift(saved, 'late', info.byHand ? `Lo enviaste a mano desde tu panel (pedido ${refOf(row)}). Si aquí todavía figura pendiente, márcalo como enviado.` : `Un intento anterior de este regalo (pedido ${refOf(row)}) salió igual. Si también se envió otra vez o a mano, avísale al cliente.`);
            }
            return again(saved);
        }
        case 'failed': case 'cancelled': {
            if (!live) {
                // Se cerró con la duda y el panel ya la aclaró: no llegó. El equipo se entera, que lo tenía en pausa.
                const cleared = !info.check && row.info?.check && row.status === 'held' && row.reason?.startsWith(CHECK);
                const why = !cleared ? '' : info.code === 'already_owned' ? await whyFailed(row, item, info.code)
                    : FAILED[info.code] ?? (Date.parse(info.leaves ?? '') <= Date.now() ? FAILED.item_not_in_shop : 'Puedes enviarlo otra vez.');
                const now = why === OWNED_BEFORE ? why : `${NOT_THERE} ${why}`;
                const saved = await save(row, { wake_at: doubtAt(row, info.check), ...(cleared ? { reason: now } : {}) }, info);
                if (saved && cleared) {
                    notifyOrder(row.order_id);
                    const state = last && (await pool.query('SELECT status FROM orders WHERE id = $1', [row.order_id])).rows[0]?.status;
                    if (state === 'processing') await alertGift(saved, 'held', now);
                    else if (state === 'delivered' && why !== OWNED_BEFORE) await alertGift(saved, 'failed', 'Ya lo marcaste Entregado, pero tu panel comprobó que este regalo no le llegó: si no lo enviaste a mano, el cliente no lo tiene.');
                }
                return again(saved);
            }
            const why = item.status !== 'failed' ? '' : info.check && Object.hasOwn(DOUBT, info.code ?? '') ? DOUBT[info.code] : await whyFailed(row, item, info.code);
            const stopped = opts.stop || Date.now() - Date.parse(row.info?.ours ?? 0) < 60_000 || !(await wanted(row));
            if (info.check) return close(row, 'held', `${CHECK} ${why}`.trim(), info, { quiet: opts.stop });
            if (item.status === 'cancelled') {
                if (row.info?.stop) return close(row, 'held', STOPPED, info, { quiet: true });
                if (!opts.stop && Date.now() - Date.parse(row.info?.regroup ?? 0) < REGROUP_MS && await wanted(row)) return requeue(row, info);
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
const RANK = { not_added: 1, pending_acceptance: 2, full: 2.5, waiting_friendship: 3, unavailable: 4 };
/** Ya es amigo de alguno hace 48 h: si no sale, no es por falta de amistad. */
const already = (i) => i?.friend === 'unavailable' || (i?.friend === 'waiting_friendship' && i.bots > 0);
/** Por qué no sale (ver waitText en giftTexts.js). */
const waitWhy = (i) => (i.slotLate ? 'late' : Date.parse(i.readyAt ?? '') > Date.now() && !(Date.parse(i.leaves ?? '') <= Date.parse(i.readyAt)) ? (i.friend === 'waiting_friendship' ? 'young' : 'slots') : i.owner ? 'owner' : 'other');
const TIMED = ['slots', 'young'];
/** Lo mismo de varios a la vez: se le da un solo motivo, y la primera hora. */
function whyAll(list) {
    const all = list.map((i) => ({ why: waitWhy(i), readyAt: i.readyAt })), timed = all.filter((x) => TIMED.includes(x.why)).sort((a, b) => Date.parse(a.readyAt) - Date.parse(b.readyAt));
    const why = ['late', timed[0]?.why, 'owner', 'other'].find((w) => all.some((x) => x.why === w));
    return { why, readyAt: TIMED.includes(why) ? timed[0].readyAt : null };
}
/** La hora que se le dio ya pasó (con un margen: el panel intenta enviarlo justo entonces). */
const hourGone = (i) => !(Date.parse(i.toldAt ?? '') + 5 * 60_000 > Date.now());
/** ¿Vale la pena explicárselo otra vez? Solo si lo que se le dijo ya no es cierto, y cuatro veces como mucho. */
function retell(i, why) {
    if (why === 'other' || (i.toldN ?? 1) >= 4) return false;
    return TIMED.includes(i.toldWhy) ? why === 'late' || hourGone(i) : why !== i.toldWhy;
}
/** moved: acaba de recibir otro de sus regalos: la cuenta de explicaciones empieza de nuevo. */
async function markTold(rows, rank, why, readyAt, c, moved = false) {
    const n = moved ? 1 : 1 + Math.max(0, ...rows.filter((r) => r.info?.told === rank).map((r) => r.info.toldN ?? 1));
    await c.query("UPDATE supplier_orders SET info = COALESCE(info, '{}'::jsonb) || $2::jsonb WHERE id = ANY($1)", [rows.map((r) => r.id),
        JSON.stringify({ told: rank, toldOn: new Date().toISOString(), toldAt: rank >= RANK.waiting_friendship ? readyAt ?? null : null, ...(why ? { toldWhy: why, toldN: n } : {}) })]);
}
/** A esa hora ya no estará en la tienda: no se le nombra al darla. */
const goneBy = (i, why, readyAt) => TIMED.includes(why) && Date.parse(i?.leaves ?? '') <= Date.parse(readyAt);
const titles = (rows, o) => rows.map((r) => publicName({ id: r.product_id, name: r.name }, o.lang));
/** Se envió una parte: por qué no salió lo que falta, para decirlo en ese mismo aviso (autoDelivery.js → finishNow).
 *  null = no se sabe, o está por salir: ese aviso no lo explica. `data`: lo que acaba de contestar el panel; lo guardado de los
 *  demás puede ser de antes de este envío. */
export async function whatIsLeft(o, missing, data) {
    const rows = (await lastRows(o.id)).filter((r) => missing.includes(r.item_id));
    if (rows.length !== missing.length || new Set(rows.map((r) => `${r.server}|${r.user_id?.toLowerCase()}`)).size !== 1) return null;
    const now = rows.map((r) => (data?.id && r.supplier_order_id === clip(data.id, 80) && itemOf(data, r) ? readRow(data, r) : { item: {}, info: r.info ?? {}, old: true }));
    if (rows.some((r, n) => r.status !== 'processing' || (now[n].item.status ?? 'queued') !== 'queued' || now[n].info.goes || now[n].info.check || now[n].info.cancelling)) return null;
    const list = now.map((x) => x.info), [i] = list, stuck = list.every(already);
    if (stuck ? now.some((x) => x.old) : list.some((x) => x.friend !== 'waiting_friendship' || already(x) || !sameHour(x.readyAt, i.readyAt) || !(Date.parse(x.readyAt ?? '') > Date.now()) || tooLate(x))) return null;
    const step = stuck ? 'unavailable' : 'waiting_friendship', { why, readyAt } = stuck ? whyAll(list) : { why: null, readyAt: i.readyAt };
    if (list.some((x) => goneBy(x, why, readyAt))) return null;
    return { text: giftLeftText(step, { lang: o.lang, items: titles(rows, o), readyAt, why, bots: i.bots, added: i.added, behind: list.some((x) => x.behind) }),
        // Si tell() se lo acaba de explicar en otro mensaje, aquí no se repite (y al revés: después de esto, tell() ya no lo dice).
        claim: () => tx(async (c) => {
            await c.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [o.id]);
            const last = (await c.query('SELECT id, info FROM supplier_orders WHERE id = ANY($1)', [rows.map((r) => r.id)])).rows;
            if (last.some((r) => Date.now() - Date.parse(r.info?.toldOn ?? '') < 2 * 60_000)) return false;
            await markTold(last, RANK[step], why, readyAt, c, true);
            return true;
        }) };
}
/** Escribe en el chat de ese jugador. `make` decide qué, con el pedido bloqueado: { text, auto } o null.
 *  rows: todos los intentos de sus regalos en este pedido. */
async function write(row, make) {
    const out = await tx(async (c) => {
        const o = (await c.query('SELECT id, order_id, status, lang, access_token, proof_key, customer_seen_at FROM orders WHERE id = $1 FOR UPDATE', [row.order_id])).rows[0];
        if (o?.status !== 'processing') return null;
        const rows = (await c.query(
            `SELECT s.id, s.item_id, s.status, s.supplier_order_id, s.sent_at, s.created_at, s.info, i.name, i.product_id, ${IS_LAST} AS last FROM supplier_orders s JOIN order_items i ON i.id = s.item_id
              WHERE s.order_id = $1 AND s.supplier = 'gift' AND lower(s.user_id) = lower($2) AND s.server = $3 ORDER BY s.item_id`, [row.order_id, row.user_id, row.server])).rows;
        const said = await make(rows, o, c);
        if (!said || !o.proof_key) return null; // sin chat
        await addMessage(o.id, { sender: 'admin', kind: 'text', body: said.text, meta: { auto: said.auto } }, c);
        return { o, text: said.text };
    });
    if (!out) return;
    notifyOrder(row.order_id);
    notifyCustomer(out.o, { text: out.text, fmt: true, auto: true, image: false }).catch((err) => console.error('❌ Aviso de chat al cliente:', err?.message || err));
}
/** El panel no lo aceptó: no hay un envío libre antes de que salga de la tienda. El equipo ya lo sabe; aquí, el cliente. */
const tellLate = (lost, { bots, added }) => write(lost[0], async (rows, o, c) => {
    const mine = rows.filter((r) => lost.some((x) => x.id === r.id));
    if (!mine.length || rows.some((r) => r.info?.toldWhy === 'late' && mine.some((x) => x.item_id === r.item_id))) return null;
    await markTold(rows, RANK.unavailable, 'late', null, c);
    return { auto: 'gift_wait', text: giftStepText('unavailable', { lang: o.lang, items: titles(mine, o), why: 'late', bots, added }) };
});
/** Ya tendría que haber salido y lleva más de diez minutos sin poder pedirse, o sin que el panel conteste o envíe. Lo que espera
 *  por la amistad, por un envío libre o por el dueño tiene su propio aviso. */
function delayed(row) {
    const i = row.info ?? {}, hour = Date.parse(i.readyAt ?? '');
    // Lo que el equipo detuvo, lo que quizá ya le llegó y lo que ya no está (o no estará) en la tienda no se le promete.
    if (i.stop || i.cancelling || i.check || i.slotLate || Date.parse(i.leaves ?? '') <= Date.now() || tooLate(i)) return false;
    if (!LIVE.includes(row.status) || !(['queued', 'sending'].includes(row.status) || !i.friend || i.goes || i.friend === 'ready' || hour <= Date.now())) return false;
    return Date.now() - Date.parse(i.lostAt ?? '') > SLOW_MS || (giftsStopped() && sentAge(row) > SLOW_MS && !(hour + SLOW_MS > Date.now()));
}
/** Se le dice una sola vez por jugador y pedido, pase lo que pase después. */
const tellSlow = (row) => write(row, async (rows, o, c) => {
    const mine = rows.filter((r) => r.last && delayed(r));
    if (!mine.length || rows.some((r) => r.info?.slowTold)) return null;
    await c.query("UPDATE supplier_orders SET info = info || '{\"slowTold\": true}'::jsonb WHERE id = ANY($1)", [mine.map((r) => r.id)]);
    return { auto: 'gift_wait', text: giftSlowText({ lang: o.lang, items: titles(mine, o) }) };
}).catch((err) => console.error('❌ Regalos (aviso al cliente):', err.message));
/** Un mensaje por paso y por jugador, y nunca hacia atrás: aunque Fortnite vaya y venga, no se le escribe dos veces lo mismo.
 *  `data`: lo que acaba de contestar el panel; lo guardado de sus otros regalos puede ser de hace un rato. */
async function tell(row, data) {
    const own = row.info ?? {}, stuck = already(own), step = stuck ? 'unavailable' : own.friend === 'pending_acceptance' && mustAdd(own.friend, own.accounts) ? 'full' : own.friend, rank = RANK[step];
    // (Si le dijeron «sale a las 6:08» cuando todavía faltaban las 48 h y sigue siendo así, ya lo sabe. Un minuto más o menos es
    // normal: la hora depende de cuándo salen de verdad los que van antes.)
    const known = (i, why, at) => ((i?.told ?? 0) >= rank && !(stuck && i.told === rank && retell(i, why))) || (TIMED.includes(why) && i?.told === RANK.waiting_friendship && Math.abs(Date.parse(i.toldAt ?? '') - Date.parse(at)) < 15 * 60_000);
    if (!rank || known(own, stuck ? waitWhy(own) : null, own.readyAt)) return;
    await write(row, async (all, o, c) => {
        const rows = all.map((r) => (data?.id && LIVE.includes(r.status) && r.supplier_order_id === clip(data.id, 80) && itemOf(data, r) ? { ...r, info: { ...r.info, ...readRow(data, r).info } } : r));
        // El mensaje habla de esta espera. Lo que ya no le puede llegar no se le promete (de eso habla el equipo con él), el que sale
        // antes por otra cuenta tampoco va aquí, y si quizá ya le llegó, primero hay que saberlo.
        const live = rows.filter((r) => r.last && LIVE.includes(r.status) && !r.info?.goes && !(stuck && (r.info?.check || Date.parse(r.info?.leaves ?? '') <= Date.now()))
            && (!r.info?.friend || (already(r.info) === stuck && (stuck || ((r.info.told ?? 0) < rank && (r.info.friend === 'waiting_friendship') === (own.friend === 'waiting_friendship'))))) && (r.info?.slotLate || !tooLate({ ...(r.info?.friend ? r.info : own), leaves: r.info?.leaves })));
        if (!live.length || (stuck && live.some((r) => r.status === 'processing' && !r.info?.friend))) return null;
        // Lo que se anota es de esos: a los demás se les escribirá lo suyo. (Con sus intentos de antes: lo que ya se le dijo sigue dicho.)
        const about = rows.filter((r) => live.some((x) => x.item_id === r.item_id));
        // El motivo es el de todos esos, no solo el de este: si no, cada uno contaría el suyo.
        // Cada uno tiene su hora: se le da la primera.
        const hours = live.map((r) => (r.info?.friend === own.friend ? r.info : own).readyAt).filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b));
        const { why, readyAt } = stuck ? whyAll(live.map((r) => (already(r.info) ? r.info : own))) : { why: null, readyAt: hours[0] ?? null };
        const gone = new Set(rows.filter((r) => ['completed', 'manual'].includes(r.status)).map((r) => r.item_id));
        if (about.some((r) => !gone.has(r.item_id) && known(r.info, why, readyAt))) return null;
        if (stuck) {
            // Recién pedido y sin poder salir: suele resolverse en minutos. Solo se le escribe si de verdad va a esperar (o si ya se
            // sabe que faltan horas: para qué hacerlo adivinar). Y si otro está por salir, su aviso dice también por qué falta este.
            const fresh = sentAge(row) < SLOW_MS, left = TIMED.includes(why) ? Date.parse(readyAt) - Date.now() : null;
            if ((fresh && !(left > 30 * 60_000)) || rows.some((r) => r.last && LIVE.includes(r.status) && r.info?.goes && (fresh || r.info.soon)) || (left !== null && left < 5 * 60_000)) return null;
        }
        const again = TIMED.includes(why) && about.some((r) => !gone.has(r.item_id) && r.info?.told === rank && TIMED.includes(r.info.toldWhy));
        await markTold(about, rank, why, readyAt, c);
        const leaves = live.map((r) => Date.parse(r.info?.leaves ?? '')).filter(Number.isFinite);
        // El primer paso también va por correo, y el nombre lo manda el navegador: publicName no deja pasar enlaces ni textos raros.
        return { auto: ['not_added', 'full'].includes(step) ? 'gift_add' : 'gift_wait',
            text: giftStepText(step, { lang: o.lang, items: titles(live.filter((r) => !goneBy(r.info, why, readyAt)), o), accounts: own.accounts ?? [], readyAt, leavesAt: leaves.length ? Math.min(...leaves) : null, why, again, bots: own.bots, added: own.added,
                behind: live.some((r) => r.info?.behind && sameHour(r.info.readyAt, readyAt)), spread: hours.length > 1 && !sameHour(hours[0], hours.at(-1)) }) };
    });
}

/** Lo que ve el cliente en «Mi pedido»: por cada jugador, en qué va y qué le toca hacer.
 * @returns {Promise<null | { player: string, platform: string, status: string, message: string, readyAt: string|null, accounts: string[], bots?: number, added?: number, slotLate?: true, behind?: true, addBefore: string|null, wait?: number, unsure?: true, slow?: true,
 *    items: { name: string, state: 'sent'|'sending'|'waiting'|'team', late?: true, readyAt?: string }[] }[]>} null = ese pedido va a mano, como siempre ·
 *    unsure: pidió comprobar y no se pudo · slow: ya tendría que haber salido y los envíos están detenidos · behind: a `readyAt` ya habrá cumplido las 48 h, pero recién ahí hay un envío libre · late: sale de la tienda antes de poder enviárselo · readyAt: desde cuándo puede salir ese */
export async function giftForCustomer(order, { refresh = false, ip = '' } = {}) {
    if (!['payment_review', 'processing'].includes(order.status)) return null;
    const { form_data: form } = (await pool.query('SELECT form_data FROM orders WHERE id = $1', [order.id])).rows[0] ?? {};
    const items = (await pool.query('SELECT id, product_id, name, quantity, details FROM order_items WHERE order_id = $1 ORDER BY id', [order.id])).rows.filter((i) => isGift(i.product_id));
    if (!items.length) return null;
    const rows = await lastRows(order.id), paid = order.status === 'processing';
    // No hubo un envío libre a tiempo (el panel no lo aceptó, o ya salió de la tienda): el equipo lo ve con él, como dijo el chat.
    const refused = (r) => ['held', 'failed'].includes(r?.status) && r.info?.slotLate === true && !r.info.check;
    if (paid ? !rows.some((r) => [...LIVE, 'completed'].includes(r.status) || refused(r)) : !(await giftsOn())) return null;
    const groups = new Map();
    for (const it of items) {
        const t = giftTarget(it.details, form), row = rows.find((r) => r.item_id === it.id);
        if (!t.player) return null;
        const key = `${t.platform}|${t.player.toLowerCase()}`, g = groups.get(key) ?? { ...t, rows: [], items: [], offers: [] };
        const state = !paid ? 'waiting' : ['completed', 'manual'].includes(row?.status) ? 'sent' : row?.status === 'sending' && row.supplier_order_id && !delayed(row) ? 'sending' : LIVE.includes(row?.status) || refused(row) ? 'waiting' : 'team';
        g.items.push({ name: it.name, state, offer: it.product_id, leaves: LIVE.includes(row?.status) ? row.info?.leaves : null, goes: LIVE.includes(row?.status) && row.info?.goes, own: LIVE.includes(row?.status) && row.info?.friend ? row.info : null, refused: refused(row) });
        if (row) g.rows.push(row);
        if (state === 'waiting' && !refused(row)) g.offers.push(it.product_id);
        groups.set(key, g);
    }
    return (await Promise.all([...groups.values()].map(async (g) => {
        const base = { player: g.player, platform: g.platform, items: [], status: 'checking', message: '', readyAt: null, accounts: [], addBefore: null };
        const mine = g.rows.filter((r) => r.info?.friend && r.status === 'processing'), left = mine.filter((r) => !r.info.goes).sort((a, b) => !!a.info.slotLate - !!b.info.slotLate || (Date.parse(a.info.readyAt ?? '') || Infinity) - (Date.parse(b.info.readyAt ?? '') || Infinity)), live = left[0] ?? mine[0], no = !live && g.rows.find(refused);
        let out = live ? { ...base, status: live.info.friend, message: live.info.message ?? '', readyAt: live.info.readyAt ?? null, accounts: live.info.accounts ?? [], bots: live.info.bots, added: live.info.added, ...(live.info.behind ? { behind: true } : {}) }
            : no ? { ...base, status: 'unavailable', bots: no.info.bots, added: no.info.added, slotLate: true } : base;
        // Ya son amigos y no sale: el mismo motivo y la misma hora que en el chat.
        const stuck = left.length > 0 && left.every((r) => already(r.info));
        if (stuck) {
            const { why, readyAt } = whyAll(left.map((r) => r.info));
            out = { ...out, status: why === 'young' ? 'waiting_friendship' : 'unavailable', readyAt, ...(why === 'late' ? { message: '', slotLate: true } : why === 'young' && !/una parte/i.test(out.message) ? { message: '' } : {}) };
        }
        let news = false;
        if (g.offers.length && (refresh || (!paid && !live))) {
            const c = await checkGift({ player: g.player, platform: g.platform, offers: g.offers, refresh, ip, paid });
            const clear = STATUSES.includes(c.status);
            if (clear && !(live && c.status === 'unknown') && !(stuck && already({ friend: c.status, bots: c.bots }))) { news = true; out = { ...base, status: c.status, message: c.message, readyAt: c.readyAt, accounts: c.accounts, bots: c.bots, added: c.added }; }
            else if (!paid && !live) return null; // sin respuesta clara: la página se queda como siempre
            if (c.wait) out.wait = c.wait;
            else if (refresh && (!clear || c.status === 'unknown')) out.unsure = true;
            for (const i of g.items) {
                const v = c.items?.find((x) => x.id === i.offer);
                i.leaves ??= v?.leavesAt; // todavía sin pagar
                if (clear && c.status !== 'unknown' && v?.ok) i.goes = true; // le puede llegar, aunque la fecha del grupo sea la de otro
            }
            // Si de verdad se le preguntó a Fortnite, el motor mira ya mismo: el cliente no espera a la siguiente vuelta.
            if (refresh && paid && clear && !c.wait) { await pool.query("UPDATE supplier_orders SET wake_at = LEAST(wake_at, NOW()) WHERE id = ANY($1) AND status = 'processing'", [g.rows.map((r) => r.id)]); giftKick(); }
        }
        // (Si acaba de contestar, ya volvió; salvo que conteste y lo detenido sean los envíos.)
        if (paid && (!news || giftsStopped()) && g.rows.some(delayed)) out = { ...out, slow: true };
        // Cada objeto tiene su fecha: que uno ya no llegue no quita que los demás sí.
        // (Con `slotLate` en todo el grupo, el aviso de arriba ya lo cuenta; si es de uno solo, se dice en ese.)
        const late = (i) => { const own = !news && i.own; return i.state === 'waiting' && (own?.slotLate ? !out.slotLate : tooLate({ friend: own ? own.friend : out.status, readyAt: own ? own.readyAt : out.readyAt, leaves: i.leaves, goes: i.goes })); };
        // Se libera un envío cuando ya no estará en la tienda: esa hora no se le promete (el equipo ya lo sabe).
        if (!stuck && already({ friend: out.status, bots: out.bots }) && g.items.some((i) => i.state === 'waiting' && !i.goes && Date.parse(out.readyAt ?? '') >= Date.parse(i.leaves ?? ''))) out = { ...out, status: 'unavailable', message: '', readyAt: null, slotLate: true };
        const leaves = g.items.filter((i) => i.state === 'waiting' && !late(i)).map((i) => Date.parse(i.leaves ?? '')).filter(Number.isFinite);
        if (mustAdd(out.status, out.accounts) && leaves.length) out.addBefore = new Date(Math.min(...leaves) - 48 * 3600_000).toISOString();
        const hour = (i) => { const own = !news && i.state === 'waiting' && !i.goes && !late(i) && i.own; return own && !own.slotLate && Date.parse(own.readyAt ?? '') > Date.now() ? { readyAt: own.readyAt } : {}; };
        return { ...out, items: g.items.map((i) => ({ name: i.name, state: i.refused && live ? 'team' : i.state, ...(late(i) ? { late: true } : {}), ...hour(i) })) };
    }))).filter(Boolean);
}

/* ── Antes de cambiar el pedido a mano (o de devolver dinero) ──────────────── */
/** Vuelve a leer del panel cómo va cada regalo que podría moverse. `unknown`: no se pudo saber. Los que van en el mismo
 *  pedido del panel se preguntan una sola vez; al parar, después del primero, por si el panel canceló el pedido completo. */
async function refreshRows(rows, opts = {}) {
    const groups = new Map();
    for (const r of rows) { const k = r.supplier_order_id || refOf(r); groups.set(k, [...(groups.get(k) ?? []), r]); }
    const limbo = (r) => r.status === 'sending' && !r.supplier_order_id;
    await Promise.all([...groups.values()].map(async (list) => {
        // Sin respuesta del panel, cada intento repite el pedido completo: basta uno, y los demás solo se releen.
        const open = !opts.stop && list.find(limbo), first = opts.stop ? list[0] : open, got = new Map();
        if (first) await refresh(first, opts);
        await Promise.all(list.filter((r) => r !== first).map(async (r) => {
            if (open) Object.assign(r, await load(r.id));
            return open && limbo(r) ? Object.assign(r, { unknown: true }) : refresh(r, opts, got);
        }));
    }));
    return rows;
}
async function refresh(r, opts, got) {
    if (['completed', 'manual'].includes(r.status) || (!r.supplier_order_id && r.status !== 'sending')) return;
    if (!giftReady() || r.simulated !== (giftMode() === 'test')) { r.unknown = LIVE.includes(r.status); return; }
    for (let i = 0; i < 6; i++) {
        const mine = await take(r.id);
        // Se cerró, o volvió a la cola, mientras se miraba otro del mismo pedido.
        if (!mine.supplier_order_id && mine.status !== 'sending') {
            if (mine.status === 'queued' && opts.stop && LIVE.includes((await close(mine, mine.info?.stop ? 'held' : 'cancelled', mine.info?.stop ? STOPPED : 'Se cambió el pedido a mano antes de enviarlo.', {}, { quiet: true })).status)) continue; // el motor la tomó justo ahora
            Object.assign(r, await load(r.id), { unknown: false });
            break;
        }
        if (!LIVE.includes(mine.status) && i) { Object.assign(r, mine, { unknown: false }); break; }
        const out = mine.supplier_order_id ? await look(mine, { timeoutMs: 8_000, ...opts, ...(got && !i ? { got } : {}) }) : await stepSending(mine, opts);
        const now = await load(r.id);
        Object.assign(r, now, { unknown: !!out?.unknown });
        // Un aviso del panel despertó al motor justo ahora (al cancelar llega uno) y tomó la fila: lo de aquí no se guardó.
        // Se vuelve a leer, que ya se sabe cómo quedó.
        if (now.attempts === mine.attempts || out?.posted || !LIVE.includes(now.status) || out?.unknown) break;
        await new Promise((ok) => { setTimeout(ok, 200); });
    }
}

const names = (rows) => rows.map((r) => `«${r.name}»`).join(', ');
/** Los avisos que faltan aceptar para pasar el pedido a `to`. El panel los muestra tal cual y reenvía sus `ask`. */
function conflictsOf(rows, to, accept) {
    const money = ['refunded', 'cancelled', 'rejected'].includes(to);
    const live = (r) => LIVE.includes(r.status);
    // Con dinero de por medio, también el que aquí figura fallado: pudo enviarse desde el otro panel y no nos contesta.
    const closed = (r) => money && ['failed', 'held'].includes(r.status) && !r.info?.check && !r.past;
    const unknown = rows.filter((r) => r.unknown && (live(r) || closed(r))), sending = rows.filter((r) => !r.unknown && live(r) && (r.status === 'sending' || r.info?.cancelling));
    // En duda también cuenta el que sigue en la cola: el panel está mirando si aquel envío llegó.
    // Y lo que pasó con un intento anterior del mismo regalo (`past`).
    const got = (r) => r.status === 'completed' || r.past === 'sent';
    const sent = money ? rows.filter(got) : [], check = money ? rows.filter((r) => !got(r) && (r.info?.check || r.past === 'check') && !unknown.includes(r) && !['sending', 'manual'].includes(r.status)) : [];
    const waiting = to === 'delivered' ? rows.filter((r) => !r.unknown && ['queued', 'processing'].includes(r.status) && !r.info?.cancelling) : [];
    const from = sent.find((r) => r.info?.sentAt)?.info;
    return [
        sent.length && { ask: 'gift_sent', title: sent.length > 1 ? 'Esos regalos ya le llegaron' : 'Ese regalo ya le llegó', confirm: 'Seguir igual',
            error: `${names(sent)} ya se envió${from?.sentAt ? ` ${limaWhen(from.sentAt)}` : ''}${from?.from ? ` desde ${from.from}` : ''}. Si le devuelves el dinero, el cliente se queda con las dos cosas.` },
        check.length && { ask: 'gift_check', title: 'Puede que el regalo sí haya llegado', confirm: 'Ya lo comprobé',
            error: `Fortnite no contestó claro al enviar ${names(check)}. ${check.some(live) ? 'Tu panel lo está comprobando: espera un par de minutos y vuelve a mirar, o pregúntale al cliente.' : 'Pregúntale al cliente o mira el historial de tu panel de regalos antes de seguir.'}` },
        unknown.length && { ask: 'gift_unknown', title: 'No sabemos cómo va el regalo', confirm: 'Seguir igual',
            error: `Tu panel de regalos no nos confirma cómo va ${names(unknown)}. Míralo allá antes de seguir: si no se cancela, el regalo puede salir igual.` },
        sending.length && { ask: 'gift_sending', title: 'El regalo está saliendo ahora mismo', confirm: 'Seguir igual',
            error: `${names(sending)} se está enviando en este momento. Espera un minuto y vuelve a intentarlo: terminará enviado o cancelado.` },
        waiting.length && { ask: 'gift_waiting', title: 'Ese regalo todavía no sale', confirm: 'Sí, ya lo envié a mano',
            error: `${names(waiting)} ${waiting.every((r) => r.status === 'queued') ? 'todavía no se pidió a tu panel y saldrá solo. Si marcas el pedido como Entregado, ya no se pide' : 'está en la cola de tu panel y saldrá solo. Si marcas el pedido como Entregado se cancela ese envío'}: hazlo solo si ya se lo enviaste a mano.` },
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
    await refreshRows(live.filter((r) => LIVE.includes(r.status) && !r.unknown), { stop: true, all: true });
    for (const r of live) if (stoppable(r)) r.unknown = true; // el panel no aceptó cancelarlo: todavía puede salir
    if (from && await state() !== from) return { changed: true };
    // Pudo salir justo mientras se cancelaba.
    return conflictsOf(rows, to === 'delivered' ? '' : to, accept)[0] ?? { ok: true, gifts: rows.length };
}

const WAIT_TEXT = 'Ese regalo está saliendo ahora mismo: espera un minuto y mira cómo termina.';
/** El equipo los para (para enviarlos a mano, corregir el usuario o devolver el dinero). El pedido sigue en curso, y los demás
 *  regalos también. @returns {Promise<{ id: number, status: string, error?: string }[]>} status: cómo quedó cada fila
 *  ('held' = ya no saldrá solo) */
export async function stopGifts(orderId, rowIds, info = {}) {
    const rows = (await lastRows(orderId)).filter((r) => rowIds.includes(Number(r.id)) && LIVE.includes(r.status));
    // Primero se anota en todos a la vez, pase lo que pase con el motor: desde aquí ninguno se pide ni se vuelve a pedir.
    const mine = rows.length ? (await pool.query(`UPDATE supplier_orders SET attempts = attempts + 1, wake_at = NOW() + INTERVAL '30 seconds', info = COALESCE(info, '{}'::jsonb) || $3::jsonb, updated_at = NOW()
        WHERE id = ANY($1) AND status = ANY($2) RETURNING *`, [rows.map((r) => r.id), LIVE, JSON.stringify({ ...info, stop: true })])).rows : [];
    await Promise.all(mine.filter((r) => r.status === 'queued').map(async (r) => Object.assign(r, await close(r, 'held', STOPPED, {}, { quiet: true }))));
    await refreshRows(mine.filter((r) => LIVE.includes(r.status)), { stop: true });
    const out = await Promise.all(rowIds.map(async (id) => {
        if (!rows.some((r) => Number(r.id) === id)) return { id, status: 'gone', error: 'Ese regalo ya cambió: mira cómo quedó.' };
        const now = await load(id);
        if (now.status === 'completed') return { id, status: 'completed', error: 'No se pudo detener: ese regalo acaba de enviarse.' };
        if (LIVE.includes(now.status)) return { id, status: now.status, error: now.status === 'sending' ? WAIT_TEXT : 'Tu panel de regalos no respondió. Lo seguimos intentando: no lo envíes a mano hasta que aquí diga que está detenido.' };
        return { id, status: now.status, ...(now.info?.check ? { error: CHECK } : {}) };
    }));
    notifyOrder(orderId);
    return out;
}
export const stopGift = async (orderId, rowId) => (await stopGifts(orderId, [rowId]))[0];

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
/** ¿Ese otro regalo del pedido tiene el mismo usuario equivocado? Espera junto con este, o Fortnite tampoco lo encontró. */
const wrongToo = (r, row) => sameGiftTarget({ player: r.user_id, platform: r.server }, { player: row.user_id, platform: row.server })
    && (['queued', 'processing'].includes(r.status) || (r.status === 'held' && r.info?.who === true));
/**
 * Botones del panel: volver a enviar lo que no salió, o cambiarle el usuario (también si todavía espera en la cola).
 * @param {{ fix?: { uid: string, server?: string }|null, force?: boolean, accept?: string[], all?: boolean|number[] }} o
 *   force: enviarlo aunque el pago no cubra el precio · all: con `fix`, corregir también los demás regalos del pedido que
 *   tienen ese mismo usuario equivocado (así salen juntos): los que aceptó quien corrige, o todos
 *   note: los demás que no se pudieron cambiar con él
 * @returns {Promise<{ queued: number, note?: string } | { why: string, reason?: string, note?: string } | { ask: string, title: string, error: string, confirm: string }>}
 */
export async function retryGift(orderId, rowId, opts = {}) {
    const mates = [], out = await sendAgain(orderId, rowId, opts, mates);
    // Los que se iban a corregir con él y no cambiaron (estaban saliendo, o el panel no contestó): que nadie crea que sí.
    const left = mates.length ? (await lastRows(orderId)).filter((r) => mates.includes(r.id)) : [];
    if (!left.length) return out;
    const note = `No se cambió el usuario de ${names(left)}: mira cómo ${left.length > 1 ? 'quedaron y corrígelos' : 'quedó y corrígelo'} aparte.`;
    if (out.queued) for (const r of left) await alertGift(r, 'held', note);
    return { ...out, note };
}
/** @param {number[]} moving se llena con los demás regalos que se tocan */
async function sendAgain(orderId, rowId, { fix = null, force = false, accept = [], all = false }, moving) {
    if (!giftReady()) return { why: 'off', reason: badGiftKey() ? 'La clave de tu panel de regalos no es válida.' : 'El servidor no tiene la clave de tu panel de regalos.' };
    const target = fix && readTarget(fix);
    if (target && !target.player) return { why: 'fix', reason: BAD_NAME };
    const rows = await lastRows(orderId);
    let row = rows.find((r) => Number(r.id) === rowId);
    if (!row) return { why: 'row' };
    const also = target ? rows.filter((r) => r !== row && (Array.isArray(all) ? all.includes(Number(r.id)) : all && wrongToo(r, row))) : [], mates = also.filter((r) => wrongToo(r, row));
    // Cómo está AHORA en el panel: pudo salir, o volver a la cola, sin que aquí se viera todavía.
    if (row.supplier_order_id && row.status !== 'queued') [row] = await refreshRows([row]);
    if (row.unknown) return { why: 'row', reason: 'Tu panel de regalos no respondió y ese regalo podría salir. Inténtalo en un momento.' };
    if (row.info?.check && !LIVE.includes(row.status) && !accept.includes('gift_check')) return { ask: 'gift_check', title: 'Puede que ese regalo sí haya llegado', confirm: 'Ya lo comprobé: enviarlo otra vez',
        error: `Fortnite no contestó claro al enviar «${row.name}». Pregúntale al cliente si lo recibió, o mira el historial de tu panel de regalos: si lo tiene, no lo envíes otra vez.` };
    if (LIVE.includes(row.status) && (!fix || row.status === 'sending')) return { why: 'row', reason: ROW_WHY[row.status] };
    if (![...LIVE, ...OPEN].includes(row.status)) return { why: 'row', reason: ROW_WHY[row.status] };
    if (mates.length) {
        // Antes de tocar los demás: ¿este se puede pedir con ese usuario?
        const o = (await pool.query('SELECT form_data FROM orders WHERE id = $1', [orderId])).rows[0];
        const items = (await pool.query('SELECT id, product_id, quantity, details FROM order_items WHERE order_id = $1 ORDER BY id', [orderId])).rows.filter((i) => isGift(i.product_id));
        const to = { gameName: target.player, platform: PLATFORMS[target.platform] }, next = items.map((i) => (i.id === row.item_id || mates.some((m) => m.item_id === i.id) ? { ...i, details: { ...i.details, ...to } } : i));
        const problem = giftProblem(next.find((i) => i.id === row.item_id), o, next);
        if (problem) return { why: 'problem', reason: problem };
    }
    moving.push(...also.map((m) => m.id)); // también el que justo salió mientras se confirmaba: hay que decirlo
    // Los que esperan en la cola se paran a la vez: si no, los demás volverían a pedirse con el usuario de antes. `who`: si
    // algo sale mal, siguen contando como «con el usuario equivocado».
    const live = [row, ...mates].filter((r) => LIVE.includes(r.status)).map((r) => Number(r.id));
    if (live.length) {
        const s = (await stopGifts(orderId, live, mates.length ? { who: true } : {})).find((x) => x.id === rowId);
        if (s && (s.status !== 'held' || s.error)) return { why: 'row', reason: s.error };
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
        // (Si allá falló también otro regalo del mismo pedido, este se pide aparte: ver matesFailed. Y si se acaba de parar a los demás para corregirlos, ese pedido ya está cancelado. Con otro precio, el pedido es otro.)
        if (now.status === 'failed' && now.supplier_order_id && same && !now.info?.mates && !mates.length && now.info?.code !== 'price_changed') {
            await c.query(`UPDATE supplier_orders SET status = 'sending', reason = NULL, finished_at = NULL, alerted_at = NULL, created_at = NOW(), sent_at = NOW(), updated_at = NOW(), wake_at = NOW(), attempts = attempts + 1,
                                  info = COALESCE(info, '{}'::jsonb) || '{"again": true, "stop": null, "ownerTold": null, "ownerFor": null, "ownerOk": null}'::jsonb WHERE id = $1`, [now.id]);
            return { queued: 1 };
        }
        const past = (await c.query("SELECT item_id, status FROM supplier_orders WHERE order_id = $1 AND supplier = 'gift' ORDER BY id", [orderId])).rows;
        const again = async (i, info = {}) => (await insertRow(c, o, i, { past, info: { byTeam: true, ...info } }) ? 1 : 0);
        let queued = await again(it, force ? { force: true } : {});
        // Los demás con ese mismo usuario equivocado: solo los que de verdad quedaron parados.
        for (const m of queued ? mates : []) {
            const i = items.find((x) => x.id === m.item_id), r = (await c.query(`SELECT s.* FROM supplier_orders s WHERE s.id = $1 AND s.status = 'held' AND ${IS_LAST} FOR UPDATE`, [m.id])).rows[0];
            if (!r || r.info?.check) continue;
            await saveTarget(c, o, i.id, target);
            i.details = { ...i.details, gameName: target.player, platform: PLATFORMS[target.platform] };
            if (!giftProblem(i, o, items)) queued += await again(i);
        }
        return { queued };
    });
    if (out.queued) { notifyOrder(orderId); giftKick(); }
    return out;
}

/* ── Motor ─────────────────────────────────────────────────────────────────── */
async function step(row, got) {
    if (row.supplier_order_id) return look(row, { got });
    if (row.status === 'sending') return stepSending(row, { got });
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
    const got = new Map(); // un pedido del panel con varios regalos se pregunta una sola vez
    await Promise.all(due.rows.map(async (row) => {
        try {
            await step(row, got);
        } catch (err) {
            console.error(`❌ Regalo ${row.reference}:`, err.message);
            await save(row, { wake_at: inSeconds(30) }).catch(() => {});
        }
    }));
    // Llegó, pero el aviso no salió (p. ej. el servidor se reinició en ese momento).
    const left = await pool.query("SELECT DISTINCT order_id FROM supplier_orders WHERE supplier = 'gift' AND status = 'completed' AND announced_at IS NULL AND simulated = $1 LIMIT 20", [test]);
    for (const r of left.rows) await finishOrder(r.order_id, (o, missing) => whatIsLeft(o, missing)).catch((err) => console.error('❌ Regalos (aviso):', err.message));
    return due.rows.length;
}

let running = false, more = false;
/** Ninguna vuelta en segundo plano a medias (lo usan las pruebas para no adelantarse). */
export const giftsIdle = () => !running;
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
        await alertGift(row, row.status === 'held' ? 'held' : 'slow', row.status === 'held' ? row.reason
            : `${NO_KEY} y este sigue en su cola: puede salir igual. Míralo allá antes de enviarlo a mano (pedido ${refOf(row)}).`);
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
    startPanelWatch();
    if (giftReady()) {
        console.log(giftMode() === 'test' ? '🧪 Regalos automáticos en modo PRUEBA (no se envía nada)' : '🎁 Regalos automáticos listos');
        giftKick();
        setInterval(giftKick, 4_000).unref();
    }
    setInterval(() => pool.query("DELETE FROM gift_events WHERE received_at < NOW() - INTERVAL '30 days'").catch(() => {}), 12 * 3600_000).unref();
}
