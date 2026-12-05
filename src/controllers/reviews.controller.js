// Recepción y reseñas (dic 2026).
//  - El cliente confirma en "Mi pedido" que recibió su pedido entregado.
//  - Luego deja una reseña (estrellas + comentario opcional) que puede llevar la captura de la
//    entrega que le enviamos. Solo se publica si el cliente lo acepta y el administrador la aprueba.
import pool from '../db.js';
import { getObject } from '../lib/storage.js';
import { addMessage, chatClosure } from '../lib/chat.js';
import { notifyOrder } from '../lib/chatBus.js';
import { orderByToken, orderById } from './chat.controller.js';

export const MAX_REVIEW_COMMENT = 500;
const notFound = (res) => res.status(404).json({ success: false, error: 'Pedido no encontrado.' });

/** "Diego Pérez" → "Diego P." (lo que se muestra en la web). */
export function publicName(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return 'Cliente';
    const first = parts[0].slice(0, 24);
    return parts[1] ? `${first} ${parts[1][0].toUpperCase()}.` : first;
}

/* ── Cliente ─────────────────────────────────────────────────────────────── */

export const customerReceivedController = async (req, res) => {
    try {
        const order = await orderByToken(req.params.token);
        if (!order) return notFound(res);
        if (order.status !== 'delivered') {
            return res.status(409).json({ success: false, error: 'Tu pedido aún no figura como entregado.' });
        }
        // Confirmar la recepción cierra el chat (también si antes había avisado de un problema).
        const r = await pool.query(
            `UPDATE orders SET received_at = NOW(), chat_state = CASE WHEN chat_state = 'open' THEN NULL ELSE chat_state END
              WHERE id = $1 AND received_at IS NULL RETURNING id`, [order.id]);
        if (r.rowCount) {
            await addMessage(order.id, { sender: 'customer', kind: 'status', body: 'received' });
            notifyOrder(order.id);
        }
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Recepción no guardada:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo guardar. Inténtalo de nuevo.' });
    }
};

/** "Tengo un problema" tras la entrega: el chat sigue abierto hasta que lo cierres en el panel. */
export const customerProblemController = async (req, res) => {
    try {
        const order = await orderByToken(req.params.token);
        if (!order) return notFound(res);
        if (order.status !== 'delivered') return res.json({ success: true }); // el chat ya está abierto
        if (order.received_at) {
            return res.status(409).json({ success: false, error: 'Ya confirmaste que lo recibiste. Escríbenos por WhatsApp.' });
        }
        if (chatClosure(order) === 'admin') {
            return res.status(409).json({ success: false, error: 'Este chat ya se cerró. Escríbenos por WhatsApp.' });
        }
        const r = await pool.query(
            `UPDATE orders SET chat_state = 'open' WHERE id = $1 AND chat_state IS DISTINCT FROM 'open' RETURNING id`, [order.id]);
        if (r.rowCount) {
            await addMessage(order.id, { sender: 'customer', kind: 'status', body: 'problem' });
            notifyOrder(order.id);
        }
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Aviso de problema no guardado:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo guardar. Inténtalo de nuevo.' });
    }
};

/** Panel: reabrir o cerrar el chat de un pedido entregado. */
export const adminChatStateController = async (req, res) => {
    const state = req.body?.state;
    if (!['open', 'closed'].includes(state)) return res.status(400).json({ success: false, error: 'Estado no válido.' });
    try {
        const order = await orderById(req.params.id);
        if (!order) return res.status(404).json({ success: false, error: 'Chat no encontrado.' });
        if (order.status !== 'delivered') {
            return res.status(409).json({ success: false, error: 'Solo se puede abrir o cerrar el chat de un pedido entregado.' });
        }
        const wasClosed = !!chatClosure(order);
        await pool.query('UPDATE orders SET chat_state = $2 WHERE id = $1', [order.id, state]);
        if (wasClosed !== (state === 'closed')) {
            await addMessage(order.id, { sender: 'system', kind: 'status', body: state === 'open' ? 'chat_open' : 'chat_closed' });
        }
        notifyOrder(order.id);
        pool.query('INSERT INTO admin_audit (action, detail) VALUES ($1, $2)',
            ['chat_state', JSON.stringify({ orderId: order.id, state })]).catch(() => {});
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Chat: abrir/cerrar:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo cambiar el chat.' });
    }
};

