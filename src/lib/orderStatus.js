// Cambio de estado de un pedido (dic 2026): lo usan el panel (admin.controller.js) y las entregas automáticas
// (autoDelivery.js), así el cliente recibe exactamente los mismos avisos en los dos casos.
import pool from '../db.js';
import { sendEmail } from '../services/email.service.js';
import { orderStatusEmail } from '../emails/templates.js';
import { deleteObject } from './storage.js';
import { askedKind, CLUB_CODE_PRODUCT, clubCodeOption, directModes } from './paymentProof.js';
import { deliveredExtras } from './netInvite.js';
import { offHoursInfo } from './hours.js';
import { giftsGoAlone, isGift, lateGifts, TOLD_SQL } from './giftRules.js';
import { trackUrl } from '../controllers/orders.controller.js';
import { addMessage, purgeAccess, withLockedOrder, FINAL_STATUSES } from './chat.js';
import { activationLinkText } from './activationLink.js';
import { clubRedeemUrl, lastClubCodes } from './club.js';
import { notifyOrder } from './chatBus.js';
import { addAutoMessage } from './chatAuto.js';
import { pushToOrder, customerTexts } from './push.js';
import { amountText } from './money.js';
import { scheduleReviewAsk } from './reviewAsk.js';
import { qrWasSent, tiktokState } from './tiktokSteps.js';

export const STATUSES_WITH_NOTE = ['rejected', 'cancelled', 'refunded'];

/** "S/ 45.00" o "$12.50". */
export const moneyText = (n, currency = 'PEN') => `${currency === 'USD' ? '$' : 'S/'} ${amountText(n)}`;

async function notifyStatusChange(order, { shots = 0, alone = false } = {}) {
  const items = await pool.query(`SELECT name, quantity, product_id, done_at IS NOT NULL AS done, ${TOLD_SQL} AS told FROM order_items oi WHERE order_id = $1 ORDER BY id`, [order.id]);
  const ids = items.rows.map((i) => i.product_id), late = order.status === 'delivered' && lateGifts(items.rows).length > 0;
  // Al entregar: recordarle su código del Club o invitarlo a la web automática. Si falla, el correo sale sin eso.
  const extras = order.status === 'delivered'
    ? await deliveredExtras(order.id, ids).catch((err) => { console.error('❌ Correo de entrega sin invitación:', err.message); return {}; })
    : {};
  // Entregado otra vez y ya dejó su reseña: el correo no se la vuelve a pedir, solo que confirme.
  const reviewed = order.status === 'delivered' && (await pool.query('SELECT 1 FROM order_reviews WHERE order_id = $1', [order.id])).rowCount > 0;
  const mail = orderStatusEmail({
    reviewed,
    orderId: order.order_id,
    name: order.form_data?.name || '',
    status: order.status,
    items: items.rows,
    lang: order.lang === 'EN' ? 'EN' : 'ES',
    note: order.status_note || '',
    trackUrl: order.access_token ? trackUrl(order.access_token) : null,
    proof: !!order.proof_key,
    shot: shots,
    kind: late ? 'gift' : askedKind(ids),
    club: clubCodeOption(ids),
    modes: directModes(ids).filter((m) => m !== 'key' || !late), // el link del Nitro (vale 24 h) se le mandó al marcarlo
    qrSent: directModes(ids).includes('qr') && await qrWasSent(order.id),
    invite: extras.invite,
    clubCode: extras.clubCode,
    codes: extras.clubCode ? (await lastClubCodes(order.id).catch(() => [])).map((code) => ({ code, url: clubRedeemUrl(code) })) : [],
    onlyClub: ids.length > 0 && ids.every((id) => id === CLUB_CODE_PRODUCT),
    amount: order.refund_amount != null ? moneyText(order.refund_amount, order.currency) : '',
    giftAuto: order.status === 'processing' && ids.some(isGift) && await giftsGoAlone(order.id).catch(() => false),
    off: order.status === 'processing' && !alone ? offHoursInfo(order.lang === 'EN' ? 'EN' : 'ES') : null,
  });
  if (!mail) return; // "pending": no se avisa
  await sendEmail(order.user_email, mail.subject, mail.html);
  console.log(`📧 Aviso de estado "${order.status}" del pedido #${order.order_id} enviado al cliente`);
}

