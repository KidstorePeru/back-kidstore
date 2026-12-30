// Pasos del QR de TikTok (dic 2026): cada uno es un aviso del chat, status 'tt_…' (qué significa cada uno, en tiktok.js).
// El enlace del QR abre la cuenta del cliente mientras vale: va cifrado en secret_enc, con su hora de vencimiento, y solo lo
// entrega `liveQr` (al cliente). El código que TikTok le manda, igual, y solo lo entrega `liveOtp` (al panel). Se borran al
// usarlos, al reemplazarlos, al vencer y al terminar el pedido.
// Todo cambio va con el pedido bloqueado: dos toques, dos administradores o un QR pegado justo al marcar Entregado se
// resuelven uno tras otro. Las horas, con clock_timestamp(): NOW() se queda en la de antes de esperar ese turno.
import pool from '../db.js';
import { sealAccess, openSealed } from './accessVault.js';
import { addMessage, purgeAccess, withLockedOrder } from './chat.js';
import { TIKTOK_CODE_KEEP_SECONDS, TIKTOK_CODE_SECONDS, TIKTOK_QR_SECONDS, TIKTOK_READY_SECONDS, tiktokVia } from './tiktok.js';

/** Con la cuenta del cliente abierta en nuestra computadora: antes de soltar el pedido hay que salir de ella. */
export const TIKTOK_CLOSE = 'Antes de seguir, quita tu tarjeta de esa cuenta y cierra la sesión de TikTok.';

const IS_COINS = `product_id ~ '^tiktok-[0-9]+-monedas$'`;
const LEFT = `EXTRACT(EPOCH FROM (CASE WHEN m.body = 'tt_ready' THEN m.created_at + make_interval(secs => ${TIKTOK_READY_SECONDS})
                   WHEN m.body = 'tt_code' OR (m.body IN ('tt_qr', 'tt_code_sent') AND m.secret_enc IS NOT NULL) THEN m.secret_until END - clock_timestamp()))`;
const PAID = `COALESCE((SELECT MAX(p.id) FROM order_messages p WHERE p.order_id = o.id AND p.kind = 'status' AND p.body = 'processing'), 0)`;
/** ¿Seguimos dentro de su cuenta? Entramos y nadie ha dicho que cerró la sesión. Es lo que miran los candados: TikTok puede pedir un
 *  código también al comprar, y entonces el paso ya no es «open». */
const INSIDE = `COALESCE((SELECT e.body = 'tt_open' FROM order_messages e WHERE e.order_id = o.id AND e.kind = 'status' AND e.body IN ('tt_open', 'tt_again', 'tt_other')
                           AND e.id > ${PAID} ORDER BY e.id DESC LIMIT 1), FALSE)`;
// Si no escribe el código a tiempo: con la cuenta abierta nos toca a nosotros («open»); si no, empieza de nuevo («again»). El que ya
// escribió se queda en «code_sent» aunque se haya borrado: el equipo dice si sirvió.
const STEP = `CASE m.body WHEN 'tt_again' THEN 'again' WHEN 'tt_other' THEN 'again' WHEN 'tt_ok' THEN 'approved' WHEN 'tt_open' THEN 'open'
                   WHEN 'tt_ready' THEN CASE WHEN ${LEFT} > 0 THEN 'waiting' ELSE 'start' END
                   WHEN 'tt_code' THEN CASE WHEN ${LEFT} > 0 THEN 'code' WHEN ${INSIDE} THEN 'open' ELSE 'again' END WHEN 'tt_code_sent' THEN 'code_sent'
                   ELSE CASE WHEN ${LEFT} > 0 THEN 'qr' ELSE 'expired' END END`;
/** Su último aviso desde que se confirmó el pago (si el pedido volvió a empezar, los de antes no cuentan). */
const LAST = `FROM order_messages m WHERE m.order_id = o.id AND m.kind = 'status' AND m.body IN ('tt_ready', 'tt_qr', 'tt_ok', 'tt_open', 'tt_again', 'tt_other', 'tt_code', 'tt_code_sent')
               AND m.id > ${PAID}
             ORDER BY m.id DESC LIMIT 1`;

