// Avisos push (Web Push, dic 2026): llegan al celular o a la PC aunque la web esté cerrada.
//  - Administradores: cada dispositivo donde se activaron los avisos en el panel (audience 'admin').
//  - Clientes: el dispositivo donde tocaron "Avísame" en la página de su pedido (audience 'customer').
// Sin VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY no se envía nada y la web funciona igual (quedan los correos).
// Claves nuevas: `npx web-push generate-vapid-keys` (si se cambian, cada dispositivo debe activar de nuevo).
import crypto from 'node:crypto';
import webpush from 'web-push';
import pool from '../db.js';
import { cleanLine } from './cleanText.js';
import { mixedRegions, nameWithRegion } from './paymentProof.js';
import { amountText } from './money.js';

let state = null; // se lee al primer uso (las variables de entorno ya están cargadas)
function vapid() {
    if (state) return state;
    const publicKey = process.env.VAPID_PUBLIC_KEY || '';
    const privateKey = process.env.VAPID_PRIVATE_KEY || '';
    const front = process.env.FRONT_URL || '';
    const subject = process.env.VAPID_SUBJECT || (/^https:\/\//.test(front) ? front : 'https://kidstoreperu.com');
    state = { ready: false, publicKey };
    if (publicKey && privateKey) {
        try {
            webpush.setVapidDetails(subject, publicKey, privateKey);
            state.ready = true;
        } catch (err) {
            console.error('❌ Avisos push: claves VAPID no válidas:', err.message);
        }
    }
    return state;
}

export const pushReady = () => vapid().ready;
export const pushPublicKey = () => (vapid().ready ? vapid().publicKey : null);

// Solo servicios de avisos reales (Chrome/Android, Firefox, Safari/iPhone, Edge/Windows): el servidor
// nunca envía nada a otra dirección que le pase el navegador.
const PUSH_HOST = /^https:\/\/(fcm\.googleapis\.com|android\.googleapis\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*notify\.windows\.com)\//i;

/** Valida la suscripción que manda el navegador ({ endpoint, keys: { p256dh, auth } }). */
export function cleanSubscription(sub) {
    const endpoint = typeof sub?.endpoint === 'string' ? sub.endpoint.trim() : '';
    const p256dh = sub?.keys?.p256dh;
    const auth = sub?.keys?.auth;
    if (endpoint.length > 1000 || !PUSH_HOST.test(endpoint)) return null;
    if (typeof p256dh !== 'string' || !/^[A-Za-z0-9_-]{80,100}={0,2}$/.test(p256dh)) return null;
    if (typeof auth !== 'string' || !/^[A-Za-z0-9_-]{16,32}={0,2}$/.test(auth)) return null;
    return { endpoint, p256dh, auth };
}

const MAX_ADMIN_DEVICES = 40;
const MAX_ORDER_DEVICES = 5;

/** Guarda (o renueva) un dispositivo; true = no estaba. `orderId` = id interno del pedido (solo clientes). */
export async function saveSubscription(sub, { audience, orderId = null, lang = null, label = null }) {
    const saved = await pool.query(
        `INSERT INTO push_subscriptions (audience, order_id, endpoint, p256dh, auth, lang, label, seen_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
         ON CONFLICT (audience, endpoint, (COALESCE(order_id, 0)))
         DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, lang = EXCLUDED.lang,
                       label = COALESCE(EXCLUDED.label, push_subscriptions.label), fails = 0, seen_at = NOW()
         RETURNING (xmax = 0) AS added`,
        [audience, orderId, sub.endpoint, sub.p256dh, sub.auth, lang, cleanLine(label, 60) || null],
    );
    // Tope de dispositivos: se quitan los que hace más tiempo que no se usan.
    const max = audience === 'admin' ? MAX_ADMIN_DEVICES : MAX_ORDER_DEVICES;
    await pool.query(
        `DELETE FROM push_subscriptions WHERE id IN (
            SELECT id FROM push_subscriptions
             WHERE audience = $1 AND COALESCE(order_id, 0) = COALESCE($2::int, 0)
             ORDER BY COALESCE(seen_at, created_at) DESC OFFSET $3)`,
        [audience, orderId, max],
    );
    return saved.rows[0]?.added === true;
}

export async function removeSubscription(endpoint, { audience, orderId = null }) {
    const r = await pool.query(
        `DELETE FROM push_subscriptions WHERE audience = $1 AND endpoint = $2 AND COALESCE(order_id, 0) = COALESCE($3::int, 0)`,
        [audience, String(endpoint || ''), orderId],
    );
    return r.rowCount;
}

// Envío real (se puede reemplazar en las pruebas).
let sender = (subscription, body, options) => webpush.sendNotification(subscription, body, options);
export const setPushSender = (fn) => { sender = fn; };

/**
 * Envía el aviso a cada fila. Devuelve cuántos dispositivos lo recibieron.
 * Si el servicio responde 404/410 el dispositivo ya no existe (desinstaló, borró datos…): se olvida.
 */
async function sendRows(rows, payload, { ttl = 12 * 3600, urgency = 'high' } = {}) {
    if (!rows.length || !pushReady()) return 0;
    const body = JSON.stringify(payload);
    const results = await Promise.all(rows.map(async (r) => {
        try {
            await sender({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }, body, { TTL: ttl, urgency, timeout: 10_000 });
            pool.query('UPDATE push_subscriptions SET last_ok_at = NOW(), fails = 0 WHERE id = $1', [r.id]).catch(() => {});
            return 1;
        } catch (err) {
            const code = err?.statusCode;
            if (code === 404 || code === 410) {
                await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [r.id]).catch(() => {});
            } else {
                console.error(`⚠️ Aviso push no entregado (${code || err?.code || 'error'}):`, err?.body || err?.message || err);
                // Tras muchos fallos seguidos se deja de intentar con ese dispositivo.
                await pool.query('DELETE FROM push_subscriptions WHERE id = $1 AND fails >= 9', [r.id]).catch(() => {});
                await pool.query('UPDATE push_subscriptions SET fails = fails + 1 WHERE id = $1', [r.id]).catch(() => {});
            }
            return 0;
        }
    }));
    return results.reduce((a, b) => a + b, 0);
}

