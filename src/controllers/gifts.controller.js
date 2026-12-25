// Regalos de la tienda de Fortnite con la API del panel del dueño (dic 2026, ver lib/gifts.js).
// POST /gift-check                      público: ¿le podemos enviar esos objetos? { player, platform, offers: [id], refresh } — ANTES de cobrar
// POST /orders/track/:token/gift        el cliente, en su pedido: en qué va su regalo. { refresh: true } = «ya los agregué»
// POST /webhooks/regalos                avisos firmados del panel de regalos (se registra en app.js, antes de leer los cuerpos)
// GET  /admin/gifts · PUT { on }        panel: estado e interruptor
// POST /admin/gifts/test                panel: recorrer los casos de prueba (solo con clave de prueba)
// GET  /admin/gifts/orders/:id?to=…     panel: ¿se puede cambiar ese pedido sin que el regalo salga igual? (no cambia nada)
// POST /admin/gifts/orders/:id/stop     panel: { row } = que ese regalo ya no salga solo; sin row, todos los del pedido
import pool from '../db.js';
import { badGiftKey, giftCall, giftMode, giftReady, onRailway } from '../lib/giftApi.js';
import { checkGiftSignature, hookSecrets } from '../lib/giftHook.js';
import { giftConfig } from '../lib/giftRules.js';
import { checkGift, giftForCustomer, giftKick, releaseGifts, stopGifts } from '../lib/gifts.js';
import { giftTestState, startGiftTest } from '../lib/giftTest.js';
import { network } from '../lib/network.js';
import { rowId } from '../lib/ids.js';
import { orderByToken } from './chat.controller.js';

const fail = (res, err, what) => {
    console.error(`❌ Regalos (${what}):`, err.message);
    if (!res.headersSent) res.status(500).json({ success: false, error: 'No se pudo completar. Inténtalo de nuevo.' });
};
const audit = (action, detail) => pool.query('INSERT INTO admin_audit (action, detail) VALUES ($1, $2)', [action, JSON.stringify(detail)]).catch(() => {});

/* ── Cliente ───────────────────────────────────────────────────────────────── */
export const giftCheckController = async (req, res) => {
    const { player, platform, offers = [], refresh } = req.body || {};
    if (typeof player !== 'string' || player.length > 100 || (platform != null && typeof platform !== 'string') || !Array.isArray(offers) || offers.length > 50 || offers.some((o) => typeof o !== 'string' || o.length > 120)) {
        return res.status(400).json({ success: false, error: 'Datos no válidos.' });
    }
    try {
        res.json({ success: true, ...(await checkGift({ player, platform, offers, refresh: refresh === true, ip: network(req.ip), buying: true })) });
    } catch (err) {
        // Nunca frena una compra: si no se puede comprobar, la tienda sigue como siempre.
        console.error('❌ Comprobación del regalo:', err.message);
        res.json({ success: true, enabled: false });
    }
};

export const customerGiftController = async (req, res) => {
    try {
        const order = await orderByToken(req.params.token);
        if (!order) return res.status(404).json({ success: false, error: 'Pedido no encontrado.' });
        res.json({ success: true, gift: await giftForCustomer(order, { refresh: req.body?.refresh === true, ip: network(req.ip) }) });
    } catch (err) {
        fail(res, err, 'página del cliente');
    }
};

/* ── Avisos del panel de regalos ───────────────────────────────────────────── */
let badNoted = 0;
/** Un aviso mal firmado casi siempre es un secreto mal copiado: el panel lo muestra. Como mucho se anota uno por minuto. */
function noteBad(why) {
    if (Date.now() - badNoted < 60_000) return;
    badNoted = Date.now();
    pool.query(`INSERT INTO supplier_config (key, value) VALUES ('gifts-hook', $1) ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()`,
        [JSON.stringify({ badAt: new Date().toISOString(), why })]).catch(() => {});
}

export const giftHookController = async (req, res) => {
    const sign = checkGiftSignature(req.body, req.get('KidStore-Signature'));
    if (sign === 'nosecret') return res.status(503).json({ success: false });
    if (sign !== 'ok') { noteBad(sign); return res.status(400).json({ success: false }); }
    let e = null;
    try { e = JSON.parse(req.body.toString('utf8')); } catch { /* abajo */ }
    if (!e || typeof e.id !== 'string' || !e.id || e.id.length > 80 || typeof e.type !== 'string') return res.status(400).json({ success: false });
    try {
        const ref = typeof e.data?.order?.external_id === 'string' ? e.data.order.external_id.slice(0, 120) : null, test = e.test === true;
        // Con varios regalos en el mismo pedido, cada aviso despierta solo al suyo (y a todos, si no se reconoce cuál es).
        const offer = typeof e.data?.item?.offer_id === 'string' ? e.data.item.offer_id.slice(0, 120) : null;
        // Lo que dice el aviso no se aplica: solo despierta al motor, que se lo pregunta al panel. Así da igual si llega
        // repetido, tarde o desordenado. Las dos cosas en una sola consulta: o quedan ambas o el panel lo vuelve a mandar.
        const r = await pool.query(
            `WITH fresh AS (INSERT INTO gift_events (id, type, test, external_id) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING RETURNING id),
                  mine AS (SELECT id, product_id FROM supplier_orders WHERE supplier = 'gift' AND (reference = $4 OR info->>'ref' = $4) AND simulated = $3 AND status NOT IN ('completed', 'queued'))
             UPDATE supplier_orders SET wake_at = NOW()
              WHERE id IN (SELECT id FROM mine WHERE product_id = $5 OR NOT EXISTS (SELECT 1 FROM mine WHERE product_id = $5)) AND EXISTS (SELECT 1 FROM fresh) RETURNING id`,
            [e.id, e.type.slice(0, 40), test, ref, offer]);
        res.json({ success: true });
        if (r.rowCount && giftReady()) giftKick();
    } catch (err) {
        fail(res, err, 'aviso recibido');
    }
};