/** ¿Le faltan sus monedas a ese pedido (`o`)? Las que el equipo ya marcó como entregadas (lib/handDelivery.js) no cuentan. */
const TO_DELIVER = `EXISTS (SELECT 1 FROM order_items t WHERE t.order_id = o.id AND t.done_at IS NULL AND t.${IS_COINS})`;

/** Para la lista del panel: en qué paso va cada pedido (`o`), o NULL si no lleva monedas de TikTok por entregar. 'late' = su «Estoy
 *  listo» se venció sin un QR y nadie del equipo le ha escrito desde que venció (un «dame 5 minutos» de antes no cuenta). */
export const TIKTOK_STEP_SQL = `CASE WHEN o.status = 'processing' AND ${TO_DELIVER}
                                     THEN COALESCE((SELECT CASE WHEN m.body = 'tt_ready' AND ${LEFT} <= 0 AND NOT EXISTS (SELECT 1 FROM order_messages a
                                             WHERE a.order_id = o.id AND a.created_at > m.created_at + make_interval(secs => ${TIKTOK_READY_SECONDS}) AND a.sender = 'admin' AND a.meta->>'auto' IS NULL AND a.kind IN ('text', 'image')) THEN 'late' ELSE ${STEP} END ${LAST}), 'start') END`;
/** Y si seguimos dentro de su cuenta (`o`). */
export const TIKTOK_INSIDE_SQL = `(o.status = 'processing' AND ${INSIDE} AND ${TO_DELIVER})`;

/**
 * En qué va el QR; null si el pedido no lleva monedas de TikTok o no está en «processing». Nunca incluye el enlace ni el código.
 * @returns {Promise<null | { step: 'start' | 'again' | 'waiting' | 'qr' | 'expired' | 'approved' | 'code' | 'code_sent' | 'open', id: number, left?: number, why?: 'account' | 'code',
 *   via?: 'phone' | 'email', bad?: true, inside?: true, user: string | null }>}
 *   why: se abrió otra cuenta o no llegó a escribir el código · via y bad: a dónde le mandó TikTok el código y si el anterior no
 *   sirvió · left: 0 en «code_sent» si ya se borró · inside: entramos y nadie ha dicho que cerró la sesión
 */
export async function tiktokState(orderId, db = pool) {
    const r = await db.query(
        `SELECT t.username, s.id, s.body, s.meta, s.step, s.left_s, ${INSIDE} AS inside
           FROM orders o
           JOIN LATERAL (SELECT details->>'gameName' AS username FROM order_items WHERE order_id = o.id AND ${IS_COINS} AND done_at IS NULL ORDER BY id LIMIT 1) t ON TRUE
           LEFT JOIN LATERAL (SELECT m.id, m.body, m.meta, ${STEP} AS step, CEIL(${LEFT})::int AS left_s ${LAST}) s ON TRUE
          WHERE o.id = $1 AND o.status = 'processing'`, [orderId]);
    const row = r.rows[0];
    if (!row) return null;
    const step = row.step || 'start', code = step === 'code' || step === 'code_sent'; // sin paso: aún no toca nada
    return {
        step, id: Number(row.id || 0), ...(['qr', 'waiting', 'code', 'code_sent'].includes(step) ? { left: Math.max(0, row.left_s ?? 0) } : {}),
        ...(row.body === 'tt_other' ? { why: 'account' } : !code && row.body === 'tt_code' ? { why: 'code' } : {}),
        ...(code ? { via: tiktokVia(row.meta?.via) ?? 'phone', ...(row.meta?.bad ? { bad: true } : {}) } : {}),
        ...(row.inside ? { inside: true } : {}), user: row.username || null,
    };
}

/** El QR vigente de ese pedido: lo único que devuelve el enlace. null si no hay, venció o el pedido ya no está en curso. */
export async function liveQr(orderId) {
    const r = await pool.query(
        `SELECT s.* FROM orders o JOIN LATERAL (SELECT m.id, m.secret_enc, ${STEP} AS step, CEIL(${LEFT})::int AS left_s ${LAST}) s ON TRUE
          WHERE o.id = $1 AND o.status = 'processing'`, [orderId]);
    const row = r.rows[0], qr = row?.step === 'qr' ? openSealed(row.secret_enc) : null;
    return qr?.url ? { id: Number(row.id), url: qr.url, ...(qr.look ? { look: qr.look } : {}), left: row.left_s } : null;
}

