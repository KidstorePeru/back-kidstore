// Regalos de la tienda de Fortnite: reglas y datos que comparten el motor (gifts.js), las recargas (autoDelivery.js) y los
// mensajes. Aquí no se llama a ninguna API.
import pool from '../db.js';
import { giftReady } from './giftApi.js';
import { cleanLine, isBlank } from './cleanText.js';
import { deliveryKind } from './paymentProof.js';

export const GIFT_GAME = 'fngift';
const LIVE = ['queued', 'sending', 'processing'];
/** Soles por cada 100 pavos. El mismo de la web: front/src/data/fortnite.ts (PEN_PER_100_VBUCKS). */
export const PEN_PER_100 = 1.30;
export const isGift = (productId) => /^v2:\/[0-9a-f]+$/i.test(String(productId || ''));
/** Los regalos de la tienda que quedaban cuando el equipo ya había entregado lo demás (`done`, lib/handDelivery.js): al pasar el
 *  pedido a «Entregado» son la novedad, salvo los que ya se le avisaron (`told`). Vacío si no es ese caso. */
export const lateGifts = (items) => { const rest = items.some((i) => i.done) ? items.filter((i) => !i.done) : []; return rest.every((i) => isGift(i.product_id ?? i.id)) ? rest.filter((i) => !i.told) : []; };
/** `told` de cada línea (`oi`): de ese regalo ya se le avisó antes de cerrar el pedido (el que lo cierra se anota después). */
export const TOLD_SQL = `COALESCE((SELECT bool_and(COALESCE(s.announced_at < d.delivered_at, FALSE)) FROM supplier_orders s JOIN orders d ON d.id = s.order_id
    WHERE s.item_id = oi.id AND s.status = 'completed'), FALSE)`;

/** Plataformas del nombre, como las llama la API → como las ve la gente. */
export const PLATFORMS = { epic: 'Epic Games', psn: 'PlayStation', xbl: 'Xbox' };
export function giftPlatform(raw) {
    const s = String(raw || '').trim();
    return /^(psn?\b|play\s?station)/i.test(s) ? 'psn' : /^(xbl|xbox)/i.test(s) ? 'xbl' : 'epic';
}
/** El nombre del jugador, limpio, o null si no puede ser uno. (32 letras y números = su identificador de Epic.) */
export function giftPlayer(raw) {
    const s = cleanLine(typeof raw === 'string' ? raw : '', 60);
    return s.length < 2 || s.length > 40 || isBlank(s) ? null : s;
}
export const isPlayerId = (s) => /^[0-9a-f]{32}$/i.test(s || '');

/** A quién va el regalo de esa línea. La plataforma sale SOLO de la línea: la del pedido puede ser de otro juego. */
export function giftTarget(details, form) {
    const raw = String(details?.gameName ?? details?.user ?? form?.epicUser ?? '');
    return { player: giftPlayer(raw), platform: giftPlatform(details?.platform), raw: raw.slice(0, 300) };
}
export const sameGiftTarget = (a, b) => a.platform === b.platform && (a.player || '').toLowerCase() === (b.player || '').toLowerCase();

/** ¿Lo que pagó por esa línea cubre los pavos que cuesta hoy? El precio de la línea (en soles) lo manda el navegador, y en
 *  dólares además hay que mirar el total: se reparte entre los productos y se le quita la comisión de PayPal. */
export function paidEnough({ price, currency, total, sum, method, rate = 3.5 }, vbucks) {
    const need = (vbucks / 100) * PEN_PER_100, own = Number(price), all = Number(total);
    if (!(own > 0) || own + 0.02 < need) return false;
    if (currency !== 'USD') return all + 0.05 >= sum;
    const net = String(method).toLowerCase() === 'paypal' ? all * 0.946 - 0.30 : all;
    return sum > 0 && net * (own / sum) * rate >= need * 0.9;
}

/* ── Interruptor del panel (empieza apagado) ───────────────────────────────── */
export async function giftConfig(db = pool) {
    const r = await db.query("SELECT value FROM supplier_config WHERE key = 'gifts'");
    return { on: r.rows[0]?.value?.on === true };
}
/** ¿Se piden solos los regalos nuevos? (Los que ya se pidieron se siguen hasta el final aunque se apague.) */
export const giftsOn = async (db = pool) => giftReady() && (await giftConfig(db)).on;

/** ¿Se pediría solo ese regalo al confirmar el pago? `rs`: sus filas, de la más vieja a la última. */
export const wouldGift = (rs) => !rs.length || rs.at(-1).status === 'cancelled';

