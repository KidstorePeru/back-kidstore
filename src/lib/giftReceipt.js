// La foto «¡REGALO ENVIADO!» del panel de regalos (GET /receipt): acompaña al aviso «Entregado» en el chat del cliente. Si el
// panel no la da, el pedido se entrega igual, sin foto: nunca lo frena.
import pool from '../db.js';
import { giftImage, giftMode } from './giftApi.js';
import { parseProof } from './paymentProof.js';
import { chatImageKey } from './chat.js';
import { deleteObject, putObject } from './storage.js';

const MAX_PHOTOS = 4; // una por jugador
const SAVE_MS = 8_000; // si el almacenamiento no contesta, se entrega sin foto

/**
 * Una foto por jugador, con todo lo que le llegó de este pedido, ya guardada para el chat. Lo entregado antes de reabrir el
 * pedido no se repite.
 * @returns {Promise<{ key: string, type: string }[]>} [] si no hay regalos enviados o el panel no la dio
 */
export async function giftReceipts(orderId) {
    try {
        const rows = (await pool.query(
            `SELECT s.supplier_order_id AS api, lower(s.user_id) || '|' || COALESCE(s.server, '') AS who, o.order_id AS num, o.currency
               FROM supplier_orders s JOIN orders o ON o.id = s.order_id
              WHERE s.order_id = $1 AND s.supplier = 'gift' AND s.status = 'completed' AND s.supplier_order_id IS NOT NULL AND s.simulated = $2
                AND (o.delivered_at IS NULL OR s.finished_at > o.delivered_at) ORDER BY s.item_id, s.id`, [orderId, giftMode() === 'test'])).rows;
        const players = new Map();
        for (const r of rows) players.set(r.who, (players.get(r.who) ?? new Set()).add(r.api));
        const photos = await Promise.all([...players.values()].slice(0, MAX_PHOTOS).map(async (ids) => {
            const q = new URLSearchParams({ order_ids: [...ids].slice(0, 20).join(','), reference: `#${rows[0].num}`.slice(0, 30), ...(rows[0].currency === 'PEN' ? {} : { prices: 'vbucks' }) });
            const data = await giftImage(`/receipt?${q}`), img = data && parseProof({ data });
            if (!img || img.error) return null;
            const key = chatImageKey(img.ext);
            const saving = putObject(key, img.buffer, img.type).then(() => true);
            if (await Promise.race([saving, new Promise((ok) => { setTimeout(ok, SAVE_MS).unref(); })])) return { key, type: img.type };
            saving.then(() => deleteObject(key)).catch(() => {}); // llegó tarde: nadie la usa
            console.warn('⚠️ Foto del regalo: el almacenamiento no contestó a tiempo.');
            return null;
        }).map((p) => p.catch((err) => { console.error('❌ Foto del regalo:', err.message); return null; })));
        return photos.filter(Boolean);
    } catch (err) {
        console.error('❌ Foto del regalo:', err.message);
        return [];
    }
}
/** No se usaron: el pedido cambió mientras tanto. */
export const dropReceipts = (stored) => stored.forEach((s) => deleteObject(s.key).catch(() => {}));
