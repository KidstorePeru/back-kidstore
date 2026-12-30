// Chat del pedido entre el cliente (/mi-pedido, con el código del pedido) y el panel.
// Mensajes nuevos al instante con "long polling" (GET …/messages?after=<id>&wait=1).
import pool from '../db.js';
import { getObject, putObject, deleteObject } from '../lib/storage.js';
import { rowId } from '../lib/ids.js';
import { plain } from '../lib/links.js';
import { sendImageFile } from '../lib/sendImage.js';
import { parseProof, proofHash } from '../lib/paymentProof.js';
import { subscribeOrder, notifyOrder } from '../lib/chatBus.js';
import {
    addAccess, addMessage, addStatusOnce, listMessages, chatFull, chatImageKey, chatClosure, canReopen, cleanClientId, messageByClientId, accountsOf, onlyXbox, orderItems, refersTo, orderProductIds, stillOpen,
    hasOpenProblem, MAX_TEXT,
} from '../lib/chat.js';
import { cleanBlock, cleanLine, isBlank } from '../lib/cleanText.js';
import { notifyCustomer, notifyQrAgain } from '../lib/chatNotice.js';
import { CLUB_CODE_PRODUCT, clubCodeOption, codeLogin, deliveryKind, directMode, directModes, gameOf, needsAccess, orderGroup } from '../lib/paymentProof.js';
import { CLUB_CHOICES, clubCodesLeft, clubCodeText, clubCodeUsed, clubState, parseClubCode } from '../lib/club.js';
import { activationLinkPush, activationLinkText, parseActivationLink, usesActivationLink } from '../lib/activationLink.js';
import { addAutoMessage } from '../lib/chatAuto.js';
import { applyOrderStatus } from '../lib/orderStatus.js';
import { dropReceipts, giftReceipts } from '../lib/giftReceipt.js';
import { moveToAccount, nothingLeft } from '../lib/autoDelivery.js';
import { sealAccess, openAccess, vaultReady, ACCESS_TTL_HOURS } from '../lib/accessVault.js';
import { PLATFORM_LABELS, SIGN_IN, loginKind, loginOk, signsInWith } from '../lib/signIn.js';
import { adminTexts, customerTexts, pushToOrder } from '../lib/push.js';
import { alertAdmins } from '../lib/adminAlert.js';
import { hasQrLink, looksLikeCode, looksLikePassword, qrLook, tiktokOtp, tiktokCoins, tiktokQrUrl, tiktokUser, tiktokVia } from '../lib/tiktok.js';
import { anyLiveOtp, customerOtp, customerStep, fixUser, liveOtp, liveQr, teamStep, tiktokState, TIKTOK_CLOSE } from '../lib/tiktokSteps.js';
import { giftForCustomer } from '../lib/gifts.js';
import { clubDone, clubPending } from '../lib/handDelivery.js';
import { giftsOn, isGift } from '../lib/giftRules.js';
import { publicName } from '../lib/reviewCheck.js';

const WAIT_MS = 25_000;
// El acceso a la cuenta solo se pide mientras el pedido está en curso.
const ACCESS_STATUSES = ['payment_review', 'processing'];
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ORDER_COLS = `id, order_id, status, status_note, proof_key, lang, user_email, access_token, updated_at,
                    form_data->>'name' AS name, admin_seen_msg, customer_seen_msg, customer_seen_at, chat_emailed_at,
                    received_at, delivered_at, chat_state, refunded_at, refund_amount, currency, new_proof_at,
                    review_ask_at, review_asked_at, review_declined_at`;

export async function orderByToken(token) {
    if (!TOKEN_RE.test(String(token || ''))) return null;
    const r = await pool.query(`SELECT ${ORDER_COLS} FROM orders WHERE access_token = $1`, [token]);
    const o = r.rows[0];
    return o?.proof_key ? o : null; // el chat solo existe en pedidos con comprobante
}

export async function orderById(id) {
    const n = rowId(id);
    if (!n) return null;
    const r = await pool.query(`SELECT ${ORDER_COLS} FROM orders WHERE id = $1`, [n]);
    const o = r.rows[0];
    return o?.proof_key ? o : null;
}

const afterParam = (v) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
};

// Motivo visible para el cliente (rechazo, cancelación o reembolso) y, si se reembolsó, cuánto.
const orderState = (o) => ({
    status: o.status,
    statusNote: ['rejected', 'cancelled', 'refunded'].includes(o.status) ? o.status_note || null : null,
    refund: o.status === 'refunded' && o.refund_amount != null ? { amount: Number(o.refund_amount), currency: o.currency, at: o.refunded_at } : null,
    updatedAt: o.updated_at,
});

const notFound = (res) => res.status(404).json({ success: false, error: 'Chat no encontrado.' });

/* ── Lectura (cliente y panel) ─────────────────────────────────────────────── */

// Después de entregar: si el cliente confirmó que lo recibió, su reseña y la captura de la entrega.
async function deliveryState(order) {
    if (order.status !== 'delivered') return { received: false, review: null, deliveryShot: null };
    const [rev, shot] = await Promise.all([
        pool.query('SELECT rating, comment, consent, status, (image_key IS NOT NULL) AS has_image FROM order_reviews WHERE order_id = $1', [order.id]),
        // Con varias capturas, la principal (la que puede ir en la reseña) es la primera.
        pool.query(`SELECT id FROM order_messages WHERE order_id = $1 AND kind = 'image' AND meta->>'delivery' = 'true' ORDER BY id ASC LIMIT 1`, [order.id]),
    ]);
    const r = rev.rows[0];
    return {
        received: !!order.received_at,
        review: r ? { rating: r.rating, comment: r.comment || '', consent: r.consent, status: r.status, withImage: r.has_image } : null,
        deliveryShot: shot.rows[0] ? Number(shot.rows[0].id) : null,
        reviewName: publicName(order.name), // con qué nombre saldría en la web
        noReview: !!order.review_declined_at,
    };
}

/** Regalos de la tienda que salen solos: `gift` = en qué va cada uno (lo último que dijo el panel, sin preguntarle otra vez);
 *  `giftAsk` = el pago aún se verifica: la página pregunta por su cuenta si ya somos amigos. */
