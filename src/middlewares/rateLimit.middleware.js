// src/middlewares/rateLimit.middleware.js
// Límite de peticiones en memoria para frenar fuerza bruta en login, códigos de verificación y creación de cuentas.
// Suficiente para una sola instancia en Railway.
import { network } from '../lib/network.js';

const clientIp = (req) => network(req.ip || req.socket?.remoteAddress) || 'unknown';

// Cada pedido con su propia cuenta: en las redes de celular muchos clientes salen por la misma IP.
const byIpAndToken = (req) => `${clientIp(req)}|${String(req.params?.token || '').slice(0, 64)}`;

/** Idioma de quien pide, si lo dice en el cuerpo. */
const isEN = (req) => typeof req.body?.lang === 'string' && req.body.lang.toUpperCase() === 'EN';
export const TOO_MANY = {
    ES: 'Demasiados intentos. Espera unos minutos e inténtalo de nuevo.',
    EN: 'Too many attempts. Wait a few minutes and try again.',
};

/**
 * @param {{ windowMs: number, max: number, message: string | { ES: string, EN: string }, key?: (req) => string, onlyFailures?: boolean }} o
 *   key: a quién se le cuenta (por defecto, su IP) · onlyFailures: si la petición sale bien, no cuenta.
 */
export const rateLimit = ({ windowMs, max, message, key = clientIp, onlyFailures = false }) => {
    const hits = new Map(); // a quién -> { count, resetAt }
    const clean = (now = Date.now()) => { for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k); };
    setInterval(clean, Math.min(windowMs, 5 * 60_000)).unref();
    return (req, res, next) => {
        const now = Date.now();
        const who = key(req);
        let entry = hits.get(who);
        if (!entry || entry.resetAt <= now) {
            entry = { count: 0, resetAt: now + windowMs };
            hits.set(who, entry);
        }
        if (hits.size > 10_000) clean(now);
        entry.count += 1;
        if (entry.count > max) {
            if (onlyFailures) entry.count -= 1;
            const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
            res.setHeader('Retry-After', retryAfter);
            return res.status(429).json({ success: false, code: 'TOO_MANY', retryAfter, error: message.ES ? message[isEN(req) ? 'EN' : 'ES'] : message });
        }
        // Se cuenta antes de atenderla y se devuelve al final: si no, mil a la vez pasarían todas.
        if (onlyFailures) res.once('finish', () => { if (res.statusCode < 400) entry.count -= 1; });
        next();
    };
};

/** Rutas de un pedido: `max` por cliente y pedido y, aparte, un tope por IP mucho más alto (`ipMax`) contra quien prueba códigos al azar. */
export const perOrder = ({ windowMs, max, ipMax, message }) => [
    rateLimit({ windowMs, max: ipMax, message }),
    rateLimit({ windowMs, max, message, key: byIpAndToken }),
];
