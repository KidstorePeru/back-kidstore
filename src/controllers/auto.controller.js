// Entregas automáticas (dic 2026, ver lib/autoDelivery.js).
// POST /player-check               público: ¿existe ese jugador? (solo productos que se entregan solos)
// GET  /admin/auto                 panel: estado, saldo, juegos, paquetes y últimas compras
// PUT  /admin/auto                 panel: ajustes { paused, rate, minMargin, dailyLimitUsd, lowBalanceUsd }
// POST /admin/auto/test            panel: ¿nos deja comprar el proveedor? (compra vacía: no compra ni cobra nada)
// PUT  /admin/auto/games/:game     panel: { on, packs: { 'tokens-80': '<id del paquete>' | null } }
// POST /admin/auto/orders/:id/retry  panel: volver a intentar lo que no se compró o falló. { row } = solo esa; { row, uid, server } = con el ID corregido
// POST /admin/auto/orders/:id/target panel: { item, uid, server } = corregir el ID de un producto que aún no se compró (antes de confirmar el pago)
// POST /admin/auto/orders/:id/manual panel: { row } = esa recarga ya la hizo el equipo a mano
// Los tres botones de un pedido valen también para los regalos de la tienda de Fortnite (lib/gifts.js): ahí `uid` es el
// usuario, `server` su plataforma, y al reintentar pueden venir `force` (enviarlo aunque el pago no cubra el precio) y `accept`.
import pool from '../db.js';
import { supplierMode } from '../lib/eyad.js';
import { network } from '../lib/network.js';
import { rowId } from '../lib/ids.js';
import { AUTO_GAMES, suggestPackage, samePackage } from '../lib/autoProducts.js';
import {
    DEFAULTS, loadConfig, saveConfig, getPacks, catalogState, getBalance, testBuying, spentToday, checkPlayer, queueAutoDelivery, correctTarget, markManual,
} from '../lib/autoDelivery.js';
import { correctGift, queueGifts, retryGift, stopGift } from '../lib/gifts.js';
import { isGift } from '../lib/giftRules.js';

const fail = (res, err, what) => {
    console.error(`❌ Entregas automáticas (${what}):`, err.message);
    res.status(500).json({ success: false, error: 'No se pudo completar. Inténtalo de nuevo.' });
};
const audit = (action, detail) => pool.query('INSERT INTO admin_audit (action, detail) VALUES ($1, $2)', [action, JSON.stringify(detail)]).catch(() => {});

export const playerCheckController = async (req, res) => {
    const { product, uid, server } = req.body || {};
    if (typeof product !== 'string' || typeof uid !== 'string' || (server != null && typeof server !== 'string') || uid.length > 300) {
        return res.status(400).json({ success: false, error: 'Datos no válidos.' });
    }
    try {
        res.json({ success: true, ...(await checkPlayer({ product, uid, server, ip: network(req.ip) })) });
    } catch (err) {
        // Nunca frena una compra: si no se puede comprobar, la tienda sigue como siempre.
        console.error('❌ Comprobación del jugador:', err.message);
        res.json({ success: true, enabled: false });
    }
};

let balanceCache = null; // { at, value }
async function cachedBalance(fresh) {
    if (!fresh && balanceCache && Date.now() - balanceCache.at < 60_000) return balanceCache.value;
    balanceCache = { at: Date.now(), value: await getBalance() };
    return balanceCache.value;
}

