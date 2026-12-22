// Chat del pedido (dic 2026): mensajes entre el cliente (página /mi-pedido) y el panel.
// Solo existe en pedidos con comprobante. Tipos de mensaje:
//   text   — texto
//   image  — imagen (R2 / disco); el comprobante inicial también se muestra así
//   status — cambio de estado (lo escribe el sistema): body = estado, meta.note = motivo
//   access — acceso a la cuenta cifrado (ver accessVault.js); se borra al terminar el pedido
// Club de Fortnite Global: status 'club_code' / 'club_access' = lo que eligió el cliente; el código
// va como texto con meta.clubCode (ver club.js).
import crypto from 'node:crypto';
import pool from '../db.js';
import { ACCESS_TTL_HOURS } from './accessVault.js';

export const MAX_TEXT = 1000;
export const MAX_MESSAGES_PER_ORDER = 400;
// refunded = le devolvimos el dinero (con la captura del reembolso en el chat).
export const FINAL_STATUSES = ['delivered', 'rejected', 'cancelled', 'refunded'];

// Tras la entrega el chat se cierra solo: cuando el cliente confirma que lo recibió o, si no
// responde, a las 48 h. Si avisa de un problema (o lo reabres desde el panel) sigue abierto
// hasta que lo cierres. Cerrado = se puede leer, pero el cliente ya no escribe.
export const CHAT_GRACE_HOURS = 48;

/**
 * ¿Por qué está cerrado el chat? null = abierto.
 * @returns {null | 'cancelled' | 'admin' | 'received' | 'timeout'}
 */
export function chatClosure(order, now = Date.now()) {
    if (order.status === 'cancelled') return 'cancelled';
    // Reembolsado: el chat sigue abierto 48 h por si el cliente tiene dudas (o hasta que lo cierres).
    if (order.status === 'refunded') {
        if (order.chat_state === 'open') return null;
        if (order.chat_state === 'closed') return 'admin';
        const since = new Date(order.refunded_at || order.updated_at).getTime();
        return now - since >= CHAT_GRACE_HOURS * 3600_000 ? 'timeout' : null;
    }
    if (order.status !== 'delivered') return null;
    if (order.chat_state === 'open') return null;
    if (order.chat_state === 'closed') return 'admin';
    if (order.received_at) return 'received';
    const since = new Date(order.delivered_at || order.updated_at).getTime();
    return now - since >= CHAT_GRACE_HOURS * 3600_000 ? 'timeout' : null;
}

/**
 * ¿El cliente avisó de un problema y sigue sin resolverse? Manda el último de los dos avisos del chat: 'problem' (lo
 * reportó el cliente) o 'chat_open' (lo reabrió el equipo; si el cliente no avisa después, no es un problema).
 * Solo tiene sentido con el pedido entregado, el chat abierto (chat_state = 'open') y sin confirmar la recepción.
 */
export async function hasOpenProblem(orderId, db = pool) {
    const r = await db.query(
        `SELECT body FROM order_messages WHERE order_id = $1 AND kind = 'status' AND body IN ('problem', 'chat_open')
          ORDER BY id DESC LIMIT 1`, [orderId]);
    return r.rows[0]?.body === 'problem';
}

/** Ejecuta fn(client, pedido) en una transacción con el pedido bloqueado: dos cambios a la vez van uno tras otro. */
async function withLockedOrder(orderId, db, fn) {
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        const r = await client.query(
            `SELECT status, received_at, delivered_at, refunded_at, updated_at, chat_state FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
        const result = await fn(client, r.rows[0]);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

/**
 * "Tengo un problema": abre el chat y deja el aviso, aunque el equipo ya lo hubiera reabierto antes. Dos toques
 * seguidos no duplican el aviso y, si algo falla, no queda abierto sin aviso.
 * @returns {Promise<'new' | 'already' | 'received' | 'closed' | 'not_delivered'>} 'new' = aviso guardado (hay que alertar al equipo)
 */
export const reportProblem = (orderId, db = pool) => withLockedOrder(orderId, db, async (client, order) => {
    if (order?.status !== 'delivered') return 'not_delivered';
    if (order.received_at) return 'received';
    if (chatClosure(order) === 'admin') return 'closed';
    if (order.chat_state === 'open' && await hasOpenProblem(orderId, client)) return 'already';
    await client.query(`UPDATE orders SET chat_state = 'open' WHERE id = $1`, [orderId]);
    await addMessage(orderId, { sender: 'customer', kind: 'status', body: 'problem' }, client);
    return 'new';
});

/**
 * Panel: reabrir ('open') o cerrar ('closed') el chat de un pedido entregado o reembolsado. El estado y su aviso se
 * guardan juntos: si quedara abierto sin 'chat_open', un problema viejo ya resuelto contaría como vigente.
 * @returns {Promise<boolean>} false = el pedido no está entregado ni reembolsado
 */
export const setChatState = (orderId, state, db = pool) => withLockedOrder(orderId, db, async (client, order) => {
    if (order?.status !== 'delivered' && order?.status !== 'refunded') return false;
    const wasClosed = !!chatClosure(order);
    await client.query('UPDATE orders SET chat_state = $2 WHERE id = $1', [orderId, state]);
    if (wasClosed !== (state === 'closed')) {
        await addMessage(orderId, { sender: 'system', kind: 'status', body: state === 'open' ? 'chat_open' : 'chat_closed' }, client);
    }
    return true;
});

/** Ruta de una imagen del chat en el almacenamiento (R2 / disco). */
export function chatImageKey(ext) {
    const d = new Date();
    return `chat/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${crypto.randomBytes(16).toString('hex')}.${ext}`;
}

/** @param {import('pg').Pool | import('pg').PoolClient} [db] */
export async function addMessage(orderId, { sender, kind = 'text', body = null, meta = null, imageKey = null, imageType = null, secret = null }, db = pool) {
    const r = await db.query(
        `INSERT INTO order_messages (order_id, sender, kind, body, meta, image_key, image_type, secret_enc)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [orderId, sender, kind, body, meta ? JSON.stringify(meta) : null, imageKey, imageType, secret],
    );
    return Number(r.rows[0].id);
}

