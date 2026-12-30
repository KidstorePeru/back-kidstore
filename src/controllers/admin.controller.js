// src/controllers/admin.controller.js
// Panel de administración. Las rutas exigen x-admin-key (ver adminAuth.middleware.js).
import pool from '../db.js';
import { getObject, putObject, deleteObject } from '../lib/storage.js';
import { rowId } from '../lib/ids.js';
import { amountText } from '../lib/money.js';
import { sendImageFile } from '../lib/sendImage.js';
import { parseProof } from '../lib/paymentProof.js';
import { trackUrl } from './orders.controller.js';
import { chatImageKey, orderItems, orderProductIds } from '../lib/chat.js';
import { hasQrLink, tiktokCoins } from '../lib/tiktok.js';
import { TIKTOK_CLOSE, TIKTOK_INSIDE_SQL, TIKTOK_STEP_SQL, tiktokState } from '../lib/tiktokSteps.js';
import { cleanBlock } from '../lib/cleanText.js';
import { parseActivationLink, usesActivationLink } from '../lib/activationLink.js';
import { changedSince, lastOrderChange, subscribeAnyOrder } from '../lib/chatBus.js';
import { applyOrderStatus } from '../lib/orderStatus.js';
import { queueAutoDelivery, releaseAutoDelivery, autoTargetsFor, deliversAlone, AUTO_SUMMARY_SQL } from '../lib/autoDelivery.js';
import { queueGifts, releaseGifts } from '../lib/gifts.js';
import { giftReceipts } from '../lib/giftReceipt.js';
import { handBack, handOver } from '../lib/handDelivery.js';
import { giftReady } from '../lib/giftApi.js';
import { isOpenNow } from '../lib/hours.js';
import { supplierMode } from '../lib/eyad.js';

/* ══════════════════════════════════════════
   TODOS LOS PEDIDOS
══════════════════════════════════════════ */
/** Mensajes del cliente sin leer. No lo son la captura con la que hizo el pedido (quien confirma el pago desde la lista, sin
 *  abrir el chat, lo dejaba «con un mensaje sin leer» para siempre) ni los avisos «ya lo recibí» y «dejó su reseña»: ahí no
 *  hay nada que responder. Un problema reportado, sí; y 1 o 2 estrellas sin confirmar que lo recibió, también. */
const UNREAD = `order_messages m WHERE m.order_id = o.id AND m.id > o.admin_seen_msg AND m.sender = 'customer' AND m.meta->>'proof' IS NULL
                 AND NOT (m.kind = 'status' AND (m.body = 'received' OR (m.body = 'reviewed'
                          AND (o.received_at IS NOT NULL OR COALESCE((m.meta->>'rating')::int, 5) > 2))))`;
/** Pedidos que siguen pidiendo algo al equipo (en curso, otra captura, un problema, mensajes sin leer, una reseña por
 *  revisar): siempre se cargan, aunque sean viejos. */
const ACTIVE = `o.status IN ('pending', 'payment_review', 'processing') OR o.new_proof_at IS NOT NULL
                 OR (o.status = 'delivered' AND o.chat_state = 'open' AND o.received_at IS NULL)
                 OR EXISTS (SELECT 1 FROM ${UNREAD})
                 OR o.id IN (SELECT rv.order_id FROM order_reviews rv WHERE rv.status = 'pending')`;
/** % y _ del texto buscado no son comodines. */
const like = (q) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;

/**
 * Filtros opcionales (sin ninguno, vuelven todos, como siempre):
 *   ?ids=1,2      solo esos pedidos (id interno), para refrescar los que cambiaron
 *   ?days=30      los que siguen en curso y los de los últimos 30 días (creados o reembolsados: las cuentas de Ventas)
 *   ?q=texto      número de pedido, correo, nombre, teléfono, usuario o ID
 *   ?before=<id>  los anteriores a ese · ?limit=100 cuántos como mucho (con q o before, 100 si no se dice)
 */