/** Por qué no se puede pedir solo ese regalo, o null. */
export function giftProblem(it, o, items) {
    const t = giftTarget(it.details, o.form_data);
    if (it.quantity > 1) return `Son ${it.quantity} unidades del mismo objeto y Fortnite solo deja tenerlo una vez: pregúntale al cliente para quién es cada uno y envíalos a mano.`;
    if (!t.player) return 'El usuario de Fortnite que escribió no es válido: pídeselo al cliente por el chat y corrígelo.';
    const twin = items.find((x) => x.id < it.id && x.product_id === it.product_id && sameGiftTarget(giftTarget(x.details, o.form_data), t));
    return twin ? 'Ese mismo objeto ya va en este pedido para el mismo jugador y Fortnite solo deja tenerlo una vez: pregúntale para quién es.' : null;
}

/** ¿TODOS los regalos de ese pedido salen (o saldrán) solos? Entonces los mensajes no hablan de agregar «a cualquiera de
 *  nuestros bots»: enseguida le llega qué cuenta agregar. Con un pase (también es un regalo, pero va a mano), no. */
export async function giftsGoAlone(orderId, db = pool) {
    if (!(await giftsOn(db))) return false;
    const o = (await db.query('SELECT form_data, delivered_at, refunded_at FROM orders WHERE id = $1', [orderId])).rows[0];
    if (!o || o.delivered_at || o.refunded_at) return false; // reabierto: ahí lo decide el equipo (queueGifts)
    const all = (await db.query('SELECT id, product_id, quantity, details FROM order_items WHERE order_id = $1 AND done_at IS NULL ORDER BY id', [orderId])).rows, items = all.filter((i) => isGift(i.product_id));
    if (all.some((i) => !isGift(i.product_id) && deliveryKind([i.product_id]) === 'gift')) return false;
    const past = items.length ? (await db.query("SELECT item_id, status FROM supplier_orders WHERE order_id = $1 AND supplier = 'gift' ORDER BY id", [orderId])).rows : [];
    return items.length > 0 && items.every((it) => {
        const rs = past.filter((r) => r.item_id === it.id);
        return LIVE.includes(rs.at(-1)?.status) || (wouldGift(rs) && !giftProblem(it, o, items));
    });
}

const FRIEND_MS = 48 * 3600_000;
/** ¿El objeto sale de la tienda antes de poder enviárselo? Con la amistad hecha manda la fecha del panel; si todavía falta,
 *  las 48 horas contarían desde ahora. Sin las dos fechas no se sabe: false. `goes`: el pedido lleva varios y este sale ya (la
 *  amistad que falta es para otro). Igual que front/src/lib/autoOrders.ts. */
export function tooLate({ friend, readyAt, leaves, goes } = {}, now = Date.now()) {
    if (goes) return false;
    const from = friend === 'waiting_friendship' ? Date.parse(readyAt ?? '') : ['not_added', 'pending_acceptance'].includes(friend) ? now + FRIEND_MS : NaN;
    return from >= Date.parse(leaves ?? '');
}

/* ── Fechas ────────────────────────────────────────────────────────────────── */
const DAY = 86_400_000, LIMA = 5 * 3600_000;
/** La tienda de Fortnite cambia a las 00:00 UTC (7 p. m. de Perú): cuándo empezó la de ahora. */
export const shopDay = (now = Date.now()) => Math.floor(now / DAY) * DAY;
const DAYS = { ES: ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'], EN: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] };
const MONTHS = { ES: ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'],
    EN: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'] };
/** «hoy a las 3:15 p. m.» · «mañana a la 1:00 a. m.» · «el sábado 26 de diciembre a las 7:00 p. m.» (hora de Perú) */
export function limaWhen(at, lang = 'ES', now = Date.now()) {
    const EN = lang === 'EN', d = new Date(new Date(at).getTime() - LIMA);
    const days = Math.floor((d.getTime()) / DAY) - Math.floor((now - LIMA) / DAY), h = d.getUTCHours(), m = String(d.getUTCMinutes()).padStart(2, '0');
    const hour = `${h % 12 || 12}:${m} ${EN ? (h < 12 ? 'AM' : 'PM') : h < 12 ? 'a. m.' : 'p. m.'}`;
    const day = days === 0 ? (EN ? 'today' : 'hoy') : days === 1 ? (EN ? 'tomorrow' : 'mañana') : days === -1 ? (EN ? 'yesterday' : 'ayer')
        : EN ? `on ${DAYS.EN[d.getUTCDay()]}, ${MONTHS.EN[d.getUTCMonth()]} ${d.getUTCDate()}` : `el ${DAYS.ES[d.getUTCDay()]} ${d.getUTCDate()} de ${MONTHS.ES[d.getUTCMonth()]}`;
    return EN ? `${day} at ${hour}` : `${day} ${h % 12 === 1 ? 'a la' : 'a las'} ${hour}`;
}
