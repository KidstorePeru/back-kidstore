// Recordatorio de la reseña (dic 2026): uno solo por pedido, al día siguiente de la entrega, por aviso al celular o, si no
// tiene, por correo. En el pedido: review_ask_at = cuándo toca (NULL = ninguno pendiente) · review_asked_at = cuándo salió ·
// review_declined_at = el cliente dijo que no quiere dejarla. Los pedidos entregados antes de esto no tienen cita: a esos
// no se les escribe.
import pool from '../db.js';
import { sendEmail } from '../services/email.service.js';
import { reviewAskEmail } from '../emails/templates.js';
import { trackUrl } from '../controllers/orders.controller.js';
import { clubState } from './club.js';
import { directModes } from './paymentProof.js';
import { pushToOrder, customerTexts } from './push.js';
import { isClosing } from './shutdown.js';

const HOUR = 3600_000, DAY = 24 * HOUR;
const LIMA = 5 * HOUR; // Perú va 5 horas detrás de UTC todo el año
/** Se manda a la hora en que se entregó, pero nunca antes de las 11 a. m. ni después de las 8 p. m. (hora de Lima). */
const FROM = 11 * HOUR, TO = 20 * HOUR;
/** Pasados estos días de la entrega ya no se pregunta. */
const GIVE_UP_DAYS = 14;
/** Al mismo cliente, como mucho un recordatorio en estos días, aunque compre varias veces. */
const PER_CUSTOMER_DAYS = 7;

/** Días de espera: lo que se activa o se acredita después de entregar necesita más tiempo. */
export const askDays = ({ modes = [], clubCode = false } = {}) =>
    (modes.includes('pass') ? 6 // Roblox acredita los Robux del Gamepass en unos 5 días
        : clubCode ? 3 // lo canjea él, cuando quiera
        : modes.includes('key') ? 2 // el link de Nitro vale 24 h
        : 1);

/** Cuándo recordárselo si se entrega en `from`: `days` días después, a una hora razonable. */
export function askAt(from, days = 1) {
    const local = from - LIMA, midnight = Math.floor(local / DAY) * DAY;
    return new Date(midnight + days * DAY + Math.min(Math.max(local - midnight, FROM), TO) + LIMA);
}

/** ¿Es hora de escribirle? Si el servidor estuvo caído, un recordatorio atrasado no sale de madrugada. */
export function askTime(now = Date.now()) {
    const hour = new Date(now - LIMA).getUTCHours();
    return hour >= 10 && hour < 22;
}

/** Pedido recién entregado: deja la cita, si aún no se le recordó, no dijo que no y no hay reseña. */
export async function scheduleReviewAsk(orderId, db = pool) {
    const items = await db.query('SELECT product_id FROM order_items WHERE order_id = $1', [orderId]);
    const ids = items.rows.map((i) => i.product_id);
    const club = await clubState(orderId, ids, db);
    await db.query(
        `UPDATE orders SET review_ask_at = $2
          WHERE id = $1 AND status = 'delivered' AND proof_key IS NOT NULL AND access_token IS NOT NULL
            AND review_asked_at IS NULL AND review_declined_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM order_reviews rv WHERE rv.order_id = orders.id)`,
        [orderId, askAt(Date.now(), askDays({ modes: directModes(ids), clubCode: !!club?.byCode }))]);
}

/** «Ahora no» / «sin reseña»: no se le vuelve a pedir. */
export const declineReview = (orderId, db = pool) => db.query(
    `UPDATE orders SET review_declined_at = COALESCE(review_declined_at, NOW()), review_ask_at = NULL WHERE id = $1`, [orderId]);

/**
 * Toma la siguiente cita vencida y decide: sale (`send`), se deja para mañana (su chat está reabierto, o nos escribió después
 * de la entrega hace menos de 2 días o nadie lo ha leído: puede ser un reclamo) o se descarta (ya hay reseña, dijo que no, se le escribió hace poco…). De una en una: así dos pedidos
 * del mismo cliente no le mandan dos correos.
 */
