// Club de Fortnite Global (dic 2026). Al comprarlo el cliente ya no da sus datos. Cuando verificamos
// el pago, elige en el chat de su pedido cómo activarlo:
//   - 'code'   se lo activa él mismo: le enviamos un código (KS-XXXX-XXXX-XXXX) que canjea en
//              kidstoreperu.net/club, nuestra otra web. No nos da su cuenta.
//   - 'access' lo activamos nosotros: nos envía el acceso a su cuenta con el botón seguro.
// La elección se guarda como aviso en el chat (status 'club_code' / 'club_access'); el código, como
// mensaje con meta.clubCode. Mismo formato en el front: src/lib/club.ts.
import pool from '../db.js';
import { CLUB_CODE_PRODUCT, clubCodeOption } from './paymentProof.js';

export const CLUB_REDEEM_URL = 'https://www.kidstoreperu.net/club';
export const CLUB_CHOICES = { code: 'club_code', access: 'club_access' };

// KS- y de 2 a 6 grupos de letras y números (hoy: KS-5P7P-KTCB-V0PQ).
const CODE_RE = /\bKS(?:-[A-Z0-9]{2,12}){2,6}\b/;

/** Código del Club dentro de un texto (el código solo, el enlace o el mensaje completo), o null. */
export function parseClubCode(text) {
    const m = String(text || '').toUpperCase().match(CODE_RE);
    return m && m[0].length <= 40 ? m[0] : null;
}

export const clubRedeemUrl = (code) => `${CLUB_REDEEM_URL}#codigo=${encodeURIComponent(code)}`;

/**
 * Cuántos códigos faltan para que el pedido quede entregado (uno por cada Club que lleva), o null si lleva algo más: eso
 * se entrega aparte. Lo que el equipo ya entregó a mano no cuenta.
 */
export async function clubCodesLeft(orderId, db = pool) {
    const r = await db.query(
        `SELECT BOOL_AND(product_id = $2) AS only, SUM(quantity)::int AS units,
                (SELECT COUNT(DISTINCT meta->>'clubCode')::int FROM order_messages WHERE order_id = $1 AND meta->>'clubCode' IS NOT NULL) AS sent
           FROM order_items WHERE order_id = $1 AND done_at IS NULL`, [orderId, CLUB_CODE_PRODUCT]);
    const o = r.rows[0];
    return o?.only ? Math.max(0, o.units - o.sent) : null;
}

/** Los últimos códigos que se le enviaron, uno por cada Club del pedido (si alguno se cambió por otro, solo el nuevo). */
export async function lastClubCodes(orderId, db = pool) {
    const r = await db.query(
        `SELECT meta->>'clubCode' AS code FROM order_messages WHERE order_id = $1 AND meta->>'clubCode' IS NOT NULL
          GROUP BY 1 ORDER BY MAX(id) DESC
          LIMIT (SELECT COALESCE(SUM(quantity), 1) FROM order_items WHERE order_id = $1 AND product_id = $2)`, [orderId, CLUB_CODE_PRODUCT]);
    return r.rows.map((x) => x.code).reverse();
}

/** Número del último pedido al que se le envió ese código (y si es este mismo), o null. */
export async function clubCodeUsed(code, orderId, db = pool) {
    const r = await db.query(
        `SELECT o.order_id AS number, m.order_id = $2 AS same FROM order_messages m JOIN orders o ON o.id = m.order_id
          WHERE m.meta->>'clubCode' = $1 ORDER BY same DESC, m.id DESC LIMIT 1`, [code, orderId]);
    return r.rows[0] ?? null;
}

/** Mensaje que recibe el cliente con su código. */
export function clubCodeText(code, lang = 'ES') {
    const url = clubRedeemUrl(code);
    return lang === 'EN'
        ? `Your Fortnite Crew code: ${code}\nRedeem it here: ${url}\nIt's valid until it's activated. Don't share it.`
        : `Tu código del Club de Fortnite: ${code}\nCanjéalo aquí: ${url}\nVale hasta que se active. No lo compartas.`;
}

/**
 * Estado del Club en un pedido, o null si no lleva el Club Global.
 *  - option:   puede elegir (ver clubCodeOption)
 *  - choice:   lo último que eligió ('code' | 'access' | null)
 *  - codeSent: ya le enviamos al menos un código
 *  - byCode:   se lo activa él con un código que ya le enviamos (no si DESPUÉS del código eligió que lo activemos nosotros)
 *  - codePending: byCode, o eligió el código y todavía no se lo enviamos. No se sabe si ya lo canjeó.
 * @param {number} orderId
 * @param {string[]} productIds
 */
export async function clubState(orderId, productIds, db = pool) {
    if (!productIds.map(String).includes(CLUB_CODE_PRODUCT)) return null;
    const r = await db.query(
        `SELECT
            c.body AS choice, m.code_id IS NOT NULL AS code_sent, COALESCE(m.code_id > c.id, TRUE) AS code_last
           FROM (SELECT MAX(id) AS code_id FROM order_messages WHERE order_id = $1 AND meta->>'clubCode' IS NOT NULL) m
           LEFT JOIN LATERAL (SELECT id, body FROM order_messages
                               WHERE order_id = $1 AND kind = 'status' AND body = ANY($2::text[])
                               ORDER BY id DESC LIMIT 1) c ON TRUE`,
        [orderId, Object.values(CLUB_CHOICES)],
    );
    const row = r.rows[0] || {};
    const choice = row.choice === CLUB_CHOICES.code ? 'code' : row.choice === CLUB_CHOICES.access ? 'access' : null;
    const codeSent = !!row.code_sent;
    const byCode = codeSent && (choice !== 'access' || !!row.code_last);
    return { option: clubCodeOption(productIds), choice, codeSent, byCode, codePending: byCode || choice === 'code' };
}
