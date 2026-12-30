// src/controllers/orders.controller.js
import pool from '../db.js';
import { announceOrder } from '../lib/orderNews.js';
import { sendEmail } from '../services/email.service.js';
import { trackLinksEmail } from '../emails/templates.js';
import { putObject, deleteObject } from '../lib/storage.js';
import { addMessage, canReopen } from '../lib/chat.js';
import { addAutoMessage } from '../lib/chatAuto.js';
import { notifyOrder } from '../lib/chatBus.js';
import { cleanBlock, cleanId, cleanLine, cleanName } from '../lib/cleanText.js';
import { PAY_METHODS, payMethod } from '../lib/payMethods.js';
import { takeLinksMail, takeOrderMail } from '../lib/mailGuard.js';
import { optionalUser } from '../lib/session.js';
import crypto from 'crypto';
import {
    parseProof, proofHash, proofKey, newAccessToken, proofFlowKeyFor, MIN_PROOF_SIDES,
} from '../lib/paymentProof.js';
import { TIKTOK_MAX_COINS, tiktokOrder } from '../lib/tiktok.js';

/** Clave que genera el navegador en cada compra: si se repite el envío (se cortó la respuesta),
 *  solo ese mismo navegador recupera el enlace del pedido. Se guarda su hash, no la clave. */
const CHECKOUT_KEY_RE = /^[A-Za-z0-9_-]{16,100}$/;
const checkoutKeyHash = (raw) => (typeof raw === 'string' && CHECKOUT_KEY_RE.test(raw)
    ? crypto.createHash('sha256').update(raw).digest('hex') : null);
const sameHash = (a, b) => !!a && !!b && a.length === b.length
    && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Datos de cuenta de un producto (nunca contraseñas): solo estas claves, texto corto. `terms`: el aviso que aceptó antes de
 *  comprar (monedas de TikTok). */
const DETAIL_KEYS = ['uid', 'gameName', 'server', 'link', 'platform', 'user', 'terms'];
/** En un ID o un enlace, un carácter invisible hace que el equipo lea una cosa y copie otra. */
const EXACT = ['uid', 'server', 'link'];
const cleanField = (k, v, max) => (EXACT.includes(k) ? cleanId(v, max) : k === 'name' ? cleanName(v, max) : k === 'notes' ? cleanBlock(v, max) : cleanLine(v, max));
function itemDetails(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const out = {};
    for (const k of DETAIL_KEYS) {
        const v = cleanField(k, raw[k], 120);
        if (v) out[k] = v;
    }
    return Object.keys(out).length ? out : null;
}

/** Lo que la página del pedido enseña de cada producto: a qué cuenta va. Ni enlaces ni otros datos de acceso. */
const SHOWN_DETAILS = ['gameName', 'uid', 'server', 'platform'];
const shownDetails = (d) => {
    const shown = SHOWN_DETAILS.filter((k) => typeof d?.[k] === 'string' && d[k]).map((k) => [k, d[k]]);
    return shown.length ? Object.fromEntries(shown) : undefined;
};

const FRONT_URL = (process.env.FRONT_URL || 'https://www.kidstoreperu.com').replace(/\/$/, '');
export const trackUrl = (token) => `${FRONT_URL}/mi-pedido?c=${encodeURIComponent(token)}`;

/** ¿Alguno de esos interruptores del panel está encendido? Uno que no existe cuenta como ENCENDIDO
 *  (todos los pedidos se completan en la web); solo los apagados a propósito (false) van por WhatsApp. */
async function proofFlowOn(keys) {
    if (!keys.length) return false;
    const r = await pool.query("SELECT key FROM site_config WHERE key = ANY($1::text[]) AND value = 'false'::jsonb", [keys]);
    const off = new Set(r.rows.map((x) => x.key));
    return keys.some((k) => !off.has(k));
}

/** ¿Está a la venta? Al revés que el comprobante: sin decidir en el panel, cuenta como apagado. */
async function gameOn(game) {
    const r = await pool.query("SELECT 1 FROM site_config WHERE key = $1 AND value = 'true'::jsonb", [`game:${game}`]);
    return r.rowCount > 0;
}