/** Productos del pedido (para saber cómo se entrega: ver paymentProof.js → deliveryKind). */
export async function orderProductIds(orderId) {
    const r = await pool.query('SELECT product_id FROM order_items WHERE order_id = $1 ORDER BY id', [orderId]);
    return r.rows.map((x) => x.product_id);
}

export async function countMessages(orderId) {
    const r = await pool.query('SELECT COUNT(*)::int AS n FROM order_messages WHERE order_id = $1', [orderId]);
    return r.rows[0].n;
}

/** Mensajes con id > after (en orden). El contenido del acceso nunca sale de aquí. */
export async function listMessages(orderId, after = 0) {
    const r = await pool.query(
        `SELECT id, sender, kind, body, meta, (image_key IS NOT NULL) AS has_image, created_at,
                (secret_enc IS NOT NULL AND created_at > NOW() - make_interval(hours => $3)) AS access_available
           FROM order_messages
          WHERE order_id = $1 AND id > $2
          ORDER BY id
          LIMIT ${MAX_MESSAGES_PER_ORDER}`,
        [orderId, after, ACCESS_TTL_HOURS],
    );
    return r.rows.map((m) => ({
        id: Number(m.id),
        from: m.sender,
        kind: m.kind,
        text: m.kind === 'text' ? m.body : undefined,
        status: m.kind === 'status' ? m.body : undefined,
        note: m.meta?.note || undefined,
        proof: m.meta?.proof === true || undefined,
        auto: m.meta?.auto || undefined, // mensaje automático (ver chatAuto.js)
        delivery: m.meta?.delivery === true || undefined, // captura de la entrega (al marcar entregado)
        refund: m.meta?.refund === true || undefined,     // captura del reembolso
        amount: m.kind === 'status' && m.meta?.amount != null ? Number(m.meta.amount) : undefined, // monto reembolsado
        currency: m.kind === 'status' && m.meta?.currency ? m.meta.currency : undefined,
        rating: m.meta?.rating || undefined, // aviso "dejó una reseña"
        clubCode: m.meta?.clubCode || undefined, // código del Club de Fortnite (ver lib/club.js)
        activationLink: m.meta?.activationLink || undefined, // link de la prueba de Discord Nitro (ver lib/activationLink.js)
        hasImage: m.has_image || undefined,
        accessAvailable: m.kind === 'access' ? m.access_available : undefined,
        at: m.created_at,
    }));
}

/** Borra el acceso guardado de un pedido (al terminarlo). Devuelve cuántos se borraron. */
export async function purgeAccess(orderId, db = pool) {
    const r = await db.query(
        `UPDATE order_messages SET secret_enc = NULL
          WHERE order_id = $1 AND kind = 'access' AND secret_enc IS NOT NULL`,
        [orderId],
    );
    return r.rowCount;
}

/** Borra los accesos con más de 24 h (se llama cada pocos minutos desde app.js). */
export async function sweepExpiredAccess() {
    const r = await pool.query(
        `UPDATE order_messages SET secret_enc = NULL
          WHERE kind = 'access' AND secret_enc IS NOT NULL
            AND created_at < NOW() - make_interval(hours => $1)`,
        [ACCESS_TTL_HOURS],
    );
    return r.rowCount;
}