export function orderFilters(query = {}) {
  const where = [], params = [];
  const arg = (v) => `$${params.push(v)}`;
  if (typeof query.ids === 'string') {
    where.push(`o.id = ANY(${arg(query.ids.split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0 && n <= 2_147_483_647).slice(0, 200))}::int[])`);
  }
  const days = Number(query.days);
  if (Number.isInteger(days) && days > 0) {
    const since = `NOW() - make_interval(days => ${arg(Math.min(days, 3650))})`;
    where.push(`(o.created_at > ${since} OR o.refunded_at > ${since} OR ${ACTIVE})`);
  }
  const q = cleanBlock(query.q, 100);
  if (q) {
    const t = arg(like(q));
    where.push(`(o.order_id::text LIKE ${arg(like(q.replace(/^#/, '')))} OR o.user_email ILIKE ${t} OR o.form_data->>'name' ILIKE ${t}
                 OR o.form_data->>'gameName' ILIKE ${t} OR o.form_data->>'epicUser' ILIKE ${t} OR o.form_data->>'gameAccount' ILIKE ${t}
                 OR o.form_data->>'uid' ILIKE ${t}
                 OR EXISTS (SELECT 1 FROM order_items s WHERE s.order_id = o.id AND (s.details->>'uid' ILIKE ${t} OR s.details->>'gameName' ILIKE ${t}))
                 ${/^[+\d\s().-]{4,}$/.test(q) ? `OR regexp_replace(o.form_data->>'phone', '\\D', '', 'g') LIKE ${arg(like(q.replace(/\D/g, '')))}` : ''})`);
  }
  const before = Number(query.before);
  if (Number.isInteger(before) && before > 0) where.push(`o.id < ${arg(Math.min(before, 2_147_483_647))}`);
  const asked = Number(query.limit);
  const limit = Number.isInteger(asked) && asked > 0 ? Math.min(asked, 500) : q || before > 0 ? 100 : null;
  return { where: where.length ? `WHERE ${where.join(' AND ')}` : '', params, limit: limit ? `LIMIT ${limit}` : '' };
}

const MAX_SEEN_IN = 20;
/** La misma captura en más de un pedido (la del pago o una que el cliente mandó por el chat): id interno → los otros. */
async function repeatedProofs() {
  const r = await pool.query(
    `SELECT json_agg(DISTINCT jsonb_build_object('id', o.id::text, 'orderId', o.order_id)) AS orders
       FROM (SELECT id AS oid, proof_hash AS hash FROM orders WHERE proof_hash IS NOT NULL
             UNION SELECT order_id, image_hash FROM order_messages WHERE image_hash IS NOT NULL) h
       JOIN orders o ON o.id = h.oid
      GROUP BY h.hash HAVING COUNT(DISTINCT h.oid) > 1`);
  const out = new Map();
  for (const { orders } of r.rows) {
    for (const o of orders) {
      const list = out.get(o.id) ?? out.set(o.id, []).get(o.id);
      for (const other of orders) {
        if (list.length >= MAX_SEEN_IN) break; // con miles de pedidos con la misma captura, compararlos todos frenaba la tienda
        if (other.id !== o.id && !list.some((x) => x.id === other.id)) list.push(other);
      }
    }
  }
  return out;
}

