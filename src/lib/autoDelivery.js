// Entregas automáticas (dic 2026): al confirmar el pago, lo que se entrega con el ID del jugador se compra solo al
// proveedor (lib/eyad.js) y, cuando llega, el pedido pasa a «Entregado» con los avisos de siempre.
//
// Reglas de seguridad:
//  · Una compra = una fila de supplier_orders con su referencia, guardada ANTES de llamar al proveedor. Sin respuesta
//    se repite la MISMA petición con la MISMA referencia (nunca compra dos veces). Un índice único impide además dos
//    compras vivas de la misma unidad.
//  · Solo «completed» y «failed» son finales. Lo dudoso espera: nunca se da por no comprado.
//  · Precio máximo por compra según lo que pagó el cliente, y un límite de gasto por día.
//  · Antes de enviar (o repetir) una compra se mira otra vez el pedido, la pausa, el precio y el límite.
//  · Lo que no se puede comprar queda «held»: se avisa al equipo y se entrega a mano, como siempre.
//
// Los regalos de la tienda de Fortnite (supplier 'gift') están en la misma tabla, pero los lleva lib/gifts.js: aquí solo se
// cuentan para saber cuándo está completo un pedido.
import crypto from 'node:crypto';
import pool from '../db.js';
import { supplierCall, supplierMode } from './eyad.js';
import { AUTO_GAMES, autoProduct, badId, cleanId, idField, serverField, serverId, samePackage, maxCostUsd } from './autoProducts.js';
import { GAMEPASS_API, checkGamepass, gamepassPackages, gamepassStatus, orderGamepass } from './eyadGamepass.js';
import { robloxProfile } from './robloxUser.js';
import { applyOrderStatus } from './orderStatus.js';
import { addMessage } from './chat.js';
import { autoText } from './chatAuto.js';
import { bold, lit } from './chatFormat.js';
import { offHoursInfo } from './hours.js';
import { accessGames, clubCodeOption, nameWithRegion } from './paymentProof.js';
import { notifyOrder } from './chatBus.js';
import { alertAdmins } from './adminAlert.js';
import { GIFT_GAME, giftProblem, giftTarget, giftsOn, isGift, wouldGift } from './giftRules.js';
import { adminTexts } from './push.js';
import { dropReceipts, giftReceipts } from './giftReceipt.js';

export const MAX_UNITS = 5;              // más unidades del mismo producto: las revisa el equipo
const GIVE_UP_MS = 15 * 60_000;          // sin stock o sin poder comprobar el ID: se deja de intentar
const STALE_MS = GIVE_UP_MS + 5 * 60_000; // en cola más de esto (servidor apagado): ya pudo hacerse a mano, no se compra
const SLOW_MS = 10 * 60_000;             // compra sin terminar: se avisa al equipo…
const SLOW_AGAIN_MS = 3 * 3600_000;      // …y se le recuerda cada 3 horas
const GONE_MS = 24 * 3600_000;           // el proveedor sigue sin conocerla y ya no hace falta: se cierra
const LEASE_S = 240;                     // mientras una instancia trabaja una fila, otra no la toma
const LIVE = ['queued', 'sending', 'processing'];
const SENT = ['sending', 'processing'];  // ya pudo llegar al proveedor
const DONE = ['completed', 'manual'];    // el cliente ya la tiene ('manual' = la hizo el equipo)
const OPEN = ['held', 'failed', 'cancelled']; // no se compró: se puede reintentar o hacer a mano
const LOCK_SPEND = 7_202_612;            // candado del gasto diario (dos compras a la vez no se pasan del límite)

const usd = (n) => `$${Number(n).toFixed(2)}`;
const isGamepass = (game) => AUTO_GAMES[game]?.api === GAMEPASS_API; // se cotiza, se compra y se consulta aparte

/* ── Ajustes ───────────────────────────────────────────────────────────────── */

export const DEFAULTS = {
    paused: false,       // freno de emergencia: no sale ninguna compra nueva
    rate: 3.5,           // soles por dólar para calcular el costo
    minMargin: 0.05,     // ganancia mínima: por debajo no se compra
    dailyLimitUsd: 30,   // gasto máximo por día (hora de Perú)
    lowBalanceUsd: 10,   // avisar cuando el saldo baje de aquí
};

/** Ajustes y juegos: { ...DEFAULTS, games: { hok: { on, packs: { 'tokens-80': { id, name } } } } }. Todo empieza apagado. */
export async function loadConfig(db = pool) {
    const r = await db.query("SELECT key, value FROM supplier_config WHERE key NOT LIKE 'packs:%'");
    const main = r.rows.find((x) => x.key === 'main')?.value || {};
    const games = {};
    for (const id of Object.keys(AUTO_GAMES)) {
        const g = r.rows.find((x) => x.key === `game:${id}`)?.value || {};
        games[id] = { on: g.on === true, packs: g.packs || {} };
    }
    return { ...DEFAULTS, ...main, games };
}

export async function saveConfig(key, value, db = pool) {
    await db.query(
        `INSERT INTO supplier_config (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`, [key, JSON.stringify(value)]);
}

/* ── Catálogo y saldo del proveedor ────────────────────────────────────────── */

const catalog = new Map(); // juego del proveedor -> { packs, at, error, loading }
let chain = Promise.resolve(); // el proveedor pide leer un juego a la vez

/** Paquetes de un juego. Devuelve null si no se pudieron leer. */
export function getPacks(api, { maxAgeMs = 5 * 60_000 } = {}) {
    const c = catalog.get(api) || {};
    if (c.packs && Date.now() - c.at < maxAgeMs) return Promise.resolve(c.packs);
    if (c.loading) return c.loading;
    if (c.error && Date.now() - c.errorAt < 15_000) return Promise.resolve(null); // recién falló: no insistir
    const loading = chain = chain.then(async () => {
        const { http, data, ...from } = api === GAMEPASS_API
            ? await gamepassPackages(AUTO_GAMES.robloxpass.products.map((p) => p.total))
            : await supplierCall('/store/api/packages', { game: api });
        const { at, packs } = catalog.get(api) || {};
        if (http === 200 && Array.isArray(data.packages)) {
            const list = data.packages
                .filter((p) => p && p.id && p.name && Number(p.price_usd) > 0)
                .map((p) => ({ id: String(p.id), name: String(p.name), price_usd: Number(p.price_usd), available: p.available !== false, fulfillment: String(p.fulfillment || '') }));
            // Lista vacía = «ahora mismo no hay nada de este juego, prueba luego» (su documentación): se queda la anterior.
            if (!list.length) {
                catalog.set(api, { at, packs, error: 'EyadStore no tiene nada disponible de este juego ahora mismo.', errorAt: Date.now() });
                return null;
            }
            catalog.set(api, { at: Date.now(), packs: list });
            saveConfig(packsKey(api), { at: Date.now(), packs: list }).catch(() => {});
            return list;
        }
        catalog.set(api, { at, packs, error: supplierError(http, data, from), errorAt: Date.now() });
        return null;
    });
    catalog.set(api, { ...c, loading });
    return loading;
}
export const catalogState = (api) => {
    const c = catalog.get(api) || {};
    return { packs: c.packs || null, at: c.at || null, loading: !!c.loading, error: c.error || null };
};
export const clearCatalog = () => catalog.clear();
const packsKey = (api) => `packs:${supplierMode()}:${api}`;
/** Al arrancar: la última lista de precios que se leyó, mientras llega la de hoy (su catálogo a veces no responde). */
export async function restoreCatalog() {
    const r = await pool.query('SELECT key, value FROM supplier_config WHERE key = ANY($1)', [Object.values(AUTO_GAMES).map((g) => packsKey(g.api))]);
    for (const { key, value } of r.rows) {
        const api = key.split(':')[2];
        if (!catalog.has(api) && value?.packs?.length) catalog.set(api, { at: value.at, packs: value.packs });
    }
}

/** Lo que dijo el proveedor, en una línea. `error` suele ser texto; por si viene como objeto, su mensaje. */
function saidBy(data = {}) {
    const pick = (v) => (typeof v === 'string' ? v : v && typeof v === 'object' ? v.message || v.code || '' : '');
    return String(pick(data.error) || pick(data.message) || '').replace(/\s+/g, ' ').trim();
}
const quoted = (text) => { const t = text.replace(/[.\s]+$/, ''); return `«${t.length > 90 ? `${t.slice(0, 89)}…` : t}»`; };

/** El código de esa respuesta, para su soporte. Va siempre al final: el aviso al equipo y la comparación entre unidades
 *  (twinTold) lo dejan fuera, porque es distinto en cada llamada. */
const RID = ' Código para su soporte: ';
const noRid = (reason) => String(reason || '').split(RID)[0];

/** Motivo en palabras claras (para el panel y los avisos), siempre con frases cerradas. `from`: { rid, plain } de
 *  supplierCall. `extra`: algo que añadir antes del código para soporte.
 *  Un 403 puede ser la IP, la clave o un filtro de su web: se muestra lo que dijo. Resumirlo como «IP o permisos» hizo
 *  perder el motivo de la primera compra real (23 dic 2026). */
