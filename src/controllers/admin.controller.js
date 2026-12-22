// src/controllers/admin.controller.js
// Panel de administración. Las rutas exigen x-admin-key (ver adminAuth.middleware.js).
import pool from '../db.js';
import { sendEmail } from '../services/email.service.js';
import { orderStatusEmail } from '../emails/templates.js';
import { getObject, putObject, deleteObject } from '../lib/storage.js';
import { parseProof, deliveryKind, clubCodeOption, directMode } from '../lib/paymentProof.js';
import { deliveredExtras } from '../lib/netInvite.js';
import { trackUrl } from './orders.controller.js';
import { addMessage, purgeAccess, chatImageKey, FINAL_STATUSES } from '../lib/chat.js';
import { activationLinkText, parseActivationLink, usesActivationLink } from '../lib/activationLink.js';
import { notifyOrder, lastOrderChange, subscribeAnyOrder } from '../lib/chatBus.js';
import { addAutoMessage } from '../lib/chatAuto.js';
import { pushToOrder, customerTexts } from '../lib/push.js';

/* ══════════════════════════════════════════
   TODOS LOS PEDIDOS
══════════════════════════════════════════ */
export const getAllOrdersController = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT
          o.id,
          o.order_id,
          o.user_email,
          o.total,
          o.currency,
          o.payment_method,
          o.status,
          o.form_data,
          o.created_at,
          o.updated_at,
          o.status_note,
          (o.proof_key IS NOT NULL) AS has_proof,
          o.access_token,
          -- Chat: mensajes del cliente sin leer y fecha del último mensaje.
          (SELECT COUNT(*) FROM order_messages m
            WHERE m.order_id = o.id AND m.sender = 'customer' AND m.id > o.admin_seen_msg)::int AS chat_unread,
          (SELECT MAX(m.created_at) FROM order_messages m WHERE m.order_id = o.id) AS chat_last_at,
          (SELECT rv.status FROM order_reviews rv WHERE rv.order_id = o.id) AS review_status,
          -- Club de Fortnite Global: qué eligió el cliente (código o su cuenta) y si ya le enviamos el código.
          (SELECT m.body FROM order_messages m
            WHERE m.order_id = o.id AND m.kind = 'status' AND m.body IN ('club_code', 'club_access')
            ORDER BY m.id DESC LIMIT 1) AS club_choice,
          EXISTS (SELECT 1 FROM order_messages m WHERE m.order_id = o.id AND m.meta->>'clubCode' IS NOT NULL) AS club_code_sent,
          o.received_at, o.delivered_at, o.chat_state, o.refund_amount, o.refunded_at,
          -- Avisó de un problema y sigue sin resolverse (mismo criterio que lib/chat.js → hasOpenProblem).
          COALESCE(o.status = 'delivered' AND o.chat_state = 'open' AND o.received_at IS NULL AND
            (SELECT m.body FROM order_messages m
              WHERE m.order_id = o.id AND m.kind = 'status' AND m.body IN ('problem', 'chat_open')
              ORDER BY m.id DESC LIMIT 1) = 'problem', FALSE) AS chat_problem,
          COALESCE(
            json_agg(
              json_build_object(
                'id',       oi.product_id,
                'name',     oi.name,
                'price',    oi.price,
                'quantity', oi.quantity,
                'image',    oi.image,
                'details',  oi.details
              ) ORDER BY oi.id
            ) FILTER (WHERE oi.id IS NOT NULL),
            '[]'
          ) AS items
       FROM orders o
       LEFT JOIN order_items oi ON oi.order_id = o.id
       GROUP BY o.id
       ORDER BY o.created_at DESC`
    );

    const orders = result.rows.map(row => ({
      id:            String(row.id),          // PK interna — clave estable para cambiar estado
      orderId:       row.order_id,            // número de pedido visible al cliente
      userEmail:     row.user_email,
      total:         parseFloat(row.total),
      currency:      row.currency,
      paymentMethod: row.payment_method,
      status:        row.status,
      formData:      row.form_data || {},
      createdAt:     row.created_at,
      updatedAt:     row.updated_at,
      statusNote:    row.status_note || null,
      hasProof:      row.has_proof,
      trackUrl:      row.access_token ? trackUrl(row.access_token) : null,
      chatUnread:    row.chat_unread || 0,
      chatLastAt:    row.chat_last_at || null,
      reviewStatus:  row.review_status || null,
      receivedAt:    row.received_at || null,
      chatState:     row.chat_state || null,
      chatProblem:   row.chat_problem,
      deliveredAt:   row.delivered_at || null,
      refundAmount:  row.refund_amount != null ? parseFloat(row.refund_amount) : null,
      refundedAt:    row.refunded_at || null,
      clubChoice:    row.club_choice === 'club_code' ? 'code' : row.club_choice === 'club_access' ? 'access' : null,
      clubCodeSent:  row.club_code_sent,
      items:         row.items,
    }));

    res.status(200).json({ success: true, orders });
  } catch (err) {
    console.error('❌ Error obteniendo pedidos:', err.message);
    res.status(500).json({ success: false, error: 'Error al obtener pedidos.' });
  }
};

/* ══════════════════════════════════════════
   USUARIOS REGISTRADOS (tabla users)
══════════════════════════════════════════ */
export const getRegisteredUsersController = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, username, email, phone, full_name, created_at
         FROM users
       ORDER BY created_at DESC`
    );

    const users = result.rows.map(u => ({
      id:        String(u.id),
      username:  u.username,
      fullName:  u.full_name || null,
      email:     u.email,
      phone:     u.phone || null,
      createdAt: u.created_at,
      registered: true,
    }));

    res.status(200).json({ success: true, users });
  } catch (err) {
    console.error('❌ Error obteniendo usuarios:', err.message);
    res.status(500).json({ success: false, error: 'Error al obtener usuarios.' });
  }
};

