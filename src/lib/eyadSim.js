// EyadStore de mentira para probar en tu computadora (EYAD_SIMULADO=1): mismas respuestas que la API real, sin
// comprar nada. El final del ID decide qué pasa:
//   …0000 → el jugador no existe        …1111 → la compra falla y se devuelve
//   …2222 → se queda «sin confirmar»    …3333 → la comprobación del ID no responde
//   cualquier otro → se entrega en unos segundos
// Roblox: igual con el final del usuario (Ana0000) o del número del Gamepass, que además tiene …4444 → otro precio y
// …5555 → no está a la venta.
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
    freefire_latam: [[100, 0.74], [210, 1.91], [341, 2.21], [572, 3.62], [530, 4.77], [1166, 6.93], [2398, 13.69], [6160, 34.85]]
        .map(([n, p]) => pack('freefire_latam', `${n} Diamonds`, p)).concat(pack('freefire_latam', 'Booyah Pass', 2.49), pack('freefire_latam', 'Weekly Lite', 0.43),
            pack('freefire_latam', 'Weekly Membership', 1.87), pack('freefire_latam', 'Monthly Membership', 8.94)),
    bloodstrike: [[105, 0.70], [320, 2.10], [540, 3.49], [1100, 6.98], [2260, 13.76], [5800, 34.85]]
        .map(([n, p]) => pack('bloodstrike', `${n.toLocaleString('en-US')} Gold`, p)).concat(pack('bloodstrike', 'Strike Pass Elite', 2.99)),
    mlbb: [[55, 0.80], [86, 1.22], [172, 2.43], [257, 3.60], [514, 7.20], [706, 9.68], [2195, 29.00]]
        .map(([n, p]) => pack('mlbb', `${n.toLocaleString('en-US')} Diamonds`, p))
        .concat(pack('mlbb', '55 Diamonds (First purchase only)', 0.80), pack('mlbb', 'Weekly Diamond Pass', 1.54), pack('mlbb', 'Weekly Diamond Pass x2', 3.12)),
    stumble_guys: [['250 Gems', 0.63], ['800 Gems', 1.40], ['1600 Gems', 2.77], ['5000 Gems', 6.28], ['1.600 Gems dan', 3.61],
        ['120 Tokens', 2.02], ['1600 Gems + 75 Tokens', 3.11], ['5000 Gems + 275 Tokens', 7.66]]
        .map(([n, p]) => pack('stumble_guys', n, p)),
    // Las 59 cantidades reales, a unos $0.0075 por Robux.
    roblox_username: [...Array.from({ length: 10 }, (_, i) => (i + 1) * 10), ...Array.from({ length: 49 }, (_, i) => (i + 2) * 100)]
        .map((n) => pack('roblox_username', `${n} Robux`, Math.round(n * 0.7485) / 100)),
    // Ya no se vende con este proveedor: queda para probar un juego que pide servidor (tests/juegoConServidor.mjs).
    wuthering: [[60, 0.79], [330, 4.02], [1090, 12.14], [2240, 24.28], [3880, 40.12], [8080, 79.17]]
        .map(([n, p]) => pack('wuthering', `${n.toLocaleString('en-US')} Lunites`, p)).concat(pack('wuthering', 'Lunite Subscription', 4.02)),
};
const ZONES = ['mlbb'], NO_CHECK = ['stumble_guys']; // piden zone_id · no se puede comprobar el ID
const SERVERS = { wuthering: ['asia', 'america', 'europe', 'sea', 'tw_hk_mo'] };

let deliveryMs = 6_000;
let balance = 100;
let hook = null; // solo pruebas: (path, body, run) => respuesta, para simular cortes de conexión
const quotes = new Map(); // Gamepass: quote_token -> { amount, usd, until }
const orders = new Map(); // payment_reference -> pedido
export function simReset({ balance: b = 100, delivery = 6_000, onCall = null } = {}) { balance = b; deliveryMs = delivery; hook = onCall; orders.clear(); quotes.clear(); }
/** Solo pruebas: pasan los 90 segundos y las cotizaciones ya no valen. */
export const simExpireQuotes = () => quotes.clear();
export const simBalance = () => balance;
export const simOrders = () => [...orders.values()];

const ends = (id, s) => String(id).endsWith(s);
const ok = (data) => ({ http: 200, data });
const bad = (http, data) => ({ http, data });
const money = (n) => Math.round(n * 10_000) / 10_000;

function readOrder(o) {
    const id = o.body.user_id ?? o.body.gamepass_link;
    if (o.status === 'processing' && Date.now() - o.at >= deliveryMs) {
        if (ends(id, '1111')) { o.status = 'failed'; balance = money(balance + o.charged); o.charged = 0; }
        else if (ends(id, '2222')) o.status = 'unknown';
        else o.status = 'completed';
    }
    return { success: o.status !== 'failed', order_id: o.id, status: o.status, charged_usd: o.charged, payment_reference: o.body.payment_reference,
        ...(o.status === 'unknown' ? { verification_pending: true } : {}),
        ...(o.status === 'failed' ? { message: 'Order failed. Please try again.', error: 'Order failed. Please try again.' } : {}) };
}