export const getAllOrdersController = async (req, res) => {
  try {
    const filter = orderFilters(req.query);
    const [seenIn, count] = await Promise.all([
      repeatedProofs().catch((err) => { console.error('⚠️ Capturas repetidas:', err.message); return new Map(); }), // nunca deja al panel sin pedidos
      pool.query('SELECT COUNT(*)::int AS n FROM orders'),
    ]);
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
          (SELECT COUNT(*) FROM ${UNREAD})::int AS chat_unread,
          (SELECT MAX(m.created_at) FROM order_messages m WHERE m.order_id = o.id) AS chat_last_at,
          (SELECT rv.status FROM order_reviews rv WHERE rv.order_id = o.id) AS review_status,
          -- Club de Fortnite Global: qué eligió el cliente (código o su cuenta) y si ya le enviamos el código.
          (SELECT m.body FROM order_messages m
            WHERE m.order_id = o.id AND m.kind = 'status' AND m.body IN ('club_code', 'club_access')
            ORDER BY m.id DESC LIMIT 1) AS club_choice,
          EXISTS (SELECT 1 FROM order_messages m WHERE m.order_id = o.id AND m.meta->>'clubCode' IS NOT NULL) AS club_code_sent,
          ${TIKTOK_STEP_SQL} AS tiktok_step, ${TIKTOK_INSIDE_SQL} AS tiktok_inside,
          o.received_at, o.delivered_at, o.chat_state, o.refund_amount, o.refunded_at, o.guest, o.new_proof_at,
          -- El número público lo elige el navegador: dos pedidos pueden llevar el mismo.
          EXISTS (SELECT 1 FROM orders x WHERE x.order_id = o.order_id AND x.id <> o.id) AS same_number,
          -- Todas las devoluciones (o.refund_amount es solo la última).
          (SELECT json_agg(json_build_object('amount', f.amount, 'currency', f.currency, 'at', f.created_at) ORDER BY f.id)
             FROM order_refunds f WHERE f.order_id = o.id) AS refunds,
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
                'details',  oi.details,
                'done',     o.status = 'processing' AND oi.done_at IS NOT NULL -- el equipo ya lo entregó (lib/handDelivery.js)
              ) ORDER BY oi.id
            ) FILTER (WHERE oi.id IS NOT NULL),
            '[]'
          ) AS items
       FROM orders o
       LEFT JOIN order_items oi ON oi.order_id = o.id
       ${filter.where}
       GROUP BY o.id
       ORDER BY o.created_at DESC, o.id DESC
       ${filter.limit}`,
      filter.params,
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
      refunds:       row.refunds?.length > 1 ? row.refunds.map((f) => ({ ...f, amount: Number(f.amount) })) : undefined,
      newProof:      (row.status === 'rejected' && !!row.new_proof_at) || undefined, // tras el rechazo mandó otra captura
      guest:         row.guest === true || undefined,    // sin iniciar sesión, con el correo de una cuenta
      sameNumber:    row.same_number || undefined,
      proofSeenIn:   seenIn.get(String(row.id)),
      clubChoice:    row.club_choice === 'club_code' ? 'code' : row.club_choice === 'club_access' ? 'access' : null,
      clubCodeSent:  row.club_code_sent,
      tiktokStep:    row.tiktok_step || null,   // en qué va el QR de sus monedas (lib/tiktokSteps.js)
      tiktokInside:  row.tiktok_inside || undefined, // su cuenta sigue abierta en nuestra computadora
      auto:          row.auto || [],            // recargas automáticas (lib/autoDelivery.js)
      autoOff,                                  // sin clave: nadie consulta las recargas que quedaron en curso
      giftOff: !giftReady(),                    // lo mismo, para los regalos de la tienda de Fortnite
      ...autoInfo(row),
      items:         row.items,
    }));

    res.status(200).json({ success: true, orders, total: count.rows[0].n });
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
                : /mide demasiado/.test(parsed.error) ? `${parsed.error}${which}`
                : `Solo se pueden adjuntar imágenes JPG, PNG o WEBP${which}.` };
        }
        list.push(parsed);
    }
    return { list };
}

/** Guarda las capturas; null si alguna no se pudo (entonces no queda ninguna). */
async function storeImages(list) {
    const uploads = await Promise.allSettled(list.map(async (img) => {
        const key = chatImageKey(img.ext);
        await putObject(key, img.buffer, img.type);
        return { key, type: img.type };
    }));
    const stored = uploads.filter((u) => u.status === 'fulfilled').map((u) => u.value);
    const failed = uploads.find((u) => u.status === 'rejected');
    if (!failed) return stored;
    console.error('❌ Capturas de la entrega no guardadas:', failed.reason?.message || failed.reason);
    drop(stored);
    return null;
}
const drop = (stored) => stored.forEach((s) => deleteObject(s.key).catch(() => {}));
const NO_UPLOAD = 'No se pudieron subir las imágenes. Inténtalo de nuevo.';
/** Lo que se confirma antes de dar por cargadas unas monedas de TikTok. */
const TIKTOK_DONE = ['account', 'card', 'session'];
const TIKTOK_CHECKS = 'Antes de marcarlo Entregado confirma las tres cosas: que la cuenta era la del pedido, que quitaste tu tarjeta y que cerraste la sesión.';
const confirmed = (body, keys) => keys.every((k) => body?.tiktok?.[k] === true);

const CHANGED = 'Este pedido acaba de cambiar de estado. Revisa cómo quedó e inténtalo de nuevo.';
const round2 = (n) => Math.round(n * 100) / 100;

export const adminUpdateStatusController = async (req, res) => {
  const { status } = req.body || {};
  const id = rowId(req.body?.id);
  // Motivo (se muestra al cliente) — obligatorio al rechazar; opcional al cancelar o reembolsar.
  const note = cleanBlock(req.body?.note, 500);
  if (hasQrLink(note)) return res.status(422).json({ success: false, code: 'QR_IN_CHAT', error: 'El motivo lleva el enlace de un QR de TikTok y el cliente lo vería. Quítalo.' });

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
  if (hasQrLink(link)) return res.status(422).json({ success: false, code: 'QR_IN_CHAT', error: 'Ese es el enlace de un QR de TikTok, no el link de activación del Nitro.' });

  try {
    const prev = await pool.query(
      `SELECT status, proof_key, total, currency, refunded_at, refund_amount, new_proof_at,
              (SELECT SUM(f.amount) FROM order_refunds f WHERE f.order_id = orders.id) AS refunded
         FROM orders WHERE id = $1`, [id]);
    if (prev.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Pedido no encontrado.' });
    }
    const before = prev.rows[0];
    // El panel dice qué estado tenía a la vista: si otro administrador (o una entrega automática) lo cambió, no se pisa.
    const from = req.body?.from;
    if (typeof from === 'string' && from && from !== before.status) {
      return res.status(409).json({ success: false, code: 'STATE_CHANGED', current: before.status, error: CHANGED });
    }
    // Un pedido reembolsado o cancelado ya no se «rechaza»: al cliente le desaparecería el dato de su dinero.
    if (before.status === 'refunded' && (status === 'rejected' || status === 'cancelled')) {
      return res.status(409).json({ success: false, code: 'ALREADY_REFUNDED', error: 'Este pedido ya se reembolsó: no se puede rechazar ni cancelar.' });
    }
    if (before.status === 'cancelled' && status === 'rejected') {
      return res.status(409).json({ success: false, code: 'ALREADY_CANCELLED', error: 'Este pedido ya está cancelado: no hay un pago que rechazar.' });
    }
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
      const total = Number(before.total);
      const asked = req.body?.amount;
      // Redondeado antes de mirarlo: 0.004 se guardaría como un reembolso de 0.00.
      const amount = asked == null || asked === '' ? total : ['number', 'string'].includes(typeof asked) ? round2(Number(asked)) : NaN;
      // Ya se le devolvió dinero (aunque después se haya reabierto): hace falta confirmarlo a propósito. `previous.amount` es
      // la suma de todo lo devuelto; `total` (el del pedido) solo viene si, con este, se le habría devuelto más de lo que pagó.
      if (before.refunded_at && req.body?.again !== true) {
        const given = before.refunded ?? before.refund_amount, back = given != null ? Number(given) : null;
        return res.status(409).json({ success: false, code: 'REFUND_AGAIN',
          previous: { amount: back, currency: before.currency, at: before.refunded_at },
          ...(Number.isFinite(amount) && round2((back ?? 0) + amount) > total + 0.005 ? { total } : {}),
          error: 'A este pedido ya le devolviste dinero antes. Confirma que quieres hacer otro reembolso.' });
      }
      if (images.list.length === 0) {
        return res.status(400).json({ success: false, error: 'Sube la captura del reembolso (el cliente la verá en el chat).' });
      }
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ success: false, error: 'Escribe cuánto le devolviste.' });
      }
      if (amount > total + 0.005) {
        return res.status(400).json({ success: false, error: `El reembolso no puede ser mayor que el total del pedido (${amountText(total)}).` });
      }
      refundAmount = amount;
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

    // Monedas de TikTok: no se da por entregado sin confirmar que la cuenta era la del pedido, que nuestra tarjeta ya no está
    // en ella y que la sesión quedó cerrada.
    // (Las que ya se marcaron aparte se confirmaron entonces.)
    if (status === 'delivered' && before.status !== 'delivered' && !confirmed(req.body, TIKTOK_DONE)
      && (await orderItems(id)).some((i) => tiktokCoins(i.id) && !(i.done && before.status === 'processing'))) {
      return res.status(409).json({ success: false, code: 'TIKTOK_CHECKS', error: TIKTOK_CHECKS });
    }
    // Y si se deja a medias con la cuenta abierta en nuestra computadora, lo mismo: nuestra tarjeta no se queda en una cuenta ajena.
    const inside = async () => (await tiktokState(id))?.inside && res.status(409).json({ success: false, code: 'TIKTOK_CLOSE', error: TIKTOK_CLOSE });
    const notInside = ['cancelled', 'rejected', 'refunded', 'payment_review'].includes(status) && !confirmed(req.body, ['card', 'session'])
      && before.status === 'processing' && (await orderProductIds(id)).some(tiktokCoins);
    if (notInside && await inside()) return;

    // Capturas: solo al entregar (la primera vez) o al reembolsar, y solo en pedidos con chat.
    const withImages = images.list.length > 0 && before.proof_key
      && ((status === 'delivered' && before.status !== 'delivered') || status === 'refunded');
    // Se guardan ANTES de cambiar el estado: si falla la subida, el pedido no queda a medias.
    let stored = withImages ? await storeImages(images.list) : [];
    if (!stored) return res.status(503).json({ success: false, error: NO_UPLOAD });

    // Recargas automáticas de este pedido (lib/autoDelivery.js): una compra en curso no se puede deshacer, así que se
    // avisa antes de entregarlo a mano, cancelarlo o reembolsarlo; las que aún no salieron se anulan.
    const conflict = (code, error, extra = {}) => {
      drop(stored);
      return res.status(409).json({ success: false, code, error, ...extra });
    };
    // Cambió justo ahora, entre la lectura de arriba y este punto.
    const raced = async () => {
      const now = await pool.query('SELECT status FROM orders WHERE id = $1', [id]).catch(() => null);
      return conflict(from ? 'STATE_CHANGED' : 'ORDER_CHANGED', CHANGED, { current: now?.rows[0]?.status });
    };
    if (before.status !== status) {
      const accept = Array.isArray(req.body?.accept) ? req.body.accept.filter((a) => typeof a === 'string') : [];
      const release = (dry) => releaseAutoDelivery(id, { accept, from: before.status, to: status, dry });
      // Primero solo se mira: si hay algo que avisar, no se cancela ningún regalo todavía.
      let auto = await release(true);
      if (auto === 'ok') {
        // Los regalos de la tienda se vuelven a mirar en su panel, y los que aún no salen se cancelan allá.
        const gifts = await releaseGifts(id, { accept, from: before.status, to: status });
        if (gifts.changed) return await raced();
        if (gifts.ask) return conflict('GIFT_ASK', gifts.error, { ask: gifts.ask, title: gifts.title, confirm: gifts.confirm });
        auto = await release(false);
      }
      if (auto === 'changed') return await raced();
      if (auto === 'running') return conflict('AUTO_IN_PROGRESS', supplierMode() === 'off'
        ? 'Una recarga de este pedido ya se había enviado a EyadStore y no se sabe si llegó. Revísalo ahí antes de seguir: el cliente podría recibirla igual.'
        : 'Hay una recarga automática en curso en este pedido: espera a que termine (suele tardar menos de 5 minutos). Si lo cambias ahora, el cliente podría recibirla igual.');
      if (auto === 'queued') return conflict('AUTO_QUEUED', 'Todavía falta comprar sola una recarga de este pedido. Si lo marcas Entregado ahora, esa recarga se anula y el cliente no la recibe.');
    }

    // Entregado a mano sin adjuntar nada: si el pedido llevaba regalos que salieron solos, su foto va con el aviso.
    if (status === 'delivered' && before.status !== 'delivered' && before.proof_key && !stored.length) stored = await giftReceipts(id);
    // Con la tienda cerrada los avisos dicen «apenas abramos», salvo que todo el pedido se entregue solo (a cualquier hora).
    const alone = status === 'processing' && !isOpenNow() && await deliversAlone(id).catch(() => false);
    // onlyFrom: si justo cambió (otro administrador o una entrega automática), no se pisa ni se avisa dos veces.
    const applied = await applyOrderStatus({
      id, from: before.status, onlyFrom: before.status, onlyRefundAt: before.refunded_at, status, note, refundAmount, stored, link,
      // Cancelar sin avisar. De un pago confirmado, una entrega, un rechazo o un reembolso el cliente se entera siempre.
      quiet: status === 'cancelled' && req.body?.notify === false, alone,
      // Rechazado, mandó otra captura y tampoco vale: se rechaza otra vez en un solo paso.
      again: status === 'rejected' && before.status === 'rejected' && !!before.new_proof_at, notInside });
    if (!applied) return await raced(); // las capturas guardadas se borran ahí
    const { order, changed, announce } = applied;
    announce();
    // Pago confirmado: lo que se entrega solo (por ID del jugador) se pide ahora. Aquí solo se anota (la compra va aparte):
    // así, cuando el panel recarga, ya ve la recarga en camino.
    if (changed && status === 'processing') {
      await queueAutoDelivery(order.id).catch((err) => console.error(`❌ Entrega automática del pedido #${order.order_id}:`, err.message));
      await queueGifts(order.id).catch((err) => console.error(`❌ Regalo automático del pedido #${order.order_id}:`, err.message));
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
   «YA LO ENTREGUÉ»
   POST /admin/orders/:id/done { items: [ids], images?, link?, tiktok?, undo? } — en un pedido con algo a mano y algo que sale
   solo, el equipo marca lo que ya entregó, con sus capturas. El pedido sigue en curso y pasa solo a Entregado cuando sale lo
   que falta (lib/handDelivery.js). `undo`: se marcó por error.