function supplierError(http, data = {}, { rid = '', plain = false } = {}, extra = '') {
    const said = saidBy(data), text = said || String(data.code || '');
    const code = rid ? `${RID}${rid}.` : '', more = extra ? ` ${extra}` : '';
    // Frena las compras (no el saldo ni la verificación) desde una dirección nueva, hasta que el dueño de la cuenta la
    // autoriza. Su texto solo dice «Supplier temporarily unavailable»: lo útil viene en `code` e `ip` (visto el 23 dic 2026).
    if (data.code === 'NEW_NETWORK_HOLD') {
        const ip = /^[\da-f.:]{3,45}$/i.test(data.ip) ? `la IP ${data.ip}` : 'la IP de nuestro servidor';
        return `EyadStore pide autorizar la conexión de nuestro servidor: en su web, Security → API access, agrega ${ip} y confirma con tu código de verificación.${more}${code}`;
    }
    if (http === 403) {
        const why = plain ? 'No contestó su sistema de pedidos: pudo cortarla un filtro de su web.'
            : /demo key/i.test(text) ? 'La clave es de prueba y no puede comprar.'
            : aboutIp(text) ? 'No acepta la dirección (IP) de nuestro servidor.' : '';
        return ['EyadStore rechazó la conexión de nuestra tienda (error 403).', why, text ? `Dijo: ${quoted(text)}${said && typeof data.code === 'string' ? ` (${data.code.slice(0, 40)})` : ''}.` : plain ? '' : 'No dijo por qué.'].filter(Boolean).join(' ') + more + code;
    }
    return known(http, data, text) + more + (http >= 500 ? code : '');
}
const aboutIp = (text) => /network|\bIP\b/i.test(text);
function known(http, data, text) {
    if (http === 0) return 'EyadStore no respondió.';
    if (http === 401) return 'La clave de EyadStore no funciona: revísala en Railway.';
    if (/insufficient balance/i.test(text) || data.code === 'INSUFFICIENT_BALANCE') return 'No alcanza el saldo en EyadStore.';
    if (/daily spend cap/i.test(text) || data.code === 'DAILY_CAP_EXCEEDED') return 'Se llegó al límite diario puesto en EyadStore.';
    if (/max_charge/i.test(text) || data.code === 'PRICE_CAP_EXCEEDED') return 'El precio subió por encima de lo permitido.';
    if (/gamepass_paused/i.test(JSON.stringify(data))) return 'EyadStore tiene en pausa los Robux por Gamepass.';
    if (data.code === 'SOURCE_UNAVAILABLE' || ((http < 500 || data.no_order === true) && /unavailable|cannot be filled/i.test(text))) return 'El paquete no está disponible ahora mismo.';
    // Un error de su servidor no dice nada del jugador ni del paquete («Internal server error» no es «el servidor del jugador»).
    if (http >= 500) return `EyadStore tuvo un error (${http}).${text ? ` Dijo: ${quoted(text)}.` : ''}`;
    if (/zone_id/i.test(text)) return 'El proveedor no aceptó el Zone ID del jugador.';
    if (/invalid (player|account|server)|user_id|\bserver (must|is required)/i.test(text)) return 'El proveedor no aceptó el ID o el servidor del jugador.';
    return text ? `EyadStore respondió: ${quoted(text)}.` : `EyadStore respondió con un error (${http}).`;
}

export async function getBalance() {
    const { http, data, ...from } = await supplierCall('/store/api/balance', {}, { timeoutMs: 20_000 });
    return http === 200 && data.balance_usd != null ? { usd: Number(data.balance_usd) } : { usd: null, error: supplierError(http, data, from) };
}

let buyTest = null; // una prueba a la vez, aunque se pulse el botón varias veces
/** ¿Nos deja comprar? Manda una compra VACÍA desde este mismo servidor: sin paquete ni jugador no puede comprar ni cobrar
 *  nada. `open`: contestó que falta el juego, el paquete o el jugador, o sea que no nos bloquea (no asegura que acepte una
 *  recarga concreta). Sin nada dice 404 «Game not found», después de mirar la IP (visto el 23 dic 2026) ·
 *  `refused`: nos rechazó, con su motivo · `unsure`: no respondió o contestó otra cosa, no se sabe.
 *  @returns {Promise<{ state: 'open'|'refused'|'unsure', reason?: string, ip?: string, locked?: boolean, simulated?: boolean }>}
 *    ip: la dirección con la que nos ven, solo si el rechazo puede ser por eso */
export function testBuying() {
    buyTest ??= (async () => {
        const simulated = supplierMode() === 'sim' ? { simulated: true } : {};
        // Contesta en medio segundo o en más de 30, sin patrón: si no llega, se pregunta otra vez. Todo junto, menos de los
        // 45 s que espera el panel.
        let answer = await supplierCall('/store/api/order', {}, { timeoutMs: 15_000 });
        if (answer.http === 0) answer = await supplierCall('/store/api/order', {}, { timeoutMs: 20_000 });
        const { http, data, ...from } = answer, text = saidBy(data);
        const asksForData = (http === 400 && /package_id|user_id/i.test(text)) || (http === 404 && /game not found/i.test(text));
        if (asksForData && !from.plain) return { state: 'open', ...simulated };
        console.error('❌ EyadStore no aceptó la compra de prueba:', JSON.stringify({ http, error: data.error, code: data.code, message: data.message, ip: data.ip, help: data.help, ...from }).slice(0, 600));
        const refused = http === 401 || http === 403;
        const byIp = http === 403 && (from.plain || !(text || data.code) || aboutIp(text));
        const caps = byIp ? await supplierCall('/store/api/capabilities', {}, { timeoutMs: 8_000 }) : null;
        const policy = (caps?.http === 200 && caps.data.partner_policy) || {};
        // Que falten datos es justo lo esperado: cualquier otro 400 se muestra tal cual.
        const reason = http === 400 ? (text ? `EyadStore respondió: ${quoted(text)}.` : 'EyadStore respondió con un error (400).') : supplierError(http, data, from);
        return { state: refused ? 'refused' : 'unsure', reason, ...simulated,
            ...(byIp && policy.observed_ip ? { ip: String(policy.observed_ip).slice(0, 45), locked: policy.ip_enforced === true } : {}) };
    })().finally(() => { buyTest = null; });
    return buyTest;
}

let balanceCheckedAt = 0, balanceAlertedAt = 0;
async function warnLowBalance() {
    if (supplierMode() !== 'live' || Date.now() - balanceCheckedAt < 5 * 60_000) return;
    balanceCheckedAt = Date.now();
    const [{ usd: b }, cfg] = [await getBalance(), await loadConfig()];
    if (b == null) return;
    if (b >= cfg.lowBalanceUsd) { balanceAlertedAt = 0; return; }
    if (Date.now() - balanceAlertedAt < 12 * 3600_000) return;
    balanceAlertedAt = Date.now();
    alertAdmins(adminTexts.lowBalance({ balance: b }));
}

/* ── Comprobar al jugador en la tienda (antes de pagar) ────────────────────── */

const checks = new Map(); // «juego|id|servidor» -> { at, result }
let checkWindow = { at: 0, n: 0, ips: new Map() };
const CHECKS_PER_MIN = 20; // el proveedor limita las llamadas por minuto: se reserva la mayoría para las compras
// Un solo visitante no gasta el cupo de todos: 6 por minuto cada conexión y, cuando quedan pocas, solo para quien no ha
// comprobado nada en ese minuto.
const CHECKS_PER_IP = 6, CHECKS_KEPT = 6;
/** ¿Se puede preguntar al proveedor ahora? Lo anota si sí. Sin `ip` (llamadas internas) solo cuenta el tope general. */
function takeCheck(ip) {
    if (Date.now() - checkWindow.at > 60_000) checkWindow = { at: Date.now(), n: 0, ips: new Map() };
    const mine = ip ? checkWindow.ips.get(ip) || 0 : 0;
    if (checkWindow.n >= CHECKS_PER_MIN || mine >= CHECKS_PER_IP || (mine > 0 && checkWindow.n >= CHECKS_PER_MIN - CHECKS_KEPT)) return false;
    checkWindow.n += 1;
    if (ip) checkWindow.ips.set(ip, mine + 1);
    return true;
}

/**
 * @returns {Promise<{ enabled: false } | { enabled: true, status: 'valid'|'invalid'|'format'|'unavailable', name?: string,
 *   display?: string, avatar?: string|null, why?: 'missing'|'sale'|'price'|'region', now?: number, need?: number }>}
 *   enabled: false = ese producto no se entrega solo: la tienda funciona como siempre.
 *   Roblox: display y avatar = cómo se ve esa cuenta.
 *   Gamepass: why = por qué no se puede comprar (cuesta `now` Robux y debe costar `need`).
 *   why 'region' = esa cuenta es de otra región: la recarga no le sirve.
 */
export async function checkPlayer({ product, uid, server, ip = '' }) {
    const p = autoProduct(product);
    if (!p || supplierMode() === 'off') return { enabled: false };
    const cfg = await loadConfig();
    if (cfg.paused || !cfg.games[p.game].on || !cfg.games[p.game].packs[p.slug]) return { enabled: false };
    const id = cleanId(p.game, uid), srv = serverId(p.game, server);
    if (!id || srv === null) return { enabled: true, status: 'format' };
    if (AUTO_GAMES[p.game].noCheck) return { enabled: false }; // el proveedor no puede comprobar ese ID
    const pass = isGamepass(p.game);
    const key = `${pass ? p.slug : p.game}|${id}|${srv || ''}`;
    const hit = checks.get(key);
    if (hit && Date.now() - hit.at < (hit.result.status === 'valid' ? 10 : 1) * 60_000) return hit.result;
    if (!takeCheck(ip)) return { enabled: true, status: 'unavailable' };
    const [v, profile] = await Promise.all([
        validatePlayer(p, id, srv, pass ? 8_000 : 12_000),
        p.game === 'roblox' && supplierMode() === 'live' ? robloxProfile(id) : null,
    ]);
    const { name, why, now, need } = v;
    const result = v.valid === true ? { enabled: true, status: 'valid', name, ...profile }
        : v.valid === false ? { enabled: true, status: 'invalid', ...(why ? { why, now, need } : {}) }
        // El proveedor no respondió, pero Roblox confirma que esa cuenta existe: basta para que el cliente vea si es la suya.
        : profile ? { enabled: true, status: 'valid', ...profile }
        : { enabled: true, status: 'unavailable' };
    // Un Gamepass se corrige en un momento (el precio, ponerlo a la venta): siempre se mira de nuevo.
    if (result.status !== 'unavailable' && (!why || why === 'region')) checks.set(key, { at: Date.now(), result });
    if (checks.size > 2000) for (const k of [...checks.keys()].slice(0, 1000)) checks.delete(k);
    return result;
}