export const customerReviewController = async (req, res) => {
    try {
        const order = await orderByToken(req.params.token);
        if (!order) return notFound(res);
        if (order.status !== 'delivered') {
            return res.status(409).json({ success: false, error: 'Podrás dejar tu reseña cuando tu pedido esté entregado.' });
        }
        const rating = Number(req.body?.rating);
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
            return res.status(400).json({ success: false, error: 'Elige de 1 a 5 estrellas.' });
        }
        const comment = typeof req.body?.comment === 'string' ? req.body.comment.replace(/\r\n/g, '\n').trim() : '';
        if (comment.length > MAX_REVIEW_COMMENT) {
            return res.status(400).json({ success: false, error: `El comentario es muy largo (máx. ${MAX_REVIEW_COMMENT} caracteres).` });
        }
        const consent = req.body?.consent === true;
        const withImage = req.body?.includeImage === true;

        const prev = await pool.query('SELECT status FROM order_reviews WHERE order_id = $1', [order.id]);
        if (prev.rows[0] && prev.rows[0].status !== 'pending') {
            return res.status(409).json({ success: false, error: 'Ya dejaste tu reseña. ¡Gracias!' });
        }

        let imageKey = null, imageType = null;
        if (withImage) {
            const shot = await pool.query(
                `SELECT image_key, image_type FROM order_messages
                  WHERE order_id = $1 AND kind = 'image' AND meta->>'delivery' = 'true'
                  ORDER BY id DESC LIMIT 1`, [order.id]);
            imageKey = shot.rows[0]?.image_key || null;
            imageType = shot.rows[0]?.image_type || null;
        }
        const items = await pool.query('SELECT name FROM order_items WHERE order_id = $1 ORDER BY id', [order.id]);
        const product = items.rows.map((i) => i.name).join(', ').slice(0, 200) || null;

        await pool.query(
            `INSERT INTO order_reviews (order_id, rating, comment, image_key, image_type, display_name, product, consent, lang)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             ON CONFLICT (order_id) DO UPDATE
                SET rating = EXCLUDED.rating, comment = EXCLUDED.comment, image_key = EXCLUDED.image_key,
                    image_type = EXCLUDED.image_type, consent = EXCLUDED.consent, created_at = NOW()
              WHERE order_reviews.status = 'pending'`,
            [order.id, rating, comment || null, imageKey, imageType, publicName(order.name), product, consent, order.lang === 'EN' ? 'EN' : 'ES'],
        );
        // Dejar la reseña también confirma la recepción.
        await pool.query(
            `UPDATE orders SET received_at = NOW(), chat_state = CASE WHEN chat_state = 'open' THEN NULL ELSE chat_state END
              WHERE id = $1 AND received_at IS NULL`, [order.id]);
        if (!prev.rows[0]) await addMessage(order.id, { sender: 'customer', kind: 'status', body: 'reviewed', meta: { rating } });
        notifyOrder(order.id);
        res.status(prev.rows[0] ? 200 : 201).json({ success: true });
    } catch (err) {
        console.error('❌ Reseña no guardada:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo enviar tu reseña. Inténtalo de nuevo.' });
    }
};

/* ── Panel ───────────────────────────────────────────────────────────────── */

export const adminReviewsController = async (req, res) => {
    try {
        const r = await pool.query(
            `SELECT rv.id, rv.rating, rv.comment, rv.display_name, rv.product, rv.consent, rv.status,
                    rv.created_at, rv.moderated_at, (rv.image_key IS NOT NULL) AS has_image,
                    o.id AS db_id, o.order_id, o.form_data->>'name' AS customer_name, o.user_email
               FROM order_reviews rv JOIN orders o ON o.id = rv.order_id
              ORDER BY (rv.status = 'pending') DESC, rv.created_at DESC
              LIMIT 300`);
        res.set('Cache-Control', 'no-store');
        res.json({
            success: true,
            reviews: r.rows.map((x) => ({
                id: x.id, rating: x.rating, comment: x.comment || '', displayName: x.display_name, product: x.product,
                consent: x.consent, status: x.status, createdAt: x.created_at, moderatedAt: x.moderated_at,
                hasImage: x.has_image, dbId: String(x.db_id), orderId: x.order_id, customerName: x.customer_name || '',
                email: x.user_email,
            })),
        });
    } catch (err) {
        console.error('❌ Reseñas (panel):', err.message);
        res.status(500).json({ success: false, error: 'Error al cargar las reseñas.' });
    }
};