const SUB_COLS = 'id, endpoint, p256dh, auth';

/** Aviso a todos los dispositivos de administradores. Nunca lanza error. */
export async function pushToAdmins(payload, opts) {
    try {
        if (!pushReady()) return 0;
        const r = await pool.query(`SELECT ${SUB_COLS} FROM push_subscriptions WHERE audience = 'admin'`);
        return await sendRows(r.rows, { audience: 'admin', ...payload }, opts);
    } catch (err) {
        console.error('❌ Avisos push (admin):', err.message);
        return 0;
    }
}

/** Aviso a un solo dispositivo de administrador (botón "Probar aviso"). */
export async function pushToAdminDevice(endpoint, payload) {
    if (!pushReady()) return 0;
    const r = await pool.query(`SELECT ${SUB_COLS} FROM push_subscriptions WHERE audience = 'admin' AND endpoint = $1`, [String(endpoint || '')]);
    return sendRows(r.rows, { audience: 'admin', ...payload });
}

/** Aviso a los dispositivos del cliente de ese pedido (id interno). Nunca lanza error. */
export async function pushToOrder(orderDbId, payload, opts) {
    try {
        if (!pushReady()) return 0;
        const r = await pool.query(`SELECT ${SUB_COLS} FROM push_subscriptions WHERE audience = 'customer' AND order_id = $1`, [orderDbId]);
        return await sendRows(r.rows, { audience: 'customer', ...payload }, opts);
    } catch (err) {
        console.error('❌ Avisos push (cliente):', err.message);
        return 0;
    }
}

/** Equipos del equipo que reciben avisos. Nunca sale su dirección de avisos: con ella se le podría escribir. `me`: huella
 *  SHA-256 (hex) de la dirección del equipo que pregunta; el suyo sale con `current: true`. */
export async function adminDevices(me = '') {
    const r = await pool.query(
        `SELECT id, label, endpoint, created_at AS "createdAt", COALESCE(seen_at, created_at) AS "seenAt", last_ok_at AS "lastOkAt" FROM push_subscriptions
          WHERE audience = 'admin' ORDER BY COALESCE(last_ok_at, created_at) DESC, id DESC`);
    const want = /^[0-9a-f]{64}$/i.test(me) ? me.toLowerCase() : null;
    return r.rows.map(({ endpoint, ...d }) =>
        (want && crypto.createHash('sha256').update(endpoint).digest('hex') === want ? { ...d, current: true } : d));
}
/** Quita un equipo por su id, o todos ('all'). Devuelve los nombres de los que quitó. */
export async function removeAdminDevice(id) {
    const all = id === 'all';
    const r = await pool.query(`DELETE FROM push_subscriptions WHERE audience = 'admin' ${all ? '' : 'AND id = $1'} RETURNING label`, all ? [] : [id]);
    return r.rows.map((x) => x.label || '');
}