/** valid: true | false | null (no se pudo comprobar: no significa que el ID esté mal). `fatal`: no sirve esperar.
 *  Gamepass: trae además su precio de ahora (`usd`) y los permisos para comprarlo (`tokens`, valen 90 segundos). */
async function validatePlayer(product, userId, server, timeoutMs = 30_000) {
    const { game, total } = product, g = AUTO_GAMES[game];
    const unknown = ({ http, data, ...from }) => ({ valid: null, fatal: [401, 403, 404].includes(http) || /gamepass_paused/i.test(JSON.stringify(data)), reason: supplierError(http, data, from) });
    if (isGamepass(game)) {
        const c = await checkGamepass(total, userId, { timeoutMs });
        if (c.valid === null) return unknown(c);
        return { ...c, reason: c.why === 'sale' ? 'El Gamepass no está a la venta: pídele que lo ponga en venta y pulsa Reintentar.'
            : c.why === 'price' ? `El Gamepass cuesta ${c.now} Robux y debe costar ${c.need}: pídele que lo cambie y pulsa Reintentar.`
            : 'No se encontró el Gamepass: su juego debe ser público, o que envíe el enlace del pase en el Creator Dashboard.' };
    }
    if (g.noCheck) return { valid: true, name: '' };
    const { http, data, ...from } = await supplierCall('/store/api/validate', { game: g.api, user_id: userId, ...serverField(game, server) }, { timeoutMs });
    // Roblox: con `valid: true` añade «has reached its receive limit», pero en TODAS las cuentas (7 de 7, dic 2026): no dice nada.
    if (http === 200 && data.valid === true) return { valid: true, name: String(data.name || '').trim().slice(0, 80) };
    // Existe, pero este paquete no es para su región (Mobile Legends «Global», dic 2026). Con un ID inventado también sale.
    if (http === 200 && data.valid === false && data.status === 'wrong_region') return { valid: false, why: 'region',
        reason: `El proveedor dice que la cuenta ${userId}${server ? ` (${server})` : ''} es de otra región${data.region ? ` (${String(data.region).slice(0, 20)})` : ''} y esta recarga no le sirve. Confirma el ID con el cliente; si está bien, devuélvele su dinero.` };
    if (http === 200 && data.valid === false) return { valid: false };
    if (http === 400) return { valid: false, reason: supplierError(http, data) };
    return unknown({ http, data, ...from });
}

/** ¿Qué productos de un pedido se comprarían solos al confirmar el pago, y a qué ID irían? Devuelve una función para usar
 *  en la lista del panel: (productos, recargas ya pedidas, form_data) → [{ item, game, uid, server, raw }].
 *  uid null = lo que escribió el cliente (`raw`) no es válido: no se compraría · noServer = falta su servidor o Zone ID (o
 *  no vale): tampoco · many = demasiadas unidades: va a mano. */
export async function autoTargetsFor() {
    const cfg = supplierMode() === 'off' ? null : await loadConfig(), gifts = await giftsOn();
    const giftOf = (it, items, rows, form) => {
        if (!gifts || !wouldGift(rows.filter((r) => r.item === it.itemId))) return [];
        const { player, platform, raw } = giftTarget(it.details, form);
        const list = items.map((x) => ({ id: x.itemId, product_id: x.id, quantity: x.quantity, details: x.details }));
        const many = !!player && !!giftProblem(list.find((x) => x.id === it.itemId), { form_data: form }, list);
        return [{ item: it.itemId, game: GIFT_GAME, uid: player, server: platform, raw, ...(many ? { many } : {}) }];
    };
    if ((!cfg || cfg.paused) && !gifts) return () => [];
    return (items, rows, form) => items.flatMap((it) => {
        if (isGift(it.id)) return giftOf(it, items, rows, form);
        if (!cfg || cfg.paused) return [];
        const p = autoProduct(it.id);
        if (!p || !cfg.games[p.game].on || !cfg.games[p.game].packs[p.slug]) return [];
        if (!wouldBuy(rows.filter((r) => r.item === it.itemId), it.quantity)) return [];
        const { uid, server } = targetOf(p.game, it.details, form);
        const many = items.reduce((a, x) => a + (x.id === it.id ? x.quantity : 0), 0) > MAX_UNITS;
        return [{ item: it.itemId, game: p.game, uid, server: server || null, raw: rawId(p.game, it.details, form).slice(0, 300),
            ...(server === null ? { noServer: true } : {}), ...(many ? { many } : {}) }];
    });
}