/** El código que escribió, para ponerlo en TikTok: lo único que lo devuelve. null si no hay, ya se borró o el paso es otro. */
export async function liveOtp(orderId) {
    const r = await pool.query(
        `SELECT s.* FROM orders o JOIN LATERAL (SELECT m.id, m.secret_enc, ${STEP} AS step, CEIL(${LEFT})::int AS left_s ${LAST}) s ON TRUE
          WHERE o.id = $1 AND o.status = 'processing'`, [orderId]);
    const row = r.rows[0], sent = row?.step === 'code_sent' && row.left_s > 0 ? openSealed(row.secret_enc) : null;
    return sent?.otp ? { id: Number(row.id), otp: sent.otp, left: row.left_s } : null;
}

/** Los códigos vigentes de todos los pedidos: solo para no dejar que se peguen en un chat. */
export async function anyLiveOtp() {
    const r = await pool.query(
        `SELECT order_id, secret_enc FROM order_messages WHERE kind = 'status' AND body = 'tt_code_sent' AND secret_enc IS NOT NULL AND secret_until > clock_timestamp()`);
    return r.rows.map((x) => ({ orderId: x.order_id, otp: openSealed(x.secret_enc)?.otp })).filter((x) => x.otp);
}

/** ¿Llegó a mandársele un QR? Entonces pudo quedar una sesión nuestra en su cuenta. */
export async function qrWasSent(orderId, db = pool) {
    return (await db.query("SELECT 1 FROM order_messages WHERE order_id = $1 AND kind = 'status' AND body = 'tt_qr' LIMIT 1", [orderId])).rowCount > 0;
}

/** Guarda el paso siguiente y borra el QR anterior. */
async function advance(orderId, client, body, more = {}) {
    await purgeAccess(orderId, client);
    await addMessage(orderId, { sender: ['tt_ready', 'tt_ok', 'tt_code_sent'].includes(body) ? 'customer' : 'system', kind: 'status', body, ...more }, client);
    return { saved: true, state: await tiktokState(orderId, client) };
}

/**
 * Lo que toca el cliente: 'ready' (estoy listo) u 'ok' (ya lo aprobé). Si el paso que tenía en pantalla ya cambió, no se
 * guarda nada y recibe el actual.
 * @param {number} id paso que tenía en pantalla
 * @returns {Promise<{ saved?: boolean, code?: 'CLOSED' | 'OPEN', state: Awaited<ReturnType<typeof tiktokState>> }>}
 */
export const customerStep = (orderId, action, id) => withLockedOrder(orderId, pool, async (client) => {
    const state = await tiktokState(orderId, client);
    if (!state) return { code: 'CLOSED', state };
    const { step } = state, current = id === state.id;
    if (action === 'ok') return (step === 'qr' || step === 'expired') && current ? await advance(orderId, client, 'tt_ok') : { state };
    if (step === 'open' || state.inside) return { code: 'OPEN', state };
    // Con un QR en pantalla, solo si es ese: un toque atrasado no borra el que le acaban de mandar. Con la casilla del código, no toca.
    if (step === 'waiting' || step === 'code' || step === 'code_sent' || ((step === 'qr' || step === 'approved') && !current)) return { state };
    return advance(orderId, client, 'tt_ready');
});

/** Cuántas veces se guardó ese aviso en los últimos minutos. */
const lately = async (orderId, client, body, minutes) => (await client.query(
    `SELECT COUNT(*)::int AS n FROM order_messages WHERE order_id = $1 AND kind = 'status' AND body = $2 AND created_at > clock_timestamp() - make_interval(mins => $3)`, [orderId, body, minutes])).rows[0].n;