async function giftState(order) {
    try {
        return order.status === 'processing' ? { gift: await giftForCustomer(order) } : { giftAsk: await giftsOn() };
    } catch (err) {
        console.error('❌ Regalo en la página del cliente:', err.message);
        return {};
    }
}

/** Para saber cómo va el Club: lo que falta del pedido y también el Club ya entregado (con su código, todavía le toca canjearlo). */
const clubItems = (all, status) => { const open = stillOpen(all, status); return all.filter((i) => i.id === CLUB_CODE_PRODUCT || open.includes(i)).map((i) => i.id); };
/** Accesos que siguen guardados: la página que ya estaba abierta no vuelve a pedir los mensajes viejos y los daría por enviados. */
const accessesOf = async (orderId) => (await pool.query(
    "SELECT id FROM order_messages WHERE order_id = $1 AND kind = 'access' AND secret_enc IS NOT NULL AND created_at > NOW() - make_interval(hours => $2) ORDER BY id",
    [orderId, ACCESS_TTL_HOURS])).rows.map((m) => Number(m.id));

/** Cuánto hace que no se anota la visita del cliente para volver a escribirla (cada página abierta pregunta sin parar). */
const SEEN_EVERY_MS = 15_000;

/** Páginas del mismo pedido esperando novedades a la vez. Con miles abiertas a propósito, cada mensaje frenaba a toda la tienda. */
const MAX_WAITS = 30;
const waits = new Map(); // id del pedido → cuántas

/**
 * Anota hasta qué mensaje leyó ese lado y, si es el cliente, su última visita. Nunca pasa del último mensaje real del
 * pedido (el número lo manda el navegador). Devuelve si «visto» avanzó.
 */
async function markSeen(order, viewer, upTo) {
    const customer = viewer === 'customer';
    const col = customer ? 'customer_seen_msg' : 'admin_seen_msg';
    const visit = customer && Date.now() - (order.customer_seen_at ? new Date(order.customer_seen_at).getTime() : 0) > SEEN_EVERY_MS;
    const ahead = upTo > Number(order[col]);
    if (!visit && !ahead) return false;
    const r = await pool.query(
        `UPDATE orders SET ${col} = GREATEST(${col}, LEAST($2::bigint, (SELECT COALESCE(MAX(id), 0) FROM order_messages WHERE order_id = $1)))
                ${customer ? ', customer_seen_at = NOW()' : ''}
          WHERE id = $1 RETURNING ${col} AS seen, customer_seen_at`, [order.id, upTo]);
    const before = Number(order[col]);
    order[col] = r.rows[0]?.seen ?? order[col];
    order.customer_seen_at = r.rows[0]?.customer_seen_at ?? order.customer_seen_at;
    return Number(order[col]) > before;
}

async function readChat(req, res, load, viewer) {
    let order = await load();
    if (!order) return notFound(res);
    const orderId = order.id;
    const after = afterParam(req.query.after);
    const wantsWait = req.query.wait === '1';
    const seenFlag = req.query.seen === '1';
    const fmt = req.query.fmt === '1'; // esa página ya dibuja la negrita y la cursiva; a una abierta desde antes le va el texto limpio

    if (wantsWait && viewer === 'customer') {
        const open = waits.get(orderId) || 0;
        if (open >= MAX_WAITS) {
            res.setHeader('Retry-After', 30);
            return res.status(429).json({ success: false, code: 'TOO_MANY', error: 'Tienes este pedido abierto en demasiadas pestañas. Cierra algunas.' });
        }
        waits.set(orderId, open + 1);
    }
    const sub = wantsWait ? subscribeOrder(order.id) : null;
    const seen = async (upTo) => {
        if (!await markSeen(order, viewer, upTo)) return;
        if (sub) sub.quietly(() => notifyOrder(order.id)); else notifyOrder(order.id);
    };
    try {
        // Lo que ya tenía en pantalla al preguntar. Lo que llegue durante la espera se marca en su siguiente consulta: pudo
        // cambiar de app a mitad y no haberlo visto.
        await seen(seenFlag ? after : 0);
        let messages = await listMessages(order.id, after, fmt);
        // Sin novedades: se espera hasta que alguien escriba o cambie el estado (máx. 25 s).
        // Si el estado cambió mientras tanto (updatedAt distinto), se responde enseguida.
        const knownUpdate = req.query.since ? String(req.query.since) : null;
        const stateChanged = knownUpdate && new Date(order.updated_at).toISOString() !== knownUpdate;
        let waited = false;
        if (sub && messages.length === 0 && !stateChanged) {
            waited = true;
            const woke = await sub.wait(WAIT_MS, res);
            if (res.writableEnded || res.destroyed) return;
            if (woke) {
                order = await load();
                if (!order) return notFound(res);
                messages = await listMessages(order.id, after, fmt);
            }
        }

        if (!waited && seenFlag && messages.length) await seen(messages[messages.length - 1].id);
        else if (waited && viewer === 'customer') await seen(0); // sigue en línea

        res.set('Cache-Control', 'no-store');
        const closed = chatClosure(order);
        // Avisó de un problema tras la entrega y aún no confirma que lo recibió. Si el chat lo
        // reabrió el equipo (sin aviso del cliente después), no es un "problema".
        const problem = order.status === 'delivered' && order.chat_state === 'open' && !order.received_at
            && await hasOpenProblem(order.id);
        const chat = {
            closed, // null = abierto
            state: order.chat_state || 'auto',
            problem,
        };
        // Cómo se entrega (access / xbox / gift / <juego> / multi / uid), sin acceso cómo (mode) y qué compró (grupo o mixed).
        // Lo que el equipo ya entregó a mano no pide nada más mientras sale lo que falta.
        const all = await orderItems(order.id), products = stillOpen(all, order.status).map((i) => i.id);
        const kind = deliveryKind(products), club = await clubState(order.id, clubItems(all, order.status));
        const base = {
            success: true, messages, order: orderState(order), chat, kind, mode: directMode(products), modes: directModes(products), group: orderGroup(products),
            // Club de Fortnite Global: código o su cuenta (null si no lo lleva o ya se activó). Con el código enviado, la tarjeta para
            // canjearlo sigue en la página del cliente aunque falte lo demás.
            club: products.includes(CLUB_CODE_PRODUCT) || (viewer === 'customer' && club?.byCode) ? club : null,
            accesses: await accessesOf(order.id),
            tiktok: products.some(tiktokCoins) ? await tiktokState(order.id) : null, // en qué va su QR (nunca el enlace)
            ...(await deliveryState(order)),
            ...(viewer === 'customer' && ACCESS_STATUSES.includes(order.status) && products.some(isGift) ? await giftState(order) : {}),
            canReopen: canReopen(order), // dijo «ya lo recibí» y aún puede deshacerlo
            newProof: order.status === 'rejected' && !!order.new_proof_at, // tras el rechazo ya mandó otra captura
        };
        if (viewer === 'customer') {
            return res.json({
                ...base,
                orderId: order.order_id,
                seenByAdmin: Number(order.admin_seen_msg),
                canWrite: !closed,
                canSendAccess: ACCESS_STATUSES.includes(order.status) && needsAccess(kind) && vaultReady(),
            });
        }
        const online = order.customer_seen_at && Date.now() - new Date(order.customer_seen_at).getTime() < 45_000;
        return res.json({
            ...base,
            orderId: order.order_id,
            seenByCustomer: Number(order.customer_seen_msg),
            customerOnline: !!online,
            reviewAsk: { at: order.review_ask_at, sent: order.review_asked_at }, // recordatorio de la reseña (lib/reviewAsk.js)
        });
    } finally {
        sub?.cancel();
        if (wantsWait && viewer === 'customer') {
            const left = waits.get(orderId) - 1;
            if (left > 0) waits.set(orderId, left); else waits.delete(orderId);
        }
    }
}