export const getAutoController = async (req, res) => {
    try {
        const mode = supplierMode();
        const fresh = req.query.fresh === '1';
        const cfg = await loadConfig();
        const shown = Object.entries(AUTO_GAMES).filter(([id, g]) => !g.aside || cfg.games[id].on);
        // Los precios se leen de fondo (el proveedor puede tardar): el panel vuelve a preguntar mientras cargan.
        if (mode !== 'off') {
            const reads = shown.map(([, g]) => getPacks(g.api, { maxAgeMs: fresh ? 30_000 : 30 * 60_000 }));
            await Promise.race([Promise.all(reads), new Promise((r) => setTimeout(r, 1500))]);
        }
        const [balance, spent, recent] = await Promise.all([
            mode === 'off' ? { usd: null } : cachedBalance(fresh),
            spentToday(),
            pool.query(
                `SELECT s.id, s.order_id AS db_id, o.order_id, o.status AS order_status, o.form_data->>'name' AS customer, i.name AS product, s.product_id,
                        s.game, s.unit, i.quantity, s.user_id, s.server, s.player_name, s.package_name, s.status, s.reason, s.charged_usd, s.max_usd,
                        CASE WHEN s.supplier = 'gift' THEN COALESCE(s.info->>'ref', s.reference) ELSE s.reference END AS reference, s.supplier_order_id, s.supplier, s.info, s.simulated, s.created_at, s.finished_at,
                        NOT EXISTS (SELECT 1 FROM supplier_orders n WHERE n.item_id = s.item_id AND n.unit = s.unit AND n.id > s.id) AS last,
                        COALESCE(GREATEST(o.delivered_at, o.refunded_at) > s.created_at, FALSE) AS closed
                   FROM supplier_orders s JOIN orders o ON o.id = s.order_id JOIN order_items i ON i.id = s.item_id
                  ORDER BY s.id DESC LIMIT 40`),
        ]);
        const games = shown.map(([id, g]) => {
            const { packs, at, loading, error } = catalogState(g.api);
            const chosen = cfg.games[id].packs;
            return {
                id, name: g.name, on: cfg.games[id].on, loading, error, pricesAt: at,
                packs: packs || [],
                products: g.products.map((p) => {
                    const saved = chosen[p.slug] || null;
                    const live = saved && packs ? packs.find((x) => x.id === saved.id) : null;
                    return {
                        slug: p.slug, label: p.label, saved,
                        // Aviso si el paquete elegido desapareció o cambió de nombre en el proveedor.
                        changed: !!(saved && packs && !samePackage({ game: id, ...p }, live, saved.name)),
                        suggested: packs ? suggestPackage({ game: id, ...p }, packs)?.id ?? null : null,
                    };
                }),
            };
        });
        const { games: _g, ...settings } = cfg;
        res.setHeader('Cache-Control', 'no-store');
        res.json({
            success: true, mode, settings, defaults: DEFAULTS, balance: balance.usd, balanceError: balance.error || null, spentToday: spent, games,
            recent: recent.rows.map((r) => ({
                id: String(r.id), game: r.game, dbId: String(r.db_id), orderId: r.order_id, orderStatus: r.order_status, customer: r.customer, product: r.product,
                productId: r.product_id, unit: r.unit, quantity: r.quantity, uid: r.user_id, server: r.server, player: r.player_name,
                pack: r.package_name, status: r.status, reason: r.reason, charged: r.charged_usd == null ? null : Number(r.charged_usd),
                max: Number(r.max_usd), reference: r.reference, supplierId: r.supplier_order_id, simulated: r.simulated,
                createdAt: r.created_at, finishedAt: r.finished_at, last: r.last, supplier: r.supplier, gift: r.supplier === 'gift' ? r.info : null,
                closed: r.closed, // el pedido se entregó o se reembolsó después de pedirla (aunque luego se reabriera)
            })),
        });
    } catch (err) {
        fail(res, err, 'leer');
    }
};

export const testAutoController = async (req, res) => {
    if (supplierMode() === 'off') return res.status(409).json({ success: false, error: WHY.off });
    try {
        const r = await testBuying();
        audit('auto.test', { state: r.state, reason: r.reason });
        res.json({ success: true, ...r });
    } catch (err) {
        fail(res, err, 'prueba');
    }
};

// Límites de los ajustes: un error de tecleo no puede dejar comprar de más.
const RANGES = { rate: [2.5, 6], minMargin: [0, 0.6], dailyLimitUsd: [0, 500], lowBalanceUsd: [0, 200] };
const RANGE_NAMES = { rate: 'El tipo de cambio', minMargin: 'La ganancia mínima', dailyLimitUsd: 'El límite por día', lowBalanceUsd: 'El aviso de saldo' };

export const putAutoController = async (req, res) => {
    const body = req.body || {};
    const next = {};
    if (body.paused !== undefined) {
        if (typeof body.paused !== 'boolean') return res.status(400).json({ success: false, error: 'Valor no válido.' });
        next.paused = body.paused;
    }
    for (const [k, [min, max]] of Object.entries(RANGES)) {
        if (body[k] === undefined) continue;
        const n = body[k];
        if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max) {
            return res.status(400).json({ success: false, error: k === 'minMargin'
                ? `${RANGE_NAMES[k]} debe estar entre ${min * 100} % y ${max * 100} %.` : `${RANGE_NAMES[k]} debe estar entre ${min} y ${max}.` });
        }
        next[k] = Math.round(n * 1000) / 1000;
    }
    if (!Object.keys(next).length) return res.status(400).json({ success: false, error: 'No hay nada que guardar.' });
    try {
        // Se mezcla en la base (no se lee y reescribe): dos cambios a la vez no se pisan.
        await pool.query(
            `INSERT INTO supplier_config (key, value) VALUES ('main', $1)
             ON CONFLICT (key) DO UPDATE SET value = supplier_config.value || $1, updated_at = NOW()`, [JSON.stringify(next)]);
        audit('auto.settings', next);
        res.json({ success: true });
    } catch (err) {
        fail(res, err, 'ajustes');
    }
};

