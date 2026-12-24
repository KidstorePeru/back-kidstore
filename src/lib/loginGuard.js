// Freno de contraseñas por cuenta, además del límite por IP: 10 fallos en 15 min y esa cuenta espera, aunque quien prueba
// cambie de IP. Para que nadie deje fuera al dueño a propósito, el equipo desde el que ya se entró bien (su IP o el
// código `device` que le dio el servidor) lleva su propia cuenta de fallos: sigue entrando, pero tampoco puede probar sin fin.
import crypto from 'node:crypto';
import pool from '../db.js';
import { sign } from './session.js';

const WINDOW_MS = 15 * 60_000;
const MAX_FAILS = 10;
const DEVICE_MS = 365 * 24 * 3600_000;
const KEEP_DAYS = 90;

const fails = new Map(); // clave -> { count, resetAt }
const clean = (now = Date.now()) => { for (const [k, v] of fails) if (v.resetAt <= now) fails.delete(k); };
setInterval(clean, 5 * 60_000).unref();

const print = (kind, value) => crypto.createHash('sha256').update(sign(`${kind}:${value}`)).digest('base64url');

/** IPv6: cuenta la red (/64), que es lo que tiene cada casa; el resto cambia solo cada rato. */
export function network(ip) {
    const s = String(ip || '').replace(/^::ffff:/i, '');
    if (!s.includes(':')) return s;
    const [head, tail = ''] = s.split('::');
    const a = head ? head.split(':') : [], b = tail ? tail.split(':') : [];
    const full = s.includes('::') ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b] : a;
    return `${full.slice(0, 4).map((x) => x.toLowerCase().replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/** Código que el navegador guarda al entrar bien y manda en el próximo inicio de sesión (opcional). No abre nada por sí solo. */
export function deviceToken(userId, now = Date.now()) {
    const body = Buffer.from(JSON.stringify({ u: userId, d: crypto.randomBytes(9).toString('base64url'), exp: now + DEVICE_MS })).toString('base64url');
    return `${body}.${sign(`device:${body}`)}`;
}
function readDevice(raw, userId) {
    if (typeof raw !== 'string' || raw.length > 300) return null;
    const [body, mac] = raw.split('.');
    const digest = (v) => crypto.createHash('sha256').update(String(v)).digest();
    if (!body || !mac || !crypto.timingSafeEqual(digest(mac), digest(sign(`device:${body}`)))) return null;
    try {
        const d = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
        return d.u === userId && d.exp > Date.now() ? d.d : null;
    } catch { return null; }
}

/** A quién se le apunta el fallo. `typed`: lo que escribió, cuando esa cuenta no existe (se frena igual: no delata cuáles existen). */
export async function guardKey({ user, typed, ip, device }) {
    const where = print('ip', network(ip));
    // La misma consulta exista o no la cuenta: tardan igual.
    const known = await pool.query(
        'SELECT 1 FROM known_logins WHERE user_id = $1 AND source_hash = $2 AND last_ok_at > NOW() - make_interval(days => $3)',
        [user?.id ?? 0, where, KEEP_DAYS]).then((r) => r.rowCount > 0, () => false);
    if (!user) return `x:${print('id', String(typed).trim().toLowerCase())}`;
    const own = readDevice(device, user.id);
    return own ? `u:${user.id}|d:${own}` : known ? `u:${user.id}|${where}` : `u:${user.id}`;
}

export const isLocked = (key, now = Date.now()) => {
    const f = fails.get(key);
    return !!f && f.resetAt > now && f.count >= MAX_FAILS;
};
/** Apunta el intento ANTES de comprobar la contraseña (si no, mil a la vez pasarían todos). giveBack() lo devuelve. */
export function takeTry(key, now = Date.now()) {
    let f = fails.get(key);
    if (!f || f.resetAt <= now) { f = { count: 0, resetAt: now + WINDOW_MS }; fails.set(key, f); }
    f.count += 1;
}
export const clearTries = (key) => { fails.delete(key); };
/** Contraseña nueva: se borran todos los fallos de esa cuenta. */
export const clearUser = (userId) => { for (const k of fails.keys()) if (k === `u:${userId}` || k.startsWith(`u:${userId}|`) || k === `pw:${userId}`) fails.delete(k); };

/** Entró bien: su conexión queda como conocida. Nunca lanza error (el inicio de sesión no depende de esto). */
export async function rememberLogin(userId, ip) {
    try {
        await pool.query(
            `INSERT INTO known_logins (user_id, source_hash) VALUES ($1, $2)
             ON CONFLICT (user_id, source_hash) DO UPDATE SET last_ok_at = NOW()`, [userId, print('ip', network(ip))]);
        await pool.query(
            `DELETE FROM known_logins WHERE user_id = $1 AND (last_ok_at < NOW() - make_interval(days => $2) OR source_hash IN (
                SELECT source_hash FROM known_logins WHERE user_id = $1 ORDER BY last_ok_at DESC OFFSET 20))`, [userId, KEEP_DAYS]);
    } catch (err) {
        console.error('⚠️ Equipo conocido no guardado:', err.message);
    }
}
