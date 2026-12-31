// API del panel de regalos del dueño (dic 2026): comprueba si un cliente puede recibir un regalo de la tienda de Fortnite y lo
// envía desde sus cuentas. Documentación: https://kidstoreperu-backend-production-37cb.up.railway.app/api/v1/docs.md
//
// Modos, según KIDSTORE_API_KEY (solo en las variables del servidor: nunca en el código, el navegador ni los registros):
//   'off'  — sin clave (o no empieza por ks_live_ / ks_test_): todo se entrega a mano, como siempre.
//   'test' — ks_test_…: nada se envía de verdad. En Railway solo la usa el botón «Hacer la prueba» del panel; a los
//            clientes y a sus pedidos no les cambia nada. En tu computadora hace el recorrido completo.
//   'live' — ks_live_…: regalos de verdad.

import crypto from 'node:crypto';

const BASE = 'https://kidstoreperu-backend-production-37cb.up.railway.app/api/v1';
export const onRailway = (env = process.env) => !!(env.RAILWAY_PROJECT_ID || env.RAILWAY_ENVIRONMENT || env.RAILWAY_ENVIRONMENT_NAME);
/** Otra dirección solo en tu computadora (pruebas): en Railway la clave viaja siempre a la del panel. */
const base = () => (!onRailway() && process.env.KIDSTORE_API_URL?.trim().replace(/\/+$/, '')) || BASE;
const key = (env = process.env) => env.KIDSTORE_API_KEY?.trim() || '';

export function giftMode(env = process.env) {
    const k = key(env);
    return /^ks_live_\S+$/.test(k) ? 'live' : /^ks_test_\S+$/.test(k) ? 'test' : 'off';
}
/** Hay algo en la variable, pero no es una clave de este panel (se pegó otra cosa). */
export const badGiftKey = (env = process.env) => !!key(env) && giftMode(env) === 'off';
/** Seña de la clave (no sirve para adivinarla): un regalo pedido con otra clave no se vuelve a pedir con esta. */
export const keyMark = (env = process.env) => (giftMode(env) === 'off' ? '' : crypto.createHash('sha256').update(key(env)).digest('hex').slice(0, 8));
/** ¿Esta clave puede atender a los clientes? Una de prueba les diría «¡todo listo!» a todos sin enviar nada. */
export const giftReady = (env = process.env) => giftMode(env) === 'live' || (giftMode(env) === 'test' && !onRailway(env));

/**
 * Llama a la API. Nunca lanza error: `http: 0` = no hubo respuesta, que al crear un pedido significa «no se sabe» y nunca
 * «no se creó». Lo que no es JSON (un proxy caído) tampoco dice nada: cuenta como sin respuesta si venía con un 2xx.
 * @returns {Promise<{ http: number, data: any, code: string, message: string, details: any, retryAfter: number, replayed: boolean, why?: string }>}
 */
export async function giftCall(method, path, body, { timeoutMs = 20_000 } = {}) {
    const none = { http: 0, data: {}, code: '', message: '', details: {}, retryAfter: 0, replayed: false };
    if (giftMode() === 'off') return { ...none, http: 401, code: 'unauthorized' };
    try {
        const res = await fetch(base() + path, {
            method,
            headers: { Authorization: `Bearer ${key()}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}),
            redirect: 'error', // la clave no viaja a otra dirección
            signal: AbortSignal.timeout(timeoutMs),
        });
        const data = await res.json().catch(() => null);
        const real = !!data && typeof data === 'object';
        const error = real && data.error && typeof data.error === 'object' ? data.error : {};
        const wait = Number(res.headers.get('retry-after'));
        return {
            http: real ? res.status : res.ok ? 0 : res.status, data: real ? data : {}, code: String(error.code || ''),
            message: String(error.message || '').replace(/\s+/g, ' ').trim().slice(0, 300), details: error.details || {},
            retryAfter: Number.isFinite(wait) && wait > 0 ? Math.min(wait, 600) : 0,
            replayed: res.headers.get('idempotent-replayed') === 'true',
        };
    } catch (err) {
        return { ...none, why: String(err?.cause?.code || err?.name || 'error').slice(0, 40) };
    }
}
/** ¿El panel funciona? No pide clave, así que no se le manda. Que conteste otra cosa (p. ej. una versión sin esa página) no es un fallo;
 *  el 404 de Railway cuando el panel no está publicado, sí.
 *  @returns {Promise<{ ok: boolean, problems: string[] }>} problems: lo que él mismo dice que le falla (vacío = no contesta) */
export async function giftHealth({ timeoutMs = 10_000 } = {}) {
    try {
        const res = await fetch(`${base().replace(/\/api\/v1$/, '')}/health`, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        const data = await res.json().catch(() => null), list = Array.isArray(data?.problems) ? data.problems : [];
        const ok = res.status < 500 && !(res.status === 404 && (res.headers.get('x-railway-fallback') === 'true' || data?.message === 'Application not found'));
        return { ok, problems: ok ? [] : list.filter((p) => typeof p === 'string' && p).slice(0, 5).map((p) => p.replace(/\s+/g, ' ').trim().slice(0, 80)) };
    } catch {
        return { ok: false, problems: [] };
    }
}
const MAX_IMAGE = 3 * 1024 * 1024;
/** Baja una imagen de la API, en base64. null = no la hay o no se pudo (nunca lanza error). Se pide otra vez, una sola, si el
 *  panel avisa que le faltó una foto o que está dibujando otras. */
export async function giftImage(path, { timeoutMs = 10_000, again = true } = {}) {
    if (giftMode() === 'off') return null;
    try {
        const res = await fetch(base() + path, { headers: { Authorization: `Bearer ${key()}`, Accept: 'image/jpeg, image/png' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok || !/^image\//i.test(res.headers.get('content-type') || '')) {
            await res.body?.cancel();
            const wait = Number(res.headers.get('retry-after')) || 1;
            if (again && (res.status === 429 || res.status >= 500) && wait <= 6) {
                await new Promise((ok) => { setTimeout(ok, wait * 1000); });
                return await giftImage(path, { timeoutMs, again: false });
            }
            console.warn(`⚠️ Regalos: el panel no dio la foto del comprobante (${res.status})`);
            return null;
        }
        const parts = [];
        let size = 0;
        for await (const part of res.body) {
            size += part.length;
            if (size > MAX_IMAGE) return null; // al salir del bucle se corta la descarga
            parts.push(part);
        }
        const data = Buffer.concat(parts).toString('base64');
        return again && res.headers.get('kidstore-receipt-incomplete') === 'true' ? await giftImage(path, { timeoutMs, again: false }) ?? data : data;
    } catch (err) {
        console.warn('⚠️ Regalos: foto del comprobante sin respuesta:', String(err?.cause?.code || err?.name || 'error').slice(0, 40));
        return null;
    }
}
/** No se sabe si se hizo: sin respuesta, o un error de su servidor. */
export const unsure = (r) => r.http === 0 || r.http >= 500 || r.http === 408;
/** Hay que esperar: demasiadas peticiones por minuto (el tope de pruebas al día, no: ese no se pasa esperando un momento). */
export const busy = (r) => r.http === 429 && r.code !== 'test_limit';
/** La clave o la tienda tienen un problema que solo arregla el dueño. */
export const locked = (r) => r.http === 401 || r.http === 403;