export async function adminDeviceCount() {
    const r = await pool.query(`SELECT COUNT(*)::int AS n FROM push_subscriptions WHERE audience = 'admin'`);
    return r.rows[0].n;
}

/* ── Textos ──────────────────────────────────────────────────────────────── */

const clip = (s, n = 120) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const money = (total, currency) => `${currency === 'USD' ? '$' : 'S/'} ${amountText(total)}`;
export const adminChatUrl = (dbId) => `/admin?chat=${dbId}`;
export const trackPath = (token) => `/mi-pedido?c=${encodeURIComponent(token)}`;

/** Avisos para el panel (siempre en español). */
export const adminTexts = {
    newOrder: ({ dbId, orderId, name, total, currency, items = [], proof }) => ({
        title: proof ? `🧾 Pago por verificar · #${orderId}` : `🛒 Pedido nuevo (WhatsApp) · #${orderId}`,
        // Si mezcla regiones se dice primero: con muchos productos el final se corta.
        body: clip([name || 'Cliente', money(total, currency), mixedRegions(items), items.map(nameWithRegion).filter(Boolean).join(', ')].filter(Boolean).join(' · '), 240),
        url: proof ? adminChatUrl(dbId) : '/admin?tab=pedidos',
        tag: `order-${dbId}`,
    }),
    /** Muchos pedidos seguidos (lib/orderNews.js). */
    ordersBurst: ({ orders }) => ({
        title: `🧾 ${orders.length} pedidos nuevos más`,
        body: clip(orders.map((o) => `#${o.orderId} ${money(o.total, o.currency)}`).join(' · '), 200),
        url: '/admin?tab=pedidos',
        tag: 'orders-burst',
    }),
    message: ({ dbId, orderId, name, text, image }) => ({
        title: `💬 ${clip(name || 'Cliente', 40)} · #${orderId}`,
        body: clip(text) || (image ? '📷 Envió una imagen' : 'Mensaje nuevo'),
        url: adminChatUrl(dbId),
        tag: `chat-${dbId}`,
    }),
    /** Con el pago rechazado, el cliente mandó otra captura. */
    newProof: ({ dbId, orderId, name }) => ({
        title: `📸 Nueva captura del pago · #${orderId}`,
        body: `${clip(name || 'El cliente', 40)} envió otra captura después del rechazo. Revísala y pasa el pedido a «Pago por verificar» si corresponde.`,
        url: adminChatUrl(dbId),
        tag: `proof-${dbId}`,
    }),
    access: ({ dbId, orderId, name }) => ({
        title: `🔐 Acceso recibido · #${orderId}`,
        body: `${clip(name || 'El cliente', 40)} envió el acceso a su cuenta: ya puedes hacer la entrega.`,
        url: adminChatUrl(dbId),
        tag: `chat-${dbId}`,
    }),
    clubChoice: ({ dbId, orderId, name, choice }) => (choice === 'code' ? {
        title: `🎟️ Quiere su código del Club · #${orderId}`,
        body: `${clip(name || 'El cliente', 40)} lo activará él mismo: envíale el código desde el chat.`,
        url: adminChatUrl(dbId),
        tag: `chat-${dbId}`,
    } : {
        title: `🔐 Club: lo activas tú · #${orderId}`,
        body: `${clip(name || 'El cliente', 40)} prefiere que lo activemos: te enviará el acceso a su cuenta.`,
        url: adminChatUrl(dbId),
        tag: `chat-${dbId}`,
    }),
    /** Monedas de TikTok (lib/tiktokSteps.js). Ninguno lleva el enlace del QR. */
    tiktokReady: ({ dbId, orderId, name }) => ({
        title: `📲 Listo para el QR de TikTok · #${orderId}`,
        body: `${clip(name || 'El cliente', 40)} tiene su celular a mano: abre su pedido y mándale el QR.`,
        url: adminChatUrl(dbId),
        tag: `tiktok-${dbId}`,
        urgent: true, // está esperando con TikTok abierto
    }),
    tiktokOk: ({ dbId, orderId, name }) => ({
        title: `✅ Dice que ya aprobó el QR · #${orderId}`,
        body: `${clip(name || 'El cliente', 40)} aprobó el QR de TikTok. Mira que la cuenta abierta sea la de su pedido antes de cargar las monedas.`,
        url: adminChatUrl(dbId),
        tag: `tiktok-${dbId}`,
    }),
    tiktokCode: ({ dbId, orderId, name }) => ({
        title: `🔢 Te mandó el código de TikTok · #${orderId}`,
        body: `${clip(name || 'El cliente', 40)} ya lo escribió: ponlo en tu ventana de TikTok. Se borra en 5 minutos.`,
        url: adminChatUrl(dbId),
        tag: `tiktok-${dbId}`,
        urgent: true, // vence en minutos
    }),
    tiktokQr: ({ dbId, orderId }) => ({
        title: `🔑 Se envió un QR de TikTok · #${orderId}`,
        body: 'Si no fuiste tú, revisa el panel: puede que alguien más tenga acceso.',
        url: adminChatUrl(dbId),
        tag: `tiktok-qr-${dbId}`, // aparte: no lo tapa el «ya aprobó»
    }),
    tiktokAsked: ({ dbId, orderId }) => ({
        title: `🔑 Se pidió un código de TikTok · #${orderId}`,
        body: 'Si no fuiste tú, revisa el panel: puede que alguien más tenga acceso.',
        url: adminChatUrl(dbId),
        tag: `tiktok-qr-${dbId}`,
    }),
    problem: ({ dbId, orderId, name }) => ({
        title: `⚠️ Problema con el pedido #${orderId}`,
        body: `${clip(name || 'El cliente', 40)} dice que tiene un problema con la entrega. Respóndele en el chat.`,
        url: adminChatUrl(dbId),
        tag: `chat-${dbId}`,
        urgent: true, // siempre se muestra, aunque el panel esté a la vista; por correo, sin esperar 30 min y con reintentos
    }),
    /** Entregas automáticas (lib/autoDelivery.js). kind: 'held' | 'failed' | 'slow' | 'partial' | 'late'. */
    auto: ({ dbId, orderId, name, kind, product, reason, gift = false }) => ({
        title: gift ? {
            held: `🎁 Regalo por revisar · #${orderId}`, failed: `⚠️ Un regalo no salió · #${orderId}`, slow: `⏳ Regalo sin confirmar · #${orderId}`, paused: `⏳ Regalo en pausa · #${orderId}`,
            partial: `🧩 Falta una parte por entregar · #${orderId}`, late: `❗ Un regalo salió igual · #${orderId}`,
        }[kind] : {
            held: `🖐️ Entrégalo a mano · #${orderId}`, failed: `⚠️ La recarga automática falló · #${orderId}`,
            slow: `⏳ La recarga está tardando · #${orderId}`, partial: `🧩 Falta una parte por entregar · #${orderId}`,
            late: `❗ La recarga llegó igual · #${orderId}`,
        }[kind],
        body: clip(`${name || 'Cliente'} · ${product}. ${reason || ''}`, 200),
        url: adminChatUrl(dbId),
        tag: kind === 'late' ? `auto-late-${dbId}` : `auto-${dbId}`, // otro aviso del mismo pedido no lo reemplaza
        urgent: true, // el cliente ya pagó y espera: siempre se muestra
    }),
    lowBalance: ({ balance }) => ({
        title: '💳 Poco saldo en EyadStore',
        body: `Quedan $${Number(balance).toFixed(2)}. Recarga para que los pedidos se sigan entregando solos.`,
        url: '/admin?tab=auto',
        tag: 'auto-balance',
    }),
    /** El panel de regalos falla, o ya volvió (lib/giftHealth.js). gifts: los regalos están (o estaban) detenidos · problems: lo que
     *  dice él; vacío = no contesta · since: su hora ya termina en punto («p. m.»). */
    giftPanel: ({ since, problems = [], back = false, gifts = false }) => ({
        title: back ? (gifts ? '✅ Tu panel de regalos ya funciona' : '✅ Tu panel de regalos ya está bien') : problems.length ? '⚠️ Tu panel de regalos tiene un problema' : '⚠️ Tu panel de regalos no responde',
        body: clip(back ? (gifts ? `Fallaba desde ${since} Los regalos que esperaban salen solos.${problems.length ? ` Le queda algo menor: ${problems.join(' · ')}.` : ''}` : `Ya se arregló: ${problems.join(' · ')}. Los regalos no se detuvieron.`)
            : `${problems.length ? `${problems.join(' · ')}. ` : ''}Pasa desde ${since} ${gifts ? 'Los regalos automáticos ya pagados quedan guardados y salen solos cuando vuelva.' : 'Los regalos siguen saliendo.'}`, 240),
        url: '/admin?tab=auto',
        tag: back ? 'gift-panel-ok' : 'gift-panel',
        ...(gifts && !back ? { urgent: true } : {}), // hay clientes que ya pagaron: siempre se muestra
    }),
    /** Libro de Reclamaciones: hay 15 días hábiles para responder por escrito. */
    complaint: ({ id, code, kind, name, due }) => ({
        title: `📕 ${kind === 'queja' ? 'Queja' : 'Reclamo'} N.º ${code} · Libro de Reclamaciones`,
        body: `${clip(name || 'Un cliente', 40)} registró ${kind === 'queja' ? 'una queja' : 'un reclamo'}. Respóndele desde el panel a más tardar el ${due}.`,
        url: '/admin?tab=reclamos',
        tag: `complaint-${id}`,
        urgent: true, // tiene plazo legal: siempre se muestra
    }),
    /** list: hojas sin responder que vencen pronto; left = días hábiles que quedan (negativo = ya venció). */
    complaintsDue: ({ list, day }) => ({
        title: list.some((c) => c.left < 0) ? '🚨 Reclamos fuera de plazo' : '⏰ Reclamos por vencer',
        body: clip(list.map((c) => `N.º ${c.code}: ${c.left < 0 ? 'plazo vencido' : c.left === 0 ? 'vence hoy' : c.left === 1 ? 'queda 1 día hábil' : `quedan ${c.left} días hábiles`}`).join(' · '), 200),
        url: '/admin?tab=reclamos',
        tag: `complaints-due-${day}`,
        urgent: true,
    }),
    /** status: 'pending' (retenida) | 'private' (no quiso publicarla) | 'approved' (publicada). */
    review: ({ dbId, orderId, rating, comment, status }) => {
        const held = status === 'pending';
        const stars = `${rating} ${rating === 1 ? 'estrella' : 'estrellas'}`;
        return {
            title: held ? `⭐ Reseña por revisar · #${orderId}`
                : status === 'private' ? `⭐ Reseña privada de ${stars} · #${orderId}`
                : `⭐ Reseña de ${stars} publicada · #${orderId}`,
            body: clip(comment) || (held ? 'Puede tener datos personales o insultos: revísala.' : 'Sin comentario.'),
            url: held ? '/admin?tab=resenas' : adminChatUrl(dbId), // las malas se resuelven por el chat
            tag: `review-${orderId}`,
        };
    },
};