/* ══════════════════════════════════════════
   ACTUALIZAR ESTADO
   El cliente lo ve en su pedido (y en su chat al instante) y recibe un correo con el nuevo estado.
   Al marcar Entregado se pueden adjuntar capturas de la entrega; al Reembolsar, las capturas del
   reembolso son obligatorias (el cliente las ve en el chat).
══════════════════════════════════════════ */
export const MAX_STATUS_IMAGES = 6;
// payment_review = pago por verificar (pedido con comprobante); rejected = pago no válido;
// refunded = le devolvimos el dinero.
const VALID_STATUSES = ['pending', 'payment_review', 'processing', 'delivered', 'cancelled', 'rejected', 'refunded'];
const STATUSES_WITH_NOTE = ['rejected', 'cancelled', 'refunded'];

/** Imágenes que acompañan el cambio de estado: { error } o { list } ya validadas. */
function readStatusImages(body) {
    const raw = Array.isArray(body?.images) ? body.images : body?.image ? [body.image] : [];
    if (raw.length > MAX_STATUS_IMAGES) return { error: `Puedes adjuntar hasta ${MAX_STATUS_IMAGES} imágenes.` };
    const list = [];
    for (let i = 0; i < raw.length; i++) {
        const parsed = parseProof(raw[i]);
        if (parsed.error) {
            const which = raw.length > 1 ? ` (imagen ${i + 1})` : '';
            return { error: /grande/.test(parsed.error)
                ? `La imagen es demasiado grande${which}: máximo 3 MB.`
                : `Solo se pueden adjuntar imágenes JPG, PNG o WEBP${which}.` };
        }
        list.push(parsed);
    }
    return { list };
}

const round2 = (n) => Math.round(n * 100) / 100;

