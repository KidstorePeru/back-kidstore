// Robux por Gamepass en EyadStore (dic 2026). El cliente crea un Gamepass con el precio exacto y el proveedor lo compra:
//   quote (precio, vale 90 segundos) → check (el pase existe, está a la venta y cuesta lo justo) → order → status
// Aquí se traducen sus respuestas a las de una recarga normal, para que el motor (autoDelivery.js) las trate igual.
import { supplierCall } from './eyad.js';

export const GAMEPASS_API = 'robux_gamepass'; // no es un juego de su catálogo: tiene sus propias direcciones
const PATH = '/store/api/robux-gamepass/';

async function quote(robux, opts) {
    const { http, data, ...from } = await supplierCall(`${PATH}quote`, { mode: 'receives', amount: robux }, opts);
    const usd = Number(data.sell_price);
    return http === 200 && data.quote_token && usd > 0 ? { usd, token: String(data.quote_token) } : { ...from, http: http === 200 ? 502 : http, data };
}

/** Precio de hoy de cada cantidad, con la misma forma que el catálogo de un juego. */
export async function gamepassPackages(amounts) {
    const packages = [];
    for (const n of amounts) {
        const q = await quote(n);
        if (!q.token) return q;
        packages.push({ id: `receives-${n}`, name: `${n} Robux`, price_usd: q.usd, fulfillment: 'automatic', available: true });
    }
    return { http: 200, data: { packages } };
}

/**
 * ¿Ese Gamepass se puede comprar ahora mismo?
 * @returns {Promise<{ valid: true, usd: number, tokens: { quote_token: string, check_token: string } }
 *   | { valid: false, why: 'missing'|'sale'|'price', now?: number, need?: number } | { valid: null, http: number, data: any }>}
 *   missing: no existe o su juego es privado · sale: no está a la venta · price: cuesta `now` y debe costar `need`
 */
export async function checkGamepass(robux, link, opts) {
    const q = await quote(robux, opts);
    if (!q.token) return { valid: null, ...q };
    const { http, data, ...from } = await supplierCall(`${PATH}check`, { gamepass_link: link, quote_token: q.token }, opts);
    if (http === 200 && data.valid === true && data.check_token) {
        return { valid: true, usd: q.usd, tokens: { quote_token: q.token, check_token: String(data.check_token) } };
    }
    if (http === 200 && data.valid === false) {
        return { valid: false, why: data.is_for_sale === false ? 'sale' : 'price', now: Number(data.actual_pass_price_robux) || 0, need: Number(data.expected_pass_price_robux) || 0 };
    }
    return http === 400 ? { valid: false, why: 'missing' } : { ...from, valid: null, http, data };
}

// pass_purchased es final: el pase se compró y Roblox le acredita los Robux en unos 5 días.
// pending_review NO es final: nunca se vuelve a comprar.
const STATUS = { pass_purchased: 'completed', failed: 'failed', failed_refunded: 'failed', pending_review: 'unknown', verification_pending: 'processing', processing: 'processing' };
function asTopup({ http, data, ...from }) {
    if (http === 200 && data.error === 'not_found') return { http: 404, data }; // no conoce esa referencia
    return { ...from, http, data: {
        ...data, status: STATUS[data.status] ?? 'unknown', charged_usd: data.charged == null ? null : Number(data.charged),
        // Una cotización vencida se rechaza sin guardar ni cobrar nada: se cotiza otra vez.
        ...(data.not_charged === true ? { no_order: true } : {}),
    } };
}
export const orderGamepass = async (request) => asTopup(await supplierCall(`${PATH}order`, request));
export const gamepassStatus = async (reference, opts) => asTopup(await supplierCall(`${PATH}status`, { payment_reference: reference }, opts));
