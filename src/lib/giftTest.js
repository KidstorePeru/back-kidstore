// «Hacer la prueba» del panel (Entregas automáticas → Regalos de la tienda): con una clave de prueba recorre los casos de la
// sección «Modo prueba» de la documentación y dice si la web y el panel de regalos se entienden. No envía nada de verdad ni
// toca pedidos de clientes. Va de fondo (el caso «espera» tarda 5 minutos); el avance se guarda en supplier_config.
import crypto from 'node:crypto';
import pool from '../db.js';
import { giftCall, giftMode } from './giftApi.js';
import { hookSecrets } from './giftHook.js';
import { limaWhen } from './giftRules.js';

const KEY = 'gifts-test', LIMIT_MS = 9 * 60_000, H = 3600_000;
const nap = (ms) => new Promise((r) => { setTimeout(r, ms).unref?.(); });

const STEPS = {
    key: 'La clave de prueba funciona',
    shop: 'Se lee la tienda de hoy',
    noexiste: 'Un usuario que no existe se detecta antes de cobrar',
    sinbot: 'A quien no nos tiene de amigo se le dice qué cuenta agregar',
    espera: 'A quien le faltan horas de amistad se le dice cuándo llega',
    sinpavos: 'Si te faltan pavos, se te avisa a ti y no al cliente',
    listo: 'Un cliente listo puede comprar',
    pedido: 'Se crea un pedido',
    repetido: 'Repetir el mismo pedido no lo duplica',
    cancelar: 'Se cancela un regalo que aún no sale',
    enviado: 'El regalo sale solo (1 minuto)',
    falla: 'Un regalo que falla se detecta (1 minuto)',
    espera2: 'El que espera dice por qué y a qué hora sale',
    tarde: 'El que esperaba también sale (5 minutos)',
    avisos: 'Llegan los avisos firmados de tu panel',
};

export async function giftTestState(db = pool) {
    const v = (await db.query('SELECT value FROM supplier_config WHERE key = $1', [KEY])).rows[0]?.value;
    if (!v?.run) return null;
    // El servidor se reinició a mitad: esa prueba ya no va a terminar.
    if (v.state === 'running' && Date.now() - Date.parse(v.at) > LIMIT_MS + 60_000) v.state = 'stopped';
    return v;
}

/** @returns {Promise<{ run: string } | { why: 'mode'|'running' }>} `pace`: solo para las pruebas (acorta las esperas) */
export async function startGiftTest({ pace = 1 } = {}) {
    if (giftMode() !== 'test') return { why: 'mode' };
    const run = crypto.randomBytes(4).toString('hex'), at = new Date().toISOString();
    const v = { run, at, state: 'running', steps: Object.entries(STEPS).map(([id, text]) => ({ id, text, ok: null })) };
    // Dos toques a la vez: solo empieza una.
    const r = await pool.query(
        `INSERT INTO supplier_config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()
          WHERE supplier_config.value->>'state' IS DISTINCT FROM 'running' OR (supplier_config.value->>'at')::timestamptz < NOW() - make_interval(secs => $3) RETURNING key`,
        [KEY, JSON.stringify(v), (LIMIT_MS + 60_000) / 1000]);
    if (!r.rowCount) return { why: 'running' };
    const done = go(v, pace).catch((err) => { console.error('❌ Prueba de regalos:', err.message); v.state = 'stopped'; return keep(v); });
    return { run, done };
}
const keep = (v) => pool.query("UPDATE supplier_config SET value = $2, updated_at = NOW() WHERE key = $1 AND value->>'run' = $3", [KEY, JSON.stringify(v), v.run]);