/** ¿Se comprará solo TODO el pedido al confirmar el pago? Entonces llega a cualquier hora, también con la tienda cerrada. */
export async function deliversAlone(orderId) {
    const r = await pool.query(
        `SELECT o.form_data, ${AUTO_SUMMARY_SQL} AS auto,
                (SELECT json_agg(json_build_object('id', oi.product_id, 'itemId', oi.id, 'quantity', oi.quantity, 'details', oi.details)) FROM order_items oi WHERE oi.order_id = o.id) AS items
           FROM orders o WHERE o.id = $1`, [orderId]);
    const { form_data: form, auto, items } = r.rows[0] || {};
    if (!items?.length) return false;
    const found = (await autoTargetsFor())(items, auto || [], form);
    return items.every((it) => found.some((t) => t.item === it.itemId && t.uid && !t.noServer && !t.many));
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

/** Última compra de cada unidad (los reintentos viejos no cuentan). */
export const AUTO_SUMMARY_SQL = `(SELECT json_agg(json_build_object('id', a.id, 'product', a.product_id, 'unit', a.unit, 'status', a.status,
            'reason', a.reason, 'player', a.player_name, 'pack', a.package_name, 'charged', a.charged_usd, 'simulated', a.simulated,
            'at', a.updated_at, 'since', a.created_at, 'item', a.item_id, 'game', a.game, 'uid', a.user_id, 'server', a.server,
            'supplier', a.supplier, 'reference', CASE WHEN a.supplier = 'gift' THEN COALESCE(a.info->>'ref', a.reference) END, 'gift', CASE WHEN a.supplier = 'gift' THEN a.info END) ORDER BY a.item_id, a.unit)
          FROM (SELECT DISTINCT ON (so.item_id, so.unit) so.* FROM supplier_orders so WHERE so.order_id = o.id ORDER BY so.item_id, so.unit, so.id DESC) a)`;

const NOW = Symbol('NOW()'); // la hora de la base de datos (la misma con la que se guarda la entrega del pedido)
const CLOCK = Symbol('clock_timestamp()'); // la de este instante: dentro de una transacción, NOW() es la de cuando empezó

/** Cambia una compra SOLO si sigue en el estado (y con el ID) en que se tomó: lo que mientras tanto anuló o corrigió el
 *  equipo, o avanzó otra instancia, no se pisa. Devuelve si cambió. */
async function update(row, fields, db = pool) {
    const values = [row.id, row.status === 'queued' ? ['queued'] : SENT, row.user_id, row.server];
    const set = Object.entries(fields).map(([k, v]) => {
        if (v === NOW || v === CLOCK) return `${k} = ${v.description}`;
        values.push(k === 'request' && v ? JSON.stringify(v) : k === 'reason' && v ? v.slice(0, 300) : v); // la columna admite 300
        return `${k} = $${values.length}`;
    });
    const r = await db.query(`UPDATE supplier_orders SET ${set.join(', ')}, updated_at = NOW()
                                WHERE id = $1 AND status = ANY($2) AND user_id IS NOT DISTINCT FROM $3 AND server IS NOT DISTINCT FROM $4`, values);
    return r.rowCount > 0;
}
const inSeconds = (s) => new Date(Date.now() + s * 1000);
const orderState = async (orderId, db = pool) => (await db.query('SELECT status FROM orders WHERE id = $1', [orderId])).rows[0]?.status;

/** ¿Sigue haciendo falta esta compra? El pedido espera la entrega, y no se entregó ni se reembolsó DESPUÉS de pedirla:
 *  si luego se reabre, lo decide el equipo (pudo hacerla a mano). `lock`: deja bloqueado el pedido. */
async function stillNeeded(row, db = pool, lock = '') {
    const r = await db.query(
        `SELECT o.status = 'processing' AND COALESCE(GREATEST(o.delivered_at, o.refunded_at) <= s.created_at, TRUE) AS yes
           FROM supplier_orders s JOIN orders o ON o.id = s.order_id WHERE s.id = $1 ${lock}`, [row.id]);
    return r.rows[0]?.yes === true;
}
/** ID y servidor del jugador para ese producto. uid null = no es válido · server null = falta o no existe. */
const targetOf = (game, details, form) => {
    const f = idField(game);
    return { uid: cleanId(game, details?.[f] ?? form?.[f]), server: serverId(game, details?.server ?? form?.server) };
};
/** Lo que escribió el cliente, tal cual. */
const rawId = (game, details, form) => String(details?.[idField(game)] ?? form?.[idField(game)] ?? '');
const newRef = (orderNumber, itemId, unit) => `KS-${orderNumber}-${itemId}-${unit}-${crypto.randomBytes(5).toString('hex')}`;
// Los usuarios de Roblox no distinguen mayúsculas: «Ana_1» y «ana_1» son la misma cuenta.
const sameTarget = (row, t) => (row.user_id === t.uid || (row.game === 'roblox' && row.user_id?.toLowerCase() === t.uid?.toLowerCase()))
    && (row.server || '') === (t.server || '');
/** ¿El ID del pedido ya no es el de esta compra? (lo corrigieron después de pedirla). Devuelve el nuevo, o null. */
async function newTarget(row, db = pool) {
    const it = (await db.query('SELECT o.order_id, o.form_data, i.details FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.id = $1', [row.item_id])).rows[0];
    const t = it && targetOf(row.game, it.details, it.form_data);
    return t?.uid && !sameTarget(row, t) ? { ...t, orderNumber: it.order_id } : null;
}
/** Guarda el ID corregido (y el servidor) de un producto del pedido, ya bloqueado. Devuelve { target } o, si el dato no
 *  vale, { reason } sin tocar nada. */
async function saveTarget(c, o, itemId, game, fix) {
    const uid = cleanId(game, fix.uid), f = idField(game);
    if (!uid) return { reason: `Ese ${badId(game)}` };
    if (fix.server && !serverId(game, fix.server)) return { reason: AUTO_GAMES[game].zone ? 'Ese Zone ID no es válido: es el número entre paréntesis junto al ID.' : 'Ese servidor no existe: elígelo de la lista.' };
    // Un enlace se guarda como lo pegaron (así se puede abrir); lo demás, ya limpio.
    const next = { [f]: f === 'link' ? String(fix.uid).trim() : uid, ...(fix.server ? { server: AUTO_GAMES[game].zone ? serverId(game, fix.server) : fix.server } : {}) };
    const old = (await c.query('SELECT details FROM order_items WHERE id = $1', [itemId])).rows[0]?.details || {};
    await c.query("UPDATE order_items SET details = COALESCE(details, '{}'::jsonb) || $2::jsonb WHERE id = $1", [itemId, JSON.stringify(next)]);
    // Los datos generales del pedido repiten el ID del primer producto: si era el mismo, también se corrige.
    const form = o.form_data || {};
    if (form[f] && form[f] === (old[f] ?? form[f])) {
        o.form_data = { ...form, ...next };
        await c.query('UPDATE orders SET form_data = $2 WHERE id = $1', [o.id, JSON.stringify(o.form_data)]);
    }
    return { target: targetOf(game, { ...old, ...next }, o.form_data) };
}
/** Una compra que aún no salió pasa al ID corregido. Con otra referencia: es otra compra para el proveedor. */
const retarget = (db, orderNumber, w, { uid, server }) => db.query(
    `UPDATE supplier_orders SET user_id = $2, server = $3, reference = $4, request = NULL, player_name = NULL, reason = NULL, next_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND status = 'queued'`, [w.id, uid, server || null, newRef(orderNumber, w.item_id, w.unit)]);
/** Un problema de toda la línea (ID no válido, demasiadas unidades…) deja una sola fila, la de la unidad 1, que vale por
 *  todas: si el equipo la hizo a mano, la línea entera está hecha. `rs`: filas de esa línea, de la más vieja a la última. */
const allByHand = (rs) => rs.length > 0 && rs.every((r) => r.unit === 1) && rs.at(-1).status === 'manual';

/** ¿Queda algo de esa línea que se compraría al confirmar el pago? (igual que queueAutoDelivery): lo que ya llegó, está en
 *  curso o quedó para el equipo no se vuelve a pedir solo. `rs`: sus filas, de la más vieja a la última. */
const wouldBuy = (rs, quantity) => {
    const last = new Map(rs.map((r) => [r.unit, r.status]));
    return !allByHand(rs) && Array.from({ length: quantity > MAX_UNITS ? 1 : quantity }, (_, i) => last.get(i + 1)).some((s) => !s || s === 'cancelled');
};

/** Condición: es el último intento de esa unidad (de `s`). */
const IS_LAST = 'NOT EXISTS (SELECT 1 FROM supplier_orders n WHERE n.item_id = s.item_id AND n.unit = s.unit AND n.id > s.id)';

/* ── Poner en cola ─────────────────────────────────────────────────────────── */

/**
 * Prepara las compras de un pedido con el pago confirmado.
 * Sola (al confirmar el pago) nunca vuelve a comprar algo que ya se entregó, se reembolsó o quedó para el equipo;
 * con `retry` (botones del panel) sí reintenta lo que no se compró o falló:
 *   · `row`: solo esa recarga (las demás pueden haberse hecho a mano). Sin `row`: todas las del pedido.
 *   · `fix` { uid, server? }: corrige antes el ID; vale para todas las unidades de ese producto, también las que esperan.
 * @returns {Promise<{ queued: number, held: number, oldId?: number, why?: 'off'|'paused'|'status'|'delivered'|'nothing'|'row'|'fix'|'problem', reason?: string }>}
 *   oldId: unidades de ese producto que ya se habían enviado con el ID anterior
 */
export async function queueAutoDelivery(orderId, { retry = false, row: rowId = null, fix = null } = {}) {
    const mode = supplierMode();
    let arrived = false; // alguna recarga de este pedido ya había llegado
    let oldId = 0;
    const out = await tx(async (c) => {
        const o = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId])).rows[0];
        if (!o || o.status !== 'processing') return { queued: 0, held: 0, why: 'status' };
        if (!retry && (o.delivered_at || o.refunded_at)) return { queued: 0, held: 0, why: 'delivered' };
        const past = (await c.query('SELECT id, item_id, unit, status, game, user_id, server FROM supplier_orders WHERE order_id = $1 ORDER BY id', [orderId])).rows;
        arrived = past.some((r) => r.status === 'completed');
        if (mode === 'off') return { queued: 0, held: 0, why: 'off' };
        const cfg = await loadConfig(c);
        if (cfg.paused) return { queued: 0, held: 0, why: 'paused' };
        let only = null; // { item_id, unit }: solo esa recarga
        if (rowId != null || fix) {
            // Solo una que no salió y que es la última de su unidad (nunca una en curso o ya entregada).
            only = (await c.query(`SELECT s.item_id, s.unit, s.game, s.product_id FROM supplier_orders s
                                    WHERE s.id = $1 AND s.order_id = $2 AND s.status = ANY($3) AND ${IS_LAST}`, [rowId, orderId, OPEN])).rows[0];
            if (!only) return { queued: 0, held: 0, why: 'row' };
        }
        if (fix) {
            const row = only, g = cfg.games[row.game];
            // Si no se va a comprar, tampoco se guarda: la recarga seguiría mostrando el ID anterior.
            if (!g?.on || !g.packs[row.product_id]) {
                return { queued: 0, held: 0, why: 'fix', reason: 'No se guardó: ese producto no se compra solo ahora mismo. Enciéndelo en «Entregas automáticas» y corrígelo otra vez, o haz la recarga a mano con el dato correcto.' };
            }
            const units = (await c.query('SELECT SUM(quantity)::int AS n FROM order_items WHERE order_id = $1 AND product_id = $2', [orderId, row.product_id])).rows[0].n;
            if (units > MAX_UNITS) {
                return { queued: 0, held: 0, why: 'fix', reason: `No se guardó: son ${units} unidades y más de ${MAX_UNITS} se entregan a mano. Haz la recarga con el dato correcto.` };
            }
            only = { item_id: row.item_id };
            const { target, reason } = await saveTarget(c, o, row.item_id, row.game, fix);
            if (reason) return { queued: 0, held: 0, why: 'fix', reason };
            for (const w of past.filter((r) => r.item_id === row.item_id)) {
                if (sameTarget(w, target)) continue;
                if (w.status === 'queued') await retarget(c, o.order_id, w, target);
                else if ([...SENT, 'completed'].includes(w.status)) oldId += 1;
            }
        }
        const items = (await c.query('SELECT id, product_id, price, quantity, details, done_at FROM order_items WHERE order_id = $1 ORDER BY id', [orderId])).rows;
        const last = new Map(past.map((r) => [`${r.item_id}:${r.unit}`, r.status]));
        const sum = items.reduce((a, i) => a + Number(i.price) * i.quantity, 0);
        const units = new Map(); // unidades de cada producto en todo el pedido (puede venir en varias líneas)
        for (const it of items) units.set(it.product_id, (units.get(it.product_id) || 0) + it.quantity);
        const held = [];
        let queued = 0, blocked = null;
        for (const it of items) {
            if (only && it.id !== only.item_id) continue;
            const p = autoProduct(it.product_id);
            const pack = p && cfg.games[p.game].on ? cfg.games[p.game].packs[p.slug] : null;
            if (!pack) continue; // no se entrega solo: a mano, como siempre
            if (it.done_at || allByHand(past.filter((r) => r.item_id === it.id))) continue;
            const { uid, server } = targetOf(p.game, it.details, o.form_data);
            const maxUsd = maxCostUsd({ price: it.price, currency: o.currency, total: o.total, sum, rate: cfg.rate, minMargin: cfg.minMargin, method: o.payment_method });
            const count = units.get(it.product_id);
            const problem = count > MAX_UNITS ? `Son ${count} unidades: por seguridad, más de ${MAX_UNITS} se entregan a mano.`
                : !uid ? `El ${badId(p.game)} Pídeselo al cliente por el chat.`
                : server === null ? (AUTO_GAMES[p.game].zone ? 'Falta el Zone ID del cliente (el número entre paréntesis junto a su ID): pregúntaselo por el chat.'
                    : 'Falta el servidor del cliente (o no lo tiene el proveedor): pregúntaselo por el chat.')
                : null;
            for (let unit = 1; unit <= (problem ? 1 : it.quantity); unit++) {
                const before = last.get(`${it.id}:${unit}`);
                if (problem && retry) { blocked = problem; break; } // quien reintenta ve el motivo; no se repite el aviso
                if (before && (DONE.includes(before) || LIVE.includes(before) || (!retry && before !== 'cancelled'))) continue;
                if (before && only?.unit && unit !== only.unit) continue; // otra unidad que quedó para el equipo: no se toca
                const r = await c.query(
                    `INSERT INTO supplier_orders (order_id, item_id, unit, reference, game, product_id, user_id, server, package_id, package_name,
                                                  max_usd, status, reason, simulated)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
                     ON CONFLICT DO NOTHING RETURNING *`,
                    [o.id, it.id, unit, newRef(o.order_id, it.id, unit), p.game, it.product_id,
                     uid, server || null, pack.id, pack.name, maxUsd, problem ? 'held' : 'queued', problem, mode === 'sim']);
                if (!r.rows[0]) continue;
                if (problem) held.push(r.rows[0]); else queued += 1;
            }
        }
        if (queued || held.length) return { queued, held, why: undefined };
        return blocked ? { queued: 0, held: 0, why: 'problem', reason: blocked } : { queued: 0, held: 0, why: 'nothing' };
    });
    // Se confirmó de nuevo un pedido cuya recarga ya había llegado: no se compra nada y pasa a «Entregado» (también en
    // pausa o sin clave).
    if (['nothing', 'paused', 'off'].includes(out.why) && !retry && arrived) await finishOrder(orderId);
    if (oldId) out.oldId = oldId;
    if (Array.isArray(out.held)) {
        for (const row of out.held) await alertRow(row, 'held');
        out.held = out.held.length;
    }
    if (out.queued || out.held) notifyOrder(orderId);
    if (out.queued) kick();
    return out;
}