export const customerMessagesController = async (req, res) => {
    try {
        await readChat(req, res, () => orderByToken(req.params.token), 'customer');
    } catch (err) {
        console.error('❌ Chat (cliente) lectura:', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'Error al cargar el chat.' });
    }
};

export const adminMessagesController = async (req, res) => {
    try {
        await readChat(req, res, () => orderById(req.params.id), 'admin');
    } catch (err) {
        console.error('❌ Chat (panel) lectura:', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'Error al cargar el chat.' });
    }
};

/* ── Envío (texto o imagen) ────────────────────────────────────────────────── */

const MAX_CUSTOMER_IMAGES = 25;

const FULL = {
    customer: 'Este chat llegó al límite de mensajes. Escríbenos por WhatsApp.',
    admin: 'Ya enviaste el máximo de mensajes en este chat. Sigue con el cliente por WhatsApp.',
};
async function isFull(res, order, sender) {
    if (!await chatFull(order.id, sender)) return false;
    res.status(429).json({ success: false, error: FULL[sender] });
    return true;
}

/** Cómo quedó el pedido tras un código que ya había entrado (se perdió la respuesta y el panel lo repite). */
async function codeResult(order) {
    const left = order.status === 'processing' ? await clubCodesLeft(order.id).catch(() => null) : null;
    return { delivered: order.status === 'delivered', ...(left ? { left } : {}) };
}

/** El navegador repitió un envío que sí había llegado (se cortó la respuesta): se le devuelve el mismo mensaje. */
const repeated = (res, id, extra = {}) => { res.status(200).json({ success: true, id, duplicate: true, ...extra }); return null; };

const NO_CODES = {
    ES: 'No lo enviamos: parece un código, y los códigos no van en el chat. Si TikTok te mandó uno, guárdalo: en esta página te saldrá dónde escribirlo. Si es el número de operación de tu pago, escribe «operación» delante.',
    EN: 'We did not send it: it looks like a code, and codes do not go in the chat. If TikTok sent you one, keep it: this page will show you where to type it. If it is your payment’s operation number, write “operation” before it.',
};
/** Con la casilla del código a la vista. */
const CODE_BOX = {
    ES: 'No lo enviamos: tu código no va en el chat. Escríbelo en la casilla «Código de TikTok» de esta página.',
    EN: 'We did not send it: your code does not go in the chat. Type it in the “TikTok code” box on this page.',
};
/** En esos pasos también lo parece uno con letras («A7K2QD») o cualquier número de 4 a 8 cifras. Fuera de ellos puede ser su usuario, sus monedas o una operación. */
const BARE_CODE = /^(?:(?=\D*\d)[a-z\d]{6}|\d{4,8})$/i;
/** Seis cifras seguidas dentro de una frase («ya está, es 482913»): con un pedido de TikTok en marcha es el código. No lo son las
 *  monedas, el número del pedido, su usuario ni el de una operación. */
