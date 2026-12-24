// Proveedor EyadStore (dic 2026): recargas que se entregan solas con el ID del jugador.
// Documentación: https://reseller.eyadstore.gg/api-docs.html (contrato 2026-09-23).
//
// Tres modos, según las variables del servidor:
//   'off'  — sin clave: no se compra nada y todo se entrega a mano, como siempre.
//   'sim'  — EYAD_SIMULADO=1 (solo en tu computadora, nunca en Railway): compras de mentira.
//   'live' — EYAD_STORE_KEY: compras de verdad con el saldo prepago.
// La clave solo vive en las variables de Railway: nunca en el código, el panel ni los registros.
import { simCall } from './eyadSim.js';

const BASE = 'https://reseller.eyadstore.gg';

export function supplierMode(env = process.env) {
    const onRailway = !!(env.RAILWAY_PROJECT_ID || env.RAILWAY_ENVIRONMENT || env.RAILWAY_ENVIRONMENT_NAME);
    if (env.EYAD_SIMULADO === '1' && !onRailway) return 'sim'; // manda sobre la clave: probando nunca se gasta
    return env.EYAD_STORE_KEY?.trim() ? 'live' : 'off';
}

/**
 * Llama a la API. Nunca lanza error: `http: 0` = no hubo respuesta (sin conexión o se agotó el tiempo), que en una
 * compra significa «no se sabe» y nunca «no se compró».
 * `rid`: su código de esta respuesta (es lo que pide su soporte). `plain`: no contestó su API sino algo por delante (un filtro
 * de su web, un proxy caído). `why` y `ms`: con `http: 0`, qué falló y cuánto se esperó (para los registros).
 * @returns {Promise<{ http: number, data: any, rid?: string, plain?: boolean, why?: string, ms?: number }>}
 */
export async function supplierCall(path, body = {}, { timeoutMs = 60_000 } = {}) {
    const mode = supplierMode();
    if (mode === 'sim') return simCall(path, body);
    if (mode === 'off') return { http: 401, data: { error: 'Sin clave de EyadStore.' } };
    const since = Date.now();
    try {
        const res = await fetch(BASE + path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Store-Key': process.env.EYAD_STORE_KEY.trim() },
            body: JSON.stringify(body),
            redirect: 'error', // la clave no viaja a otra dirección
            signal: AbortSignal.timeout(timeoutMs),
        });
        const data = await res.json().catch(() => null);
        // Un proxy caído puede responder algo que no es JSON: tampoco dice nada del pedido.
        const real = !!data && typeof data === 'object';
        const rid = String(res.headers.get('x-request-id') || res.headers.get('cf-ray') || '').replace(/[^\w.:-]/g, '').slice(0, 48);
        return { http: real ? res.status : res.ok ? 0 : res.status, data: real ? data : {}, rid, plain: !real };
    } catch (err) {
        return { http: 0, data: {}, why: String(err?.cause?.code || err?.name || 'error').slice(0, 40), ms: Date.now() - since };
    }
}
