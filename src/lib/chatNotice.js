// Avisos al cliente de que le escribimos en el chat (o de que hace falta otro QR de TikTok): push a su celular y, si no le
// llegó, un correo (como mucho uno cada 30 min). Si parecía tener la página abierta se comprueba un rato después: si sigue
// sin leer (la cerró, cambió de app o perdió la señal), sale entonces. La cita se guarda en el pedido (chat_notice_at): un
// reinicio no la pierde.
import pool from '../db.js';
import { sendEmail } from '../services/email.service.js';
import { chatMessageEmail, tiktokAgainEmail } from '../emails/templates.js';
import { plainChat } from './chatFormat.js';
import { trackUrl } from '../controllers/orders.controller.js';
import { pushToOrder, customerTexts } from './push.js';

const AWAY_MS = 90_000;
const RECHECK_MIN = 2;
const GAP_MIN = 30;

/** @param {{ text?: string, fmt?: boolean, auto?: boolean, image?: boolean, pushText?: string }} sent mensaje que se acaba de guardar */
export async function notifyCustomer(order, sent) {
    const lang = order.lang === 'EN' ? 'EN' : 'ES';
    const pushed = await pushToOrder(order.id, customerTexts.message({ orderId: order.order_id, token: order.access_token, text: sent.pushText || (sent.fmt ? plainChat(sent.text, !!sent.auto) : sent.text), image: sent.image, lang }));
    if (!pushed) await mailSoon(order);
}

/** Monedas de TikTok: hace falta otro QR (`push`: customerTexts.tiktokAgain o tiktokOther). Si no le llega, su pedido queda parado. */
export async function notifyQrAgain(order, push) {
    if (!await pushToOrder(order.id, push)) await mailSoon(order);
}

/** Sin push: el correo sale ya o, si parecía tener la página abierta, cuando se compruebe que no lo leyó. */
async function mailSoon(order) {
    const away = !order.customer_seen_at || Date.now() - new Date(order.customer_seen_at).getTime() > AWAY_MS;
    if (away) await mailUnread(order.id);
    else await pool.query(`UPDATE orders SET chat_notice_at = COALESCE(chat_notice_at, NOW() + make_interval(mins => $2)) WHERE id = $1`, [order.id, RECHECK_MIN]);
}

/** Correo con lo último que no ha leído ni recibido por correo: un mensaje del equipo o que hace falta otro QR de TikTok (si
 *  sigue haciendo falta: aún no tocó «Estoy listo»). Devuelve si lo mandó. */
async function mailUnread(id) {
    const r = await pool.query(
        `SELECT o.order_id, o.lang, o.user_email, o.access_token, o.chat_emailed_at, o.form_data->>'name' AS name, m.body, m.kind, m.auto, m.fmt, m.username,
                (o.chat_emailed_at > NOW() - make_interval(mins => $2)) AS too_soon,
                EXISTS (SELECT 1 FROM order_messages a WHERE a.order_id = o.id AND a.id > o.customer_seen_msg AND a.sender = 'admin' AND a.kind IN ('text', 'image') AND a.meta->>'auto' IS NULL) AS wrote
           FROM orders o JOIN LATERAL (
                SELECT body, kind, meta->>'auto' AS auto, meta->>'fmt' AS fmt, (SELECT details->>'gameName' FROM order_items WHERE order_id = o.id ORDER BY id LIMIT 1) AS username
                  FROM order_messages
                 WHERE order_id = o.id AND id > o.customer_seen_msg
                   AND ((sender = 'admin' AND kind IN ('text', 'image')
                         AND (COALESCE(meta->>'auto', 'via_account') = 'via_account'
                              OR (meta->>'auto' IN ('gift_add', 'hand_done') AND o.status = 'processing'))) -- los automáticos, no; salvo los que le piden hacer algo o le dicen que ya tiene una parte, si sigue en curso
                        OR (kind = 'status' AND body IN ('tt_again', 'tt_other') AND o.status = 'processing'
                            AND id = (SELECT MAX(s.id) FROM order_messages s WHERE s.order_id = o.id AND s.kind = 'status' AND s.body <> 'tt_user')))
                   AND created_at > GREATEST(COALESCE(o.chat_emailed_at, '-infinity'), NOW() - INTERVAL '24 hours')
                 ORDER BY id DESC LIMIT 1) m ON TRUE
          WHERE o.id = $1 AND o.access_token IS NOT NULL`, [id, GAP_MIN]);
    const o = r.rows[0];
    if (!o) { await pool.query('UPDATE orders SET chat_notice_at = NULL WHERE id = $1', [id]); return false; } // ya lo leyó
    if (o.too_soon) { // se le escribió hace poco: se vuelve a mirar cuando toque
        await pool.query(`UPDATE orders SET chat_notice_at = chat_emailed_at + make_interval(mins => $2) WHERE id = $1`, [id, GAP_MIN]);
        return false;
    }
    // Se reserva antes de enviar: dos mensajes casi a la vez no mandan dos correos.
    const claim = await pool.query(
        `UPDATE orders SET chat_emailed_at = NOW(), chat_notice_at = NULL
          WHERE id = $1 AND (chat_emailed_at IS NULL OR chat_emailed_at < NOW() - make_interval(mins => $2)) RETURNING id`, [id, GAP_MIN]);
    if (!claim.rowCount) return false;
    const to = { orderId: o.order_id, name: o.name || '', lang: o.lang === 'EN' ? 'EN' : 'ES', trackUrl: trackUrl(o.access_token) };
    const mail = o.kind === 'status' ? tiktokAgainEmail({ ...to, user: o.username, other: o.body === 'tt_other', wrote: o.wrote })
        : chatMessageEmail({ ...to, text: o.body || '', image: o.kind === 'image', auto: !!o.auto, fmt: !!o.fmt });
    try {
        await sendEmail(o.user_email, mail.subject, mail.html);
    } catch (err) {
        // No salió: se libera la reserva y se reintenta en 5 min.
        await pool.query(`UPDATE orders SET chat_emailed_at = $2, chat_notice_at = NOW() + INTERVAL '5 minutes' WHERE id = $1`, [id, o.chat_emailed_at]);
        throw err;
    }
    console.log(`📧 Aviso de mensaje del pedido #${o.order_id} enviado al cliente`);
    return true;
}

/** Citas vencidas: ¿ya leyó? Si no, el correo. Se llama cada medio minuto desde app.js. */
export async function sweepChatNotices() {
    const due = await pool.query(
        `UPDATE orders SET chat_notice_at = NOW() + INTERVAL '5 minutes'
          WHERE id IN (SELECT id FROM orders WHERE chat_notice_at <= NOW() ORDER BY chat_notice_at LIMIT 20 FOR UPDATE SKIP LOCKED)
      RETURNING id`);
    let sent = 0;
    for (const { id } of due.rows) {
        try { if (await mailUnread(id)) sent += 1; } catch (err) { console.error('❌ Aviso de chat al cliente:', err?.message || err); }
    }
    return sent;
}