/**
 * Guarda el estado nuevo y deja en el chat el aviso, el link, las capturas y el mensaje automático.
 * @param {{ id: number|string, from: string, status: string, note?: string, refundAmount?: number|null,
 *           stored?: { key: string, type: string }[], link?: string|null, onlyFrom?: string, auto?: boolean, onlyRefundAt?: Date|null,
 *           quiet?: boolean, alone?: boolean, again?: boolean, codeNow?: boolean }} o
 *   from: estado anterior · stored: capturas ya guardadas · onlyFrom: solo si el pedido sigue en ese estado
 *   (devuelve null si ya cambió) · auto: lo hizo el sistema (queda en la auditoría) · onlyRefundAt: al reembolsar, solo si
 *   su último reembolso sigue siendo el de esa hora (dos toques o dos administradores a la vez no lo anotan dos veces) ·
 *   quiet: no se le escribe al cliente (pedidos de prueba, repetidos o viejos que se limpian); en su página sí se ve ·
 *   alone: al confirmar el pago, todo el pedido se entrega solo: los avisos no dicen «apenas abramos» ·
 *   again: se rechaza también la otra captura que mandó tras el rechazo (rechazado → rechazado): se le avisa con el motivo
 *   nuevo, una sola vez aunque se pulse dos veces ·
 *   codeNow: se entrega al enviarle el código del Club, que queda justo encima: el mensaje y el aviso hablan de canjearlo ·
 *   notInside: solo si no estamos dentro de su cuenta de TikTok (se mira con el pedido bloqueado; devuelve null si lo estamos) ·
 *   ready: `(db) => ¿se puede?`, también con el pedido bloqueado (devuelve null si no).
 * @returns {Promise<null | { order: any, changed: boolean, announce: () => void }>} `announce` manda el correo y el
 *   aviso push: se llama al final para no hacer esperar a quien cambió el estado.
 */