export const putAutoGameController = async (req, res) => {
    const id = req.params.game;
    const g = Object.hasOwn(AUTO_GAMES, id) ? AUTO_GAMES[id] : null;
    if (!g) return res.status(404).json({ success: false, error: 'Ese juego no está en las entregas automáticas.' });
    const { on, packs } = req.body || {};
    if ((on !== undefined && typeof on !== 'boolean') || (packs !== undefined && (typeof packs !== 'object' || packs === null || Array.isArray(packs)))) {
        return res.status(400).json({ success: false, error: 'Valor no válido.' });
    }
    try {
        const cfg = (await loadConfig()).games[id];
        const next = { on: on ?? cfg.on, packs: { ...cfg.packs } };
        if (packs) {
            const live = await getPacks(g.api, { maxAgeMs: 30 * 60_000 });
            if (!live) return res.status(503).json({ success: false, error: 'No se pudo leer el catálogo de EyadStore. Inténtalo en un momento.' });
            for (const p of g.products) {
                if (!Object.hasOwn(packs, p.slug)) continue;
                if (packs[p.slug] === null) { delete next.packs[p.slug]; continue; }
                const found = live.find((x) => x.id === packs[p.slug]);
                if (!found) return res.status(400).json({ success: false, error: `El paquete elegido para «${p.label}» ya no existe en EyadStore.` });
                if (/manual/i.test(found.fulfillment || '')) return res.status(400).json({ success: false, error: `«${found.name}» lo entregan a mano: no es automático.` });
                next.packs[p.slug] = { id: found.id, name: found.name };
            }
        }
        if (next.on && !Object.keys(next.packs).length) {
            return res.status(400).json({ success: false, error: 'Primero elige y guarda los paquetes de este juego.' });
        }
        await saveConfig(`game:${id}`, next);
        audit('auto.game', { game: id, on: next.on, packs: Object.fromEntries(Object.entries(next.packs).map(([k, v]) => [k, v.name])) });
        res.json({ success: true });
    } catch (err) {
        fail(res, err, 'juego');
    }
};

const WHY = {
    off: 'El servidor no tiene la clave de EyadStore.',
    paused: 'Las entregas automáticas están en pausa.',
    status: 'El pedido debe estar en «Pagado · por entregar».',
    row: 'Esa recarga ya cambió (está en curso, llegó o se hizo a mano). Revisa cómo quedó.',
    fix: 'Ese dato no es válido. Revísalo e inténtalo otra vez.',
    nothing: 'No hay nada que volver a intentar: ese juego está apagado, o la recarga ya está en curso o completada.',
};
const GIFT_WHY = {
    off: 'Los regalos automáticos están apagados: enciéndelos o envíalo a mano.', status: WHY.status, fix: 'Ese usuario no es válido: escríbelo tal como sale en Fortnite.',
    row: 'Ese regalo ya cambió: mira cómo quedó.', nothing: 'No hay ningún regalo que enviar: ya salió, está en camino o quedó para ti.', delivered: WHY.status,
};
/** ¿Esa fila (o ese producto) es un regalo de la tienda de Fortnite? */
const giftRow = async (id, row) => (await pool.query("SELECT 1 FROM supplier_orders WHERE id = $1 AND order_id = $2 AND supplier = 'gift'", [row, id])).rowCount > 0;
const giftItem = async (id, item) => isGift((await pool.query('SELECT product_id FROM order_items WHERE id = $1 AND order_id = $2', [item, id])).rows[0]?.product_id);
const oldNote = (n) => (n > 1
    ? `Ojo: ${n} unidades de este producto ya se habían enviado con el ID anterior. Esas no se pueden cambiar.`
    : 'Ojo: otra unidad de este producto ya se había enviado con el ID anterior. Esa no se puede cambiar.');
/** { uid, server } del cuerpo, o null si no tiene forma de dato. */
const readFix = ({ uid, server }) => (typeof uid !== 'string' || uid.length > 300 || (server != null && (typeof server !== 'string' || server.length > 20))
    ? null : { uid, server: server || null });