/**
 * El cliente dio otro ID por el chat y todavía no se compró nada con el anterior: se corrige antes de confirmar el pago.
 * Vale para todos los productos del pedido que iban a esa misma cuenta.
 * @returns {Promise<{ why: 'status'|'row'|'nothing'|'fix', reason?: string } | { items: number[], uid: string, server: string|null, oldId: number }>}
 *   items: productos corregidos · oldId: unidades de esos productos que ya se habían enviado con el ID anterior
 */
export async function correctTarget(orderId, itemId, fix) {
    const out = await tx(async (c) => {
        const o = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId])).rows[0];
        if (!o || ['delivered', 'refunded'].includes(o.status)) return { why: 'status' };
        const items = (await c.query('SELECT id, product_id, quantity, details FROM order_items WHERE order_id = $1 ORDER BY id', [orderId])).rows;
        const it = items.find((i) => i.id === itemId), p = it && autoProduct(it.product_id);
        if (!p) return { why: 'nothing' };
        const rows = (await c.query('SELECT item_id, unit, status FROM supplier_orders WHERE order_id = $1 ORDER BY id', [orderId])).rows;
        const mine = (i) => rows.filter((r) => r.item_id === i.id);
        // Con el pedido pagado, lo que ya se pidió se corrige desde esa recarga, que sabe con qué ID salió.
        const taken = (i) => (o.status === 'processing' ? mine(i).length > 0 : !wouldBuy(mine(i), i.quantity));
        if (taken(it)) return { why: 'row' };
        // Dos datos que no valen NO son la misma cuenta: se comparan tal como los escribió el cliente (igual que el panel).
        const keyOf = (i) => { const t = targetOf(p.game, i.details, o.form_data); return JSON.stringify(t.uid ? t : { ...t, raw: rawId(p.game, i.details, o.form_data) }); };
        const before = keyOf(it);
        // Se decide antes de guardar: corregir el primero cambia también los datos generales del pedido.
        const same = items.filter((i) => autoProduct(i.product_id)?.game === p.game && !taken(i) && keyOf(i) === before);
        let target;
        for (const i of same) {
            const saved = await saveTarget(c, o, i.id, p.game, fix);
            if (saved.reason) return { why: 'fix', reason: saved.reason };
            target = saved.target;
        }
        return { items: same.map((i) => i.id), uid: target.uid, server: target.server || null,
            oldId: same.flatMap(mine).filter((r) => [...SENT, 'completed'].includes(r.status)).length };
    });
    if (out.items) notifyOrder(orderId);
    return out;
}

/**
 * Antes de cambiar el estado de un pedido a mano: anula las compras que aún no salieron.
 * @param {{ accept?: ('running'|'queued')[], from?: string, to?: string, dry?: boolean }} o  dry: solo mira, no anula nada
 *   accept: avisos que quien lo cambia ya leyó y aceptó, uno por uno · from: estado que vio · to: el nuevo
 * @returns {Promise<'ok'|'running'|'queued'|'changed'>}
 *   running: hay una compra en curso (no se puede deshacer: si se acepta, puede llegar igual)
 *   queued:  se va a marcar Entregado y falta comprar algo (si se acepta, se anula y el cliente no la recibe)
 *   changed: el pedido ya no está en `from`: no se anuló nada
 */
export async function releaseAutoDelivery(orderId, { accept = [], from, to, dry = false } = {}) {
    return tx(async (c) => {
        const o = (await c.query('SELECT status FROM orders WHERE id = $1 FOR UPDATE', [orderId])).rows[0];
        if (from && o?.status !== from) return 'changed';
        // Los regalos se cancelan en su panel (lib/gifts.js → releaseGifts), que se llama antes.
        const live = (await c.query("SELECT status FROM supplier_orders WHERE order_id = $1 AND status = ANY($2) AND supplier <> 'gift'", [orderId, LIVE])).rows;
        if (!accept.includes('running') && live.some((r) => r.status !== 'queued')) return 'running';
        if (!accept.includes('queued') && to === 'delivered' && live.some((r) => r.status === 'queued')) return 'queued';
        if (dry) return 'ok';
        await c.query(
            `UPDATE supplier_orders SET status = 'cancelled', reason = 'Se cambió el pedido a mano antes de comprar.', finished_at = NOW(), updated_at = NOW()
              WHERE order_id = $1 AND status = 'queued' AND supplier <> 'gift'`, [orderId]);
        return 'ok';
    });
}

/** El equipo ya hizo esa recarga a mano: cuenta como entregada y ningún reintento la vuelve a comprar. Si era lo último
 *  que faltaba, el pedido pasa a «Entregado». Sin clave nadie consulta lo enviado: también se puede cerrar así. */
export async function markManual(orderId, rowId) {
    const r = await pool.query(
        `UPDATE supplier_orders s SET status = 'manual', reason = NULL, finished_at = NOW(), updated_at = NOW()
          WHERE s.id = $1 AND s.order_id = $2 AND (s.status = ANY($3) OR (s.supplier <> 'gift' AND s.status = ANY($4))) AND ${IS_LAST}`, [rowId, orderId, OPEN, supplierMode() === 'off' ? SENT : []]);
    if (!r.rowCount) return false;
    notifyOrder(orderId);
    await finishOrder(orderId);
    return true;
}

/**
 * Los Robux con solo el usuario no se pudieron enviar (cuenta de menor, límite de Roblox…): lo que falta pasa a «Vía
 * Cuenta», al mismo precio, y al cliente se le dice cómo enviar su acceso (todo junto, o nada). Desde ahí el pedido
 * muestra el botón seguro y se entrega a mano, como siempre.
 * @returns {Promise<{ why: 'status'|'nothing'|'running'|'club' } | { id: number, text: string }>} el aviso que se dejó en el chat
 */
export async function moveToAccount(orderId) {
    const out = await tx(async (c) => {
        const o = (await c.query('SELECT status, lang FROM orders WHERE id = $1 FOR UPDATE', [orderId])).rows[0];
        if (o?.status !== 'processing') return { why: 'status' };
        const items = (await c.query('SELECT id, product_id, quantity FROM order_items WHERE order_id = $1 AND done_at IS NULL ORDER BY id', [orderId])).rows;
        const rows = (await c.query('SELECT item_id, unit, status FROM supplier_orders WHERE order_id = $1 ORDER BY id', [orderId])).rows;
        const left = items.filter((it) => /^usuario-\d+-robux$/.test(it.product_id)).map((it) => {
            const rs = rows.filter((r) => r.item_id === it.id);
            const got = [...new Set(rs.filter((r) => DONE.includes(r.status)).map((r) => r.unit))].sort((x, y) => x - y);
            return { ...it, got, done: allByHand(rs) || got.length >= it.quantity };
        }).filter((it) => !it.done);
        if (!left.length) return { why: 'nothing' };
        const ids = left.map((it) => it.id), products = items.map((it) => it.product_id);
        // Ya enviada al proveedor: puede llegar, así que primero hay que saber cómo termina.
        if (rows.some((r) => ids.includes(r.item_id) && SENT.includes(r.status))) return { why: 'running' };
        // El Club con código no pide ninguna cuenta: mezclado con esto, el chat le pediría también la de Epic.
        if (clubCodeOption(products)) return { why: 'club' };
        await c.query(`UPDATE supplier_orders SET status = 'cancelled', reason = 'Se pasó a Vía Cuenta.', finished_at = NOW(), updated_at = NOW()
                        WHERE item_id = ANY($1) AND status = ANY($2)`, [ids, ['queued', ...OPEN]]);
        for (const it of left) {
            let id = it.id;
            if (it.got.length) {
                // Ya llegó una parte: esa línea se queda con lo entregado y lo que falta va en una línea nueva. Así nadie
                // vuelve a entregar lo que el cliente ya tiene.
                id = (await c.query(`INSERT INTO order_items (order_id, product_id, name, price, quantity, image, details)
                                     SELECT order_id, product_id, name, price, $2, image, details FROM order_items WHERE id = $1 RETURNING id`,
                    [it.id, it.quantity - it.got.length])).rows[0].id;
                await c.query('UPDATE order_items SET quantity = $2 WHERE id = $1', [it.id, it.got.length]);
                await c.query('UPDATE supplier_orders SET item_id = $2 WHERE item_id = $1 AND NOT (unit = ANY($3))', [it.id, id, it.got]);
                // Las entregadas pasan a ser las unidades 1, 2…: si quedara un hueco, un reintento lo compraría.
                for (const [i, unit] of it.got.entries()) if (unit !== i + 1) await c.query('UPDATE supplier_orders SET unit = $3 WHERE item_id = $1 AND unit = $2', [it.id, unit, i + 1]);
            }
            await c.query("UPDATE order_items SET product_id = regexp_replace(product_id, '^usuario-', 'cuenta-') WHERE id = $1", [id]);
        }
        const already = accessGames(products).includes('Roblox'); // el pedido ya llevaba algo que pide esa misma cuenta
        const text = autoText('via_account', { lang: o.lang, some: left.some((it) => it.got.length > 0), already });
        // «_same»: no hay que volver a pedirle el acceso si ya lo envió (ver OrderChat en el front).
        const id = await addMessage(orderId, { sender: 'admin', kind: 'text', body: text, meta: { auto: already ? 'via_account_same' : 'via_account' } }, c);
        return { id, text };
    });
    if (out.id) notifyOrder(orderId);
    return out;
}

