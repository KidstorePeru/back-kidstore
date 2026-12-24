// Seguridad del panel: aviso de quién entra y registro de movimientos. Solo lo llama el servidor del front (x-admin-key).
import { isIP } from 'node:net';
import pool from '../db.js';
import { cleanLine } from '../lib/cleanText.js';
import { pushToAdmins } from '../lib/push.js';
import { adminLoginEmail } from '../emails/templates.js';
import { sendTeamMail } from './email.controller.js';

const sent = new Map(); // aviso -> instante: el mismo no llena la bandeja
const GAP = { login: 10 * 60_000, blocked: 60 * 60_000, stolen: 60 * 60_000, inside: 60 * 60_000 };
function firstTime(key, gap) {
    const now = Date.now();
    for (const [k, t] of sent) if (now - t > GAP.blocked) sent.delete(k);
    if (now - (sent.get(key) || 0) < gap) return false;
    sent.set(key, now);
    return true;
}

/**
 * Entró un equipo nuevo al panel, o alguien agotó los intentos (`blocked`). Con `knowsPassword`, los agotó en el código de 6
 * cifras: ya sabe la contraseña. Con `inside`, los agotó al pedir el código de los respaldos: ya está dentro, con una sesión
 * abierta. Los dos piden cambiar la contraseña y van con su propio límite: que antes hubiera alguien probando contraseñas no
 * puede taparlos.
 */
export const loginAlertController = async (req, res) => {
    const { kind } = req.body;
    if (kind !== 'login' && kind !== 'blocked') return res.status(400).json({ success: false, error: 'Aviso no válido.' });
    const ip = isIP(String(req.body.ip || '')) ? String(req.body.ip) : '';
    const device = cleanLine(req.body.device, 60);
    const inside = kind === 'blocked' && req.body.inside === true;
    const stolen = kind === 'blocked' && !inside && req.body.knowsPassword === true;
    try {
        await pool.query('INSERT INTO admin_audit (action, detail) VALUES ($1, $2)', ['admin_login', JSON.stringify({ kind, ip, device, ...(stolen ? { knowsPassword: true } : {}), ...(inside ? { inside } : {}) })]);
    } catch (err) {
        console.error('❌ Acceso al panel no anotado:', err.message); // el correo sale igual
    }
    // Se responde ya: entrar al panel no espera al correo ni depende de él.
    res.json({ success: true });
    const what = inside ? 'inside' : stolen ? 'stolen' : kind;
    if (!firstTime(what === 'login' ? `login|${ip}|${device}` : what, GAP[what])) return;
    const at = [device, ip && `IP ${ip}`].filter(Boolean).join(' · ') || 'No sabemos desde dónde';
    await Promise.allSettled([
        sendTeamMail(adminLoginEmail({ kind: what, ip, device })),
        pushToAdmins(inside
            ? { title: '🚨 Alguien dentro de tu panel no sabe la contraseña', body: `${at}. Quiso ver el código que abre tus respaldos y no pudo. Si no fuiste tú, cambia ADMIN_PASSWORD en Railway ahora.`, url: '/admin?tab=seguridad', tag: 'admin-inside', urgent: true }
            : stolen
            ? { title: '🚨 Alguien sabe tu contraseña: cámbiala ya', body: `${at}. No entró: falló el código de 6 cifras. Cambia ADMIN_PASSWORD en Railway ahora.`, url: '/admin?tab=seguridad', tag: 'admin-password', urgent: true }
            : kind === 'blocked'
            ? { title: '🚨 Prueban contraseñas en tu panel', body: `${at}. Bloqueamos ese equipo un rato: nadie entró.`, url: '/admin?tab=seguridad', tag: 'admin-login' }
            : { title: '🔐 Entraron a tu panel desde un equipo nuevo', body: `${at}. Si no fuiste tú, cambia la contraseña ya.`, url: '/admin?tab=seguridad', tag: 'admin-login', urgent: true }),
    ]).then((all) => all.forEach((r) => { if (r.status === 'rejected') console.error('❌ Aviso de acceso al panel:', r.reason?.message || r.reason); }));
};

/** Últimos movimientos, del más nuevo al más antiguo. ?limit=50&before=<id>
 *  Los cierres de chat y las recargas se guardaron con el número interno del pedido, que en el panel no se puede buscar:
 *  aquí se les añade `detail.order_id`, el que ve el cliente. */
export const auditController = async (req, res) => {
    const limit = Math.min(Math.max(Math.floor(Number(req.query.limit)) || 50, 1), 200);
    const before = Number(req.query.before);
    try {
        const r = await pool.query(
            `SELECT a.id, a.action, CASE WHEN o.id IS NULL THEN a.detail ELSE jsonb_build_object('order_id', o.order_id) || a.detail END AS detail, a.created_at AS at
               FROM (SELECT * FROM admin_audit WHERE id < $1 ORDER BY id DESC LIMIT $2) a
               LEFT JOIN orders o ON o.id = substring(
                    CASE WHEN a.action = 'chat_state' THEN a.detail->>'orderId'
                         WHEN a.action IN ('auto.target', 'auto.retry', 'auto.manual') THEN a.detail->>'order' END FROM '^[0-9]{1,9}$')::int
              ORDER BY a.id DESC`,
            [Number.isInteger(before) && before > 0 ? Math.min(before, 2_147_483_647) : 2_147_483_647, limit + 1]);
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, entries: r.rows.slice(0, limit), hasMore: r.rows.length > limit });
    } catch (err) {
        console.error('❌ Registro del panel:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo cargar el registro.' });
    }
};
