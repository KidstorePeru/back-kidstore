// src/controllers/orders.controller.js
import pool from '../db.js';
import { sendOrderEmails } from './email.controller.js';
import { sendEmail } from '../services/email.service.js';
import { trackLinksEmail } from '../emails/templates.js';
import { putObject, deleteObject } from '../lib/storage.js';
import { addMessage } from '../lib/chat.js';
import { addAutoMessage } from '../lib/chatAuto.js';
import { notifyOrder } from '../lib/chatBus.js';
import { pushToAdmins, adminTexts } from '../lib/push.js';
import crypto from 'crypto';
import {
    parseProof, proofKey, newAccessToken, proofFlowKeyFor,
} from '../lib/paymentProof.js';

/** Clave que genera el navegador en cada compra: si se repite el envío (se cortó la respuesta),
 *  solo ese mismo navegador recupera el enlace del pedido. Se guarda su hash, no la clave. */
const CHECKOUT_KEY_RE = /^[A-Za-z0-9_-]{16,100}$/;
const checkoutKeyHash = (raw) => (typeof raw === 'string' && CHECKOUT_KEY_RE.test(raw)
    ? crypto.createHash('sha256').update(raw).digest('hex') : null);
const sameHash = (a, b) => !!a && !!b && a.length === b.length
    && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Datos de cuenta de un producto (nunca contraseñas): solo estas claves, texto corto. */
