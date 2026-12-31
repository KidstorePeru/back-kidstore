// Chat del pedido (dic 2026): mensajes entre el cliente (página /mi-pedido) y el panel.
// Solo existe en pedidos con comprobante. Tipos de mensaje:
//   text   — texto
//   image  — imagen (R2 / disco); el comprobante inicial también se muestra así
//   status — cambio de estado (lo escribe el sistema): body = estado, meta.note = motivo
//   access — acceso a la cuenta cifrado (ver accessVault.js); se borra al terminar el pedido. meta.item = para qué producto es
// Monedas de TikTok: status 'tt_…' = en qué paso va el QR (ver tiktokSteps.js).
// Club de Fortnite Global: status 'club_code' / 'club_access' = lo que eligió el cliente; el código
// va como texto con meta.clubCode (ver club.js).
import crypto from 'node:crypto';
import pool from '../db.js';
import { ACCESS_TTL_HOURS } from './accessVault.js';
import { plainChat } from './chatFormat.js';
import { cleanLine } from './cleanText.js';
import { CLUB_CODE_PRODUCT, deliveryKind, gameOf, needsAccess } from './paymentProof.js';
import { PLATFORM_LABELS, platformId, signsInWith } from './signIn.js';

export const MAX_TEXT = 1000;
// Cada lado tiene su propio tope: un cliente que llena el chat no deja al equipo sin poder responderle.
export const MAX_MESSAGES_PER_ORDER = 400; // del cliente
export const MAX_TEAM_MESSAGES = 1000;     // del equipo (los automáticos no cuentan)
// refunded = le devolvimos el dinero (con la captura del reembolso en el chat).
export const FINAL_STATUSES = ['delivered', 'rejected', 'cancelled', 'refunded'];

// Tras la entrega el chat se cierra solo: cuando el cliente confirma que lo recibió o, si no
// responde, a las 48 h. Si avisa de un problema (o lo reabres desde el panel) sigue abierto
// hasta que lo cierres. Cerrado = se puede leer, pero el cliente ya no escribe.
export const CHAT_GRACE_HOURS = 48;
/** Sin confirmar la recepción se puede avisar de un problema hasta estos días después de la entrega; luego, por WhatsApp. */
export const PROBLEM_DAYS = 7;
const sinceDelivery = (order, now) => now - new Date(order.delivered_at || order.updated_at).getTime();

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

