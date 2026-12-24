// Activar / desactivar avisos push (dic 2026). Ver lib/push.js.
import pool from '../db.js';
import {
    pushReady, pushPublicKey, cleanSubscription, saveSubscription, removeSubscription,
    pushToAdminDevice, adminDeviceCount, adminDevices, removeAdminDevice, trackPath,
} from '../lib/push.js';

const audit = (action, detail) => pool.query('INSERT INTO admin_audit (action, detail) VALUES ($1, $2)', [action, JSON.stringify(detail)]).catch(() => {});
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const notReady = (res) => res.status(503).json({ success: false, error: 'Los avisos no están configurados en el servidor.' });
const badSub = (res) => res.status(400).json({ success: false, error: 'Este navegador no envió una suscripción válida.' });

export const pushKeyController = (req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ success: true, publicKey: pushPublicKey() });
};

/* ── Panel ──────────────────────────────────────────────────────────────── */

export const adminPushStatusController = async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, ready: pushReady(), publicKey: pushPublicKey(), devices: pushReady() ? await adminDeviceCount() : 0 });
    } catch (err) {
        console.error('❌ Avisos (panel) estado:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo leer el estado de los avisos.' });
    }
};

export const adminPushSubscribeController = async (req, res) => {
    if (!pushReady()) return notReady(res);
    const sub = cleanSubscription(req.body?.subscription);
    if (!sub) return badSub(res);
    try {
        const label = typeof req.body?.label === 'string' ? req.body.label : null;
        if (await saveSubscription(sub, { audience: 'admin', label })) audit('push_device_add', { label: String(label || '').slice(0, 60) });
        res.json({ success: true, devices: await adminDeviceCount() });
    } catch (err) {
        console.error('❌ Avisos (panel) activar:', err.message);
        res.status(500).json({ success: false, error: 'No se pudieron activar los avisos.' });
    }
};

export const adminPushUnsubscribeController = async (req, res) => {
    try {
        await removeSubscription(req.body?.endpoint, { audience: 'admin' });
        res.json({ success: true, devices: await adminDeviceCount() });
    } catch (err) {
        console.error('❌ Avisos (panel) desactivar:', err.message);
        res.status(500).json({ success: false, error: 'No se pudieron desactivar los avisos.' });
    }
};

export const adminPushTestController = async (req, res) => {
    if (!pushReady()) return notReady(res);
    try {
        const sent = await pushToAdminDevice(req.body?.endpoint, {
            title: '🔔 Avisos activos',
            body: 'Así te llegarán los pedidos nuevos, los pagos por verificar y los mensajes de los clientes.',
            url: '/admin', tag: 'test', test: true,
        });
        if (!sent) return res.status(404).json({ success: false, error: 'Este dispositivo no tiene los avisos activos. Actívalos de nuevo.' });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Avisos (panel) prueba:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo enviar el aviso de prueba.' });
    }
};

export const adminPushDevicesController = async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, devices: await adminDevices(String(req.query.me || '')) });
    } catch (err) {
        console.error('❌ Avisos (panel) equipos:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo cargar la lista de equipos.' });
    }
};

export const adminPushRemoveDeviceController = async (req, res) => {
    const id = req.params.id === 'all' ? 'all' : Number(req.params.id);
    if (id !== 'all' && !(Number.isInteger(id) && id > 0 && id <= 2_147_483_647)) return res.status(400).json({ success: false, error: 'Equipo no válido.' });
    try {
        const labels = await removeAdminDevice(id);
        for (const label of labels) audit('push_device_remove', { label });
        if (!labels.length && id !== 'all') return res.status(404).json({ success: false, error: 'Ese equipo ya no estaba en la lista.' });
        res.json({ success: true, removed: labels.length, devices: await adminDeviceCount() });
    } catch (err) {
        console.error('❌ Avisos (panel) quitar equipo:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo quitar el equipo.' });
    }
};

/* ── Cliente (página de su pedido) ──────────────────────────────────────── */

async function orderByAccessToken(token) {
    if (!TOKEN_RE.test(String(token || ''))) return null;
    const r = await pool.query('SELECT id, order_id, access_token, lang FROM orders WHERE access_token = $1', [token]);
    return r.rows[0] || null;
}

export const customerPushSubscribeController = async (req, res) => {
    if (!pushReady()) return notReady(res);
    const sub = cleanSubscription(req.body?.subscription);
    if (!sub) return badSub(res);
    try {
        const order = await orderByAccessToken(req.params.token);
        if (!order) return res.status(404).json({ success: false, error: 'Pedido no encontrado.' });
        const lang = req.body?.lang === 'EN' ? 'EN' : 'ES';
        await saveSubscription(sub, { audience: 'customer', orderId: order.id, lang });
        res.json({ success: true, url: trackPath(order.access_token) });
    } catch (err) {
        console.error('❌ Avisos (cliente) activar:', err.message);
        res.status(500).json({ success: false, error: 'No se pudieron activar los avisos.' });
    }
};

export const customerPushUnsubscribeController = async (req, res) => {
    try {
        const order = await orderByAccessToken(req.params.token);
        if (!order) return res.status(404).json({ success: false, error: 'Pedido no encontrado.' });
        await removeSubscription(req.body?.endpoint, { audience: 'customer', orderId: order.id });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Avisos (cliente) desactivar:', err.message);
        res.status(500).json({ success: false, error: 'No se pudieron desactivar los avisos.' });
    }
};