/* ── Paso a paso de una compra ─────────────────────────────────────────────── */

export async function alertRow(row, kind, reason = row.reason) {
    const o = (await pool.query(
        `SELECT o.id, o.order_id, o.form_data->>'name' AS name, i.name AS product, i.product_id
           FROM orders o JOIN order_items i ON i.id = $2 WHERE o.id = $1`, [row.order_id, row.item_id])).rows[0];
    // Sin esperar: si el correo se reintenta (hasta 35 s), las demás compras no se detienen. Nunca lanza error.
    if (o) alertAdmins(adminTexts.auto({ dbId: o.id, orderId: o.order_id, name: o.name, product: o.product, kind, reason: noRid(reason), gift: isGift(o.product_id) }));
}

/** ¿Otra unidad pedida a la vez, de la misma línea, ya terminó por lo mismo? Basta un aviso (el pedido las muestra todas).
 *  `closed`: solo cuenta si terminó DESPUÉS de marcar el pedido Entregado (el aviso de antes decía otra cosa).
 *  Se pregunta con el pedido bloqueado (ver finish): la que ya está guardada es la que avisó. */
const twinTold = async (id, closed, db) => (await db.query(
    `SELECT 1 FROM supplier_orders a JOIN supplier_orders b ON b.id = $1 JOIN orders o ON o.id = a.order_id
      WHERE ${closed ? 'a.finished_at > o.delivered_at AND ' : ''}a.item_id = b.item_id AND a.created_at = b.created_at AND a.status = b.status
        AND split_part(a.reason, $2, 1) = split_part(b.reason, $2, 1) AND a.id <> b.id LIMIT 1`, [id, RID])).rowCount > 0;

/** Cierra una compra que no salió y dice si toca avisar al equipo. Las unidades de un pedido que fallan a la vez pasan de
 *  una en una: la primera avisa y las demás ya la ven guardada. El candado es la fila del pedido, y se toma ANTES que la
 *  compra, igual que al comprar, anular o corregir: así no se bloquean entre sí. Aquí dentro nunca se pide LOCK_SPEND.
 *  @returns {Promise<null | 'open' | 'closed' | 'quiet'>} null: mientras tanto se anuló, no se tocó nada · open: el
 *    pedido espera la entrega · closed: ya lo marcaron Entregado y no llegó · quiet: ya se avisó, o no hay nada que hacer */
async function finish(row, fields) {
    return tx(async (c) => {
        const state = (await c.query('SELECT status FROM orders WHERE id = $1 FOR UPDATE', [row.order_id])).rows[0]?.status;
        const closed = state === 'delivered';
        // Ya entregado: la hora de ahora, siempre posterior a la entrega aunque se haya esperado el candado.
        if (!(await update(row, { ...fields, finished_at: closed ? CLOCK : NOW }, c))) return null;
        // Pedido cancelado o devuelto, o entregado a mano sin que esta compra llegara a salir: el equipo no tiene nada que hacer.
        if (!(state === 'processing' || (closed && row.sent_at)) || await twinTold(row.id, closed, c)) return 'quiet';
        return closed ? 'closed' : 'open';
    });
}

/** Lo marcaron Entregado con la compra ya enviada, y al final no llegó: el cliente podría no tenerla. */
const warnNeverCame = (row) => alertRow(row, 'failed', 'Ya lo marcaste Entregado, pero esta recarga no llegó y no se cobró: si no la hiciste a mano, el cliente no la tiene.');

/** El pedido cambió antes de comprar: se anula. */
async function cancelRow(row) {
    if (await finish(row, { status: 'cancelled', reason: 'El pedido cambió antes de comprar.' }) === 'closed') await warnNeverCame(row);
}

/** Termina sin comprar ('held') o porque el proveedor no pudo entregar y devolvió el dinero ('failed'). */
async function stop(row, status, reason) {
    const tell = await finish(row, { status, reason, ...(status === 'failed' ? { charged_usd: 0 } : {}) });
    if (!tell) return;
    notifyOrder(row.order_id);
    if (tell === 'open') await alertRow(row, status, reason);
    if (tell === 'closed') await warnNeverCame(row);
    if (/saldo/i.test(reason)) { balanceCheckedAt = 0; await warnLowBalance(); }
}

/** Seguro que no se compró nada: vuelve a la cola (ahí se revisa todo otra vez y aún se puede anular), hasta 15 minutos.
 *  Sin `request`: el próximo envío cuenta como el primero, así un rechazo se cierra en vez de quedar en duda. */
async function later(row, reason, seconds = 45) {
    if (Date.now() - new Date(row.created_at).getTime() > GIVE_UP_MS) return stop(row, 'held', `${reason} Se intentó durante 15 minutos.`);
    // El Gamepass se cotiza otra vez y la petición cambia: con la misma referencia el proveedor la rechazaría.
    const fresh = isGamepass(row.game) && row.request ? { reference: row.reference.replace(/[0-9a-f]+$/, crypto.randomBytes(5).toString('hex')) } : {};
    await update(row, { status: 'queued', reason, request: null, next_at: inSeconds(seconds), ...fresh });
}

const sentAge = (row) => Date.now() - new Date(row.sent_at || row.created_at).getTime();

/** Ya se envió y no se sabe cómo terminó: se sigue preguntando sin límite (nunca se da por no comprada). */
async function keepWaiting(row, fields = {}) {
    const age = sentAge(row);
    const slow = age > SLOW_MS && (!row.alerted_at || Date.now() - new Date(row.alerted_at).getTime() > SLOW_AGAIN_MS)
        && await orderState(row.order_id) === 'processing';
    await update(row, { ...fields, next_at: inSeconds(age < 120_000 ? 10 : age < SLOW_MS ? 30 : 120), ...(slow ? { alerted_at: new Date() } : {}) });
    if (slow) await alertRow(row, 'slow', `Lleva ${age > 90 * 60_000 ? `${Math.round(age / 3600_000)} horas` : 'más de 10 minutos'} sin confirmarse. No la entregues a mano todavía: podría llegar dos veces. Referencia ${row.reference}.`);
}

async function stepQueued(row) {
    if (!(await stillNeeded(row))) return cancelRow(row);
    if (Date.now() - new Date(row.created_at).getTime() > STALE_MS) return stop(row, 'held', 'Pasó demasiado tiempo en espera sin poder comprarse.');

    // El proveedor no revisa el ID al comprar, y una recarga a un ID equivocado no se puede devolver.
    const g = AUTO_GAMES[row.game], product = autoProduct(row.product_id);
    const v = await validatePlayer(product, row.user_id, row.server);
    if (v.valid === false) return stop(row, 'held', v.reason || `${g.missing || 'No existe un jugador con el ID'} ${row.user_id}${!row.server ? '' : g.zone ? ` y Zone ID ${row.server}` : ' en ese servidor'}: confírmalo con el cliente.`);
    if (v.fatal) return stop(row, 'held', v.reason);
    if (v.valid !== true) return later(row, `No se pudo comprobar el ${g.idLabel}.`);

    // Un Gamepass ya viene con su precio de este momento. Si el catálogo se cae (pasa: su servidor llega a dar 504), vale
    // la última lectura: la compra lleva su propio precio máximo.
    const packs = v.usd ? [{ id: row.package_id, name: row.package_name, price_usd: v.usd, available: true }]
        : await getPacks(g.api) ?? catalogState(g.api).packs;
    if (!packs) return later(row, 'No se pudo leer el catálogo de EyadStore.');
    const pack = packs.find((p) => p.id === row.package_id);
    if (!samePackage(product, pack, row.package_name)) return stop(row, 'held', `El paquete «${row.package_name}» cambió en EyadStore: vuelve a elegirlo en Entregas automáticas.`);
    if (!pack.available) return later(row, 'El paquete no está disponible ahora mismo.', 90);
    if (pack.price_usd > Number(row.max_usd)) {
        return stop(row, 'held', `Cuesta ${usd(pack.price_usd)} y lo máximo para no perder es ${usd(row.max_usd)}: revisa el precio del pedido.`);
    }

    const sent = await tx(async (c) => {
        await c.query('SELECT pg_advisory_xact_lock($1)', [LOCK_SPEND]);
        const needed = await stillNeeded(row, c, 'FOR UPDATE OF o');
        const mine = (await c.query('SELECT status, reference FROM supplier_orders WHERE id = $1 FOR UPDATE', [row.id])).rows[0];
        // Otra vuelta ya la envió o la anuló: es suya. Anularla aquí dejaría sin entregar, y sin avisar a nadie, un pedido pagado.
        if (mine?.status !== 'queued') return { fixed: true };
        if (!needed) return { cancelled: true };
        // ¿Corrigieron el ID mientras se comprobaba el anterior? Se empieza otra vez con el bueno.
        if (mine.reference !== row.reference) return { fixed: true };
        const target = await newTarget(row, c);
        if (target) {
            await retarget(c, target.orderNumber, row, target);
            return { fixed: true };
        }
        const cfg = await loadConfig(c);
        if (cfg.paused) return { hold: 'Las entregas automáticas están en pausa.' };
        if (!cfg.games[row.game].on) return { hold: `Las entregas automáticas de ${g.name} están apagadas.` };
        // No cabe ni con el día en cero: esperar a mañana no serviría de nada.
        if (pack.price_usd > cfg.dailyLimitUsd + 1e-6) {
            return { hold: `Cuesta ${usd(pack.price_usd)} y tu gasto máximo por día es ${usd(cfg.dailyLimitUsd)}: súbelo en «Entregas automáticas» y pulsa Reintentar, o hazla a mano.` };
        }
        const room = cfg.dailyLimitUsd - await spentToday(c);
        if (pack.price_usd > room + 1e-6) {
            // Las compras en curso apartan su precio máximo: si al terminar podría caber, se espera un momento.
            const paid = await spentToday(c, { reserve: false });
            if (paid + pack.price_usd <= cfg.dailyLimitUsd) return { wait: 'Esperando a que termine otra compra para no pasar el límite de hoy.' };
            return { hold: `Con esta compra se pasaría el límite de hoy (${usd(cfg.dailyLimitUsd)}; van ${usd(paid)}).` };
        }
        // El proveedor cobra el precio del momento: como mucho, lo que no deja pérdida ni pasa el límite del día.
        const cap = Math.min(Number(row.max_usd), Math.max(pack.price_usd, Math.floor(room * 100 + 1e-6) / 100));
        const request = v.tokens ? {
            payment_reference: row.reference, mode: 'receives', amount: product.total, gamepass_link: row.user_id, ...v.tokens, // cobra justo lo cotizado
        } : {
            game: g.api, package_id: row.package_id, user_id: row.user_id, ...serverField(row.game, row.server),
            payment_reference: row.reference, max_charge_usd: cap, allow_fallback: false, fallback_max_pct: 30,
        };
        await update(row, { status: 'sending', request, player_name: v.name || null, reason: null, sent_at: new Date(), next_at: inSeconds(LEASE_S) }, c);
        return { request };
    });
    if (sent.cancelled) return cancelRow(row);
    if (sent.fixed) return;
    if (sent.hold) return stop(row, 'held', sent.hold);
    if (sent.wait) return later(row, sent.wait, 20);
    notifyOrder(row.order_id);
    return send({ ...row, status: 'sending', request: sent.request, sent_at: new Date() }, true);
}