export const adminUpdateStatusController = async (req, res) => {
  const { id, status } = req.body || {};
  // Motivo (se muestra al cliente) — obligatorio al rechazar; opcional al cancelar o reembolsar.
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : '';

  // Siempre por la PK interna: el número de pedido (order_id) puede repetirse entre clientes.
  if (!id || !status) {
    return res.status(400).json({ success: false, error: 'id y status son requeridos.' });
  }
  if (!VALID_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, error: `Estado inválido. Valores: ${VALID_STATUSES.join(', ')}` });
  }
  if (status === 'rejected' && !note) {
    return res.status(400).json({ success: false, error: 'Escribe el motivo del rechazo (el cliente lo verá).' });
  }
  const images = readStatusImages(req.body);
  if (images.error) return res.status(400).json({ success: false, error: images.error });
  // Prueba de Discord Nitro: el link de activación se puede pegar al marcar «Entregado».
  const rawLink = typeof req.body?.link === 'string' ? req.body.link.trim() : '';
  const link = rawLink ? parseActivationLink(rawLink) : null;
  if (rawLink && (status !== 'delivered' || !link)) {
    return res.status(400).json({ success: false, error: status !== 'delivered'
      ? 'El link de activación solo se envía al marcar Entregado.'
      : 'Ese link no es válido: pega el enlace completo (empieza con https://).' });
  }

  try {
    const prev = await pool.query('SELECT status, proof_key, total, currency FROM orders WHERE id = $1', [id]);
    if (prev.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Pedido no encontrado.' });
    }
    const before = prev.rows[0];
    // Estados que no corresponden al tipo de pedido: los de la web (con captura) se gestionan en el
    // chat y nunca vuelven a "Esperando pago"; los de WhatsApp no tienen captura que verificar.
    if (before.proof_key && status === 'pending') {
      return res.status(400).json({ success: false, error: 'Este pedido tiene captura de pago: usa «Pago por verificar», no «Esperando pago».' });
    }
    if (!before.proof_key && (status === 'payment_review' || status === 'rejected')) {
      return res.status(400).json({ success: false, error: 'Este pedido no tiene captura de pago que verificar.' });
    }

    // Reembolso: con chat (ahí va la captura), al menos una captura y un monto válido.
    let refundAmount = null;
    if (status === 'refunded') {
      if (!before.proof_key) {
        return res.status(400).json({ success: false, error: 'Este pedido no tiene chat: avisa del reembolso al cliente por WhatsApp.' });
      }
      if (before.status === 'refunded') {
        return res.status(409).json({ success: false, error: 'Este pedido ya figura como reembolsado.' });
      }
      if (images.list.length === 0) {
        return res.status(400).json({ success: false, error: 'Sube la captura del reembolso (el cliente la verá en el chat).' });
      }
      const total = Number(before.total);
      const amount = req.body?.amount == null || req.body.amount === '' ? total : Number(req.body.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ success: false, error: 'Escribe cuánto le devolviste.' });
      }
      if (amount > total + 0.005) {
        return res.status(400).json({ success: false, error: `El reembolso no puede ser mayor que el total del pedido (${Number(total).toFixed(2)}).` });
      }
      refundAmount = round2(amount);
    }

    if (link) {
      if (!before.proof_key) {
        return res.status(400).json({ success: false, error: 'Este pedido no tiene chat: envíale el link por WhatsApp.' });
      }
      if (before.status === 'delivered') {
        return res.status(409).json({ success: false, error: 'Este pedido ya está entregado: pega el link en el chat.' });
      }
      const ids = await pool.query('SELECT product_id FROM order_items WHERE order_id = $1', [id]);
      if (!usesActivationLink(ids.rows.map((r) => r.product_id))) {
        return res.status(400).json({ success: false, error: 'Este pedido no se entrega con un link de activación.' });
      }
    }

    // Capturas: solo al entregar (la primera vez) o al reembolsar, y solo en pedidos con chat.
    const withImages = images.list.length > 0 && before.proof_key
      && ((status === 'delivered' && before.status !== 'delivered') || status === 'refunded');
    // Se guardan ANTES de cambiar el estado: si falla la subida, el pedido no queda a medias.
    let stored = [];
    if (withImages) {
      const uploads = await Promise.allSettled(images.list.map(async (img) => {
        const key = chatImageKey(img.ext);
        await putObject(key, img.buffer, img.type);
        return { key, type: img.type };
      }));
      stored = uploads.filter((u) => u.status === 'fulfilled').map((u) => u.value);
      const failed = uploads.find((u) => u.status === 'rejected');
      if (failed) {
        console.error('❌ Capturas del cambio de estado no guardadas:', failed.reason?.message || failed.reason);
        stored.forEach((s) => deleteObject(s.key).catch(() => {}));
        return res.status(503).json({ success: false, error: 'No se pudieron subir las imágenes. Inténtalo de nuevo.' });
      }
    }

    const result = await pool.query(
      `UPDATE orders SET status = $1::varchar, status_note = $3, updated_at = NOW(),
              -- (aquí "status" es el estado anterior) hora de la entrega, para cerrar el chat a las 48 h
              delivered_at  = CASE WHEN $1::varchar = 'delivered' AND status <> 'delivered' THEN NOW() ELSE delivered_at END,
              -- entregado otra vez (faltaba algo): se le vuelve a preguntar si lo recibió, y puede avisar de un problema
              received_at   = CASE WHEN $1::varchar = 'delivered' AND status <> 'delivered' THEN NULL ELSE received_at END,
              refunded_at   = CASE WHEN $1::varchar = 'refunded' AND status <> 'refunded' THEN NOW() ELSE refunded_at END,
              refund_amount = CASE WHEN $1::varchar = 'refunded' THEN $4::numeric ELSE refund_amount END,
              chat_state    = CASE WHEN status <> $1::varchar THEN NULL ELSE chat_state END
        WHERE id = $2
    RETURNING id, order_id, status, status_note, user_email, form_data, lang, access_token, proof_key, updated_at,
              total, currency, refund_amount`,
      [status, id, STATUSES_WITH_NOTE.includes(status) && note ? note : null, refundAmount],
    );
    const order = result.rows[0];
    const changed = before.status !== status;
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
        const auto = { processing: 'confirmed', delivered: 'delivered', rejected: 'rejected', refunded: 'refunded' }[status];
        if (auto) await addAutoMessage(order.id, auto, undefined, { shot: shots, amount: refundAmount, currency: order.currency });
      } catch (err) {
        console.error('❌ Chat: aviso de estado no guardado:', err.message);
      }
    } else if (shots) {
      stored.forEach((s) => deleteObject(s.key).catch(() => {})); // no se usaron
    }
    // Despierta al chat abierto (cliente y panel) y a los paneles abiertos para que vean el
    // cambio al instante, sin esperar a su siguiente consulta.
    notifyOrder(order.id);

    res.status(200).json({
      success: true,
      message: `Pedido #${order.order_id} → "${status}"`,
      order: { id: order.id, order_id: order.order_id, status: order.status, user_email: order.user_email, updated_at: order.updated_at },
    });

    // Aviso al cliente por correo y push, sin bloquear la respuesta y solo si el estado cambió de verdad.
    if (changed) {
      notifyStatusChange(order, { shots }).catch((err) =>
        console.error(`❌ Aviso de estado del pedido #${order.order_id} no enviado:`, err?.message || err),
      );
      // Y aviso push al celular/PC del cliente, si lo activó en la página de su pedido.
      const push = order.access_token && customerTexts.status({
        status, orderId: order.order_id, token: order.access_token, note: order.status_note, lang: order.lang === 'EN' ? 'EN' : 'ES',
        amount: refundAmount != null ? moneyText(refundAmount, order.currency) : '' });
      if (push) pushToOrder(order.id, push);
      pool.query('INSERT INTO admin_audit (action, detail) VALUES ($1, $2)',
        ['order_status', JSON.stringify({ orderId: order.order_id, from: before.status, to: status, ...(refundAmount != null ? { amount: refundAmount } : {}) })]).catch(() => {});
    }
  } catch (err) {
    console.error('❌ Error actualizando estado:', err.message);
    res.status(500).json({ success: false, error: 'Error al actualizar el estado.' });
  }
};