/** ¿Tocó «Sí, ya lo recibí» y aún puede deshacerlo? Durante las 48 h desde la entrega, si el equipo no cerró el chat. */
export const canReopen = (order, now = Date.now()) => order.status === 'delivered' && !!order.received_at
    && order.chat_state !== 'closed' && sinceDelivery(order, now) < CHAT_GRACE_HOURS * 3600_000;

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
export async function withLockedOrder(orderId, db, fn) {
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
 * seguidos no duplican el aviso y, si algo falla, no queda abierto sin aviso. Si ya había dicho que lo recibió, lo puede
 * deshacer mientras `canReopen`.
 * @returns {Promise<'new' | 'already' | 'received' | 'closed' | 'late' | 'not_delivered'>} 'new' = aviso guardado (hay que alertar al equipo)
 */
export const reportProblem = (orderId, db = pool) => withLockedOrder(orderId, db, async (client, order) => {
    if (order?.status !== 'delivered') return 'not_delivered';
    if (order.received_at && !canReopen(order)) return 'received';
    if (chatClosure(order) === 'admin') return 'closed';
    if (order.chat_state === 'open') {
        if (!order.received_at && await hasOpenProblem(orderId, client)) return 'already';
    } else if (sinceDelivery(order, Date.now()) >= PROBLEM_DAYS * 24 * 3600_000) return 'late';
    await client.query(`UPDATE orders SET chat_state = 'open', received_at = NULL WHERE id = $1`, [orderId]);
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

/**
 * Guarda un aviso del cliente en el chat (`body`) si `check(client)` da true. Con el pedido bloqueado: dos toques a la
 * vez no lo guardan dos veces. Devuelve si lo guardó.
 */
export const addStatusOnce = (orderId, body, check, db = pool) => withLockedOrder(orderId, db, async (client) => {
    if (!await check(client)) return false;
    await addMessage(orderId, { sender: 'customer', kind: 'status', body }, client);
    return true;
});

/** Ruta de una imagen del chat en el almacenamiento (R2 / disco). */
export function chatImageKey(ext) {
    const d = new Date();
    return `chat/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${crypto.randomBytes(16).toString('hex')}.${ext}`;
}

/**
 * Guarda un mensaje y devuelve su id; null si `clientId` ya estaba en ese pedido (el navegador lo reintentó).
 * `secretSeconds`: cuánto vale `secret` (sin él, ACCESS_TTL_HOURS). Con clock_timestamp: NOW() se queda en la hora en que
 * empezó la transacción, y pudo esperar un rato a que otra soltara el pedido.
 * @param {import('pg').Pool | import('pg').PoolClient} [db]
 */
export async function addMessage(orderId, { sender, kind = 'text', body = null, meta = null, imageKey = null, imageType = null, secret = null, secretSeconds = null, clientId = null, imageHash = null }, db = pool) {
    // fmt: lleva *negrita* y _cursiva_ (chatFormat.js). Los automáticos, siempre; los que escribe el equipo, si el panel lo
    // dice. Los de antes no lo tienen y se muestran tal cual.
    if (meta?.auto && body) meta = { ...meta, fmt: true };
    const r = await db.query(
        `INSERT INTO order_messages (order_id, sender, kind, body, meta, image_key, image_type, secret_enc, client_id, image_hash, secret_until)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, clock_timestamp() + make_interval(secs => $11))
         ON CONFLICT (order_id, client_id) WHERE client_id IS NOT NULL DO NOTHING
         RETURNING id`,
        [orderId, sender, kind, body, meta ? JSON.stringify(meta) : null, imageKey, imageType, secret, clientId, imageHash, secretSeconds],
    );
    return r.rows[0] ? Number(r.rows[0].id) : null;
}

/** Código que pone el navegador a cada mensaje (8 a 64 letras, números, «_» o «-»); cualquier otra cosa se ignora. */
export const cleanClientId = (raw) => (typeof raw === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(raw) ? raw : null);

/** Id del mensaje ya guardado con ese código, o null. */
export async function messageByClientId(orderId, clientId) {
    if (!clientId) return null;
    const r = await pool.query('SELECT id FROM order_messages WHERE order_id = $1 AND client_id = $2', [orderId, clientId]);
    return r.rows[0] ? Number(r.rows[0].id) : null;
}

/** Productos del pedido, con su nombre, el servidor que eligió y con qué inicia sesión (si lo piden). `done`: el equipo ya lo entregó a mano. */
export async function orderItems(orderId, db = pool) {
    const r = await db.query("SELECT product_id AS id, name, details->>'server' AS server, details->>'platform' AS platform, details->>'gameName' AS player, order_items.id AS item, done_at IS NOT NULL AS done FROM order_items WHERE order_id = $1 ORDER BY order_items.id", [orderId]);
    return r.rows;
}
/** Solo sus códigos (para saber cómo se entrega: ver paymentProof.js → deliveryKind). */
export const orderProductIds = async (orderId) => (await orderItems(orderId)).map((i) => i.id);
/** Con el pedido en curso, lo que falta: lo que el equipo ya entregó a mano no le pide nada más al cliente (ni su cuenta). En
 *  otro estado, o si ya está todo, el pedido entero. Igual en el front: components/orders/access.ts. */
export const stillOpen = (items, status = 'processing') => {
    const left = status === 'processing' ? items.filter((i) => !i.done) : items;
    return left.length ? left : items;
};

/* ── Acceso a las cuentas: cuántas hacen falta y cuáles llegaron ───────────── */

// Una cuenta de League of Legends es de LAN o de LAS: con las dos en el pedido, son dos cuentas.
const accountServer = ({ id, server }) => (gameOf(id) === 'lol' && (server === 'LAN' || server === 'LAS') ? server : '');
const accountKey = (item) => `${gameOf(item.id) || 'fortnite'}${accountServer(item)}`;
/** Nombre con el que se anota de qué producto es un acceso: «1.380 RP», y en League of Legends «1.380 RP · LAN». */
const accountLabel = (item) => { const name = cleanLine(item.name, 80), server = accountServer(item); return name && server ? `${name} · ${server}` : name; };

/** El Club vía Xbox se activa entrando con la cuenta de Xbox: no vale otra. */
export const onlyXbox = (a) => a.ids.includes('club-xbox');

/** ¿Lo que mandó el navegador es de esta cuenta? («lol-1380-rp@LAN» si es de un servidor) */
export const refersTo = (a, refs) => a.ids.some((id) => refs.includes(a.server ? `${id}@${a.server}` : id));

/**
 * Cuentas que pide el pedido: una por juego (en League of Legends, una por servidor), no por producto ni por unidad. Los
 * regalos de Fortnite y lo que se entrega sin acceso no piden ninguna. Igual en el front: components/orders/access.ts.
 * `via`: con qué inicia sesión, si ya lo dijo («google») y no dijo cosas distintas en dos productos. Con el Club vía Xbox
 * siempre es la de Xbox, aunque lleve también pavos.
 * @param {{ id: string, name: string, server?: string | null, platform?: string | null }[]} items
 * @returns {{ game: string, server?: string, ids: string[], names: string[], via?: string }[]}
 */
export function accountsOf(items) {
    const out = new Map(), said = new Map();
    for (const item of items) {
        const { id } = item;
        if (!needsAccess(deliveryKind([id]))) continue;
        const key = accountKey(item), server = accountServer(item);
        if (!out.has(key)) out.set(key, { game: gameOf(id) || 'fortnite', ...(server ? { server } : {}), ids: [], names: [] });
        const a = out.get(key), label = accountLabel(item);
        if (!a.ids.includes(id)) a.ids.push(id);
        if (label && !a.names.includes(label)) a.names.push(label);
        const via = platformId(item.platform);
        if (signsInWith(a.game, via)) said.set(key, (said.get(key) ?? new Set()).add(via));
    }
    for (const [key, a] of out) {
        const ways = said.get(key);
        if (onlyXbox(a)) a.via = 'xbox';
        else if (ways?.size === 1) [a.via] = ways;
    }
    return [...out.values()];
}

/**
 * Cuentas que faltan. Un acceso que no dice de qué producto es (mensajes de antes) vale por una cualquiera: se sabe
 * cuántas faltan (`left`) pero no cuáles (`open` son las posibles). Igual en el front: components/orders/access.ts.
 * @param {{ id: number, item?: string }[]} sent accesos que siguen guardados
 * @param {{ moved?: number, clubCode?: boolean }} [o] moved: mensaje que pidió la cuenta de Roblox (lo que llegó antes sin
 *   decir de qué era es de otra); clubCode: el Club ya fue con un código, sin su cuenta; all: las del pedido entero, si `accounts`
 *   son solo las de lo que falta (un acceso pudo quedar a nombre de algo ya entregado, y el de otra cuenta no vale por esta)
 */
export function accountsLeft(accounts, sent, { moved = 0, clubCode = false, all = accounts } = {}) {
    const is = (a, s) => !!s.item && all.some((b) => b.game === a.game && b.server === a.server && b.names.includes(s.item));
    let open = accounts.filter((a) => !sent.some((s) => is(a, s)));
    if (clubCode && accounts.length > 1) open = open.filter((a) => a.ids.some((id) => id !== CLUB_CODE_PRODUCT));
    const loose = sent.filter((s) => !all.some((a) => is(a, s)));
    if (loose.some((s) => s.id < moved)) open = open.filter((a) => a.game === 'roblox');
    const left = Math.max(0, open.length - loose.filter((s) => s.id > moved).length);
    return { open: left ? open : [], left };
}

/**
 * Guarda el acceso, una vez por cada cuenta para la que vale, y dice qué falta. `productIds`: para qué productos es, como lo
 * manda el navegador («lol-1380-rp@LAN» si la cuenta es de un servidor; solo cuentan los de este pedido; si no hay ninguno, se guarda sin producto). Con el pedido bloqueado: dos envíos a la vez se cuentan uno tras otro.
 * @returns {Promise<{ id: number, items: string[], got: string[][], first: boolean, news: boolean, left: number, open: string[][] }>}
 *   items: lo que quedó anotado en cada mensaje; got y open: productos de cada cuenta que llegó y que falta (open vacío
 *   si no se sabe cuál); first: no había ninguno; news: es de una cuenta que faltaba
 * `platform`: con qué inicia sesión («google»): queda en sus productos, para que se lea en el pedido.
 */
export const addAccess = (orderId, secret, productIds = [], db = pool, platform = '') => withLockedOrder(orderId, db, async (client, order) => {
    const every = await orderItems(orderId, client), products = stillOpen(every, order?.status), accounts = accountsOf(products);
    const ref = (p) => (accountServer(p) ? `${p.id}@${accountServer(p)}` : p.id), sentFor = products.filter((p) => productIds.includes(ref(p)));
    const forAccounts = accounts.filter((a) => sentFor.some((p) => a.ids.includes(p.id) && accountServer(p) === (a.server ?? '')));
    const r = await client.query(
        `SELECT id, kind, meta->>'item' AS item, meta->>'auto' AS auto
           FROM order_messages
          WHERE order_id = $1 AND ((kind = 'access' AND secret_enc IS NOT NULL AND created_at > NOW() - make_interval(hours => $2))
                                   OR meta->>'auto' = 'via_account' OR meta->>'clubCode' IS NOT NULL)
          ORDER BY id`, [orderId, ACCESS_TTL_HOURS]);
    const rows = r.rows.map((m) => ({ ...m, id: Number(m.id) }));
    const sent = rows.filter((m) => m.kind === 'access');
    const o = { moved: rows.findLast((m) => m.auto === 'via_account')?.id ?? 0, clubCode: rows.some((m) => m.kind !== 'access' && !m.auto), all: accountsOf(every) };
    const before = accountsLeft(accounts, sent, o);
    const added = [], items = forAccounts.map((a) => accountLabel(sentFor.find((p) => a.ids.includes(p.id) && accountServer(p) === (a.server ?? '')))).filter(Boolean);
    for (const item of items.length ? items : [null]) {
        const id = await addMessage(orderId, { sender: 'customer', kind: 'access', secret, meta: item ? { item } : null }, client);
        added.push({ id, item });
    }
    if (platform) await saveSignIn(client, orderId, products, forAccounts.length ? forAccounts : accounts, platform);
    const now = accountsLeft(accounts, [...sent, ...added], o);
    return { id: added.at(-1).id, items, got: forAccounts.map((a) => a.names), first: !sent.length, news: now.left < before.left,
        left: now.left, open: now.left === now.open.length ? now.open.map((a) => a.names) : [] };
});

/** Anota con qué inicia sesión en los productos de esas cuentas y en los datos generales del pedido (el primero que lo dice,
 *  como al comprar; los regalos de la tienda no cuentan: ahí es de dónde es su usuario). */
async function saveSignIn(client, orderId, products, accounts, platform) {
    const mine = products.filter((p) => accounts.some((a) => a.ids.includes(p.id) && accountServer(p) === (a.server ?? '') && signsInWith(a.game, platform) && (platform === 'xbox' || !onlyXbox(a))));
    // Dos usuarios del MISMO juego (dos hermanos en Roblox): no se sabe de cuál es este acceso, así que si no dice lo mismo que
    // lo que ya dijeron, solo se completa el que no lo dijo. Entre juegos el nombre sí cambia y la persona es la misma.
    const change = mine.filter((p) => {
        const same = mine.filter((q) => gameOf(q.id) === gameOf(p.id));
        const users = new Set(same.map((q) => String(q.player ?? '').trim().toLowerCase()).filter(Boolean));
        return !p.platform || users.size < 2 || same.every((q) => !q.platform || q.platform === PLATFORM_LABELS[platform]);
    });
    if (!change.length) return;
    await client.query(
        `UPDATE order_items SET details = (CASE WHEN jsonb_typeof(details) = 'object' THEN details ELSE '{}'::jsonb END) || jsonb_build_object('platform', $2::text)
          WHERE id = ANY($1)`, [change.map((p) => p.item), PLATFORM_LABELS[platform]]);
    await client.query(
        `UPDATE orders SET form_data = COALESCE(form_data, '{}'::jsonb) || jsonb_build_object('platform', f.platform)
           FROM (SELECT details->>'platform' AS platform FROM order_items
                  WHERE order_id = $1 AND product_id NOT LIKE 'v2:/%' AND details->>'platform' <> '' ORDER BY id LIMIT 1) f
          WHERE orders.id = $1`, [orderId]);
}

/** ¿Ese lado llegó a su tope de mensajes en el pedido? */
export async function chatFull(orderId, sender) {
    const r = await pool.query(
        `SELECT COUNT(*)::int AS n FROM order_messages WHERE order_id = $1 AND sender = $2 AND meta->>'auto' IS NULL`, [orderId, sender]);
    return r.rows[0].n >= (sender === 'customer' ? MAX_MESSAGES_PER_ORDER : MAX_TEAM_MESSAGES);
}

/** Mensajes con id > after (en orden). El contenido del acceso nunca sale de aquí. */
export async function listMessages(orderId, after = 0, fmt = false) {
    const r = await pool.query(
        `SELECT id, sender, kind, body, meta, client_id, (image_key IS NOT NULL) AS has_image, created_at,
                (secret_enc IS NOT NULL AND created_at > NOW() - make_interval(hours => $3)) AS access_available
           FROM order_messages
          WHERE order_id = $1 AND id > $2
          ORDER BY id
          LIMIT 2000`,
        [orderId, after, ACCESS_TTL_HOURS],
    );
    return r.rows.map((m) => ({
        id: Number(m.id),
        from: m.sender,
        kind: m.kind,
        text: m.kind !== 'text' ? undefined : m.meta?.fmt && !fmt ? plainChat(m.body, !!m.meta.auto) : m.body,
        fmt: (fmt && m.meta?.fmt) || undefined,
        status: m.kind === 'status' ? m.body : undefined,
        note: m.meta?.note || undefined,
        proof: m.meta?.proof === true || undefined,
        newProof: m.meta?.newProof === true || undefined, // otra captura del pago, enviada tras un rechazo
        clientId: m.client_id || undefined,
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
        item: (m.kind === 'access' && m.meta?.item) || undefined, // para qué producto es ese acceso
        at: m.created_at,
    }));
}

/** Borra lo cifrado de un pedido (al terminarlo): los accesos a su cuenta o el QR de TikTok. Devuelve cuántos se borraron. */
export async function purgeAccess(orderId, db = pool) {
    const r = await db.query('UPDATE order_messages SET secret_enc = NULL WHERE order_id = $1 AND secret_enc IS NOT NULL', [orderId]);
    return r.rowCount;
}

/** Borra lo cifrado que ya venció: a su hora (`secret_until`) o a las 24 h. Se llama cada minuto desde app.js. */
export async function sweepExpiredAccess() {
    const r = await pool.query(
        `UPDATE order_messages SET secret_enc = NULL
          WHERE secret_enc IS NOT NULL AND (secret_until <= NOW() OR created_at < NOW() - make_interval(hours => $1))`,
        [ACCESS_TTL_HOURS],
    );
    return r.rowCount;
}