/** Envía la compra. `first` = seguro que aún no hay nada con esa referencia (un rechazo entonces prueba que no se compró). */
async function send(row, first) {
    const { http, data, ...from } = isGamepass(row.game) ? await orderGamepass(row.request) : await supplierCall('/store/api/order', row.request);
    if (http === 200) return applyStatus(row, http, data);
    // Tal cual lo dijo, para los registros de Railway (no añadimos el ID del jugador ni la clave).
    console.error('❌ EyadStore no aceptó la compra:', JSON.stringify({ http, error: data.error, code: data.code, message: data.message, ip: data.ip, help: data.help, no_order: data.no_order, ...from, reference: row.reference }).slice(0, 600));
    if (http === 0 || http >= 500 || http === 408 || http === 429) {
        // no_order: el proveedor asegura que no guardó ni cobró nada (p. ej. sin stock en ese momento).
        if (data.no_order === true) return later(row, supplierError(http, data, from), Math.min(300, Math.max(30, Number(data.retry_after_seconds) || 60)));
        return keepWaiting(row, { reason: supplierError(http, data, from) });
    }
    if (http !== 409 && (first || data.no_order === true)) {
        if (!from.plain) return stop(row, 'held', supplierError(http, data, from));
        // No contestó su API sino algo por delante: eso no prueba que no haya pedido. Se pregunta una vez por la referencia.
        const s = isGamepass(row.game) ? await gamepassStatus(row.reference, { timeoutMs: 30_000 })
            : await supplierCall('/store/api/order/status', { payment_reference: row.reference }, { timeoutMs: 30_000 });
        if (s.http === 200) return applyStatus(row, s.http, s.data);
        return stop(row, 'held', supplierError(http, data, from, s.http === 404 && !s.plain ? '' : `Antes de hacerla a mano, busca en EyadStore ${row.reference}.`));
    }
    return keepWaiting(row, { status: 'processing', reason: supplierError(http, data, from) }); // se averigua por la referencia
}

async function applyStatus(row, http, data) {
    if (http === 200 && data.status === 'completed') {
        await update(row, { status: 'completed', reason: null, finished_at: NOW, next_at: new Date(),
            supplier_order_id: data.order_id || row.supplier_order_id, charged_usd: data.charged_usd ?? row.charged_usd });
        await finishOrder(row.order_id);
        return warnLowBalance();
    }
    if (http === 200 && data.status === 'failed') {
        const why = data.no_order === true ? supplierError(http, data) : 'El proveedor no pudo entregarla.';
        const hint = data.no_order === true ? '' : AUTO_GAMES[row.game].failHint;
        return stop(row, data.no_order === true ? 'held' : 'failed', `${why} No te cobraron.${hint ? ` ${hint}` : ''}`);
    }
    // processing, unknown o algo que no conocemos: esperar.
    return keepWaiting(row, { status: 'processing', reason: data.status === 'unknown' ? 'El proveedor la está verificando.' : null,
        ...(data.order_id ? { supplier_order_id: String(data.order_id).slice(0, 80) } : {}), ...(data.charged_usd != null ? { charged_usd: data.charged_usd } : {}) });
}

/** Ya se envió: preguntar cómo va. Si el proveedor no la conoce, se repite la misma petición (misma referencia). */
async function stepSent(row) {
    const { http, data } = isGamepass(row.game) ? await gamepassStatus(row.reference, { timeoutMs: 30_000 })
        : await supplierCall('/store/api/order/status', { payment_reference: row.reference }, { timeoutMs: 30_000 });
    if (http === 200) return applyStatus(row, http, data);
    if (http === 404 && row.request && !row.supplier_order_id) {
        // No le quedó registrada. Se repite solo si todavía hace falta (el pedido sigue esperando y no hay pausa) y no ha
        // pasado un día: para entonces el equipo ya pudo hacerla a mano.
        if (sentAge(row) > GONE_MS) {
            return stop(row, await orderState(row.order_id) === 'processing' ? 'held' : 'cancelled', 'EyadStore nunca registró esta compra.');
        }
        if (await newTarget(row)) return keepWaiting(row, { reason: 'Se corrigió el ID: no se vuelve a enviar con el anterior.' });
        const needed = await stillNeeded(row), cfg = await loadConfig();
        if (needed && !cfg.paused && cfg.games[row.game].on) return send(row, false);
        return keepWaiting(row, { reason: !needed ? 'El pedido cambió: no se vuelve a enviar.'
            : cfg.paused ? 'En pausa: se enviará cuando las reanudes.'
            : `EyadStore no la tiene registrada y ${AUTO_GAMES[row.game].name} está apagado: se enviará cuando lo enciendas.` });
    }
    return keepWaiting(row);
}

/** Gastado hoy. `reserve`: suma también el máximo que podría costar lo que sigue en curso. */
export async function spentToday(db = pool, { reserve = true } = {}) {
    const r = await db.query(
        `SELECT COALESCE(SUM(COALESCE(charged_usd, ${reserve ? "(request->>'max_charge_usd')::numeric, max_usd" : '0'})), 0) AS s FROM supplier_orders
          WHERE status IN ('sending', 'processing', 'completed') AND simulated = $1
            AND sent_at >= (date_trunc('day', NOW() AT TIME ZONE 'America/Lima') AT TIME ZONE 'America/Lima')`, [supplierMode() === 'sim']);
    return Number(r.rows[0].s);
}

/* ── Al llegar la recarga ──────────────────────────────────────────────────── */

/** Lo que le falta al cliente: ni llegó solo, ni lo entregó el equipo. `items` { id, quantity, done } · `rows` de la más vieja a la última. */
export const missingOf = (items, rows) => items.filter((it) => {
    const rs = rows.filter((r) => r.item_id === it.id);
    return !(it.done || allByHand(rs) || new Set(rs.filter((r) => DONE.includes(r.status)).map((r) => r.unit)).size >= it.quantity);
});

const finishing = new Map();
/** Todo el pedido listo → «Entregado». Una parte → aviso en el chat y el equipo termina el resto.
 *  `whyLeft`: por qué no salió todavía lo que falta (gifts.js → whatIsLeft).
 *  De uno en uno por pedido: si dos entregas llegan a la vez, la segunda espera y mira cómo quedó. */
export function finishOrder(orderId, whyLeft) {
    const turn = (finishing.get(orderId) ?? Promise.resolve()).catch(() => {}).then(() => finishNow(orderId, whyLeft));
    finishing.set(orderId, turn);
    const done = () => { if (finishing.get(orderId) === turn) finishing.delete(orderId); };
    turn.then(done, done);
    return turn;
}
/** ¿De verdad no falta nada? Para `applyOrderStatus({ ready })`: se mira con el pedido bloqueado. */
export const nothingLeft = (orderId) => async (db) => !missingOf(
    (await db.query('SELECT id, quantity, done_at IS NOT NULL AS done FROM order_items WHERE order_id = $1', [orderId])).rows,
    (await db.query('SELECT item_id, unit, status FROM supplier_orders WHERE order_id = $1 ORDER BY id', [orderId])).rows).length;
