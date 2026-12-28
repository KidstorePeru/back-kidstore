// Recepción y reseñas (dic 2026).
//  - Al entregar, "Mi pedido" le pide las estrellas: enviarlas confirma que lo recibió (o confirma sin dejar reseña). Si no
//    hace nada, al día siguiente le llega un recordatorio (lib/reviewAsk.js).
//  - La reseña (estrellas + comentario opcional) puede llevar la captura de la
//    entrega que le enviamos. Si el cliente acepta publicarla, sale sola en la web (buena o mala);
//    solo se retiene para el panel si podría tener insultos o datos personales (lib/reviewCheck.js).
import pool from '../db.js';
import { getObject } from '../lib/storage.js';
import { rowId } from '../lib/ids.js';
import { sendImageFile } from '../lib/sendImage.js';
import { addMessage, reportProblem, setChatState } from '../lib/chat.js';
import { notifyOrder } from '../lib/chatBus.js';
import { orderByToken, orderById } from './chat.controller.js';
import { orderGames, isReviewGame, REVIEW_GAMES } from '../lib/reviewGames.js';
import { publicName, reviewHoldReason } from '../lib/reviewCheck.js';
import { declineReview } from '../lib/reviewAsk.js';
import { adminTexts } from '../lib/push.js';
import { alertAdmins } from '../lib/adminAlert.js';
import { cleanBlock, isBlank } from '../lib/cleanText.js';
import { publicName as productName } from '../lib/productNames.js';

export { publicName };
export const MAX_REVIEW_COMMENT = 500;
const notFound = (res) => res.status(404).json({ success: false, error: 'Pedido no encontrado.' });

/* ── Cliente ─────────────────────────────────────────────────────────────── */