/**
 * El código que le mandó TikTok (`otp`, ya revisado con tiktokOtp). Mientras no se use puede corregirlo: vale el último. Solo si la
 * casilla que tenía en pantalla es la de ahora: uno viejo no tapa al que se le acaba de pedir. Si no se guarda, se le dice.
 * @returns {Promise<{ saved?: boolean, code?: 'CLOSED' | 'CODE_LATE' | 'TOO_MANY', state: Awaited<ReturnType<typeof tiktokState>> }>}
 */
export const customerOtp = (orderId, otp, id) => withLockedOrder(orderId, pool, async (client) => {
    const state = await tiktokState(orderId, client);
    if (!state) return { code: 'CLOSED', state };
    const { step } = state;
    if ((step !== 'code' && step !== 'code_sent') || id !== state.id) {
        // Se cortó la respuesta y lo mandó otra vez: es el que ya tenemos.
        if (step === 'code_sent' && openSealed((await client.query('SELECT secret_enc FROM order_messages WHERE id = $1', [state.id])).rows[0]?.secret_enc)?.otp === otp) return { state };
        return { code: 'CODE_LATE', state };
    }
    if (await lately(orderId, client, 'tt_code_sent', 10) >= 6) return { code: 'TOO_MANY', state };
    return advance(orderId, client, 'tt_code_sent', { meta: { via: state.via }, secret: sealAccess({ otp }), secretSeconds: TIKTOK_CODE_KEEP_SECONDS });
});

/**
 * Lo que hace el equipo: 'qr' (con `url`, ya revisada con tiktokQrUrl), 'code' (TikTok pide un código; `via`: a dónde se lo mandó),
 * 'open' (ya entró a la cuenta) o 'again' (hace falta otro QR).
 * @param {{ url?: string | null, look?: string, via?: 'phone' | 'email', other?: boolean, closed?: boolean }} [o] look: cómo está dibujado el QR, para repetirlo igual; other: con 'again', porque se abrió otra cuenta; closed: ya quitó
 *   su tarjeta y cerró la sesión (hace falta para pedir otro QR si ya había entrado)
 * @returns {Promise<{ saved?: boolean, code?: 'CLOSED' | 'STEP_CHANGED' | 'NOT_READY' | 'NO_QR_YET' | 'CODE_LIMIT' | 'QR_BUSY' | 'TIKTOK_CLOSE', other?: number, typing?: boolean, state: Awaited<ReturnType<typeof tiktokState>> }>}
 *   other: número del pedido que tiene el QR vigente (typing: o que está con su código)
 */