/** Robux por Gamepass: mismas respuestas que /store/api/robux-gamepass/* */
function gamepass(action, body) {
    const need = (n) => Math.ceil(n * 100 / 70);
    if (action === 'status') {
        const o = orders.get(body.payment_reference);
        if (!o) return ok({ success: false, status: 'unknown', error: 'not_found', charged: null });
        const s = readOrder(o).status;
        return ok({ success: true, order_id: o.id, charged: o.charged.toFixed(2), sell_currency: 'USD', next_poll_seconds: 5,
            status: { completed: 'pass_purchased', failed: 'failed_refunded', unknown: 'pending_review' }[s] || 'processing' });
    }
    if (action === 'quote') {
        const n = body.amount;
        if (body.mode !== 'receives' || !Number.isInteger(n) || n < 14 || n > 5000) return bad(400, { error: 'invalid_input' });
        const token = `q-${crypto.randomBytes(6).toString('hex')}`, usd = money(n * 0.00625); // el ejemplo de su documentación: 1,000 = $6.25
        quotes.set(token, { amount: n, usd, until: Date.now() + 90_000 });
        return ok({ success: true, pass_price_robux: need(n), customer_receives_robux: n, sell_price: usd.toFixed(2), sell_currency: 'USD', quote_token: token });
    }
    const link = String(body.gamepass_link || '');
    if (action === 'order') {
        const prev = orders.get(body.payment_reference);
        if (prev) {
            return JSON.stringify(prev.body) === JSON.stringify(body)
                ? ok({ success: true, order_id: prev.id, status: 'processing', charged: null, idempotent: true })
                : bad(409, { error: 'reference_conflict' });
        }
    }
    const q = quotes.get(body.quote_token);
    if (!q || q.until < Date.now()) return bad(503, { error: 'verification_pending', not_charged: true });
    if (action === 'check') {
        if (ends(link, '3333')) return bad(503, { error: 'unavailable' });
        if (ends(link, '0000')) return bad(400, { error: 'pass_not_found' });
        const sale = !ends(link, '5555'), price = need(q.amount) + (ends(link, '4444') ? 100 : 0), valid = sale && price === need(q.amount);
        return ok({ success: true, valid, is_for_sale: sale, actual_pass_price_robux: price, expected_pass_price_robux: need(q.amount), check_token: valid ? `c-${body.quote_token}` : null });
    }
    if (body.amount !== q.amount || body.check_token !== `c-${body.quote_token}`) return bad(409, { error: 'reference_conflict' });
    if (q.usd > balance) return bad(402, { error: 'insufficient balance', not_charged: true });
    balance = money(balance - q.usd);
    const o = { id: crypto.randomBytes(16).toString('hex'), body: { ...body }, status: 'processing', charged: q.usd, at: Date.now() };
    orders.set(body.payment_reference, o);
    return ok({ success: true, order_id: o.id, status: 'verification_pending', charged: null, sell_currency: 'USD', next_poll_seconds: 5 });
}

export async function simCall(path, body) {
    return hook ? hook(path, body, () => run(path, body)) : run(path, body);
}

function run(path, body) {
    const pass = path.match(/^\/store\/api\/robux-gamepass\/(quote|check|order|status)$/);
    if (pass) return gamepass(pass[1], body);
    switch (path) {
        case '/store/api/balance': return ok({ partner: 'simulado', balance_usd: balance });
        case '/store/api/capabilities':
            return ok({ version: '2026-09-23', topup_group_orders: true, partner_policy: { name: 'simulado', mode: 'balance', daily_cap_usd: null, ip_enforced: false } });
        case '/store/api/packages':
            return PACKS[body.game] ? ok({ game: body.game, currency: 'USD', fulfillment: 'automatic', packages: PACKS[body.game] }) : bad(404, { error: 'Game not found' });
        case '/store/api/validate':
            if (ZONES.includes(body.game) !== (body.zone_id != null)) return bad(400, { valid: false, message: ZONES.includes(body.game) ? 'zone_id is required for this game.' : 'This game accepts user_id only; omit server and zone_id.' });
            if (NO_CHECK.includes(body.game)) return ok({ valid: null, supported: false, status: 'unsupported', message: 'ID check is not supported for this game.' });
            if (SERVERS[body.game] && !SERVERS[body.game].includes(body.server)) return bad(400, { valid: false, message: 'server must be one of the IDs returned by /store/api/games.' });
            if (ends(body.user_id, '3333')) return bad(503, { valid: null, supported: true, status: 'unavailable', message: 'Validation service unavailable. Retry later.' });
            if (ends(body.user_id, '0000')) return ok({ valid: false, supported: true, status: 'invalid', message: 'Invalid ID.' });
            if (ends(body.user_id, '4444')) return ok({ valid: false, supported: true, status: 'wrong_region', region: 'NA', message: 'This account is registered in NA; this package only works for Global accounts.' });
            if (body.game === 'roblox_username') {
                return ok({ valid: true, supported: true, status: 'verified', name: body.user_id,
                    message: 'This Roblox account has reached its receive limit. Please try again later or use another account.' }); // sale siempre
            }
            return ok({ valid: true, supported: true, status: 'verified', name: `Jugador${String(body.user_id).slice(-4)}`, region: '', region_verified: false });
        case '/store/api/order': {
            if (!PACKS[body.game]) return bad(404, { error: 'Game not found' }); // también con la compra vacía de testBuying
            if (!body.package_id || !body.user_id) return bad(400, { error: 'package_id and user_id required' });
            const prev = orders.get(body.payment_reference);
            if (prev) {
                return JSON.stringify(prev.body) === JSON.stringify(body)
                    ? ok({ success: true, order_id: prev.id, status: 'processing', charged_usd: prev.charged, idempotent: true })
                    : bad(409, { error: 'Reference conflict', code: 'REFERENCE_CONFLICT', reference_in_use: true });
            }
            if (ZONES.includes(body.game) !== (body.zone_id != null)) return bad(400, { error: ZONES.includes(body.game) ? 'zone_id is required for this game.' : 'This game accepts user_id only; omit server and zone_id.', no_order: true });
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