/** "S/ 45.00" o "$12.50". */
export const moneyText = (n, currency = 'PEN') => `${currency === 'USD' ? '$' : 'S/'} ${Number(n).toFixed(2)}`;

async function notifyStatusChange(order, { shots = 0 } = {}) {
  const items = await pool.query('SELECT name, quantity, product_id FROM order_items WHERE order_id = $1 ORDER BY id', [order.id]);
  const ids = items.rows.map((i) => i.product_id);
  // Al entregar: recordarle su código del Club o invitarlo a la web automática. Si falla, el correo sale sin eso.
  const extras = order.status === 'delivered'
    ? await deliveredExtras(order.id, ids).catch((err) => { console.error('❌ Correo de entrega sin invitación:', err.message); return {}; })
    : {};
  const mail = orderStatusEmail({
    orderId: order.order_id,
    name: order.form_data?.name || '',
    status: order.status,
    items: items.rows,
    lang: order.lang === 'EN' ? 'EN' : 'ES',
    note: order.status_note || '',
    trackUrl: order.access_token ? trackUrl(order.access_token) : null,
    proof: !!order.proof_key,
    shot: shots,
    kind: deliveryKind(ids),
    club: clubCodeOption(ids),
    mode: directMode(ids),
    invite: extras.invite,
    clubCode: extras.clubCode,
    amount: order.refund_amount != null ? moneyText(order.refund_amount, order.currency) : '',
  });
  if (!mail) return; // "pending": no se avisa
  await sendEmail(order.user_email, mail.subject, mail.html);
  console.log(`📧 Aviso de estado "${order.status}" del pedido #${order.order_id} enviado al cliente`);
}