const LOOSE_CODE = /(?<![\w@./#]|\d[\s.,–—-])\d(?:[\s–—-]?\d){5}(?![\w@]|[\s.,–—-]?\d|\s*(?:monedas|coins))/;
const NOT_CODE = /operaci|operation|transac|transfer|voucher|yape|plin|pedido|order/;
const NO_PASSWORDS = {
    ES: 'No enviamos este mensaje porque parece llevar una contraseña. Para cargar tus monedas nunca la necesitamos: no la compartas con nadie.',
    EN: 'We did not send this message because it looks like it has a password. We never need it to add your Coins: do not share it with anyone.',
};

/** Envía el mensaje y responde al navegador. Devuelve null si no hay nada que avisar (ya respondió el error o era repetido). */
async function sendMessage(req, res, order, sender) {
    const clientId = cleanClientId(req.body?.clientId);
    const text = cleanBlock(req.body?.text, MAX_TEXT + 1);
    const image = req.body?.image;
    const fmt = sender === 'admin' && req.body?.fmt === true; // con *negrita* y _cursiva_ (un panel abierto desde antes no lo dice)
    if (isBlank(text) && !image) { res.status(400).json({ success: false, error: 'Escribe un mensaje.' }); return null; }
    if (text.length > MAX_TEXT) { res.status(400).json({ success: false, error: `El mensaje es demasiado largo (máx. ${MAX_TEXT} caracteres).` }); return null; }
    // El enlace de un QR de TikTok abre una cuenta: pegado aquí por error no se guarda, sea el pedido que sea.
    if (sender === 'admin' && hasQrLink(text)) {
        res.status(422).json({ success: false, code: 'QR_IN_CHAT', error: 'Ese es el enlace de un QR de TikTok y no se guarda en el chat. Mándalo desde el recuadro de TikTok de su pedido.' });
        return null;
    }
    // Monedas de TikTok: del cliente tampoco se guarda una contraseña, un código ni ese enlace. Ni del equipo, el código que acaba de copiar.
    if (sender === 'customer') {
        const password = looksLikePassword(text), never = password || looksLikeCode(text) || hasQrLink(text);
        const t = plain(text), loose = LOOSE_CODE.test(t) && !NOT_CODE.test(t);
        if (never || loose || BARE_CODE.test(text.trim())) {
            const at = await tiktokState(order.id), box = ['code', 'code_sent'].includes(at?.step);
            if (box || (loose && at) || (never && (await orderProductIds(order.id)).some(tiktokCoins))) {
                res.status(422).json({ success: false, code: 'NO_CODES', error: (password ? NO_PASSWORDS : at?.step === 'code' ? CODE_BOX : NO_CODES)[order.lang === 'EN' ? 'EN' : 'ES'] });
                return null;
            }
        }
    } else if (/\d/.test(text)) {
        // También el de otro pedido: se copia en uno y se pega en el chat equivocado. Con 4 o 5 cifras podría ser un precio.
        const flat = text.replace(/[\s-]/g, '').toUpperCase();
        if ((await anyLiveOtp()).some((x) => flat.includes(x.otp) && (x.orderId === order.id || x.otp.length >= 6))) {
            res.status(422).json({ success: false, code: 'QR_IN_CHAT', error: 'Ese es el código de TikTok del cliente: va en tu ventana de TikTok, no en el chat.' });
            return null;
        }
    }
    if (await isFull(res, order, sender)) return null;
    // Tope de imágenes del cliente por pedido (nadie llena el almacenamiento desde un chat).
    if (image && sender === 'customer') {
        const r = await pool.query(
            `SELECT COUNT(*)::int AS n FROM order_messages WHERE order_id = $1 AND sender = 'customer' AND kind = 'image'`, [order.id]);
        if (r.rows[0].n >= MAX_CUSTOMER_IMAGES) {
            res.status(429).json({ success: false, error: 'Llegaste al límite de imágenes de este pedido. Si necesitas enviar más, escríbenos el detalle en el chat.' });
            return null;
        }
    }

    let id;
    // Pago rechazado y el cliente manda una imagen: es su nueva captura. Se marca y se avisa; el estado lo decide el equipo.
    const newProof = !!image && sender === 'customer' && order.status === 'rejected';
    if (image) {
        const parsed = parseProof(image);
        if (parsed.error) {
            const error = /JPG/.test(parsed.error) ? 'Solo se pueden enviar imágenes (JPG, PNG o WEBP).'
                : /mide demasiado/.test(parsed.error) ? parsed.error
                : /abrir/.test(parsed.error) ? 'No pudimos abrir la imagen. Prueba con otra o hazle una captura de pantalla.'
                : /grande/.test(parsed.error) ? 'La imagen es demasiado grande (máximo 3 MB).' : 'La imagen no es válida.';
            res.status(400).json({ success: false, error });
            return null;
        }
        const key = chatImageKey(parsed.ext);
        try {
            await putObject(key, parsed.buffer, parsed.type);
        } catch (err) {
            console.error('❌ Chat: no se pudo guardar la imagen:', err.message);
            res.status(503).json({ success: false, error: 'No se pudo subir la imagen. Inténtalo de nuevo.' });
            return null;
        }
        try {
            id = await addMessage(order.id, {
                sender, kind: 'image', imageKey: key, imageType: parsed.type, body: text || null, clientId,
                imageHash: sender === 'customer' ? proofHash(parsed.buffer) : null, meta: newProof ? { newProof: true } : null,
            });
            if (id === null) deleteObject(key).catch(() => {}); // el mismo envío llegó dos veces a la vez
        } catch (err) {
            deleteObject(key).catch(() => {});
            throw err;
        }
    } else {
        id = await addMessage(order.id, { sender, kind: 'text', body: text, meta: fmt ? { fmt: true } : null, clientId });
    }
    if (id === null) return repeated(res, await messageByClientId(order.id, clientId));
    if (newProof) {
        const first = await pool.query(
            `UPDATE orders SET new_proof_at = NOW() WHERE id = $1 AND status = 'rejected' AND new_proof_at IS NULL RETURNING id`, [order.id]);
        if (first.rowCount) await addAutoMessage(order.id, 'new_proof').catch((e) => console.error('⚠️ Chat: mensaje automático no guardado:', e.message));
    }
    notifyOrder(order.id);
    res.status(201).json({ success: true, id });
    return { id, text, fmt, image: !!image, newProof };
}

export const customerSendController = async (req, res) => {
    try {
        const order = await orderByToken(req.params.token);
        if (!order) return notFound(res);
        const done = await messageByClientId(order.id, cleanClientId(req.body?.clientId));
        if (done) return repeated(res, done); // antes de mirar si el chat se cerró: ese mensaje sí había entrado
        if (order.status === 'cancelled') return res.status(409).json({ success: false, error: 'Este pedido fue cancelado.' });
        if (chatClosure(order)) {
            return res.status(409).json({ success: false, error: 'Este chat ya se cerró. Si necesitas ayuda, escríbenos por WhatsApp.' });
        }
        const sent = await sendMessage(req, res, order, 'customer');
        if (!sent) return;
        const who = { dbId: order.id, orderId: order.order_id, name: order.name };
        alertAdmins(sent.newProof ? adminTexts.newProof(who) : adminTexts.message({ ...who, text: sent.text, image: sent.image }));
    } catch (err) {
        console.error('❌ Chat (cliente) envío:', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'No se pudo enviar el mensaje.' });
    }
};

export const adminSendController = async (req, res) => {
    try {
        const order = await orderById(req.params.id);
        if (!order) return notFound(res);
        const done = await messageByClientId(order.id, cleanClientId(req.body?.clientId));
        if (done) return repeated(res, done, req.body?.clubCode === undefined ? {} : await codeResult(order));
        const sent = req.body?.clubCode !== undefined
            ? await sendClubCode(req, res, order)
            : req.body?.activationLink !== undefined
            ? await sendActivationLink(req, res, order)
            : await sendMessage(req, res, order, 'admin');
        if (sent) notifyCustomer(order, sent).catch((err) => console.error('❌ Aviso de chat al cliente:', err?.message || err));
    } catch (err) {
        console.error('❌ Chat (panel) envío:', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'No se pudo enviar el mensaje.' });
    }
};