export async function applyOrderStatus({ id, from, status, note = '', refundAmount = null, stored = [], link = null, onlyFrom, auto = false, onlyRefundAt, quiet = false, alone = false, again = false, codeNow = false, notInside = false, ready = null }) {
  const refund = status === 'refunded' && refundAmount != null;
  const params = [status, id, STATUSES_WITH_NOTE.includes(status) && note ? note : null, refundAmount];
  const guards = [];
  if (onlyFrom) { params.push(onlyFrom); guards.push(`status = $${params.length}`); }
  if (again) guards.push('new_proof_at IS NOT NULL');
  // Se compara al milisegundo: es lo que conserva JavaScript de la fecha.
  if (refund && onlyRefundAt !== undefined) {
    params.push(onlyRefundAt);
    guards.push(`date_trunc('milliseconds', refunded_at) IS NOT DISTINCT FROM $${params.length}::timestamptz`);
  }
  const save = (db) => db.query(
    `WITH done AS (
     UPDATE orders SET status = $1::varchar, status_note = $3, updated_at = NOW(),
            -- (aquí "status" es el estado anterior) hora de la entrega, para cerrar el chat a las 48 h
            delivered_at  = CASE WHEN $1::varchar = 'delivered' AND status <> 'delivered' THEN NOW() ELSE delivered_at END,
            -- entregado otra vez (faltaba algo): se le vuelve a preguntar si lo recibió, y puede avisar de un problema
            received_at   = CASE WHEN $1::varchar = 'delivered' AND status <> 'delivered' THEN NULL ELSE received_at END,
            refunded_at   = CASE WHEN $1::varchar = 'refunded' AND (status <> 'refunded' OR $4::numeric IS NOT NULL) THEN NOW() ELSE refunded_at END,
            refund_amount = CASE WHEN $1::varchar = 'refunded' THEN $4::numeric ELSE refund_amount END,
            chat_state    = CASE WHEN status <> $1::varchar THEN NULL ELSE chat_state END,
            review_ask_at = CASE WHEN status <> $1::varchar THEN NULL ELSE review_ask_at END,
            new_proof_at  = ${again ? 'NULL' : 'CASE WHEN status <> $1::varchar THEN NULL ELSE new_proof_at END'}${quiet || codeNow ? `,
            chat_notice_at = NULL -- tampoco el correo de un mensaje anterior que estaba por salir (con código: el de la entrega ya lo lleva)` : ''}
      WHERE id = $2${guards.map((g) => ` AND ${g}`).join('')}
  RETURNING id, order_id, status, status_note, user_email, form_data, lang, access_token, proof_key, updated_at,
            total, currency, refund_amount),
${status === 'processing' && from !== 'processing' ? `
     -- Vuelve a empezar: lo que se había marcado entregado a mano (lib/handDelivery.js) se revisa otra vez.
     fresh AS (UPDATE order_items SET done_at = NULL WHERE done_at IS NOT NULL AND order_id IN (SELECT id FROM done)),` : ''}
     -- Cada devolución queda anotada junto con el cambio: o las dos cosas o ninguna.
     noted AS (
     INSERT INTO order_refunds (order_id, amount, currency)
     SELECT id, $4::numeric, currency FROM done WHERE $1::varchar = 'refunded' AND $4::numeric IS NOT NULL)
     SELECT * FROM done`,
    params,
  );
  const result = notInside || ready
    ? await withLockedOrder(id, pool, async (client) => ((notInside && (await tiktokState(id, client))?.inside) || (ready && !await ready(client)) ? { rows: [] } : save(client)))
    : await save(pool);
  const order = result.rows[0];
  if (!order) return null; // ya no estaba en `onlyFrom`
  const changed = from !== status || refund || again; // otra devolución o un segundo rechazo también se le cuentan al cliente
  const shots = stored.length;

  // Chat del pedido: aviso del cambio de estado y, al terminar, se borra el acceso a la cuenta.
  if (order.proof_key && changed) {
    try {
      const meta = status === 'refunded'
        ? { ...(note ? { note } : {}), amount: refundAmount, currency: order.currency }
        : STATUSES_WITH_NOTE.includes(status) && note ? { note } : null;
      await addMessage(order.id, { sender: 'system', kind: 'status', body: status, meta });
      if (FINAL_STATUSES.includes(status)) {
        const purged = await purgeAccess(order.id);
        if (purged) console.log(`🔒 Pedido #${order.order_id}: acceso a la cuenta borrado (${status})`);
      }
      // El link de activación (prueba de Nitro) va justo después del aviso «Entregado».
      if (link && status === 'delivered') {
        await addMessage(order.id, { sender: 'admin', kind: 'text', body: activationLinkText(link, order.lang === 'EN' ? 'EN' : 'ES'),
          meta: { activationLink: link } });
      }
      // Capturas: van entre el aviso del estado y el mensaje automático.
      for (const s of stored) {
        await addMessage(order.id, { sender: 'admin', kind: 'image', imageKey: s.key, imageType: s.type,
          meta: status === 'refunded' ? { refund: true } : { delivery: true } });
      }
      // Mensaje automático de KidStore con el siguiente paso (ver lib/chatAuto.js).
      const reply = { processing: 'confirmed', delivered: 'delivered', rejected: 'rejected', refunded: 'refunded' }[status];
      if (reply) await addAutoMessage(order.id, reply, undefined, { shot: shots, amount: refundAmount, currency: order.currency, alone, codeNow });
    } catch (err) {
      console.error('❌ Chat: aviso de estado no guardado:', err.message);
    }
  } else if (shots) {
    stored.forEach((s) => deleteObject(s.key).catch(() => {})); // no se usaron
  }
  // Entregado: al día siguiente se le recuerda la reseña, si aún no la dejó (lib/reviewAsk.js).
  if (status === 'delivered' && from !== status && !quiet) {
    await scheduleReviewAsk(order.id).catch((err) => console.error('❌ Recordatorio de reseña no guardado:', err.message));
  }
  // Despierta al chat abierto (cliente y panel) y a los paneles abiertos para que vean el
  // cambio al instante, sin esperar a su siguiente consulta.
  notifyOrder(order.id);

  const announce = () => {
    // Aviso al cliente por correo y push, sin bloquear la respuesta y solo si el estado cambió de verdad.
    if (changed) {
      if (!quiet) notifyStatusChange(order, { shots, alone }).catch((err) => {
        console.error(`❌ Aviso de estado del pedido #${order.order_id} no enviado:`, err?.message || err);
        // El código no puede quedarse sin avisar: en 5 min sale el correo de su mensaje, si aún no lo ha visto (lib/chatNotice.js).
        if (codeNow) pool.query(`UPDATE orders SET chat_notice_at = NOW() + INTERVAL '5 minutes' WHERE id = $1`, [order.id]).catch(() => {});
      });
      // Y aviso push al celular/PC del cliente, si lo activó en la página de su pedido.
      const push = !quiet && order.access_token && customerTexts.status({
        status, orderId: order.order_id, token: order.access_token, note: order.status_note, lang: order.lang === 'EN' ? 'EN' : 'ES', codeNow,
        amount: refundAmount != null ? moneyText(refundAmount, order.currency) : '' });
      if (push) pushToOrder(order.id, push);
      pool.query('INSERT INTO admin_audit (action, detail) VALUES ($1, $2)',
        ['order_status', JSON.stringify({ orderId: order.order_id, from, to: status, ...(auto ? { auto: true } : {}), ...(quiet ? { silent: true } : {}), ...(again ? { again: true } : {}), ...(refundAmount != null ? { amount: refundAmount } : {}) })]).catch(() => {});
    }
  };
  return { order, changed, announce };
}