══════════════════════════════════════════ */
const DONE_WHY = {
  status: CHANGED,
  item: 'Este pedido acaba de cambiar. Revisa cómo quedó e inténtalo de nuevo.',
  code: 'Ese Club ya se entregó con un código que el cliente tiene en el chat: no se puede deshacer.',
};
export const adminHandOverController = async (req, res) => {
  const id = rowId(req.params.id), { items, undo } = req.body || {};
  if (!id || !Array.isArray(items) || !items.length || items.length > 100 || !items.every((n) => Number.isSafeInteger(n) && n > 0)) {
    return res.status(400).json({ success: false, error: 'Elige qué producto ya entregaste.' });
  }
  const log = (action, detail) => pool.query('INSERT INTO admin_audit (action, detail) SELECT $1, $2::jsonb || jsonb_build_object(\'orderId\', order_id) FROM orders WHERE id = $3',
    [action, JSON.stringify(detail), id]).catch((err) => console.error('⚠️ Auditoría:', err.message));
  try {
    if (undo === true) {
      const r = await handBack(id, items);
      if (r.why) return res.status(409).json({ success: false, code: 'STATE_CHANGED', error: DONE_WHY[r.why] });
      await log('items_undone', { items: r.names });
      return res.json({ success: true });
    }
    const images = readStatusImages(req.body);
    if (images.error) return res.status(400).json({ success: false, error: images.error });
    const rawLink = typeof req.body.link === 'string' ? req.body.link.trim() : '', link = rawLink ? parseActivationLink(rawLink) : null;
    if (rawLink && !link) return res.status(400).json({ success: false, error: 'Ese link no es válido: pega el enlace completo (empieza con https://).' });
    if (hasQrLink(link)) return res.status(422).json({ success: false, code: 'QR_IN_CHAT', error: 'Ese es el enlace de un QR de TikTok, no el link de activación del Nitro.' });
    const mine = (await orderItems(id)).filter((i) => items.includes(i.item) && !i.done);
    if (link && !usesActivationLink(mine.map((i) => i.id))) return res.status(400).json({ success: false, error: 'Ese producto no se entrega con un link de activación.' });
    if (mine.some((i) => tiktokCoins(i.id)) && !confirmed(req.body, TIKTOK_DONE)) return res.status(409).json({ success: false, code: 'TIKTOK_CHECKS', error: TIKTOK_CHECKS });
    const chat = !!(await pool.query('SELECT proof_key FROM orders WHERE id = $1', [id])).rows[0]?.proof_key;
    if (!chat && (link || images.list.length)) return res.status(400).json({ success: false, error: 'Este pedido no tiene chat: mándale las capturas por WhatsApp.' });
    // Se guardan ANTES de marcar nada: si falla la subida, el pedido no queda a medias.
    const stored = images.list.length ? await storeImages(images.list) : [];
    if (!stored) return res.status(503).json({ success: false, error: NO_UPLOAD });
    const r = await handOver(id, items, { stored, link }).catch((err) => { drop(stored); throw err; });
    if (r.why || r.again) drop(stored);
    if (r.again) return res.json({ success: true, again: true });
    if (r.why === 'auto') return res.status(409).json({ success: false, code: 'AUTO_IN_PROGRESS', error: `«${r.name}» se está entregando solo: espera a que termine o detenlo primero, para que no le llegue dos veces.` });
    if (r.why) return res.status(409).json({ success: false, code: 'STATE_CHANGED', error: DONE_WHY[r.why] });
    await log('items_done', { items: r.names, ...(stored.length ? { images: stored.length } : {}) });
    res.json({ success: true, delivered: r.delivered, left: r.left });
  } catch (err) {
    console.error('❌ Producto entregado a mano no guardado:', err.message);
    if (!res.headersSent) res.status(500).json({ success: false, error: 'No se pudo guardar. Inténtalo de nuevo.' });
  }
};