/**
 * Club de Fortnite Global: el código para que lo active él mismo en kidstoreperu.net. El panel lo pega
 * (solo el código, el enlace o el mensaje completo) y aquí se arma el mensaje con el formato de siempre.
 * El aviso al celular no muestra el código (solo que ya está en el chat).
 * Con el código ya no queda nada por entregar: el pedido pasa solo a Entregado (si lleva varios Clubs, con el último código;
 * si lleva algo más, el Club queda como entregado y el pedido espera a lo que falta). Por eso un código que ya se envió antes se avisa: `reuse` = mandarlo igual.
 */
async function sendClubCode(req, res, order) {
    const code = parseClubCode(typeof req.body.clubCode === 'string' ? req.body.clubCode : '');
    if (!code) {
        res.status(400).json({ success: false, error: 'Ese código no es válido. Debe verse así: KS-XXXX-XXXX-XXXX.' });
        return null;
    }
    if (!(await orderProductIds(order.id)).map(String).includes(CLUB_CODE_PRODUCT)) {
        res.status(409).json({ success: false, error: 'Este pedido no lleva el Club de Fortnite Global.' });
        return null;
    }
    if (await isFull(res, order, 'admin')) return null;
    const used = req.body.reuse === true ? null : await clubCodeUsed(code, order.id);
    if (used) {
        res.status(409).json({ success: false, code: 'CLUB_CODE_USED', error: used.same ? 'Ese código ya se lo enviaste en este pedido.' : `Ese código ya lo enviaste en el pedido #${used.number}.` });
        return null;
    }
    const lang = order.lang === 'EN' ? 'EN' : 'ES';
    const text = clubCodeText(code, lang);
    const clientId = cleanClientId(req.body?.clientId);
    const id = await addMessage(order.id, { sender: 'admin', kind: 'text', body: text, meta: { clubCode: code }, clientId });
    if (id === null) return repeated(res, await messageByClientId(order.id, clientId), { code });
    // El código ya está guardado: si esto fallara, el pedido sigue «por entregar» y se marca Entregado a mano.
    const left = order.status === 'processing' ? await clubCodesLeft(order.id).catch(() => null) : null;
    const all = left === 0 || (left === null && order.status === 'processing' && await clubDone(order.id)
        .catch((err) => { console.error(`❌ Club: el del pedido #${order.order_id} no quedó como entregado:`, err.message); return false; }));
    // Llevaba también un regalo que ya salió: su foto va con este aviso, como en las demás entregas.
    const stored = all && left === null ? await giftReceipts(order.id) : [];
    const done = !all ? null : await applyOrderStatus({ id: order.id, from: 'processing', onlyFrom: 'processing', status: 'delivered', stored, codeNow: true, ready: left === null ? nothingLeft(order.id) : null })
        .catch((err) => { console.error(`❌ Club: el pedido #${order.order_id} no pasó a Entregado:`, err.message); return null; });
    if (!done) { dropReceipts(stored); notifyOrder(order.id); }
    res.status(201).json({ success: true, id, code, delivered: !!done, ...(left ? { left } : {}) });
    if (done) { done.announce(); return null; } // un solo aviso: el correo y el push de la entrega ya hablan del código
    return { id, text, image: false, pushText: lang === 'EN' ? '🎟️ Your Fortnite Crew code is ready. Tap to see it.' : '🎟️ Tu código del Club de Fortnite está listo. Toca para verlo.' };
}

/** Prueba de Discord Nitro: el link de activación (también se puede mandar al marcar «Entregado»). */
async function sendActivationLink(req, res, order) {
    const url = parseActivationLink(typeof req.body.activationLink === 'string' ? req.body.activationLink : '');
    if (!url) {
        res.status(400).json({ success: false, error: 'Ese link no es válido: pega el enlace completo (empieza con https://).' });
        return null;
    }
    if (hasQrLink(url)) { // sirve para entrar a una cuenta de TikTok: a otro cliente no se le manda nunca
        res.status(422).json({ success: false, code: 'QR_IN_CHAT', error: 'Ese es el enlace de un QR de TikTok, no el link de activación del Nitro.' });
        return null;
    }
    if (!usesActivationLink(await orderProductIds(order.id))) {
        res.status(409).json({ success: false, error: 'Este pedido no se entrega con un link de activación.' });
        return null;
    }
    if (await isFull(res, order, 'admin')) return null;
    const lang = order.lang === 'EN' ? 'EN' : 'ES';
    const text = activationLinkText(url, lang);
    const clientId = cleanClientId(req.body?.clientId);
    const id = await addMessage(order.id, { sender: 'admin', kind: 'text', body: text, meta: { activationLink: url }, clientId });
    if (id === null) return repeated(res, await messageByClientId(order.id, clientId), { link: url });
    notifyOrder(order.id);
    res.status(201).json({ success: true, id, link: url });
    return { id, text, image: false, pushText: activationLinkPush(lang) };
}

/* ── Club de Fortnite Global: ¿con un código o con su cuenta? ──────────────── */

// Tras verificar el pago, el cliente elige cómo activarlo (puede cambiar de opinión mientras esté en curso).
export const customerClubChoiceController = async (req, res) => {
    try {
        const choice = req.body?.choice;
        if (!Object.hasOwn(CLUB_CHOICES, choice)) return res.status(400).json({ success: false, error: 'Opción no válida.' });
        const order = await orderByToken(req.params.token);
        if (!order) return notFound(res);
        if (order.status !== 'processing') {
            return res.status(409).json({ success: false, error: order.status === 'payment_review'
                ? 'Primero verificamos tu pago: te avisamos aquí.' : 'Tu pedido ya no está en curso.' });
        }
        const all = await orderItems(order.id), products = clubItems(all, order.status); // igual que su página (readChat)
        if (!clubCodeOption(products)) return res.status(409).json({ success: false, error: 'Tu pedido se activa con el acceso a tu cuenta.' });
        const now = await clubState(order.id, products);
        if (now?.choice === choice) return res.json({ success: true, choice }); // ya lo había elegido
        if (!now?.byCode && all.some((i) => i.id === CLUB_CODE_PRODUCT && i.done) && all.some((i) => !i.done)) return res.status(409).json({ success: false, error: 'Tu Club ya está activado.' });
        if (await isFull(res, order, 'customer')) return;
        const added = await addStatusOnce(order.id, CLUB_CHOICES[choice],
            async (db) => (await clubState(order.id, products, db))?.choice !== choice);
        if (!added) return res.json({ success: true, choice }); // otro toque llegó primero
        if (choice === 'access') await clubPending(order.id);
        await addAutoMessage(order.id, CLUB_CHOICES[choice]).catch((e) => console.error('⚠️ Chat: mensaje automático no guardado:', e.message));
        notifyOrder(order.id);
        res.json({ success: true, choice });
        alertAdmins(adminTexts.clubChoice({ dbId: order.id, orderId: order.order_id, name: order.name, choice }));
    } catch (err) {
        console.error('❌ Club: elección no guardada:', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'No se pudo guardar. Inténtalo de nuevo.' });
    }
};