const NEXT = `
    WITH due AS (SELECT id FROM orders WHERE review_ask_at <= NOW() ORDER BY review_ask_at LIMIT 1 FOR UPDATE SKIP LOCKED),
    look AS (
        SELECT o.id,
               (o.status <> 'delivered' OR o.review_asked_at IS NOT NULL OR o.review_declined_at IS NOT NULL
                OR COALESCE(o.delivered_at, o.updated_at) < NOW() - make_interval(days => $1)
                OR EXISTS (SELECT 1 FROM order_reviews rv WHERE rv.order_id = o.id)
                OR EXISTS (SELECT 1 FROM orders x LEFT JOIN order_reviews xr ON xr.order_id = x.id
                            WHERE LOWER(x.user_email) = LOWER(o.user_email) AND x.id <> o.id
                              AND GREATEST(x.review_asked_at, xr.created_at) > NOW() - make_interval(days => $2))) AS gone,
               (o.chat_state IS NOT DISTINCT FROM 'open' OR (o.received_at IS NULL AND EXISTS (
                    SELECT 1 FROM order_messages m WHERE m.order_id = o.id AND m.sender = 'customer' AND m.kind IN ('text', 'image')
                       AND m.created_at > o.delivered_at AND (m.id > o.admin_seen_msg OR m.created_at > NOW() - INTERVAL '48 hours')))) AS busy
          FROM orders o JOIN due USING (id))
    UPDATE orders o
       SET review_ask_at   = CASE WHEN l.busy AND NOT l.gone THEN NOW() + INTERVAL '1 day' END,
           review_asked_at = CASE WHEN l.gone OR l.busy THEN o.review_asked_at ELSE NOW() END
      FROM look l WHERE o.id = l.id
    RETURNING o.id, o.order_id, o.user_email, o.lang, o.access_token, o.form_data->>'name' AS name, NOT (l.gone OR l.busy) AS send`;

async function remind(o, now) {
    const lang = o.lang === 'EN' ? 'EN' : 'ES';
    // Con el celular apagado, el aviso espera como mucho hasta las 10 p. m.: si no, le sonaba de madrugada.
    const ttl = Math.max(600, Math.floor((22 * HOUR - ((now - LIMA) % DAY)) / 1000));
    if (await pushToOrder(o.id, customerTexts.reviewAsk({ orderId: o.order_id, token: o.access_token, lang }), { ttl }) > 0) return;
    const items = await pool.query('SELECT product_id, name, quantity FROM order_items WHERE order_id = $1 ORDER BY id', [o.id]);
    const mail = reviewAskEmail({ orderId: o.order_id, name: o.name || '', items: items.rows, lang, trackUrl: trackUrl(o.access_token) });
    await sendEmail(o.user_email, mail.subject, mail.html);
}

/** Recordatorios que ya tocan. Se llama cada pocos minutos desde app.js. Devuelve cuántos salieron. */
export async function sweepReviewAsks(now = Date.now()) {
    if (!askTime(now)) return 0;
    let sent = 0;
    for (let i = 0; i < 25 && !isClosing(); i++) {
        const o = (await pool.query(NEXT, [GIVE_UP_DAYS, PER_CUSTOMER_DAYS])).rows[0];
        if (!o) break;
        if (!o.send) continue;
        try {
            await remind(o, now);
            sent += 1;
        } catch (err) {
            // No salió: se vuelve a intentar en media hora.
            await pool.query(`UPDATE orders SET review_asked_at = NULL, review_ask_at = NOW() + INTERVAL '30 minutes' WHERE id = $1`, [o.id]);
            console.error(`❌ Recordatorio de reseña del pedido #${o.order_id}:`, err?.message || err);
            break; // seguramente falla el correo: los demás esperan a la próxima vuelta
        }
    }
    return sent;
}