/** Avisos para el cliente (en el idioma de su pedido). */
export const customerTexts = {
    status: ({ status, orderId, token, note, lang, amount = '', codeNow = false }) => {
        const EN = lang === 'EN';
        const t = {
            processing: EN ? ['✅ Payment confirmed!', 'Tap to see the next step of your order.'] : ['✅ ¡Pago confirmado!', 'Toca para ver el siguiente paso de tu pedido.'],
            // El código no se muestra: el aviso se ve con el celular bloqueado.
            delivered: codeNow ? (EN ? ['🎟️ Your Fortnite Crew code is ready', 'Tap to see it and redeem it.'] : ['🎟️ Tu código del Club de Fortnite está listo', 'Toca para verlo y canjearlo.'])
                : EN ? ['🎉 Order delivered!', 'Check your account and tell us how it went.'] : ['🎉 ¡Pedido entregado!', 'Revisa tu cuenta y cuéntanos qué tal te fue.'],
            rejected: EN ? ['⚠️ Please check your payment', note || 'There is a problem with your payment proof.'] : ['⚠️ Revisa tu pago', note || 'Hay un problema con tu comprobante.'],
            cancelled: EN ? ['Order cancelled', 'Tap to see the details.'] : ['Pedido cancelado', 'Toca para ver el detalle.'],
            refunded: EN ? ['💸 Refund sent', `We refunded you ${amount || 'your money'}. Tap to see the screenshot.`]
                : ['💸 Reembolso enviado', `Te devolvimos ${amount || 'tu dinero'}. Toca para ver la captura.`],
        }[status];
        if (!t) return null;
        return { title: `${t[0]} · #${orderId}`, body: clip(t[1], 160), url: trackPath(token), tag: `order-${orderId}` };
    },
    /** Monedas de TikTok: ya puede aprobar (el aviso no lleva el enlace: se ve con el celular bloqueado). */
    tiktokQr: ({ orderId, token, lang }) => {
        const EN = lang === 'EN';
        return {
            title: EN ? `📲 You can approve on TikTok now · #${orderId}` : `📲 Ya puedes aprobar en TikTok · #${orderId}`,
            body: EN ? 'Tap to open your order: it expires in less than 2 minutes.' : 'Toca para abrir tu pedido: vence en menos de 2 minutos.',
            url: trackPath(token),
            tag: `tiktok-${orderId}`,
        };
    },
    tiktokAgain: ({ orderId, token, lang }) => {
        const EN = lang === 'EN';
        return {
            title: EN ? `🔁 You need to approve again on TikTok · #${orderId}` : `🔁 Hay que aprobar otra vez en TikTok · #${orderId}`,
            body: EN ? 'With your phone at hand, tap “I’m ready” on your order.' : 'Con tu celular a mano, toca «Estoy listo» en tu pedido.',
            url: trackPath(token),
            tag: `tiktok-${orderId}`,
        };
    },
    /** TikTok le mandó un código y se lo pedimos en su pedido (`bad`: el anterior no sirvió). */
    tiktokCode: ({ orderId, token, lang, via, bad }) => {
        const EN = lang === 'EN', where = via === 'email' ? (EN ? 'email' : 'correo') : (EN ? 'phone' : 'celular');
        return {
            title: bad ? (EN ? `🔢 That code didn’t work · #${orderId}` : `🔢 Ese código no sirvió · #${orderId}`)
                : (EN ? `🔢 TikTok sent you a code · #${orderId}` : `🔢 TikTok te mandó un código · #${orderId}`),
            body: EN ? `Check your ${where} and type ${bad ? 'the latest one' : 'it'} on your order page. Tap to open it.` : `Mira tu ${where} y escribe ${bad ? 'el último' : 'el código'} en la página de tu pedido. Toca para abrirla.`,
            url: trackPath(token),
            tag: `tiktok-${orderId}`,
        };
    },
    /** Aprobó con otra cuenta: si no se cambia, volvería a pasar. */
    tiktokOther: ({ orderId, token, lang, user }) => {
        const EN = lang === 'EN';
        return {
            title: EN ? `🔁 Another TikTok account was opened · #${orderId}` : `🔁 Se abrió otra cuenta de TikTok · #${orderId}`,
            body: EN ? `Switch to @${user} on TikTok and tap “I’m ready” on your order.` : `Cámbiate a @${user} en TikTok y toca «Estoy listo» en tu pedido.`,
            url: trackPath(token),
            tag: `tiktok-${orderId}`,
        };
    },
    /** Recordatorio de la reseña, al día siguiente de la entrega (lib/reviewAsk.js). */
    reviewAsk: ({ orderId, token, lang }) => {
        const EN = lang === 'EN';
        return {
            title: EN ? `⭐ How did your order go? · #${orderId}` : `⭐ ¿Qué tal te fue con tu pedido? · #${orderId}`,
            body: EN ? 'Tap to leave your review: it only takes a few seconds.' : 'Toca para dejar tu reseña: toma solo unos segundos.',
            url: trackPath(token),
            tag: `review-${orderId}`,
        };
    },
    message: ({ orderId, token, text, image, lang }) => {
        const EN = lang === 'EN';
        return {
            title: EN ? `💬 KidStore wrote to you · #${orderId}` : `💬 KidStore te escribió · #${orderId}`,
            body: clip(text, 160) || (image ? (EN ? '📷 Sent you an image' : '📷 Te envió una imagen') : ''),
            url: trackPath(token),
            tag: `chat-${orderId}`,
        };
    },
};