/* ── Monedas de TikTok: el QR que aprueba el cliente (lib/tiktokSteps.js) ──── */

/** Paso que tenía en pantalla quien toca el botón (0 = ninguno). */
const stepId = (raw) => (Number.isSafeInteger(raw) && raw > 0 ? raw : 0);

export const customerTiktokController = async (req, res) => {
    try {
        const action = req.body?.action;
        if (action !== 'ready' && action !== 'ok' && action !== 'code') return res.status(400).json({ success: false, error: 'Opción no válida.' });
        const order = await orderByToken(req.params.token);
        if (!order) return notFound(res);
        const say = (es, en) => (order.lang === 'EN' ? en : es);
        // El código que le mandó TikTok: no se repite en ninguna respuesta ni registro (`otp`: `code` es siempre el tipo de error).
        const typed = action === 'code' ? tiktokOtp(req.body.otp) : null;
        if (action === 'code' && !typed) return res.status(400).json({ success: false, code: 'BAD_CODE', error: say('Eso no parece un código de TikTok. Escribe solo el código del mensaje, no tu contraseña.', 'That doesn’t look like a TikTok code. Type only the code from the message, not your password.') });
        if (typed && !vaultReady()) return res.status(503).json({ success: false, error: say('Ahora no podemos recibir tu código. Avísanos por el chat.', 'We cannot receive your code right now. Let us know in the chat.') });
        if (await isFull(res, order, 'customer')) return;
        const { saved, code, state } = typed ? await customerOtp(order.id, typed, stepId(req.body?.id)) : await customerStep(order.id, action, stepId(req.body?.id));
        if (code) {
            return res.status(code === 'TOO_MANY' ? 429 : 409).json({ success: false, code, tiktok: state, error: code === 'OPEN'
                ? say('Ya entramos a tu cuenta: estamos cargando tus monedas.', 'We are already in your account, adding your coins.')
                : code === 'CODE_LATE' ? say('Ese código llegó tarde y no lo guardamos. Mira en esta tarjeta qué toca ahora.', 'That code arrived too late and we did not save it. Check this card to see what is next.')
                : code === 'TOO_MANY' ? say('Enviaste varios códigos seguidos. Espera unos minutos o escríbenos por el chat.', 'You sent several codes in a row. Wait a few minutes or message us in the chat.')
                : order.status === 'payment_review' ? say('Primero verificamos tu pago: te avisamos aquí.', 'First we verify your payment: we will let you know here.')
                : typed ? say('Tu pedido ya no está en curso: no guardamos tu código.', 'Your order is no longer in progress: we did not save your code.')
                : say('Tu pedido ya no está en curso.', 'Your order is no longer in progress.') });
        }
        res.json({ success: true, tiktok: state });
        if (!saved) return;
        notifyOrder(order.id);
        const who = { dbId: order.id, orderId: order.order_id, name: order.name };
        alertAdmins((action === 'ready' ? adminTexts.tiktokReady : typed ? adminTexts.tiktokCode : adminTexts.tiktokOk)(who));
    } catch (err) {
        console.error('❌ TikTok (cliente):', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'No se pudo guardar. Inténtalo de nuevo.' });
    }
};

/** El enlace del QR, solo mientras vale. */
export const customerTiktokQrController = async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const order = await orderByToken(req.params.token);
        if (!order) return notFound(res);
        const qr = await liveQr(order.id);
        if (!qr) return res.status(410).json({ success: false, error: order.lang === 'EN' ? 'That QR code is no longer valid.' : 'Ese QR ya no vale.' });
        res.json({ success: true, ...qr });
    } catch (err) {
        console.error('❌ TikTok (QR del cliente):', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'No se pudo cargar el QR. Inténtalo de nuevo.' });
    }
};