/* ── Panel ─────────────────────────────────────────────────────────────────── */
let meCache = null;
async function aboutMe(fresh) {
    if (giftMode() === 'off') return null;
    if (!fresh && meCache && Date.now() - meCache.at < 60_000) return meCache.value;
    const r = await giftCall('GET', '/me', null, { timeoutMs: 8_000 });
    const cap = r.data.capacity ?? {};
    const value = r.http === 200
        ? { ok: true, shop: String(r.data.shop?.name ?? '').slice(0, 60), test: r.data.key?.test === true, centsPer100: Number(r.data.shop?.price_cents_per_100_vbucks) || null,
            accounts: Number(cap.accounts) || 0, giftsNow: Number(cap.gifts_available_now) || 0, vbucks: Number(cap.vbucks) || 0 }
        : { ok: false, error: r.http === 0 ? 'Tu panel de regalos no respondió. Inténtalo en un momento.' : r.message || `Tu panel de regalos contestó con un error (${r.http}).` };
    meCache = { at: Date.now(), value };
    return value;
}
/** Dirección para pegar en el panel de regalos. */
const hookUrl = (req) => `${process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : `${req.protocol}://${req.get('host')}`}/webhooks/regalos`;

export const getGiftsController = async (req, res) => {
    try {
        const [me, cfg, last, bad, test, live] = await Promise.all([
            aboutMe(req.query.fresh === '1'), giftConfig(),
            pool.query('SELECT type, test, received_at FROM gift_events ORDER BY received_at DESC LIMIT 1'),
            pool.query("SELECT value FROM supplier_config WHERE key = 'gifts-hook'"),
            giftTestState(),
            pool.query("SELECT COUNT(*)::int AS n FROM supplier_orders WHERE supplier = 'gift' AND status IN ('queued', 'sending', 'processing')"),
        ]);
        const l = last.rows[0], b = bad.rows[0]?.value;
        res.setHeader('Cache-Control', 'no-store');
        res.json({
            success: true, mode: giftMode(), badKey: badGiftKey(), ready: giftReady(), on: cfg.on, me, waiting: live.rows[0].n, test,
            hook: { url: hookUrl(req), secret: hookSecrets().length > 0, last: l ? { type: l.type, test: l.test, at: l.received_at } : null,
                bad: b?.badAt && (!l || Date.parse(b.badAt) > new Date(l.received_at).getTime()) ? { at: b.badAt, why: b.why } : null },
        });
    } catch (err) {
        fail(res, err, 'leer');
    }
};

export const putGiftsController = async (req, res) => {
    const { on } = req.body || {};
    if (typeof on !== 'boolean') return res.status(400).json({ success: false, error: 'Valor no válido.' });
    try {
        if (on) {
            if (!giftReady()) return res.status(409).json({ success: false, error: giftMode() === 'test' && onRailway()
                ? 'El servidor tiene la clave de prueba. Cámbiala por la real (ks_live_…) y vuelve a encenderlo.' : 'Falta la clave de tu panel de regalos en el servidor.' });
            const me = await aboutMe(true);
            if (!me?.ok) return res.status(409).json({ success: false, error: `No se encendió. ${me?.error ?? ''}`.trim() });
            if (!me.accounts) return res.status(409).json({ success: false, error: 'No se encendió: tu panel de regalos no tiene ninguna cuenta conectada.' });
        }
        await pool.query(`INSERT INTO supplier_config (key, value) VALUES ('gifts', $1) ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()`, [JSON.stringify({ on })]);
        audit('gifts.settings', { on });
        res.json({ success: true });
    } catch (err) {
        fail(res, err, 'interruptor');
    }
};

export const testGiftsController = async (req, res) => {
    try {
        const r = await startGiftTest();
        if (r.why) return res.status(409).json({ success: false, error: r.why === 'running' ? 'La prueba ya está en marcha.' : 'La prueba solo se hace con una clave de prueba (ks_test_…).' });
        audit('gifts.test', { run: r.run });
        res.json({ success: true, run: r.run });
    } catch (err) {
        fail(res, err, 'prueba');
    }
};

const MOVES = ['delivered', 'cancelled', 'refunded', 'rejected'];
export const orderGiftsController = async (req, res) => {
    const id = rowId(req.params.id), to = String(req.query.to || '');
    if (!id || !MOVES.includes(to)) return res.status(400).json({ success: false, error: 'Pedido no válido.' });
    try {
        res.setHeader('Cache-Control', 'no-store');
        res.json({ success: true, ...(await releaseGifts(id, { to, dry: true })) });
    } catch (err) {
        fail(res, err, 'mirar el pedido');
    }
};

export const stopGiftsController = async (req, res) => {
    const id = rowId(req.params.id), row = req.body?.row;
    if (!id || (row !== undefined && !Number.isSafeInteger(row))) return res.status(400).json({ success: false, error: 'Pedido no válido.' });
    try {
        const ids = row !== undefined ? [row] : (await pool.query("SELECT id FROM supplier_orders WHERE order_id = $1 AND supplier = 'gift' AND status IN ('queued', 'sending', 'processing') ORDER BY id", [id])).rows.map((r) => Number(r.id));
        const out = await stopGifts(id, ids);
        if (ids.length) audit('gifts.stop', { order: id, rows: ids, status: out.map((o) => o.status) });
        const error = out.find((o) => o.error)?.error;
        if (error) return res.status(409).json({ success: false, error });
        res.json({ success: true, stopped: out.length });
    } catch (err) {
        fail(res, err, 'detener');
    }
};