const BAD_ITEM = ['Hay un producto con datos no válidos. Quítalo del carrito y vuelve a agregarlo.', 'One product has invalid details. Remove it from your cart and add it again.'];
/** Por qué no se acepta un pedido con monedas de TikTok (lib/tiktok.js → tiktokOrder). */
const TIKTOK_ERRORS = {
    BAD_ITEM: [400, ...BAD_ITEM],
    TIKTOK_OFF: [409, 'Las monedas de TikTok no están disponibles en este momento.', 'TikTok Coins are not available right now.'],
    TIKTOK_ALONE: [400, 'Las monedas de TikTok van en un pedido aparte. Quita los demás productos y compra esos después.', 'TikTok Coins go in a separate order. Remove the other products and buy them afterwards.'],
    TIKTOK_PEN: [400, 'Las monedas de TikTok se pagan en soles: con Yape, Plin o transferencia.', 'TikTok Coins are paid in soles: with Yape, Plin or bank transfer.'],
    TIKTOK_USER: [400, 'Escribe tu usuario de TikTok (sin espacios). Debe ser el mismo en todo el pedido.', 'Enter your TikTok username (no spaces). It must be the same for the whole order.'],
    TIKTOK_MAX: [400, `Puedes comprar hasta ${TIKTOK_MAX_COINS.toLocaleString('de-DE')} monedas de TikTok por pedido.`, `You can buy up to ${TIKTOK_MAX_COINS.toLocaleString('en-US')} TikTok Coins per order.`],
    TIKTOK_TERMS: [400, 'Antes de comprar, lee y acepta el aviso de las monedas de TikTok.', 'Before buying, read and accept the notice about TikTok Coins.'],
};