const TIKTOK_WHY = {
    CLOSED: 'Este pedido no está en «Pagado · por entregar» o no lleva monedas de TikTok.',
    STEP_CHANGED: 'Este pedido acaba de cambiar. Mira cómo quedó e inténtalo de nuevo.',
    NOT_READY: 'El cliente no ha tocado «Estoy listo» en los últimos 15 minutos: un QR ahora se vencería sin que lo vea.',
    NO_QR_YET: 'Todavía no se le ha mandado un QR en este intento: TikTok no tiene por qué pedirle un código.',
    CODE_LIMIT: 'Ya le pediste 5 códigos en media hora. Espera un rato: TikTok puede dejar de enviarlos.',
    TIKTOK_CLOSE,
};
export const adminTiktokController = async (req, res) => {
    try {
        const { action } = req.body || {};
        if (!['qr', 'code', 'open', 'again', 'user'].includes(action)) return res.status(400).json({ success: false, error: 'Acción no válida.' });
        const url = action === 'qr' ? tiktokQrUrl(req.body.url) : null;
        if (action === 'qr' && !url) {
            return res.status(400).json({ success: false, code: 'BAD_QR', error: 'Ese no es el QR para iniciar sesión en TikTok. Ábrelo en tiktok.com → Iniciar sesión → Usar código QR y cópialo de nuevo.' });
        }
        const via = action === 'code' ? tiktokVia(req.body.via) : null;
        if (action === 'code' && !via) return res.status(400).json({ success: false, error: 'Falta decir a dónde le mandó TikTok el código.' });
        const user = action === 'user' ? tiktokUser(req.body.user) : null;
        if (action === 'user' && !user) return res.status(400).json({ success: false, code: 'BAD_USER', error: 'Ese no es un usuario de TikTok: va sin espacios, solo con letras, números, puntos y guiones bajos.' });
        if ((url || via) && !vaultReady()) return res.status(503).json({ success: false, error: `El cifrado no está configurado en el servidor: no se puede ${via ? 'pedir el código' : 'enviar el QR'}.` });
        const order = await orderById(req.params.id);
        if (!order) return notFound(res);
        const another = action === 'again' && req.body.other === true; // se abrió otra cuenta
        const { saved, code, other, typing, state } = user ? await fixUser(order.id, user) : await teamStep(order.id, action, stepId(req.body.id), { url, ...qrLook(req.body.look), via, other: another, closed: req.body.closed === true });
        if (code) {
            return res.status(409).json({ success: false, code, tiktok: state, ...(other ? { other } : {}), error: code === 'QR_BUSY'
                ? typing ? `El pedido #${other} está con su código de TikTok. Termínalo primero; si no contesta, abre su chat, pulsa Más → «Pedirle otro QR» y vuelve.`
                    : `Hay un QR en curso en el pedido #${other}. Espera a que lo apruebe o a que venza (menos de 2 minutos).` : TIKTOK_WHY[code] });
        }
        res.json({ success: true, tiktok: state });
        if (!saved) return;
        notifyOrder(order.id);
        pool.query('INSERT INTO admin_audit (action, detail) VALUES ($1, $2)', [`tiktok.${action}`, JSON.stringify({ orderId: order.order_id, ...(another ? { other: true } : {}) })]).catch(() => {});
        const to = { orderId: order.order_id, token: order.access_token, lang: order.lang === 'EN' ? 'EN' : 'ES' };
        // El aviso del QR vive lo que el QR: si el celular estaba apagado, no llega uno que ya no sirve.
        if (action === 'qr') {
            pushToOrder(order.id, customerTexts.tiktokQr(to), { ttl: state.left });
            alertAdmins(adminTexts.tiktokQr({ dbId: order.id, orderId: order.order_id }));
        } else if (via) {
            pushToOrder(order.id, customerTexts.tiktokCode({ ...to, via, bad: state.bad }), { ttl: state.left });
            alertAdmins(adminTexts.tiktokAsked({ dbId: order.id, orderId: order.order_id }));
        } else if (action === 'again') {
            notifyQrAgain(order, another ? customerTexts.tiktokOther({ ...to, user: state.user }) : customerTexts.tiktokAgain(to))
                .catch((err) => console.error('❌ Aviso de «hace falta otro QR» al cliente:', err?.message || err));
        }
    } catch (err) {
        console.error('❌ TikTok (panel):', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'No se pudo guardar. Inténtalo de nuevo.' });
    }
};

/** El código que escribió, solo mientras vale. */
export const adminTiktokOtpController = async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const order = await orderById(req.params.id);
        if (!order) return notFound(res);
        const sent = await liveOtp(order.id);
        if (!sent) return res.status(410).json({ success: false, error: 'Ese código ya se borró.' });
        res.json({ success: true, ...sent });
        // Una vez por código: el panel lo vuelve a pedir al recargarse.
        pool.query(`INSERT INTO admin_audit (action, detail) SELECT $1::text, $2::jsonb WHERE NOT EXISTS (SELECT 1 FROM admin_audit a JOIN order_messages m ON m.id = $3
                     WHERE a.action = $1::text AND a.detail->>'orderId' = $4 AND a.created_at >= m.created_at)`,
            ['tiktok.code_view', JSON.stringify({ orderId: order.order_id }), sent.id, String(order.order_id)]).catch(() => {});
    } catch (err) {
        console.error('❌ TikTok (código):', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'No se pudo cargar el código. Inténtalo de nuevo.' });
    }
};

/* ── Acceso a la cuenta (botón seguro) ─────────────────────────────────────── */

export const customerAccessController = async (req, res) => {
    try {
        const order = await orderByToken(req.params.token);
        if (!order) return notFound(res);
        if (!ACCESS_STATUSES.includes(order.status)) {
            return res.status(409).json({ success: false, error: 'En este momento no necesitamos el acceso a tu cuenta.' });
        }
        // Los pases se envían como regalo y Marvel Rivals se recarga por UID: nunca pedimos la contraseña.
        const rows = stillOpen(await orderItems(order.id), order.status), products = rows.map((i) => i.id), kind = deliveryKind(products);
        if (!needsAccess(kind)) {
            return res.status(409).json({ success: false, error: kind === 'gift'
                ? 'Tu pedido se entrega como regalo: no necesitamos tu contraseña.'
                : products.some(tiktokCoins) ? 'Tus monedas de TikTok se cargan cuando apruebas en tu app que entremos: no necesitamos tu contraseña.'
                : 'Tu pedido se recarga con tu UID: no necesitamos tu contraseña.' });
        }
        if (!vaultReady()) return res.status(503).json({ success: false, error: 'No disponible. Escríbenos por WhatsApp.' });
        const login = cleanLine(req.body?.login, 201);
        const refs = Array.isArray(req.body?.items) ? req.body.items.slice(0, 20) : [];
        // Con Supercell ID se entra con un código: solo el correo. Aunque el navegador mande una contraseña, no se guarda.
        const accounts = accountsOf(rows), mine = accounts.filter((a) => refersTo(a, refs)), target = mine.length ? mine : accounts;
        const byCode = target.length > 0 && target.every((a) => codeLogin(a.game));
        // Con qué inicia sesión: lo que manda ahora o, si no lo dice (una página abierta desde antes), lo que eligió al comprar.
        const via = target.map((a) => ({ game: a.game, platform: !onlyXbox(a) && signsInWith(a.game, req.body?.platform) ? req.body.platform : a.via }));
        const kinds = new Set(via.map((v) => loginKind(v.game, v.platform)));
        const mail = kinds.size === 1 && kinds.has('email'), phone = !mail && kinds.size > 0 && [...kinds].every((k) => k === 'email' || k === 'phone');
        // Una página de antes no deja elegirlo: con Steam o el celular de Facebook no podría enviar su acceso.
        const old = via.some((v) => !v.platform && SIGN_IN[v.game]) ? ' Si entras con Steam o con tu celular de Facebook, actualiza esta página para elegirlo.' : '';
        const password = !byCode && typeof req.body?.password === 'string' ? req.body.password : '';
        if (byCode && (login.length > 200 || !EMAIL_RE.test(login))) return res.status(400).json({ success: false, error: 'Escribe el correo de tu Supercell ID.' });
        if (!login || login.length > 200) return res.status(400).json({ success: false, error: mail ? 'Escribe el correo de tu cuenta.' : 'Escribe el correo o usuario de tu cuenta.' });
        // Con el nombre de usuario no se puede entrar a Epic Games, Xbox, PlayStation, Google…
        // La página de antes, en inglés, no muestra este aviso (solo «Couldn't send»): ahí se acepta como hasta ahora.
        const strict = typeof req.body?.platform === 'string' || order.lang !== 'EN';
        if (strict && mail && !loginOk('email', login)) return res.status(400).json({ success: false, error: 'Escribe el correo de tu cuenta, no tu usuario: sin el correo no podemos entrar.' + old });
        if (strict && phone && !loginOk('phone', login)) return res.status(400).json({ success: false, error: 'Escribe el correo o el celular de tu cuenta, no tu usuario.' });
        if (!byCode && !password || password.length > 200) return res.status(400).json({ success: false, error: 'Escribe la contraseña de tu cuenta.' });
        if (await isFull(res, order, 'customer')) return;
        // Para qué productos es: el navegador manda sus códigos; el nombre sale siempre de la base.
        const same = new Set(via.map((v) => v.platform)).size === 1 ? PLATFORM_LABELS[via[0].platform] : undefined;
        const access = await addAccess(order.id, sealAccess({ login, password, ...(same ? { platform: same } : {}) }), refs, pool, typeof req.body?.platform === 'string' ? req.body.platform : '');
        await addAutoMessage(order.id, 'access', pool, { access }).catch((e) => console.error('⚠️ Chat: mensaje automático no guardado:', e.message));
        notifyOrder(order.id);
        res.status(201).json({ success: true, id: access.id, items: access.items });
        const note = adminTexts.access({ dbId: order.id, orderId: order.order_id, name: order.name });
        alertAdmins(access.left ? { ...note, body: `${access.items.length ? `Llegó el acceso de ${access.items.join(' y ')}` : 'Llegó un acceso'}. ${access.left > 1 ? `Faltan ${access.left}` : 'Falta 1'} para completar el pedido.` } : note);
    } catch (err) {
        console.error('❌ Chat: acceso no guardado:', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'No se pudo enviar. Inténtalo de nuevo.' });
    }
};