export const customerReceivedController = async (req, res) => {
    try {
        const order = await orderByToken(req.params.token);
        if (!order) return notFound(res);
        if (order.status !== 'delivered') {
            return res.status(409).json({ success: false, error: 'Tu pedido aún no figura como entregado.' });
        }
        if (req.body?.noReview === true) await declineReview(order.id); // «Lo recibí, sin reseña»: tampoco se le recuerda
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

/** «Ahora no»: no quiere dejar reseña de este pedido, así que no se le recuerda. */
export const customerNoReviewController = async (req, res) => {
    try {
        const order = await orderByToken(req.params.token);
        if (!order) return notFound(res);
        await declineReview(order.id);
        notifyOrder(order.id);
        res.json({ success: true });
    } catch (err) {
        console.error('❌ «Ahora no» a la reseña no guardado:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo guardar. Inténtalo de nuevo.' });
    }
};

/** "Tengo un problema" tras la entrega: el chat sigue abierto hasta que lo cierres en el panel y se avisa al equipo. */
export const customerProblemController = async (req, res) => {
    try {
        const order = await orderByToken(req.params.token);
        if (!order) return notFound(res);
        const result = await reportProblem(order.id);
        if (result === 'received') {
            return res.status(409).json({ success: false, error: 'Ya confirmaste que lo recibiste. Escríbenos por WhatsApp.' });
        }
        if (result === 'closed') {
            return res.status(409).json({ success: false, error: 'Este chat ya se cerró. Escríbenos por WhatsApp.' });
        }
        if (result === 'late') {
            return res.status(409).json({ success: false, error: 'Este pedido se entregó hace más de una semana. Escríbenos por WhatsApp y lo vemos.' });
        }
        if (result === 'not_delivered') { // su página quedó desactualizada: no se le dice que ya nos avisó
            return res.status(409).json({ success: false, error: 'Tu pedido cambió de estado. Actualiza la página para ver las novedades.' });
        }
        if (result === 'new') {
            notifyOrder(order.id);
            alertAdmins(adminTexts.problem({ dbId: order.id, orderId: order.order_id, name: order.name }));
        }
        res.json({ success: true }); // ('already': el equipo ya estaba avisado)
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
        if (!await setChatState(order.id, state)) {
            return res.status(409).json({ success: false, error: 'Solo se puede abrir o cerrar el chat de un pedido entregado o reembolsado.' });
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
        const written = cleanBlock(req.body?.comment, MAX_REVIEW_COMMENT + 1);
        const comment = isBlank(written) ? '' : written;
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
                  ORDER BY id ASC LIMIT 1`, [order.id]); // la primera captura de la entrega (la principal)
            imageKey = shot.rows[0]?.image_key || null;
            imageType = shot.rows[0]?.image_type || null;
        }
        const items = await pool.query('SELECT product_id, name, image FROM order_items WHERE order_id = $1 ORDER BY id', [order.id]);
        // El nombre del producto llega en el pedido: en la web sale el del catálogo, no lo que alguien haya escrito ahí.
        const product = items.rows.map((i) => productName({ id: i.product_id, name: i.name }, order.lang === 'EN' ? 'EN' : 'ES')).join(', ').slice(0, 200) || null;
        const games = orderGames(items.rows);
        // Se publica sola si el cliente aceptó; se retiene solo si podría tener insultos o datos personales.
        // El nombre que se publica y los productos (llegan del pedido) también se revisan.
        const flag = consent ? (reviewHoldReason(comment) || reviewHoldReason(`${publicName(order.name) || ''}\n${product || ''}`)) : null;
        const status = !consent ? 'private' : flag ? 'pending' : 'approved';

        const saved = await pool.query(
            `INSERT INTO order_reviews (order_id, rating, comment, image_key, image_type, display_name, product, consent, lang, games, status, flag)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
             ON CONFLICT (order_id) DO UPDATE
                SET rating = EXCLUDED.rating, comment = EXCLUDED.comment, image_key = EXCLUDED.image_key,
                    image_type = EXCLUDED.image_type, consent = EXCLUDED.consent, status = EXCLUDED.status,
                    flag = EXCLUDED.flag, created_at = NOW()
              WHERE order_reviews.status = 'pending'
             RETURNING (xmax = 0) AS added`,
            [order.id, rating, comment || null, imageKey, imageType, publicName(order.name), product, consent, order.lang === 'EN' ? 'EN' : 'ES', games, status, flag],
        );
        // Dos toques a la vez: la otra ya entró y salió publicada (o privada).
        if (!saved.rowCount) return res.status(409).json({ success: false, error: 'Ya dejaste tu reseña. ¡Gracias!' });
        const { added } = saved.rows[0];
        // Dejar la reseña también confirma la recepción, menos con 1 o 2 estrellas: puede que no le haya llegado, así que el
        // chat sigue abierto y aún puede avisar de un problema.
        await pool.query(
            `UPDATE orders SET review_ask_at = NULL,
                    received_at = CASE WHEN $2 THEN COALESCE(received_at, NOW()) ELSE received_at END,
                    chat_state  = CASE WHEN $2 AND received_at IS NULL AND chat_state = 'open' THEN NULL ELSE chat_state END
              WHERE id = $1`, [order.id, rating > 2]);
        if (added) await addMessage(order.id, { sender: 'customer', kind: 'status', body: 'reviewed', meta: { rating } });
        notifyOrder(order.id);
        res.status(added ? 201 : 200).json({ success: true, status });
        // Aviso al equipo: las retenidas (hay que mirarlas) y las de 1–2 estrellas (cliente descontento), también las
        // privadas: pasadas las 48 h es la única forma de decir en la web que algo salió mal.
        if (status === 'pending' || rating <= 2) {
            alertAdmins(adminTexts.review({ dbId: order.id, orderId: order.order_id, rating, comment, status }));
        }
    } catch (err) {
        console.error('❌ Reseña no guardada:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo enviar tu reseña. Inténtalo de nuevo.' });
    }
};

/* ── Panel ───────────────────────────────────────────────────────────────── */

/** De los pedidos entregados (los que se siguen en la web), cuántos dejaron reseña. */
async function reviewRate() {
    const week = `o.delivered_at > NOW() - INTERVAL '7 days'`;
    const before = `o.delivered_at <= NOW() - INTERVAL '7 days' AND o.delivered_at > NOW() - INTERVAL '14 days'`;
    const r = await pool.query(
        `SELECT COUNT(*)::int AS delivered, COUNT(rv.id)::int AS reviewed,
                COUNT(*) FILTER (WHERE ${week})::int AS week, COUNT(rv.id) FILTER (WHERE ${week})::int AS week_reviewed,
                COUNT(*) FILTER (WHERE ${before})::int AS before, COUNT(rv.id) FILTER (WHERE ${before})::int AS before_reviewed,
                COUNT(o.review_asked_at)::int AS asked, COUNT(rv.id) FILTER (WHERE rv.created_at > o.review_asked_at)::int AS asked_reviewed
           FROM orders o LEFT JOIN order_reviews rv ON rv.order_id = o.id
          WHERE o.status = 'delivered' AND o.proof_key IS NOT NULL AND o.delivered_at > NOW() - INTERVAL '30 days'`);
    const x = r.rows[0];
    return {
        days: 30, delivered: x.delivered, reviewed: x.reviewed,
        week: { delivered: x.week, reviewed: x.week_reviewed }, before: { delivered: x.before, reviewed: x.before_reviewed },
        asked: x.asked, askedReviewed: x.asked_reviewed,
    };
}

/**
 * Reseñas para el panel: primero las retenidas y luego de la más nueva a la más antigua.
 *   ?limit=300 (máx. 500) · ?offset=0 · ?status=approved|pending|private|hidden
 * asks: de los pedidos entregados en los últimos 30 días, cuántos dejaron reseña (y los de esta semana y la anterior), y
 * cuántas llegaron después del recordatorio.
 * stats: de TODAS, no solo de las que van en la lista: total, cuántas hay en cada estado y, de las publicadas, promedio y
 * cuántas de cada nota.
 */
export const adminReviewsController = async (req, res) => {
    const limit = Math.min(Math.max(Math.floor(Number(req.query.limit)) || 300, 1), 500);
    const offset = Math.min(Math.max(Math.floor(Number(req.query.offset)) || 0, 0), 100_000);
    const status = ['approved', 'pending', 'private', 'hidden'].includes(req.query.status) ? req.query.status : null;
    try {
        const [r, counts, asks] = await Promise.all([pool.query(
            `SELECT rv.id, rv.rating, rv.comment, rv.display_name, rv.product, rv.consent, rv.status, rv.games, rv.featured, rv.flag,
                    rv.created_at, rv.moderated_at, (rv.image_key IS NOT NULL) AS has_image,
                    o.id AS db_id, o.order_id, o.form_data->>'name' AS customer_name, o.user_email
               FROM order_reviews rv JOIN orders o ON o.id = rv.order_id
              WHERE $3::text IS NULL OR rv.status = $3
              ORDER BY (rv.status = 'pending') DESC, rv.created_at DESC, rv.id DESC
              LIMIT $1 OFFSET $2`, [limit + 1, offset, status]),
        pool.query('SELECT status, rating, COUNT(*)::int AS n FROM order_reviews GROUP BY status, rating'),
        reviewRate()]);
        const byStatus = { approved: 0, pending: 0, private: 0, hidden: 0 };
        const dist = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
        let stars = 0;
        for (const c of counts.rows) {
            byStatus[c.status] = (byStatus[c.status] || 0) + c.n;
            if (c.status === 'approved') { dist[c.rating] += c.n; stars += c.rating * c.n; }
        }
        res.set('Cache-Control', 'no-store');
        res.json({
            success: true,
            stats: {
                total: counts.rows.reduce((a, c) => a + c.n, 0), byStatus, dist,
                avg: byStatus.approved ? Math.round((stars / byStatus.approved) * 10) / 10 : 0,
            },
            asks,
            hasMore: r.rows.length > limit,
            reviews: r.rows.slice(0, limit).map((x) => ({
                id: x.id, rating: x.rating, comment: x.comment || '', displayName: x.display_name, product: x.product,
                consent: x.consent, status: x.status, createdAt: x.created_at, moderatedAt: x.moderated_at,
                hasImage: x.has_image, dbId: String(x.db_id), orderId: x.order_id, customerName: x.customer_name || '',
                email: x.user_email, games: x.games || [], featured: x.featured, flag: x.flag || null,
            })),
        });
    } catch (err) {
        console.error('❌ Reseñas (panel):', err.message);
        res.status(500).json({ success: false, error: 'Error al cargar las reseñas.' });
    }
};

export const adminReviewStatusController = async (req, res) => {
    const id = rowId(req.params.id);
    const status = req.body?.status;
    if (!id) return res.status(400).json({ success: false, error: 'id no válido.' });
    // Destacar / quitar de destacadas (sale primero en la web). Solo reseñas publicadas.
    if (typeof req.body?.featured === 'boolean' && status === undefined) {
        try {
            const upd = await pool.query(
                `UPDATE order_reviews SET featured = $2 WHERE id = $1 AND (status = 'approved' OR $2 = FALSE) RETURNING id`, [id, req.body.featured]);
            if (!upd.rowCount) return res.status(409).json({ success: false, error: 'Primero publica la reseña para poder destacarla.' });
            pool.query('INSERT INTO admin_audit (action, detail) VALUES ($1, $2)',
                ['review_featured', JSON.stringify({ reviewId: id, featured: req.body.featured })]).catch(() => {});
            return res.json({ success: true });
        } catch (err) {
            console.error('❌ Reseña: destacar:', err.message);
            return res.status(500).json({ success: false, error: 'No se pudo cambiar.' });
        }
    }
    if (!['approved', 'hidden', 'pending'].includes(status)) return res.status(400).json({ success: false, error: 'Estado no válido.' });
    try {
        const cur = await pool.query('SELECT consent FROM order_reviews WHERE id = $1', [id]);
        if (!cur.rows[0]) return res.status(404).json({ success: false, error: 'Reseña no encontrada.' });
        if (status === 'approved' && !cur.rows[0].consent) {
            return res.status(409).json({ success: false, error: 'El cliente no aceptó que se publique: solo la ves tú.' });
        }
        // Sin permiso del cliente nunca vuelve a "por revisar": queda privada.
        const next = status === 'pending' && !cur.rows[0].consent ? 'private' : status;
        const upd = await pool.query(
            `UPDATE order_reviews SET status = $2, moderated_at = NOW(), featured = (featured AND $3)
              WHERE id = $1 RETURNING order_id`, [id, next, next === 'approved']);
        notifyOrder(upd.rows[0].order_id); // el cliente ve "publicada" al instante
        pool.query('INSERT INTO admin_audit (action, detail) VALUES ($1, $2)',
            ['review_status', JSON.stringify({ reviewId: id, status: next })]).catch(() => {});
        res.json({ success: true, status: next });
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
    sendImageFile(res, file.body, row.image_type, cache);
}

export const adminReviewImageController = async (req, res) => {
    try {
        await sendReviewImage(res, 'id = $1', [rowId(req.params.id)], 'private, max-age=3600');
    } catch (err) {
        console.error('❌ Reseña: imagen (panel):', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'Error al cargar la imagen.' });
    }
};

/* ── Público (web) ───────────────────────────────────────────────────────── */

/**
 * Reseñas publicadas para la web.
 *   ?game=<slug>   solo las de ese juego (si no, todas)
 *   ?rating=1..5   solo las de esas estrellas
 *   ?limit, ?offset
 * Orden (prioridad): destacadas por el equipo → más estrellas → con comentario o captura → más recientes.
 * stats.dist = cuántas hay de 5, 4, 3, 2 y 1 estrellas (para las barras). games = cuántas por juego.
 */
export const publicReviewsController = async (req, res) => {
    const limit = Math.min(Math.max(Math.floor(Number(req.query.limit)) || 12, 1), 30);
    const offset = Math.min(Math.max(Math.floor(Number(req.query.offset)) || 0, 0), 5000);
    const game = typeof req.query.game === 'string' && isReviewGame(req.query.game) ? req.query.game : null;
    const rating = [1, 2, 3, 4, 5].includes(Number(req.query.rating)) ? Number(req.query.rating) : null;
    const scope = `status = 'approved'${game ? ' AND $1 = ANY(games)' : ''}`;
    const scopeArgs = game ? [game] : [];
    try {
        const listArgs = [...scopeArgs];
        let where = scope;
        if (rating) { listArgs.push(rating); where += ` AND rating = $${listArgs.length}`; }
        listArgs.push(limit, offset);
        const [list, stats, dist, games] = await Promise.all([
            pool.query(
                `SELECT id, rating, comment, display_name, product, created_at, games, featured,
                        (image_key IS NOT NULL) AS has_image
                   FROM order_reviews WHERE ${where}
                  ORDER BY featured DESC, rating DESC,
                           ((comment IS NOT NULL)::int + (image_key IS NOT NULL)::int) DESC, created_at DESC
                  LIMIT $${listArgs.length - 1} OFFSET $${listArgs.length}`, listArgs),
            pool.query(`SELECT COUNT(*)::int AS count, COALESCE(ROUND(AVG(rating)::numeric, 1), 0)::float AS avg
                          FROM order_reviews WHERE ${scope}`, scopeArgs),
            pool.query(`SELECT rating, COUNT(*)::int AS n FROM order_reviews WHERE ${scope} GROUP BY rating`, scopeArgs),
            pool.query(`SELECT g, COUNT(*)::int AS n FROM order_reviews, unnest(games) AS g
                         WHERE status = 'approved' GROUP BY g ORDER BY n DESC`),
        ]);
        const d = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
        for (const row of dist.rows) d[row.rating] = row.n;
        res.set('Cache-Control', 'public, max-age=60');
        res.json({
            success: true,
            stats: { ...stats.rows[0], dist: d },
            total: rating ? d[rating] : stats.rows[0].count,
            games: games.rows.filter((x) => isReviewGame(x.g)).map((x) => ({ slug: x.g, name: REVIEW_GAMES[x.g], count: x.n })),
            reviews: list.rows.map((x) => ({
                id: x.id, rating: x.rating, comment: x.comment || '', name: x.display_name || 'Cliente',
                product: x.product || '', date: x.created_at, hasImage: x.has_image, featured: x.featured,
                games: (x.games || []).filter(isReviewGame).map((g) => ({ slug: g, name: REVIEW_GAMES[g] })),
            })),
        });
    } catch (err) {
        console.error('❌ Reseñas públicas:', err.message);
        res.status(500).json({ success: false, error: 'Error al cargar las reseñas.' });
    }
};

export const publicReviewImageController = async (req, res) => {
    try {
        // Una hora y no más: si la reseña se oculta en el panel, quien ya vio la foto la conserva en su navegador ese tiempo.
        await sendReviewImage(res, "id = $1 AND status = 'approved'", [rowId(req.params.id)], 'public, max-age=3600');
    } catch (err) {
        console.error('❌ Reseña: imagen pública:', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'Error al cargar la imagen.' });
    }
};