/* ══════════════════════════════════════════
   NOVEDADES PARA EL PANEL ("long polling")
   GET /admin/orders/events?since=<marca>&wait=1 — responde en cuanto cambia cualquier pedido
   (nuevo pedido, estado, mensaje, reseña…) o a los 25 s. El panel entonces recarga la lista: así
   todos los administradores ven lo mismo al instante, sin tener que actualizar la página. `ids`: qué pedidos cambiaron
   (para pedir solo esos con ?ids=); sin `ids`, hay que recargar todo.
══════════════════════════════════════════ */
export const adminOrderEventsController = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const since = Number(req.query.since);
  const reply = () => res.json({ success: true, changed: !Number.isFinite(since) || lastOrderChange() > since, at: lastOrderChange(),
    ids: Number.isFinite(since) ? changedSince(since) ?? undefined : undefined });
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
  const id = rowId(req.params.id);
  if (!id) return res.status(400).json({ success: false, error: 'id no válido.' });
  try {
    const r = await pool.query('SELECT proof_key, proof_type FROM orders WHERE id = $1', [id]);
    const row = r.rows[0];
    if (!row?.proof_key) return res.status(404).json({ success: false, error: 'Este pedido no tiene comprobante.' });
    const file = await getObject(row.proof_key);
    if (!file) return res.status(404).json({ success: false, error: 'No se encontró el archivo del comprobante.' });
    sendImageFile(res, file.body, row.proof_type, 'private, max-age=300');
  } catch (err) {
    console.error('❌ Error leyendo comprobante:', err.message);
    res.status(500).json({ success: false, error: 'Error al leer el comprobante.' });
  }
};