const MOVE_WHY = {
    status: 'El pedido debe estar en «Pagado · por entregar».',
    nothing: 'Este pedido no tiene Robux con solo el usuario por entregar.',
    running: 'La recarga ya se envió a EyadStore y puede llegar: espera a que termine antes de cambiarla.',
    club: 'Este pedido también lleva el Club de Fortnite con código, que no pide ninguna cuenta. Ofrécele devolverle los Robux o que haga otro pedido en Vía Cuenta.',
};
/** Panel: los Robux con solo el usuario pasan a «Vía Cuenta» y al cliente le llega cómo enviar su acceso. */
export const viaAccountController = async (req, res) => {
    try {
        const order = await orderById(req.params.id);
        // Sin chat (pedido sin comprobante) o sin cifrado: no hay dónde recibir el acceso.
        if (!order || !vaultReady()) {
            return res.status(409).json({ success: false, error: 'Este pedido no puede recibir el acceso por el chat: escríbele por WhatsApp.' });
        }
        const { why, id, text } = await moveToAccount(order.id);
        if (why) return res.status(409).json({ success: false, error: MOVE_WHY[why] });
        pool.query('INSERT INTO admin_audit (action, detail) VALUES ($1, $2)', ['order_via_account', JSON.stringify({ orderId: order.order_id })]).catch(() => {});
        res.json({ success: true, id });
        notifyCustomer(order, { id, text, fmt: true, auto: true, image: false }).catch((err) => console.error('❌ Aviso de chat al cliente:', err?.message || err));
    } catch (err) {
        console.error('❌ Pasar a Vía Cuenta:', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'No se pudo cambiar. Inténtalo de nuevo.' });
    }
};

export const adminAccessController = async (req, res) => {
    try {
        const order = await orderById(req.params.id);
        if (!order) return notFound(res);
        const mid = Number(req.params.mid);
        const r = await pool.query(
            `SELECT secret_enc FROM order_messages
              WHERE id = $1 AND order_id = $2 AND kind = 'access'
                AND created_at > NOW() - make_interval(hours => $3)`,
            [Number.isSafeInteger(mid) ? mid : 0, order.id, ACCESS_TTL_HOURS],
        );
        const data = openAccess(r.rows[0]?.secret_enc);
        res.set('Cache-Control', 'no-store');
        if (!data) return res.status(410).json({ success: false, error: 'Este acceso ya se borró.' });
        // Registro de quién/cuándo (sin el contenido).
        pool.query('INSERT INTO admin_audit (action, detail) VALUES ($1, $2)',
            ['chat_access_view', JSON.stringify({ orderId: order.order_id, messageId: mid })]).catch(() => {});
        res.json({ success: true, access: data });
    } catch (err) {
        console.error('❌ Chat: lectura de acceso:', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'Error al leer el acceso.' });
    }
};

/* ── Imágenes del chat ─────────────────────────────────────────────────────── */

async function sendImage(res, order, midParam) {
    const mid = Number(midParam);
    if (!order || !Number.isSafeInteger(mid)) return notFound(res);
    const r = await pool.query(
        'SELECT image_key, image_type FROM order_messages WHERE id = $1 AND order_id = $2 AND image_key IS NOT NULL',
        [mid, order.id],
    );
    const row = r.rows[0];
    if (!row) return notFound(res);
    const file = await getObject(row.image_key);
    if (!file) return res.status(404).json({ success: false, error: 'No se encontró la imagen.' });
    sendImageFile(res, file.body, row.image_type, 'private, max-age=3600');
}

export const customerImageController = async (req, res) => {
    try {
        await sendImage(res, await orderByToken(req.params.token), req.params.mid);
    } catch (err) {
        console.error('❌ Chat: imagen (cliente):', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'Error al cargar la imagen.' });
    }
};

export const adminImageController = async (req, res) => {
    try {
        await sendImage(res, await orderById(req.params.id), req.params.mid);
    } catch (err) {
        console.error('❌ Chat: imagen (panel):', err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'Error al cargar la imagen.' });
    }
};