async function finishNow(orderId, whyLeft) {
    const o = (await pool.query("SELECT id, order_id, status, lang, proof_key, delivered_at, form_data->>'name' AS name FROM orders WHERE id = $1", [orderId])).rows[0];
    if (!o) return;
    const items = (await pool.query('SELECT id, product_id, name, quantity, done_at IS NOT NULL AS done FROM order_items WHERE order_id = $1 ORDER BY id', [orderId])).rows;
    const rows = (await pool.query('SELECT id, item_id, unit, status, supplier, created_at, info FROM supplier_orders WHERE order_id = $1 ORDER BY id', [orderId])).rows;
    const giftItem = (id) => isGift(items.find((it) => it.id === id)?.product_id);
    const claim = async () => (await pool.query(
        "UPDATE supplier_orders SET announced_at = NOW() WHERE order_id = $1 AND status = 'completed' AND announced_at IS NULL RETURNING id, item_id, created_at, finished_at, info", [orderId])).rows;
    if (o.status !== 'processing') {
        // Alguien cambió el pedido con la compra en curso y la recarga llegó igual. (Si lo entregó este mismo motor, la
        // recarga llegó ANTES de la entrega: no hay nada que avisar.)
        const byHand = o.status === 'delivered';
        // (Un regalo que el equipo envió a mano desde su panel, después de marcarlo aquí, es ese mismo envío: tampoco.)
        const late = (await claim()).filter((r) => !byHand || (r.finished_at > o.delivered_at && !r.info?.byHand));
        if (late.length) {
            const gift = giftItem(late[0].item_id);
            await alertRow({ order_id: o.id, item_id: late[0].item_id }, 'late', byHand
                ? `Ya lo habías marcado Entregado. Si también ${gift ? 'lo enviaste' : 'la hiciste'} a mano, el cliente ${gift ? 'lo' : 'la'} recibió dos veces.`
                : `El pedido ya no estaba en «Pagado · por entregar», pero ${gift ? 'el regalo sí le llegó al cliente' : 'la recarga sí llegó a la cuenta del cliente'}.`);
        }
        return;
    }
    // Faltan compras en curso: se avisa todo junto. Un regalo que va a esperar (48 h de amistad, cupo de Fortnite) no
    // retrasa el aviso de lo que ya llegó.
    const waits = (r) => r.supplier === 'gift' && r.status === 'processing'
        && (Date.now() - new Date(r.created_at).getTime() > 10 * 60_000 || Date.parse(r.info?.readyAt ?? '') > Date.now() + 10 * 60_000);
    if (rows.some((r) => LIVE.includes(r.status) && !waits(r))) return;
    // Se había marcado Entregado con la compra en curso, se reabrió y la recarga llegó igual: pudo recibirla dos veces.
    const warnTwice = async (claimed) => {
        const r = claimed.find((x) => o.delivered_at && !x.info?.byHand && x.created_at < o.delivered_at && x.finished_at > o.delivered_at);
        const gift = r && giftItem(r.item_id);
        if (r) await alertRow({ order_id: o.id, item_id: r.item_id }, 'late', `Ya lo habías marcado Entregado antes. Si también ${gift ? 'lo enviaste' : 'la hiciste'} a mano, el cliente ${gift ? 'lo' : 'la'} recibió dos veces.`);
    };
    const missing = missingOf(items, rows);
    if (!missing.length) {
        // La foto «¡REGALO ENVIADO!», si el panel de regalos la da: va con el aviso de entrega.
        const stored = o.proof_key ? await giftReceipts(o.id) : [];
        // La foto puede tardar varios segundos y en ese rato el equipo pudo deshacer una entrega: se mira otra vez al guardar.
        const applied = await applyOrderStatus({ id: o.id, from: 'processing', onlyFrom: 'processing', status: 'delivered', stored, auto: true, ready: nothingLeft(o.id) });
        if (!applied) {
            dropReceipts(stored);
            if ((await pool.query('SELECT status FROM orders WHERE id = $1', [o.id])).rows[0]?.status === 'processing') return finishNow(orderId, whyLeft);
        }
        await warnTwice(await claim());
        applied?.announce();
        if (applied) console.log(`🤖 Pedido #${o.order_id} entregado solo`);
        return;
    }
    const fresh = await claim();
    await warnTwice(fresh);
    const came = items.filter((it) => !missing.includes(it) && fresh.some((f) => f.item_id === it.id));
    if (came.length && o.proof_key) {
        // Los Robux de un Gamepass comprado todavía no están en su cuenta: Roblox los acredita unos 5 días después.
        const pass = came.filter((it) => isGamepass(autoProduct(it.product_id)?.game)).map((it) => lit(it.name)).join(', ');
        const gifts = came.filter((it) => isGift(it.product_id)).map((it) => lit(it.name)).join(', ');
        const here = came.filter((it) => !isGift(it.product_id) && !isGamepass(autoProduct(it.product_id)?.game)).map((it) => lit(it.name)).join(', ');
        const alone = missing.every((it) => rows.some((r) => r.item_id === it.id && LIVE.includes(r.status))); // lo que falta son regalos en espera
        const left = alone && whyLeft ? await whyLeft(o, missing.map((it) => it.id)).then(async (w) => (w && await w.claim() ? w.text : null))
            .catch((err) => { console.error('❌ Regalos (qué falta):', err.message); return null; }) : null;
        const off = !alone && offHoursInfo(o.lang); // lo que falta lo hace una persona
        const body = o.lang === 'EN'
            ? [gifts && `🎁 *Already sent as a gift:* ${gifts}. Accept it in Fortnite.`, here && `🎉 *Already in your account:* ${here}.`, pass && `🎟️ *We bought your Gamepass* (${pass}): Roblox credits those Robux in *about 5 days*.`,
               left ? left : alone ? 'What\'s left goes out on its own as soon as Fortnite allows it: we\'ll let you know here.' : off ? `We'll get back to the rest of your order ${bold(off.when)}, as soon as we open, and let you know here.` : "We're working on the rest of your order and will let you know here."]
            : [gifts && `🎁 *Ya te enviamos como regalo:* ${gifts}. Acéptalo en Fortnite.`, here && `🎉 *Ya está en tu cuenta:* ${here}.`, pass && `🎟️ *Ya compramos tu Gamepass* (${pass}): Roblox te acredita esos Robux en *unos 5 días*.`,
               left ? left : alone ? 'Lo que falta sale solo apenas Fortnite lo permita: te avisamos aquí.' : off ? `Seguimos con el resto de tu pedido ${bold(off.when)}, apenas abramos, y te avisamos aquí.` : 'Seguimos con el resto de tu pedido y te avisamos aquí.'];
        await addMessage(o.id, { sender: 'admin', kind: 'text', meta: { auto: 'partial' }, body: body.filter(Boolean).join('\n\n') });
    }
    notifyOrder(o.id);
    // Lo que falló ya tuvo su propio aviso; esto es para lo que nunca iba a entregarse solo.
    const manual = missing.filter((it) => !rows.some((r) => r.item_id === it.id));
    if (fresh.length && manual.length) {
        alertAdmins(adminTexts.auto({ dbId: o.id, orderId: o.order_id, name: o.name, kind: 'partial',
            product: manual.map((i) => nameWithRegion({ id: i.product_id, name: i.name })).join(', '), reason: 'El resto ya se entregó solo.' }));
    }
}

/* ── Motor ─────────────────────────────────────────────────────────────────── */

let running = false, again = false;

/** Avanza las compras pendientes. Exportado para las pruebas. */
export async function tick() {
    const mode = supplierMode();
    if (mode === 'off') return 0;
    const due = await pool.query(
        `UPDATE supplier_orders SET next_at = NOW() + INTERVAL '${LEASE_S} seconds', attempts = attempts + 1
          WHERE id IN (SELECT id FROM supplier_orders WHERE status IN ('queued', 'sending', 'processing') AND supplier <> 'gift' AND simulated = $1 AND next_at <= NOW()
                        ORDER BY next_at LIMIT 6 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [mode === 'sim']);
    await Promise.all(due.rows.map(async (row) => {
        try {
            await (row.status === 'queued' ? stepQueued(row) : stepSent(row));
        } catch (err) {
            console.error(`❌ Entrega automática ${row.reference}:`, err.message);
            await pool.query('UPDATE supplier_orders SET next_at = $2 WHERE id = $1', [row.id, inSeconds(30)]).catch(() => {});
        }
    }));
    // Recargas que llegaron pero cuyo aviso no salió (p. ej. el servidor se reinició en ese momento).
    const left = await pool.query("SELECT DISTINCT order_id FROM supplier_orders WHERE status = 'completed' AND supplier <> 'gift' AND announced_at IS NULL AND simulated = $1 LIMIT 20", [mode === 'sim']);
    for (const r of left.rows) await finishOrder(r.order_id).catch((err) => console.error('❌ Entrega automática (aviso):', err.message));
    return due.rows.length;
}

export function kick() {
    if (running) { again = true; return; }
    running = true;
    (async () => {
        do { again = false; await tick(); } while (again);
    })().catch((err) => console.error('❌ Entregas automáticas:', err.message)).finally(() => { running = false; });
}

const NO_KEY = 'Se quitó la clave con esta compra en curso: ya nadie la consulta. Revisa en EyadStore si llegó antes de hacerla a mano.';

/** Se quitó la clave con compras pendientes: lo que no salió queda para el equipo, y de lo enviado se avisa (una vez al
 *  día) para que lo revise en EyadStore. Así nada se queda esperando en silencio. */
export async function closeOrphans() {
    const held = await pool.query(
        `UPDATE supplier_orders SET status = 'held', reason = 'Se quitó la clave de EyadStore antes de comprarla.', finished_at = NOW(), updated_at = NOW()
          WHERE status = 'queued' AND supplier <> 'gift' AND NOT simulated RETURNING *`);
    const sent = await pool.query(
        `UPDATE supplier_orders SET alerted_at = NOW(), reason = $2
          WHERE status = ANY($1) AND supplier <> 'gift' AND NOT simulated
            AND (reason IS DISTINCT FROM $2 OR alerted_at IS NULL OR alerted_at < NOW() - INTERVAL '24 hours') RETURNING *`, [SENT, NO_KEY]);
    for (const row of [...held.rows, ...sent.rows]) {
        if (await orderState(row.order_id) !== 'processing') continue;
        await alertRow(row, row.status === 'held' ? 'held' : 'slow', row.status === 'held' ? row.reason : `${NO_KEY} Referencia ${row.reference}.`);
    }
    return held.rows.length + sent.rows.length;
}

export function startAutoDelivery() {
    const mode = supplierMode();
    if (mode === 'off') {
        const check = () => closeOrphans().catch((err) => console.error('❌ Entregas automáticas (sin clave):', err.message));
        check();
        setInterval(check, 3600_000).unref();
        return;
    }
    console.log(mode === 'sim' ? '🧪 Entregas automáticas SIMULADAS (no se compra nada)' : '🤖 Entregas automáticas listas');
    restoreCatalog().catch((err) => console.error('❌ Entregas automáticas (precios guardados):', err.message)).finally(() => {
        kick();
        setInterval(kick, 5_000).unref();
    });
}