const DETAIL_KEYS = ['uid', 'gameName', 'server', 'link', 'platform', 'user'];
function itemDetails(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const out = {};
    for (const k of DETAIL_KEYS) {
        const v = typeof raw[k] === 'string' ? raw[k].trim().slice(0, 120) : '';
        if (v) out[k] = v;
    }
    return Object.keys(out).length ? out : null;
}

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

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// EUR y Bizum se retiraron (nov 2026): los pedidos antiguos se conservan, pero no se aceptan nuevos.
const CURRENCIES = ['PEN', 'USD'];
const RETIRED_METHODS = ['bizum'];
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
        const v = typeof raw[k] === 'string' ? raw[k].trim().slice(0, max) : '';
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
    const { email, order } = req.body || {};

    if (!email || !order || String(email).length > 255 || !EMAIL_RE.test(String(email))) {
        return res.status(400).json({ success: false, error: 'Email y orden son requeridos.' });
    }
    const rawItems = Array.isArray(order.items) ? order.items : [];
    const total = Number(order.total);
    const orderId = Number(order.orderId);
    if (!rawItems.length || rawItems.length > 100 || !Number.isFinite(total) || total < 0 || total > MAX_AMOUNT
        || !Number.isInteger(orderId) || orderId < 1 || orderId > MAX_INT || !order.paymentMethod) {
        return res.status(400).json({ success: false, error: 'Datos del pedido incompletos.' });
    }
    // Una moneda o método retirado no se guarda como si fuera soles: se rechaza.
    if ((order.currency != null && !CURRENCIES.includes(order.currency))
        || RETIRED_METHODS.includes(String(order.paymentMethod).toLowerCase())) {
        return res.status(400).json({ success: false, error: 'Moneda o método de pago no disponible.' });
    }
    for (const item of rawItems) {
        const price = Number(item?.price);
        const quantity = Number(item?.quantity);
        if (!item?.name || !Number.isFinite(price) || price < 0 || price > MAX_AMOUNT
            || !Number.isInteger(quantity) || quantity < 1 || quantity > 10_000) {
            return res.status(400).json({ success: false, error: 'Hay un producto con datos no válidos.' });
        }
    }
    const items = rawItems.map((item) => ({
        id: String(item.id || '').slice(0, 100),
        name: String(item.name).slice(0, 255),
        price: Number(item.price),
        quantity: Number(item.quantity),
        image: safeImage(item.image),
        details: itemDetails(item.details),
    }));
    const currency = CURRENCIES.includes(order.currency) ? order.currency : 'PEN';
    const lang = String(order.lang || '').toUpperCase() === 'EN' ? 'EN' : 'ES';
    const formData = cleanFormData(order.formData);
    if (!totalMatches(total, items, currency)) {
        return res.status(400).json({ success: false, code: 'TOTAL_MISMATCH', error: lang === 'EN'
            ? 'The order total does not match the products. Refresh the page and try again.'
            : 'El total del pedido no coincide con los productos. Actualiza la página e inténtalo de nuevo.' });
    }

    // Comprobante de pago: obligatorio si el interruptor del panel está encendido y el pedido
    // lleva productos que lo exigen (pavos, paquetes o pases de Fortnite, cada grupo con su interruptor). Con comprobante el pedido entra como
    // "payment_review" (pago por verificar); sin él, como siempre ("pending").
    let proof = null;
    if (order.proof) {
        proof = parseProof(order.proof);
        if (proof.error) return res.status(400).json({ success: false, error: proof.error });
    } else {
        let needs = false;
        try {
            const keys = [...new Set(items.map((i) => proofFlowKeyFor(i.id)).filter(Boolean))];
            // Un producto que no es de ningún grupo conocido también exige la captura (así nadie
            // se salta el comprobante inventando un código de producto).
            needs = items.some((i) => !proofFlowKeyFor(i.id)) || await proofFlowOn(keys);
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

    let client;
    try {
        client = await pool.connect(); // aquí dentro: si no hay conexión libre, la captura ya subida también se descarta
        await client.query('BEGIN');

        // El estado inicial y la fecha los pone el servidor (no se aceptan del navegador).
        const orderResult = await client.query(
            `INSERT INTO orders (order_id, user_email, total, currency, payment_method, status, form_data, lang,
                                 proof_key, proof_type, access_token, checkout_key_hash)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
             ON CONFLICT (user_email, order_id) DO NOTHING
             RETURNING id`,
            [orderId, String(email).trim(), total, currency, String(order.paymentMethod).slice(0, 50), status,
             JSON.stringify(formData), lang, storedKey, proof ? proof.type : null, accessToken, keyHash],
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
                'SELECT access_token, checkout_key_hash FROM orders WHERE user_email = $1 AND order_id = $2', [String(email).trim(), orderId]);
            const row = prev.rows[0];
            const token = row && sameHash(keyHash, row.checkout_key_hash) ? row.access_token : null;
            return res.status(200).json({ success: true, duplicate: true, token, message: 'Orden ya registrada.' });
        }

        const dbOrderId = orderResult.rows[0].id;

        for (const item of items) {
            await client.query(
                `INSERT INTO order_items (order_id, product_id, name, price, quantity, image, details)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                [dbOrderId, item.id, item.name, item.price, item.quantity, item.image, item.details ? JSON.stringify(item.details) : null],
            );
        }

        // Con comprobante: el chat del pedido empieza con la captura y el aviso de "pago por verificar".
        if (proof) {
            await addMessage(dbOrderId, { sender: 'customer', kind: 'image', imageKey: storedKey, imageType: proof.type, meta: { proof: true } }, client);
            await addMessage(dbOrderId, { sender: 'system', kind: 'status', body: status }, client);
            await addAutoMessage(dbOrderId, 'received', client);
        }

        await client.query('COMMIT');
        res.status(201).json({ success: true, id: dbOrderId, status, token: accessToken, message: 'Orden guardada correctamente.' });
        // Los paneles abiertos lo ven al instante (sin esperar a su siguiente consulta).
        notifyOrder(dbOrderId);

        // Notificar (cliente + admin) fuera de la transacción y sin bloquear la
        // respuesta. Si Resend falla se registra pero el pedido ya está guardado.
        const fd = formData;
        sendOrderEmails({
            email,
            customerName:  fd.name || String(email).split('@')[0],
            orderId,
            dbId:          dbOrderId,
            total,
            currency,
            paymentMethod: order.paymentMethod,
            formData:      fd,
            items,
            lang,
            review:        status === 'payment_review',
            trackUrl:      trackUrl(accessToken),
        }).catch((err) => console.error('❌ Error enviando correos del pedido:', err?.message || err));
        // Aviso push a los celulares/PC de los administradores (aunque tengan el panel cerrado).
        pushToAdmins(adminTexts.newOrder({
            dbId: dbOrderId, orderId, name: fd.name || String(email).split('@')[0], total, currency, items, proof: !!proof,
        }));
    } catch (err) {
        await client?.query('ROLLBACK').catch(() => {});
        discardProof();
        console.error('❌ Error guardando orden:', err.message);
        res.status(500).json({ success: false, error: 'Error al guardar la orden.' });
    } finally {
        client?.release();
    }
};

/* ── Historial del usuario con sesión (pedidos con el correo de su cuenta) ── */
export const getMyOrdersController = async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT
                o.order_id, o.total, o.currency, o.payment_method,
                o.status, o.form_data, o.created_at, o.updated_at, o.access_token, o.proof_key,
                COALESCE(
                    json_agg(
                        json_build_object(
                            'id',       oi.product_id,
                            'name',     oi.name,
                            'price',    oi.price,
                            'quantity', oi.quantity,
                            'image',    oi.image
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
            items:         row.items.map((i) => ({ ...i, price: parseFloat(i.price) })),
            // Enlace a la página del pedido (y su chat, si tiene comprobante). Es su propio pedido:
            // la sesión ya demuestra que el correo es suyo.
            trackToken:    row.access_token || null,
            hasChat:       !!row.proof_key,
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
                    o.form_data->>'name' AS name, o.form_data->>'platform' AS platform,
                    COALESCE(json_agg(json_build_object('id', oi.product_id, 'name', oi.name, 'price', oi.price,
                             'quantity', oi.quantity, 'image', oi.image) ORDER BY oi.id)
                             FILTER (WHERE oi.id IS NOT NULL), '[]') AS items
               FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id
              WHERE o.access_token = $1
              GROUP BY o.id`,
            [token],
        );
        const row = result.rows[0];
        if (!row) return res.status(404).json({ success: false, error: 'Pedido no encontrado.' });
        res.set('Cache-Control', 'no-store');
        res.status(200).json({
            success: true,
            order: {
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
                items:         row.items.map((i) => ({ ...i, price: parseFloat(i.price) })),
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
const LINK_STATUS = {
    ES: { pending: 'Esperando pago', payment_review: 'Verificando el pago', processing: 'Pago confirmado', delivered: 'Entregado', rejected: 'Pago no confirmado', cancelled: 'Cancelado', refunded: 'Reembolsado' },
    EN: { pending: 'Awaiting payment', payment_review: 'Verifying payment', processing: 'Payment confirmed', delivered: 'Delivered', rejected: 'Payment not confirmed', cancelled: 'Cancelled', refunded: 'Refunded' },
};

export const resendTrackLinksController = async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().slice(0, 200) : '';
    const lang = String(req.body?.lang || '').toUpperCase() === 'EN' ? 'EN' : 'ES';
    if (!EMAIL_RE.test(email)) {
        return res.status(400).json({ success: false, error: lang === 'EN' ? 'Enter a valid email.' : 'Escribe un correo válido.' });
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
        if (r.rows.length === 0) return;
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
