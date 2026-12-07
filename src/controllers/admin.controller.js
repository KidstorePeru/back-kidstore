// src/controllers/admin.controller.js
// Panel de administración. Las rutas exigen x-admin-key (ver adminAuth.middleware.js).
import pool from '../db.js';
import { sendEmail } from '../services/email.service.js';
import { orderStatusEmail } from '../emails/templates.js';
import { getObject, putObject, deleteObject } from '../lib/storage.js';
import { parseProof, deliveryKind } from '../lib/paymentProof.js';
import { trackUrl } from './orders.controller.js';
import { addMessage, purgeAccess, chatImageKey, FINAL_STATUSES } from '../lib/chat.js';
import { notifyOrder } from '../lib/chatBus.js';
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
          o.received_at, o.delivered_at, o.chat_state,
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
      deliveredAt:   row.delivered_at || null,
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
   El cliente lo ve en su historial y recibe un correo con el nuevo estado
══════════════════════════════════════════ */
export const adminUpdateStatusController = async (req, res) => {
  const { id, status } = req.body || {};
  // payment_review = pago por verificar (pedido con comprobante); rejected = pago no válido.
  const validStatuses = ['pending', 'payment_review', 'processing', 'delivered', 'cancelled', 'rejected'];
  // Motivo (se muestra al cliente) — obligatorio al rechazar.
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : '';

  // Siempre por la PK interna: el número de pedido (order_id) puede repetirse entre clientes.
  if (!id || !status) {
    return res.status(400).json({ success: false, error: 'id y status son requeridos.' });
  }
  if (!validStatuses.includes(status)) {
    return res.status(400).json({ success: false, error: `Estado inválido. Valores: ${validStatuses.join(', ')}` });
  }
  if (status === 'rejected' && !note) {
    return res.status(400).json({ success: false, error: 'Escribe el motivo del rechazo (el cliente lo verá).' });
  }

  try {
    const prev = await pool.query('SELECT status, proof_key FROM orders WHERE id = $1', [id]);
    if (prev.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Pedido no encontrado.' });
    }
    // Estados que no corresponden al tipo de pedido: los de la web (con captura) se gestionan en el
    // chat y nunca vuelven a "Esperando pago"; los de WhatsApp no tienen captura que verificar.
    if (prev.rows[0].proof_key && status === 'pending') {
      return res.status(400).json({ success: false, error: 'Este pedido tiene captura de pago: usa «Pago por verificar», no «Esperando pago».' });
    }
    if (!prev.rows[0].proof_key && (status === 'payment_review' || status === 'rejected')) {
      return res.status(400).json({ success: false, error: 'Este pedido no tiene captura de pago que verificar.' });
    }

    // Captura de la entrega (opcional, solo al marcar entregado un pedido con chat): se guarda
    // antes de cambiar el estado para no dejar el pedido "entregado" sin su captura si falla.
    let shotKey = null;
    let shotType = null;
    if (req.body?.image && status === 'delivered' && prev.rows[0].proof_key && prev.rows[0].status !== 'delivered') {
      const parsed = parseProof(req.body.image);
      if (parsed.error) {
        const error = /grande/.test(parsed.error) ? 'La captura es demasiado grande (máximo 3 MB).' : 'La captura debe ser una imagen JPG, PNG o WEBP.';
        return res.status(400).json({ success: false, error });
      }
      shotKey = chatImageKey(parsed.ext);
      shotType = parsed.type;
      try {
        await putObject(shotKey, parsed.buffer, parsed.type);
      } catch (err) {
        console.error('❌ Captura de entrega no guardada:', err.message);
        return res.status(503).json({ success: false, error: 'No se pudo subir la captura. Inténtalo de nuevo.' });
      }
    }
    const result = await pool.query(
      `UPDATE orders SET status = $1::varchar, status_note = $3, updated_at = NOW(),
              -- (aquí "status" es el estado anterior) hora de la entrega, para cerrar el chat a las 48 h
              delivered_at = CASE WHEN $1::varchar = 'delivered' AND status <> 'delivered' THEN NOW() ELSE delivered_at END,
              chat_state   = CASE WHEN status <> $1::varchar THEN NULL ELSE chat_state END
        WHERE id = $2
    RETURNING id, order_id, status, status_note, user_email, form_data, lang, access_token, proof_key, updated_at`,
      [status, id, status === 'rejected' || (status === 'cancelled' && note) ? note : null],
    );
    const order = result.rows[0];

    // Chat del pedido: aviso del cambio de estado y, al terminar, se borra el acceso a la cuenta.
    if (order.proof_key && prev.rows[0].status !== status) {
      try {
        await addMessage(order.id, { sender: 'system', kind: 'status', body: status, meta: (status === 'rejected' || status === 'cancelled') && note ? { note } : null });
        if (FINAL_STATUSES.includes(status)) {
          const purged = await purgeAccess(order.id);
          if (purged) console.log(`🔒 Pedido #${order.order_id}: acceso a la cuenta borrado (${status})`);
        }
        // Captura de la entrega: va entre el aviso "Pedido entregado" y el mensaje automático.
        if (shotKey) {
          await addMessage(order.id, { sender: 'admin', kind: 'image', imageKey: shotKey, imageType: shotType, meta: { delivery: true } });
        }
        // Mensaje automático de KidStore con el siguiente paso (ver lib/chatAuto.js).
        const auto = { processing: 'confirmed', delivered: 'delivered', rejected: 'rejected' }[status];
        if (auto) await addAutoMessage(order.id, auto, undefined, { shot: !!shotKey });
      } catch (err) {
        console.error('❌ Chat: aviso de estado no guardado:', err.message);
      }
    } else if (shotKey) {
      deleteObject(shotKey).catch(() => {}); // no se usó
    }
    // Despierta al chat abierto (cliente y panel) para que vea el cambio al instante,
    // sin esperar a que venza su consulta (hasta 25 s).
    notifyOrder(order.id);

    res.status(200).json({
      success: true,
      message: `Pedido #${order.order_id} → "${status}"`,
      order: { id: order.id, order_id: order.order_id, status: order.status, user_email: order.user_email, updated_at: order.updated_at },
    });

    // Aviso al cliente por correo (en proceso / entregado / cancelado), sin bloquear la respuesta
    // y solo si el estado cambió de verdad.
    if (prev.rows[0].status !== status) {
      notifyStatusChange(order, { shot: !!shotKey }).catch((err) =>
        console.error(`❌ Aviso de estado del pedido #${order.order_id} no enviado:`, err?.message || err),
      );
      // Y aviso push al celular/PC del cliente, si lo activó en la página de su pedido.
      const push = order.access_token && customerTexts.status({
        status, orderId: order.order_id, token: order.access_token, note: order.status_note, lang: order.lang === 'EN' ? 'EN' : 'ES' });
      if (push) pushToOrder(order.id, push);
    }
  } catch (err) {
    console.error('❌ Error actualizando estado:', err.message);
    res.status(500).json({ success: false, error: 'Error al actualizar el estado.' });
  }
};

async function notifyStatusChange(order, { shot = false } = {}) {
  const items = await pool.query('SELECT name, quantity, product_id FROM order_items WHERE order_id = $1 ORDER BY id', [order.id]);
  const mail = orderStatusEmail({
    orderId: order.order_id,
    name: order.form_data?.name || '',
    status: order.status,
    items: items.rows,
    lang: order.lang === 'EN' ? 'EN' : 'ES',
    note: order.status_note || '',
    trackUrl: order.access_token ? trackUrl(order.access_token) : null,
    proof: !!order.proof_key,
    shot,
    kind: deliveryKind(items.rows.map((i) => i.product_id)),
  });
  if (!mail) return; // "pending": no se avisa
  await sendEmail(order.user_email, mail.subject, mail.html);
  console.log(`📧 Aviso de estado "${order.status}" del pedido #${order.order_id} enviado al cliente`);
}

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