const EMAIL_RE = /^[^\s@<>()[\],;:"\\]+@[^\s@<>()[\],;:"\\]+\.[^\s@<>()[\],;:"\\]+$/;
/** Correo tal como se guarda: sin espacios ni un punto o una coma pegados al final. */
const cleanEmail = (raw) => (typeof raw === 'string' ? cleanId(raw, 260).replace(/[.,;:]+$/, '') : '');
const MAX_AMOUNT = 99_999_999; // NUMERIC(10,2)
const MAX_INT = 2_147_483_647; // INTEGER

// Miniatura del producto: solo imágenes de la propia web ("/…") o de fortnite-api.com (tienda
// de Fortnite). Cualquier otra URL se descarta: el pedido llega por la API pública y esas
// imágenes se muestran en el panel y en los correos (serían píxeles de rastreo).
const safeImage = (v) => {
    const s = String(v || '').trim();
    // Sin "\" (los navegadores leen "/\otro.sitio" como otra web) ni "//" al inicio.
    if (/^\/(?![/\\])[^\s"'<>\\]*$/.test(s)) return s.slice(0, 500);
    if (/^https:\/\/([a-z0-9-]+\.)?fortnite-api\.com\/[^\s"'<>]*$/i.test(s)) return s.slice(0, 500);
    return '';
};

/** Datos del formulario del pedido: solo estas claves y texto corto (el pedido llega por la API
 *  pública y estos datos salen en correos y en el panel). Nunca contraseñas. */
const FORM_LIMITS = {
    name: 120, email: 255, phone: 30, epicUser: 120, gameAccount: 120, gameName: 120,
    uid: 120, server: 60, link: 300, platform: 60, notes: 500,
};
function cleanFormData(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, max] of Object.entries(FORM_LIMITS)) {
        const v = cleanField(k, raw[k], max);
        if (v) out[k] = v;
    }
    return out;
}

/** ¿El total cuadra con los productos? En soles es la suma exacta; en dólares (PayPal / Binance)
 *  es la suma convertida (≈0.27) más comisiones, así que se acepta una franja amplia. */
function totalMatches(total, items, currency) {
    const sum = items.reduce((a, i) => a + i.price * i.quantity, 0);
    if (!(sum > 0) || !(total > 0)) return false;
    if (currency === 'PEN') return Math.abs(total - sum) <= 0.05;
    return total >= sum * 0.2 && total <= sum * 0.45 + 0.5;
}

/* ── Guardar pedido ── */
export const saveOrderController = async (req, res) => {
    const { order } = req.body || {};
    const email = cleanEmail(req.body?.email);

    if (!email || !order || email.length > 255 || !EMAIL_RE.test(email)) {
        return res.status(400).json({ success: false, code: order ? 'BAD_EMAIL' : 'INCOMPLETE', error: 'Email y orden son requeridos.' });
    }
    const lang = String(order.lang || '').toUpperCase() === 'EN' ? 'EN' : 'ES';
    const say = (es, en) => (lang === 'EN' ? en : es);
    const rawItems = Array.isArray(order.items) ? order.items : [];
    const total = Number(order.total);
    const orderId = Number(order.orderId);
    if (!rawItems.length || rawItems.length > 100 || !Number.isFinite(total) || total < 0 || total > MAX_AMOUNT
        || !Number.isInteger(orderId) || orderId < 1 || orderId > MAX_INT || !order.paymentMethod) {
        return res.status(400).json({ success: false, code: 'INCOMPLETE', error: 'Datos del pedido incompletos.' });
    }
    // Cada método tiene su moneda (Yape en dólares no existe). Un método o una moneda retirados (Bizum, EUR) tampoco pasan.
    const method = payMethod(order.paymentMethod);
    const currency = order.currency ?? PAY_METHODS[method]?.currency;
    if (!method || currency !== PAY_METHODS[method].currency) {
        return res.status(400).json({ success: false, code: 'BAD_PAYMENT', error: say('Moneda o método de pago no disponible.', 'Currency or payment method not available.') });
    }
    for (const item of rawItems) {
        const price = Number(item?.price);
        const quantity = Number(item?.quantity);
        // Menos de un céntimo se guardaría como 0.00: nada es gratis.
        if (!item?.name || !Number.isFinite(price) || Math.round(price * 100) < 1 || price > MAX_AMOUNT
            || !Number.isInteger(quantity) || quantity < 1 || quantity > 10_000) {
            return res.status(400).json({ success: false, code: 'BAD_ITEM', error: say(...BAD_ITEM) });
        }
    }
    const items = rawItems.map((item) => ({
        id: cleanLine(String(item.id || ''), 100),
        name: cleanLine(String(item.name), 255) || cleanLine(String(item.id || ''), 100) || 'Producto',
        price: Number(item.price),
        quantity: Number(item.quantity),
        image: safeImage(item.image),
        details: itemDetails(item.details),
    }));
    const formData = cleanFormData(order.formData);
    let tiktok = null;
    if (items.some((i) => /^tiktok-/i.test(i.id))) {
        try {
            tiktok = tiktokOrder(items, { on: await gameOn('tiktok'), currency });
        } catch (err) {
            console.error('❌ No se pudo leer si TikTok está a la venta:', err.message);
            return res.status(500).json({ success: false, error: 'Error al guardar la orden.' });
        }
        if (tiktok.code) {
            const [http, es, en] = TIKTOK_ERRORS[tiktok.code];
            return res.status(http).json({ success: false, code: tiktok.code, error: say(es, en) });
        }
        formData.gameName = tiktok.user;
        for (const i of items) i.details.gameName = tiktok.user;
    }
    if (!totalMatches(total, items, currency)) {
        return res.status(400).json({ success: false, code: 'TOTAL_MISMATCH', error: say(
            'El total del pedido no coincide con los productos. Actualiza la página e inténtalo de nuevo.',
            'The order total does not match the products. Refresh the page and try again.') });
    }

    // Comprobante de pago: obligatorio si el interruptor del panel está encendido y el pedido
    // lleva productos que lo exigen (pavos, paquetes o pases de Fortnite, cada grupo con su interruptor). Con comprobante el pedido entra como
    // "payment_review" (pago por verificar); sin él, como siempre ("pending").
    let proof = null;
    if (order.proof) {
        proof = parseProof(order.proof, { sides: MIN_PROOF_SIDES });
        if (proof.error) return res.status(400).json({ success: false, code: 'BAD_PROOF', error: proof.error });
    } else {
        let needs = false;
        try {
            const keys = [...new Set(items.map((i) => proofFlowKeyFor(i.id)).filter(Boolean))];
            // Un producto que no es de ningún grupo conocido también exige la captura (así nadie
            // se salta el comprobante inventando un código de producto).
            // Las monedas de TikTok también, aunque su interruptor esté apagado: sin captura no hay chat, y ahí va su QR.
            needs = !!tiktok || items.some((i) => !proofFlowKeyFor(i.id)) || await proofFlowOn(keys);
        } catch (err) {
            console.error('❌ No se pudo leer el interruptor de comprobantes:', err.message);
            return res.status(500).json({ success: false, error: 'Error al guardar la orden.' });
        }
        if (needs) {
            return res.status(400).json({ success: false, code: 'PROOF_REQUIRED', error: 'Sube la captura de tu pago para confirmar el pedido.' });
        }
    }
    const status = proof ? 'payment_review' : 'pending';
    const accessToken = newAccessToken();
    const keyHash = checkoutKeyHash(order.checkoutKey);

    // ¿Demostró que el correo es suyo (compró con su sesión)? Si no y ese correo tiene cuenta, se avisa al equipo: puede
    // ser otra persona usando su correo.
    const user = await optionalUser(req);
    const own = user?.email.toLowerCase() === email.toLowerCase();

    // El archivo se guarda ANTES del pedido: si falla, el cliente ve el error y puede reintentar.
    let storedKey = null;
    if (proof) {
        storedKey = proofKey(proof.ext);
        try {
            await putObject(storedKey, proof.buffer, proof.type);
        } catch (err) {
            console.error('❌ No se pudo guardar el comprobante:', err.message);
            return res.status(503).json({ success: false, error: 'No pudimos guardar tu comprobante. Inténtalo de nuevo en unos minutos.' });
        }
    }
    const discardProof = () => storedKey && deleteObject(storedKey).catch((e) => console.error('⚠️ Comprobante huérfano no borrado:', storedKey, e.message));

    let client, dbOrderId;
    try {
        client = await pool.connect(); // aquí dentro: si no hay conexión libre, la captura ya subida también se descarta
        await client.query('BEGIN');

        // El estado inicial y la fecha los pone el servidor (no se aceptan del navegador).
        const hash = proof ? proofHash(proof.buffer) : null;
        const orderResult = await client.query(
            `INSERT INTO orders (order_id, user_email, total, currency, payment_method, status, form_data, lang,
                                 proof_key, proof_type, access_token, checkout_key_hash, proof_hash, guest)
             VALUES ($1, $2::varchar, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
                     NOT $14::boolean AND EXISTS (SELECT 1 FROM users u WHERE LOWER(u.email) = LOWER($2::varchar)))
             ON CONFLICT (user_email, order_id) DO NOTHING
             RETURNING id`,
            [orderId, email, total, currency, method, status,
             JSON.stringify(formData), lang, storedKey, proof ? proof.type : null, accessToken, keyHash, hash, own],
        );

        // Sin fila devuelta = ya existía (reintento del checkout). No es un error
        // y NO se reenvían los correos. El código de seguimiento solo vuelve si el
        // reintento trae la misma clave de compra (el correo y el número no bastan).
        if (orderResult.rows.length === 0) {
            await client.query('ROLLBACK');
            discardProof();
            // Con ESTA conexión: pedir otra al pool sin soltar la propia dejaba el servidor colgado para siempre con unos
            // diez reintentos a la vez (todas ocupadas, esperando una libre). Ver tests/pool.test.mjs.
            const prev = await client.query(
                'SELECT access_token, checkout_key_hash FROM orders WHERE user_email = $1 AND order_id = $2', [email, orderId]);
            const row = prev.rows[0];
            const token = row && sameHash(keyHash, row.checkout_key_hash) ? row.access_token : null;
            return res.status(200).json({ success: true, duplicate: true, token, message: 'Orden ya registrada.' });
        }

        dbOrderId = orderResult.rows[0].id;

        for (const item of items) {
            await client.query(
                `INSERT INTO order_items (order_id, product_id, name, price, quantity, image, details)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                [dbOrderId, item.id, item.name, item.price, item.quantity, item.image, item.details ? JSON.stringify(item.details) : null],
            );
        }

        // Con comprobante: el chat del pedido empieza con la captura y el aviso de "pago por verificar".
        if (proof) {
            await addMessage(dbOrderId, { sender: 'customer', kind: 'image', imageKey: storedKey, imageType: proof.type, imageHash: hash, meta: { proof: true } }, client);
            await addMessage(dbOrderId, { sender: 'system', kind: 'status', body: status }, client);
            await addAutoMessage(dbOrderId, 'received', client);
        }

        await client.query('COMMIT');
    } catch (err) {
        await client?.query('ROLLBACK').catch(() => {});
        discardProof();
        console.error('❌ Error guardando orden:', err.message);
        return res.status(500).json({ success: false, error: 'Error al guardar la orden.' });
    } finally {
        client?.release();
    }

    // Desde aquí el pedido ya existe: nada de lo que falle abajo puede borrar su captura ni decirle que no se guardó.
    res.status(201).json({ success: true, id: dbOrderId, status, token: accessToken, message: 'Orden guardada correctamente.' });
    // Los paneles abiertos lo ven al instante (sin esperar a su siguiente consulta).
    notifyOrder(dbOrderId);
    // Correos (cliente + equipo) y avisos push, sin bloquear la respuesta.
    announceOrder({
        email,
        customerName:  formData.name || email.split('@')[0],
        orderId,
        dbId:          dbOrderId,
        total,
        currency,
        paymentMethod: method,
        formData,
        items,
        lang,
        review:        status === 'payment_review',
        trackUrl:      trackUrl(accessToken),
    }, { mailClient: takeOrderMail(email, { own }) });
};

/* ── Historial del usuario con sesión (pedidos con el correo de su cuenta) ── */
export const getMyOrdersController = async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT
                o.order_id, o.total, o.currency, o.payment_method,
                o.status, o.form_data, o.created_at, o.updated_at, o.access_token, o.proof_key, o.guest,
                -- Mensajes del equipo que aún no ha leído en el chat de ese pedido (de los automáticos, solo los
                -- que le piden algo o le dicen que ya tiene una parte: igual que en lib/chatNotice.js).
                (SELECT COUNT(*)::int FROM order_messages m
                  WHERE m.order_id = o.id AND m.sender = 'admin' AND m.kind IN ('text', 'image') AND m.id > o.customer_seen_msg
                    AND COALESCE(m.meta->>'auto', 'via_account') IN ('via_account', 'gift_add', 'hand_done')) AS unread,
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
             WHERE LOWER(o.user_email) = LOWER($1)
             GROUP BY o.id
             ORDER BY o.created_at DESC`,
            [req.user.email],
        );

        const orders = result.rows.map((row) => ({
            orderId:       row.order_id,
            total:         parseFloat(row.total),
            currency:      row.currency,
            paymentMethod: row.payment_method,
            status:        row.status,
            formData:      row.form_data || {},
            createdAt:     row.created_at,
            updatedAt:     row.updated_at,
            items:         row.items.map((i) => ({ ...i, price: parseFloat(i.price), details: shownDetails(i.details) })),
            // Enlace a la página del pedido (y su chat, si tiene comprobante). Es su propio pedido:
            // la sesión ya demuestra que el correo es suyo.
            trackToken:    row.access_token || null,
            hasChat:       !!row.proof_key,
            unread:        row.proof_key ? row.unread : 0,
            guest:         row.guest === true || undefined, // alguien compró sin iniciar sesión usando este correo
        }));

        res.status(200).json({ success: true, orders });
    } catch (err) {
        console.error('❌ Error obteniendo órdenes:', err.message);
        res.status(500).json({ success: false, error: 'Error al obtener órdenes.' });
    }
};

/* ── Seguimiento del pedido sin cuenta (/mi-pedido?c=<código>) ──
   El código es largo y aleatorio (se entrega solo al cliente: pantalla final y correos). No se
   devuelve el correo ni el teléfono del cliente, solo lo necesario para ver el estado. */
export const trackOrderController = async (req, res) => {
    const token = String(req.params.token || '');
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) {
        return res.status(404).json({ success: false, error: 'Pedido no encontrado.' });
    }
    try {
        const result = await pool.query(
            `SELECT o.order_id, o.total, o.currency, o.payment_method, o.status, o.status_note,
                    o.created_at, o.updated_at, (o.proof_key IS NOT NULL) AS has_proof, o.refund_amount, o.refunded_at,
                    o.received_at, o.delivered_at, o.chat_state,
                    o.form_data->>'name' AS name, o.form_data->>'platform' AS platform,
                    COALESCE(json_agg(json_build_object('id', oi.product_id, 'name', oi.name, 'price', oi.price,
                             'quantity', oi.quantity, 'image', oi.image, 'details', oi.details,
                             'done', o.status = 'processing' AND oi.done_at IS NOT NULL) ORDER BY oi.id)
                             FILTER (WHERE oi.id IS NOT NULL), '[]') AS items
               FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id
              WHERE o.access_token = $1
              GROUP BY o.id`,
            [token],
        );
        const row = result.rows[0];
        if (!row) return res.status(404).json({ success: false, error: 'Pedido no encontrado.' });
        res.set('Cache-Control', 'no-store');
        const reopen = !!row.has_proof && canReopen(row); // dijo «ya lo recibí» y aún puede deshacerlo
        res.status(200).json({
            success: true,
            canReopen: reopen,
            order: {
                canReopen:     reopen,
                orderId:       row.order_id,
                total:         parseFloat(row.total),
                currency:      row.currency,
                paymentMethod: row.payment_method,
                status:        row.status,
                statusNote:    ['rejected', 'cancelled', 'refunded'].includes(row.status) ? row.status_note || null : null,
                refund:        row.status === 'refunded' && row.refund_amount != null
                    ? { amount: parseFloat(row.refund_amount), currency: row.currency, at: row.refunded_at } : null,
                hasProof:      row.has_proof,
                name:          row.name || '',
                platform:      row.platform || null,
                createdAt:     row.created_at,
                updatedAt:     row.updated_at,
                items:         row.items.map((i) => ({ ...i, price: parseFloat(i.price), details: shownDetails(i.details) })),
            },
        });
    } catch (err) {
        console.error('❌ Error consultando pedido:', err.message);
        res.status(500).json({ success: false, error: 'Error al consultar el pedido.' });
    }
};

/* ── Reenviar los enlaces de seguimiento (cliente sin cuenta que perdió el correo) ──
   Se envían SOLO al correo del pedido; la respuesta es siempre la misma, exista o no, para
   no revelar qué correos compraron. */
// Los mismos nombres que en la web (front: src/lib/orderStatus.ts).
const LINK_STATUS = {
    ES: { pending: 'Esperando pago', payment_review: 'Verificando tu pago', processing: 'Pago confirmado', delivered: 'Entregado', rejected: 'Pago no confirmado', cancelled: 'Cancelado', refunded: 'Reembolsado' },
    EN: { pending: 'Awaiting payment', payment_review: 'Verifying your payment', processing: 'Payment confirmed', delivered: 'Delivered', rejected: 'Payment not confirmed', cancelled: 'Cancelled', refunded: 'Refunded' },
};

export const resendTrackLinksController = async (req, res) => {
    const email = cleanEmail(req.body?.email).slice(0, 200);
    const lang = String(req.body?.lang || '').toUpperCase() === 'EN' ? 'EN' : 'ES';
    if (!EMAIL_RE.test(email)) {
        return res.status(400).json({ success: false, code: 'BAD_EMAIL', error: lang === 'EN' ? 'Enter a valid email.' : 'Escribe un correo válido.' });
    }
    // Respuesta inmediata e igual para todos; el envío sigue en segundo plano.
    res.status(200).json({ success: true });
    try {
        const r = await pool.query(
            `SELECT order_id, status, access_token, created_at, user_email
               FROM orders
              WHERE LOWER(user_email) = LOWER($1) AND access_token IS NOT NULL
                AND created_at > NOW() - INTERVAL '90 days'
              ORDER BY created_at DESC
              LIMIT 10`,
            [email],
        );
        if (r.rows.length === 0 || !takeLinksMail(email)) return; // tope por correo, sin decirlo
        const mail = trackLinksEmail({
            lang,
            orders: r.rows.map((o) => ({
                orderId: o.order_id,
                date: new Date(o.created_at).toLocaleDateString(lang === 'EN' ? 'en-US' : 'es-PE', { dateStyle: 'medium', timeZone: 'America/Lima' }),
                status: LINK_STATUS[lang][o.status] || o.status,
                url: trackUrl(o.access_token),
            })),
        });
        await sendEmail(r.rows[0].user_email, mail.subject, mail.html);
        console.log(`📧 Enlaces de seguimiento reenviados (${r.rows.length} pedido/s)`);
    } catch (err) {
        console.error('❌ No se pudieron reenviar los enlaces de seguimiento:', err.message);
    }
};