export const targetAutoController = async (req, res) => {
    const id = rowId(req.params.id), { item } = req.body || {}, fix = readFix(req.body || {});
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(item)) return res.status(400).json({ success: false, error: 'Pedido no válido.' });
    if (!fix) return res.status(400).json({ success: false, error: WHY.fix });
    try {
        const gift = await giftItem(id, item);
        const r = gift ? await correctGift(id, item, fix) : await correctTarget(id, item, fix);
        if (r.why && gift) return res.status(409).json({ success: false, error: r.reason || (r.why === 'status' ? 'Ese pedido ya se entregó o se reembolsó.' : GIFT_WHY[r.why]) });
        if (r.why) return res.status(409).json({ success: false, error: r.reason || (r.why === 'status' ? 'Ese pedido ya se entregó o se reembolsó.' : r.why === 'nothing' ? 'Ese producto no se entrega solo.' : WHY[r.why]) });
        audit('auto.target', { order: id, items: r.items, fix });
        res.json({ success: true, items: r.items, uid: r.uid, server: r.server, ...(r.oldId ? { note: oldNote(r.oldId) } : {}) });
    } catch (err) {
        fail(res, err, 'corregir el ID');
    }
};

export const retryAutoController = async (req, res) => {
    const id = rowId(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ success: false, error: 'Pedido no válido.' });
    // only: 'gifts' | 'buys' (sin row) = solo los regalos o solo las recargas · all: corregir también los demás regalos con ese mismo usuario
    const { row, uid, server, force, accept, only, all } = req.body || {};
    if (row !== undefined && !Number.isSafeInteger(row)) return res.status(400).json({ success: false, error: WHY.row });
    let fix = null;
    if (uid !== undefined) {
        fix = readFix({ uid, server });
        if (row === undefined || !fix) return res.status(400).json({ success: false, error: WHY.fix });
    }
    try {
        if (row !== undefined && await giftRow(id, row)) {
            const r = await retryGift(id, row, { fix, force: force === true, all: Array.isArray(all) ? all.filter(Number.isSafeInteger) : all === true, accept: Array.isArray(accept) ? accept.filter((a) => typeof a === 'string') : [] });
            if (r.ask) return res.status(409).json({ success: false, code: 'GIFT_ASK', ...r });
            if (r.why || !r.queued) return res.status(409).json({ success: false, error: [r.reason || GIFT_WHY[r.why] || GIFT_WHY.row, r.note].filter(Boolean).join(' ') });
            audit('gifts.retry', { order: id, row, ...(fix ? { fix } : {}), ...(force === true ? { force } : {}), ...(r.queued > 1 ? { gifts: r.queued } : {}) });
            return res.json({ success: true, queued: r.queued, held: 0, ...(r.note ? { note: r.note } : {}) });
        }
        let r = only === 'gifts' ? { why: 'nothing' } : await queueAutoDelivery(id, { retry: true, row: row ?? null, fix });
        if (row === undefined && only !== 'buys') {
            // Todo el pedido: también los regalos que aún no se pidieron (p. ej. se encendieron después de confirmar el pago).
            const g = await queueGifts(id, { retry: true });
            if (g.queued || g.held) r = { queued: g.queued + (r.queued || 0), held: g.held + (r.held || 0) };
            else if (only === 'gifts') r = { why: g.why, reason: GIFT_WHY[g.why] };
        }
        if (r.why) return res.status(409).json({ success: false, error: r.reason || WHY[r.why] || 'No se pudo reintentar.' });
        audit('auto.retry', { order: id, ...r, ...(row !== undefined ? { row } : {}), ...(fix ? { fix } : {}) });
        res.json({ success: true, queued: r.queued, held: r.held, ...(r.oldId ? { note: oldNote(r.oldId) } : {}) });
    } catch (err) {
        fail(res, err, 'reintento');
    }
};

export const manualAutoController = async (req, res) => {
    const id = rowId(req.params.id), row = req.body?.row;
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(row)) return res.status(400).json({ success: false, error: 'Pedido no válido.' });
    try {
        // Un regalo que todavía espera en la cola del panel: primero se detiene allá (si no, llegaría dos veces).
        if (await giftRow(id, row)) {
            const s = await stopGift(id, row);
            if (s.error && s.status !== 'gone' && s.status !== 'held') return res.status(409).json({ success: false, error: s.error });
        }
        if (!(await markManual(id, row))) return res.status(409).json({ success: false, error: WHY.row });
        audit('auto.manual', { order: id, row });
        res.json({ success: true });
    } catch (err) {
        fail(res, err, 'hecha a mano');
    }
};
