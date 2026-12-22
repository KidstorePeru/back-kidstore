// EyadStore de mentira para probar en tu computadora (EYAD_SIMULADO=1): mismas respuestas que la API real, sin
// comprar nada. El final del ID decide qué pasa:
//   …0000 → el jugador no existe        …1111 → la compra falla y se devuelve
//   …2222 → se queda «sin confirmar»    …3333 → la comprobación del ID no responde
//   cualquier otro → se entrega en unos segundos
import crypto from 'node:crypto';

const pack = (game, name, price_usd, available = true) => {
    const id = `tpg_${crypto.createHash('sha256').update(`${game}:${name}`).digest('hex').slice(0, 24)}`;
    return { id, group_id: id, name, price_usd, description: '', fulfillment: 'automatic', available };
};
// Nombres y precios parecidos a los que se vieron en el portal el 2026-12-22 (solo para probar).
const PACKS = {
    marvel_rivals: [[100, 0.78], [500, 3.93], [1000, 7.86], [2180, 15.69], [5680, 39.21], [11680, 78.42]]
        .map(([n, p]) => pack('marvel_rivals', `${n.toLocaleString('en-US')} Lattices`, p)),
    hok: [[80, 0.82], [240, 2.42], [400, 4.11], [560, 5.60], [800, 8.54], [830, 8.22], [1200, 12.78], [1245, 12.08],
        [2400, 25.37], [2508, 24.67], [4000, 42.28], [4180, 41.11], [8000, 84.55], [8360, 83.60]]
        .map(([n, p]) => pack('hok', `${n.toLocaleString('en-US')} Tokens`, p)).concat(pack('hok', 'Weekly Card', 0.84)),
    wuthering: [[60, 0.79], [330, 4.02], [1090, 12.14], [2240, 24.28], [3880, 40.12], [8080, 79.17]]
        .map(([n, p]) => pack('wuthering', `${n.toLocaleString('en-US')} Lunites`, p)).concat(pack('wuthering', 'Lunite Subscription', 4.02)),
};
const SERVERS = { wuthering: ['asia', 'america', 'europe', 'sea', 'tw_hk_mo'] };

let deliveryMs = 6_000;
let balance = 100;
let hook = null; // solo pruebas: (path, body, run) => respuesta, para simular cortes de conexión
const orders = new Map(); // payment_reference -> pedido
export function simReset({ balance: b = 100, delivery = 6_000, onCall = null } = {}) { balance = b; deliveryMs = delivery; hook = onCall; orders.clear(); }
export const simBalance = () => balance;
export const simOrders = () => [...orders.values()];

const ends = (id, s) => String(id).endsWith(s);
const ok = (data) => ({ http: 200, data });
const bad = (http, data) => ({ http, data });
const money = (n) => Math.round(n * 10_000) / 10_000;

function readOrder(o) {
    if (o.status === 'processing' && Date.now() - o.at >= deliveryMs) {
        if (ends(o.body.user_id, '1111')) { o.status = 'failed'; balance = money(balance + o.charged); o.charged = 0; }
        else if (ends(o.body.user_id, '2222')) o.status = 'unknown';
        else o.status = 'completed';
    }
    return { success: o.status !== 'failed', order_id: o.id, status: o.status, charged_usd: o.charged, payment_reference: o.body.payment_reference,
        ...(o.status === 'unknown' ? { verification_pending: true } : {}),
        ...(o.status === 'failed' ? { message: 'Order failed. Please try again.', error: 'Order failed. Please try again.' } : {}) };
}

export async function simCall(path, body) {
    return hook ? hook(path, body, () => run(path, body)) : run(path, body);
}

function run(path, body) {
    switch (path) {
        case '/store/api/balance': return ok({ partner: 'simulado', balance_usd: balance });
        case '/store/api/capabilities':
            return ok({ version: '2026-09-23', topup_group_orders: true, partner_policy: { name: 'simulado', mode: 'balance', daily_cap_usd: null, ip_enforced: false } });
        case '/store/api/packages':
            return PACKS[body.game] ? ok({ game: body.game, currency: 'USD', fulfillment: 'automatic', packages: PACKS[body.game] }) : bad(404, { error: 'Game not found' });
        case '/store/api/validate':
            if (SERVERS[body.game] && !SERVERS[body.game].includes(body.server)) return bad(400, { valid: false, message: 'server must be one of the IDs returned by /store/api/games.' });
            if (ends(body.user_id, '3333')) return bad(503, { valid: null, supported: true, status: 'unavailable', message: 'Validation service unavailable. Retry later.' });
            if (ends(body.user_id, '0000')) return ok({ valid: false, supported: true, status: 'invalid', message: 'Invalid ID.' });
            return ok({ valid: true, supported: true, status: 'verified', name: `Jugador${String(body.user_id).slice(-4)}`, region: '', region_verified: false });
        case '/store/api/order': {
            const prev = orders.get(body.payment_reference);
            if (prev) {
                return JSON.stringify(prev.body) === JSON.stringify(body)
                    ? ok({ success: true, order_id: prev.id, status: 'processing', charged_usd: prev.charged, idempotent: true })
                    : bad(409, { error: 'Reference conflict', code: 'REFERENCE_CONFLICT', reference_in_use: true });
            }
            const p = PACKS[body.game]?.find((x) => x.id === body.package_id);
            if (!p) return bad(400, { error: 'Invalid package_id for this game', no_order: true });
            if (p.price_usd > body.max_charge_usd) return ok({ success: false, status: 'failed', no_order: true, charged_usd: 0, error: 'Live price above max_charge_usd' });
            if (p.price_usd > balance) return bad(400, { error: `Insufficient balance. Have: $${balance.toFixed(2)}, Need: $${p.price_usd.toFixed(2)}`, no_order: true });
            balance = money(balance - p.price_usd);
            const o = { id: `SIM-${crypto.randomBytes(4).toString('hex').toUpperCase()}`, body: { ...body }, status: 'processing', charged: p.price_usd, at: Date.now() };
            orders.set(body.payment_reference, o);
            return ok({ success: true, order_id: o.id, status: 'processing', message: 'Order placed. Delivery in progress.', charged_usd: o.charged, fulfillment: 'automatic' });
        }
        case '/store/api/order/status': {
            const o = orders.get(body.payment_reference);
            return o ? ok(readOrder(o)) : bad(404, { error: 'Order not found' });
        }
        default: return bad(404, { error: 'Unknown endpoint' });
    }
}
