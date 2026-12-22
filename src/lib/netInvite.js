// Correo de entrega: ¿se le invita a la web automática (kidstoreperu.net) para la próxima vez? Mismo criterio que la
// tarjeta de la página del pedido (front: src/lib/netInvite.ts → showNetInvite).
import pool from '../db.js';
import { clubState } from './club.js';
import { netInviteKind } from './paymentProof.js';

/**
 * @param {number} orderId id interno del pedido
 * @param {string[]} productIds
 * @returns {Promise<{ invite: 'gift'|'pavos'|'packs'|'club'|null, clubCode: boolean }>}
 *  - invite:   null también si alguna vez hubo un problema (o el equipo reabrió el chat), o si puede faltarle canjear su
 *              código del Club (o recibirlo): si compra otro antes, pierde el nuevo.
 *  - clubCode: ya le enviamos un código del Club; el correo le recuerda canjearlo.
 */
export async function deliveredExtras(orderId, productIds, db = pool) {
    const club = await clubState(orderId, productIds, db);
    const clubCode = !!club?.byCode;
    const invite = netInviteKind(productIds);
    if (!invite || club?.codePending) return { invite: null, clubCode };
    const r = await db.query(
        `SELECT EXISTS (SELECT 1 FROM order_messages WHERE order_id = $1 AND kind = 'status' AND body IN ('problem', 'chat_open')) AS trouble`,
        [orderId],
    );
    return { invite: r.rows[0]?.trouble ? null : invite, clubCode };
}