async function go(v, pace) {
    const mark = async (id, ok, note = '') => { Object.assign(v.steps.find((s) => s.id === id), { ok, ...(note ? { note: String(note).slice(0, 300) } : {}) }); await keep(v); };
    const bad = (r) => (r.http === 0 ? 'Tu panel no respondió.' : r.message || `Error ${r.http}${r.code ? ` (${r.code})` : ''}.`);
    const name = (kind) => `${kind}KidStore`;
    const ref = (kind) => `PRUEBA-${v.run}-${kind}`;

    const me = await giftCall('GET', '/me');
    if (me.http !== 200) { await mark('key', false, bad(me)); v.state = 'done'; return keep(v); }
    await mark('key', me.data.key?.test === true, me.data.key?.test === true ? '' : 'Esa clave no es de prueba.');
    if (me.data.key?.test !== true) { v.state = 'done'; return keep(v); } // jamás con una clave real

    const shop = await giftCall('GET', '/shop'), offers = Array.isArray(shop.data.offers) ? shop.data.offers : [];
    // Uno que siga en la tienda más de 48 h: si no, los casos de «sin amistad» fallarían por la hora y no por la web.
    const offer = offers.find((o) => !o.leaves_at || Date.parse(o.leaves_at) - Date.now() > 50 * H);
    await mark('shop', offers.length > 0, offers.length ? `${offers.length} objetos.` : bad(shop));
    if (!offers.length) { v.state = 'done'; return keep(v); }
    const NOLONG = 'Hoy no hay ningún objeto que siga más de 48 horas en la tienda: repite la prueba otro día.';
    const any = offer ?? [...offers].sort((a, b) => Date.parse(b.leaves_at) - Date.parse(a.leaves_at))[0];

    const check = (kind) => giftCall('POST', '/customers/check', { player_name: name(kind), platform: 'epic', offer_ids: [any.offer_id] });
    const c1 = await check('noexiste');
    await mark('noexiste', c1.code === 'player_not_found', c1.message || bad(c1));
    const c2 = await check('sinbot');
    await mark('sinbot', c2.data.status === 'not_added' && c2.data.add_accounts?.length > 0, c2.data.message || bad(c2));
    const c3 = await check('espera');
    await mark('espera', c3.data.status === 'waiting_friendship' && !!Date.parse(c3.data.ready_at), c3.data.message || bad(c3));
    const c5 = await check('sinpavos'), alone = c5.data.status === 'unavailable' && c5.data.needs_owner === true;
    if (!alone) await mark('sinpavos', false, c5.http === 200 ? `Contestó «${c5.data.status}».` : bad(c5));
    const c4 = await check('listo');
    await mark('listo', c4.data.status === 'ready' && c4.data.items?.[0]?.deliverable === true, c4.data.message || bad(c4));

    const make = (kind) => giftCall('POST', '/orders', { external_id: ref(kind), player_name: name(kind), platform: 'epic', items: [{ offer_id: any.offer_id, expected_price_vbucks: any.price_vbucks }] });
    const good = await make('listo');
    await mark('pedido', good.http === 201 && !!good.data.id, good.http === 201 ? `Pedido ${ref('listo')}.` : bad(good));
    const twice = await make('listo');
    await mark('repetido', twice.http === 200 && twice.replayed && twice.data.id === good.data.id, twice.http === 200 ? '' : bad(twice));
    const fails = await make('falla'), waits = offer ? await make('espera') : null, stop = offer ? await make('sinbot') : null, poor = await make('sinpavos');
    if (stop) {
        const c = stop.data.id ? await giftCall('POST', `/orders/${stop.data.id}/cancel`, {}) : stop;
        await mark('cancelar', c.http === 200 && c.data.cancelled === 1, c.http === 200 ? '' : bad(c));
    } else await mark('cancelar', null, NOLONG);

    const pending = [['enviado', good, 'sent', 150], ['falla', fails, 'failed', 150], ['tarde', waits, 'sent', 420]].filter(([id, r]) => {
        if (r?.data.id) return true;
        void mark(id, r ? false : null, r ? bad(r) : NOLONG);
        return false;
    });
    // «order.item.waiting»: en espera, con su motivo y su hora. No es un fallo: el pedido sigue en la cola.
    const queued = async (r, code) => { const g = await giftCall('GET', `/orders/${r.data.id}`), item = g.data.items?.[0] ?? {}; return { ok: item.status === 'queued' && item.waiting_code === code, item, g }; };
    if (!waits?.data.id) await mark('espera2', waits ? false : null, waits ? bad(waits) : NOLONG);
    else {
        let w = await queued(waits, 'waiting_friendship');
        for (let i = 0; i < 4 && !w.ok; i++) { await nap(5_000 * pace); w = await queued(waits, 'waiting_friendship'); }
        await mark('espera2', w.ok && !!Date.parse(w.item.ready_at ?? ''), w.ok ? (w.item.ready_at ? `Sale ${limaWhen(w.item.ready_at)} (hora de Perú).` : 'No dice la hora.') : w.g.http === 200 ? `Está «${w.item.status}», con el motivo «${w.item.waiting_code}».` : bad(w.g));
    }
    const started = Date.now();
    while (pending.length) {
        await nap(10_000 * pace);
        for (const p of [...pending]) {
            const [id, r, want, limit] = p, g = await giftCall('GET', `/orders/${r.data.id}`), item = g.data.items?.[0];
            const end = ['sent', 'failed', 'cancelled'].includes(item?.status), late = Date.now() - started > limit * 1000 * pace;
            if (!end && !late) continue;
            pending.splice(pending.indexOf(p), 1);
            await mark(id, item?.status === want, item?.status === want ? item.error || '' : end ? `Terminó como «${item.status}». ${item.error || ''}` : 'Tardó más de lo que dice la documentación.');
        }
    }

    // Sin pavos no sale nunca: al final se cancela.
    if (poor.data.id) {
        const p = await queued(poor, 'no_vbucks'), c = await giftCall('POST', `/orders/${poor.data.id}/cancel`, {});
        if (alone) await mark('sinpavos', p.ok && p.g.data.delivery?.needs_owner === true && c.http === 200, p.ok ? (c.http === 200 ? 'El pedido espera, no se cancela ni se da por fallido.' : bad(c)) : p.g.http === 200 ? `Está «${p.item.status}», con el motivo «${p.item.waiting_code}».` : bad(p.g));
    } else if (alone) await mark('sinpavos', false, bad(poor));

    // Avisos: uno por cada objeto que quedó en espera y por cada uno que terminó.
    const want = [['listo', 'order.item.sent'], ['falla', 'order.item.failed'], ...(poor.data.id ? [['sinpavos', 'order.item.waiting']] : []),
        ...(offer ? [['sinbot', 'order.item.cancelled'], ['espera', 'order.item.waiting'], ['espera', 'order.item.sent']] : [])];
    let missing = want;
    for (let i = 0; i < 6 && missing.length; i++) {
        const got = (await pool.query('SELECT external_id, type FROM gift_events WHERE external_id LIKE $1', [`PRUEBA-${v.run}-%`])).rows;
        missing = want.filter(([kind, type]) => !got.some((e) => e.external_id === ref(kind) && e.type === type));
        if (missing.length) await nap(5_000 * pace);
    }
    await mark('avisos', !missing.length, !missing.length ? `${want.length} avisos.` : !hookSecrets().length
        ? 'Falta KIDSTORE_WEBHOOK_SECRET en el servidor. Los regalos funcionan igual, pero la web se entera más tarde.'
        : `Faltaron ${missing.length} de ${want.length}. Revisa en tu panel la dirección del aviso y su secreto.`);
    v.state = 'done'; v.finishedAt = new Date().toISOString();
    return keep(v);
}