export const adminReviewStatusController = async (req, res) => {
    const id = Number(req.params.id);
    const status = req.body?.status;
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ success: false, error: 'id no válido.' });
    if (!['approved', 'hidden', 'pending'].includes(status)) return res.status(400).json({ success: false, error: 'Estado no válido.' });
    try {
        const cur = await pool.query('SELECT consent FROM order_reviews WHERE id = $1', [id]);
        if (!cur.rows[0]) return res.status(404).json({ success: false, error: 'Reseña no encontrada.' });
        if (status === 'approved' && !cur.rows[0].consent) {
            return res.status(409).json({ success: false, error: 'El cliente no aceptó que se publique: solo la ves tú.' });
        }
        const upd = await pool.query('UPDATE order_reviews SET status = $2, moderated_at = NOW() WHERE id = $1 RETURNING order_id', [id, status]);
        notifyOrder(upd.rows[0].order_id); // el cliente ve "publicada" al instante
        pool.query('INSERT INTO admin_audit (action, detail) VALUES ($1, $2)',
            ['review_status', JSON.stringify({ reviewId: id, status })]).catch(() => {});
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Reseña: cambio de estado:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo cambiar el estado.' });
    }
};

async function sendReviewImage(res, where, params, cache) {
    const r = await pool.query(`SELECT image_key, image_type FROM order_reviews WHERE ${where} AND image_key IS NOT NULL`, params);
    const row = r.rows[0];
    if (!row) return res.status(404).json({ success: false, error: 'Imagen no encontrada.' });
    const file = await getObject(row.image_key);
    if (!file) return res.status(404).json({ success: false, error: 'Imagen no encontrada.' });
    res.set({
        'Content-Type': row.image_type || 'application/octet-stream',
        'Cache-Control': cache,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'",
    });
    res.status(200).send(file.body);
}

export const adminReviewImageController = async (req, res) => {
    try {
        await sendReviewImage(res, 'id = $1', [Number(req.params.id) || 0], 'private, max-age=3600');
    } catch (err) {
        console.error('❌ Reseña: imagen (panel):', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'Error al cargar la imagen.' });
    }
};

/* ── Público (web) ───────────────────────────────────────────────────────── */

export const publicReviewsController = async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 12, 1), 30);
    try {
        const [list, stats] = await Promise.all([
            pool.query(
                `SELECT id, rating, comment, display_name, product, created_at, (image_key IS NOT NULL) AS has_image
                   FROM order_reviews WHERE status = 'approved'
                  ORDER BY created_at DESC LIMIT $1`, [limit]),
            pool.query(`SELECT COUNT(*)::int AS count, COALESCE(ROUND(AVG(rating)::numeric, 1), 0)::float AS avg
                          FROM order_reviews WHERE status = 'approved'`),
        ]);
        res.set('Cache-Control', 'public, max-age=120');
        res.json({
            success: true,
            stats: stats.rows[0],
            reviews: list.rows.map((x) => ({
                id: x.id, rating: x.rating, comment: x.comment || '', name: x.display_name || 'Cliente',
                product: x.product || '', date: x.created_at, hasImage: x.has_image,
            })),
        });
    } catch (err) {
        console.error('❌ Reseñas públicas:', err.message);
        res.status(500).json({ success: false, error: 'Error al cargar las reseñas.' });
    }
};

export const publicReviewImageController = async (req, res) => {
    try {
        await sendReviewImage(res, "id = $1 AND status = 'approved'", [Number(req.params.id) || 0], 'public, max-age=86400');
    } catch (err) {
        console.error('❌ Reseña: imagen pública:', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'Error al cargar la imagen.' });
    }
};
