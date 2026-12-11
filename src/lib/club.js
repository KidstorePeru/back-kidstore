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
 * @param {number} orderId
 * @param {string[]} productIds
 */
export async function clubState(orderId, productIds, db = pool) {
    if (!productIds.map(String).includes(CLUB_CODE_PRODUCT)) return null;
    const r = await db.query(
        `SELECT
            (SELECT body FROM order_messages
              WHERE order_id = $1 AND kind = 'status' AND body = ANY($2::text[])
              ORDER BY id DESC LIMIT 1) AS choice,
            EXISTS (SELECT 1 FROM order_messages WHERE order_id = $1 AND meta->>'clubCode' IS NOT NULL) AS code_sent`,
        [orderId, Object.values(CLUB_CHOICES)],
    );
    const row = r.rows[0] || {};
    return {
        option: clubCodeOption(productIds),
        choice: row.choice === CLUB_CHOICES.code ? 'code' : row.choice === CLUB_CHOICES.access ? 'access' : null,
        codeSent: !!row.code_sent,
    };
}