/* ══════════════════════════════════════════
   NOVEDADES PARA EL PANEL ("long polling")
   GET /admin/orders/events?since=<marca>&wait=1 — responde en cuanto cambia cualquier pedido
   (nuevo pedido, estado, mensaje, reseña…) o a los 25 s. El panel entonces recarga la lista: así
   todos los administradores ven lo mismo al instante, sin tener que actualizar la página.
══════════════════════════════════════════ */
export const adminOrderEventsController = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const since = Number(req.query.since);
  const reply = () => res.json({ success: true, changed: !Number.isFinite(since) || lastOrderChange() > since, at: lastOrderChange() });
  if (req.query.wait !== '1' || !Number.isFinite(since) || lastOrderChange() > since) return reply();
  const sub = subscribeAnyOrder();
  try {
    if (lastOrderChange() <= since) await sub.wait(25_000, res);
    if (res.writableEnded || res.destroyed) return;
    reply();
  } finally {
    sub.cancel();
  }
};

/* ══════════════════════════════════════════
   COMPROBANTE DE PAGO (imagen) — solo el panel
══════════════════════════════════════════ */
export const getOrderProofController = async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ success: false, error: 'id no válido.' });
  try {
    const r = await pool.query('SELECT proof_key, proof_type FROM orders WHERE id = $1', [id]);
    const row = r.rows[0];
    if (!row?.proof_key) return res.status(404).json({ success: false, error: 'Este pedido no tiene comprobante.' });
    const file = await getObject(row.proof_key);
    if (!file) return res.status(404).json({ success: false, error: 'No se encontró el archivo del comprobante.' });
    res.set({
      'Content-Type': row.proof_type || 'application/octet-stream',
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    });
    res.status(200).send(file.body);
  } catch (err) {
    console.error('❌ Error leyendo comprobante:', err.message);
    res.status(500).json({ success: false, error: 'Error al leer el comprobante.' });
  }
};