export const teamStep = (orderId, action, id, { url, look, via, other = false, closed = false } = {}) => withLockedOrder(orderId, pool, async (client) => {
    const state = await tiktokState(orderId, client);
    if (!state) return { code: 'CLOSED', state };
    // Que ya se entró es un hecho: se anota aunque él acabe de corregir el código.
    const typing = state.step === 'code' || state.step === 'code_sent';
    if (id !== state.id && !(action === 'open' && typing)) return { code: 'STEP_CHANGED', state };
    if (action === 'code') {
        if (state.step === 'code' && state.via === via) return { state };
        // TikTok lo pide al entrar (con el QR ya aprobado) o al comprar (ya dentro): sin un QR en este intento, no hay para qué.
        const sent = await client.query(
            `SELECT 1 FROM order_messages q WHERE q.order_id = $1 AND q.kind = 'status' AND q.body = 'tt_qr' AND q.id > (SELECT COALESCE(MAX(p.id), 0) FROM order_messages p
              WHERE p.order_id = $1 AND p.kind = 'status' AND p.body IN ('processing', 'tt_again', 'tt_other')) LIMIT 1`, [orderId]);
        if (!state.inside && !sent.rowCount) return { code: 'NO_QR_YET', state };
        if (await lately(orderId, client, 'tt_code', 30) >= 5) return { code: 'CODE_LIMIT', state };
        // Si ya había uno escrito y seguía aquí, es que no sirvió.
        return advance(orderId, client, 'tt_code', { meta: { via, ...(state.step === 'code_sent' && state.left ? { bad: true } : {}) }, secretSeconds: TIKTOK_CODE_SECONDS });
    }
    if (action !== 'qr') {
        // Venció la casilla mientras decidía: el paso ya es «again», pero al cliente aún no se le ha dicho lo que se acaba de pulsar.
        if (state.step === action && !(action === 'again' && (state.why === 'code' || (other && state.why !== 'account')))) return { state };
        if (action === 'again' && state.inside && !closed) return { code: 'TIKTOK_CLOSE', state };
        // En cualquier paso: pudo aprobar el QR y tocar «Estoy listo» otra vez sin querer. Solo hace falta que haya empezado.
        return state.id ? advance(orderId, client, action === 'again' && other ? 'tt_other' : `tt_${action}`) : { code: 'NOT_READY', state };
    }
    if (!await readyNow(orderId, client)) return { code: 'NOT_READY', state };
    // Un solo QR en toda la tienda: con dos a la vez, el equipo no sabría de quién es la cuenta que se abrió. El candado va
    // después de bloquear el pedido, igual en todas partes: así no se esperan en círculo.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('kidstore-tiktok-qr'))`);
    // Otro cliente buscando su código también cuenta: las ventanas de incógnito comparten la sesión y se mezclarían las cuentas.
    const busy = await client.query(
        `SELECT o.order_id, m.body FROM order_messages m JOIN orders o ON o.id = m.order_id AND o.status = 'processing' AND ${TO_DELIVER}
          WHERE m.kind = 'status' AND m.secret_until > clock_timestamp() AND m.order_id <> $1
            AND (m.body = 'tt_qr' AND m.secret_enc IS NOT NULL OR m.body IN ('tt_code', 'tt_code_sent')
                 AND NOT EXISTS (SELECT 1 FROM order_messages n WHERE n.order_id = m.order_id AND n.id > m.id AND n.kind = 'status' AND (n.body = 'processing' OR n.body LIKE 'tt!_%' ESCAPE '!' AND n.body <> 'tt_user'))) LIMIT 1`, [orderId]);
    if (busy.rowCount) return { code: 'QR_BUSY', other: busy.rows[0].order_id, typing: busy.rows[0].body !== 'tt_qr', state };
    return advance(orderId, client, 'tt_qr', { secret: sealAccess({ url, look }), secretSeconds: TIKTOK_QR_SECONDS });
});

/** Corrige el usuario al que van las monedas (lo escribió mal). Queda anotado en el chat, a la vista de los dos.
 * @returns {Promise<{ saved?: boolean, code?: 'CLOSED', state: Awaited<ReturnType<typeof tiktokState>> }>} */
export const fixUser = (orderId, user) => withLockedOrder(orderId, pool, async (client) => {
    const state = await tiktokState(orderId, client);
    if (!state) return { code: 'CLOSED', state };
    if (state.user === user) return { state };
    await client.query(`UPDATE order_items SET details = jsonb_set(COALESCE(details, '{}'), '{gameName}', to_jsonb($2::text)) WHERE order_id = $1 AND ${IS_COINS}`, [orderId, user]);
    await client.query(`UPDATE orders SET form_data = jsonb_set(COALESCE(form_data, '{}'), '{gameName}', to_jsonb($2::text)), updated_at = NOW() WHERE id = $1`, [orderId, user]);
    await addMessage(orderId, { sender: 'system', kind: 'status', body: 'tt_user', meta: { note: `@${user}` } }, client);
    return { saved: true, state: await tiktokState(orderId, client) };
});

/** ¿Sigue en pie su último «Estoy listo»? Vale para varios QR seguidos; deja de valer si aprobó, si ya entramos o si se le pidió repetirlo. */
async function readyNow(orderId, client) {
    const r = await client.query(
        `SELECT 1 FROM order_messages m WHERE m.order_id = $1 AND m.kind = 'status' AND m.body = 'tt_ready'
            AND m.created_at > clock_timestamp() - make_interval(secs => $2)
            AND m.id > (SELECT COALESCE(MAX(p.id), 0) FROM order_messages p WHERE p.order_id = $1 AND p.kind = 'status' AND p.body IN ('processing', 'tt_ok', 'tt_open', 'tt_again', 'tt_other', 'tt_code', 'tt_code_sent'))
          LIMIT 1`, [orderId, TIKTOK_READY_SECONDS]);
    return r.rowCount > 0;
}
