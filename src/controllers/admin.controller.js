// src/controllers/admin.controller.js
// Panel de administración. Las rutas exigen x-admin-key (ver adminAuth.middleware.js).
import pool from '../db.js';
import { getObject, putObject, deleteObject } from '../lib/storage.js';
import { parseProof } from '../lib/paymentProof.js';
import { trackUrl } from './orders.controller.js';
import { chatImageKey } from '../lib/chat.js';
import { parseActivationLink, usesActivationLink } from '../lib/activationLink.js';
import { lastOrderChange, subscribeAnyOrder } from '../lib/chatBus.js';
import { applyOrderStatus } from '../lib/orderStatus.js';
import { queueAutoDelivery, releaseAutoDelivery, autoTargetsFor, AUTO_SUMMARY_SQL } from '../lib/autoDelivery.js';
import { supplierMode } from '../lib/eyad.js';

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
          ${AUTO_SUMMARY_SQL} AS auto,
          -- Avisó de un problema y sigue sin resolverse (mismo criterio que lib/chat.js → hasOpenProblem).
          COALESCE(o.status = 'delivered' AND o.chat_state = 'open' AND o.received_at IS NULL AND
            (SELECT m.body FROM order_messages m
              WHERE m.order_id = o.id AND m.kind = 'status' AND m.body IN ('problem', 'chat_open')
              ORDER BY m.id DESC LIMIT 1) = 'problem', FALSE) AS chat_problem,
          COALESCE(
            json_agg(
              json_build_object(
                'id',       oi.product_id,
                'itemId',   oi.id,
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

    const targets = await autoTargetsFor().catch(() => () => []); // nunca deja al panel sin pedidos
    const autoOff = supplierMode() === 'off';
    // Productos que se comprarán solos al confirmar el pago (cuántos, y a qué ID iría cada uno).
    const autoInfo = (row) => {
      const autoTargets = targets(row.items, row.auto || [], row.form_data);
      return { autoReady: autoTargets.length, autoTargets };
    };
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
      auto:          row.auto || [],            // recargas automáticas (lib/autoDelivery.js)
      autoOff,                                  // sin clave: nadie consulta las recargas que quedaron en curso
      ...autoInfo(row),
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

    // Recargas automáticas de este pedido (lib/autoDelivery.js): una compra en curso no se puede deshacer, así que se
    // avisa antes de entregarlo a mano, cancelarlo o reembolsarlo; las que aún no salieron se anulan.
    const conflict = (code, error) => {
      stored.forEach((s) => deleteObject(s.key).catch(() => {}));
      return res.status(409).json({ success: false, code, error });
    };
    const CHANGED = 'Este pedido acaba de cambiar de estado. Revisa cómo quedó e inténtalo de nuevo.';
    if (before.status !== status) {
      const auto = await releaseAutoDelivery(id, { accept: Array.isArray(req.body?.accept) ? req.body.accept : [], from: before.status, to: status });
      if (auto === 'changed') return conflict('ORDER_CHANGED', CHANGED);
      if (auto === 'running') return conflict('AUTO_IN_PROGRESS', supplierMode() === 'off'
        ? 'Una recarga de este pedido ya se había enviado a EyadStore y no se sabe si llegó. Revísalo ahí antes de seguir: el cliente podría recibirla igual.'
        : 'Hay una recarga automática en curso en este pedido: espera a que termine (suele tardar menos de 5 minutos). Si lo cambias ahora, el cliente podría recibirla igual.');
      if (auto === 'queued') return conflict('AUTO_QUEUED', 'Todavía falta comprar sola una recarga de este pedido. Si lo marcas Entregado ahora, esa recarga se anula y el cliente no la recibe.');
    }

    // onlyFrom: si justo cambió (otro administrador o una entrega automática), no se pisa ni se avisa dos veces.
    const applied = await applyOrderStatus({
      id, from: before.status, onlyFrom: before.status, status, note, refundAmount, stored, link });
    if (!applied) return conflict('ORDER_CHANGED', CHANGED);
    const { order, changed, announce } = applied;
    announce();
    // Pago confirmado: lo que se entrega solo (por ID del jugador) se pide ahora. Aquí solo se anota (la compra va aparte):
    // así, cuando el panel recarga, ya ve la recarga en camino.
    if (changed && status === 'processing') {
      await queueAutoDelivery(order.id).catch((err) => console.error(`❌ Entrega automática del pedido #${order.order_id}:`, err.message));
    }

    res.status(200).json({
      success: true,
      message: `Pedido #${order.order_id} → "${status}"`,
      order: { id: order.id, order_id: order.order_id, status: order.status, user_email: order.user_email, updated_at: order.updated_at },
    });
  } catch (err) {
    console.error('❌ Error actualizando estado:', err.message);
    res.status(500).json({ success: false, error: 'Error al actualizar el estado.' });
  }
};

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
