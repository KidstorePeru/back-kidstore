// Panel de regalos de mentira, igual que dice su documentación (API v1): para las pruebas y para ver la web en tu computadora
// sin clave. No consulta a Fortnite ni envía nada. Se usa con KIDSTORE_API_URL=http://localhost:<puerto>.
//   const api = await startGiftApi({ port, secret, hookUrl });  api.players['Ana'] = { status: 'waiting_friendship', readyAt: … }
// Suelto:  node tests/regalosApi.mjs 3071   (clave: cualquiera que empiece por ks_test_ o ks_live_)
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { signGift } from '../src/lib/giftHook.js';

const H = 3600_000;
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z'));
export const OFFERS = {
    pico: 'v2:/aaaa000000000000000000000000000000000000000000000000000000000001',
    traje: 'v2:/aaaa000000000000000000000000000000000000000000000000000000000002',
    gesto: 'v2:/aaaa000000000000000000000000000000000000000000000000000000000003',
    hoy: 'v2:/aaaa000000000000000000000000000000000000000000000000000000000004',
};

export async function startGiftApi({ port = 0, secret = 'whsec_prueba', hookUrl = '' } = {}) {
    const api = {
        now: () => Date.now() + api.skew, skew: 0, secret, hookUrl, calls: [], orders: [], events: [], players: {}, requests: {}, cancelled: 0,
        /** Antes de contestar: ({ method, path, body }) => undefined | { status, json, headers } | 'cut' (corta sin responder) | 'cut-after' (hace el trabajo y no responde) */
        on: null, sendDelay: 0, me: null,
        /** Qué contesta GET /health: () => { status, json } | 'cut' (null = que todo va bien). */
        health: null,
        /** La foto del comprobante (sus bytes; null = no la da) · cancelar y reintentar solo los objetos que se le digan (false = como antes del 2026-12-25: el pedido completo). */
        receipt: null, partial: true,
        /** Como antes del 2026-12-27: sin la hora de cada objeto. */
        old: false,
        offers: [
            { offer_id: OFFERS.pico, name: 'Pico de ejemplo', type: 'Pico', price_vbucks: 800, days: 3 },
            { offer_id: OFFERS.traje, name: 'Traje de ejemplo', type: 'Traje', price_vbucks: 1500, days: 5 },
            { offer_id: OFFERS.gesto, name: 'Gesto de ejemplo', type: 'Gesto', price_vbucks: 500, days: 4 },
            { offer_id: OFFERS.hoy, name: 'Sale hoy', type: 'Mochila', price_vbucks: 400, days: 0.5 },
        ],
    };
    const fail = (status, code, message = code, details = {}, headers = {}) => ({ status, headers, json: { error: { code, message, details } } });
    const offer = (o) => ({ offer_id: o.offer_id, name: o.name, type: o.type, section: 'Destacados', image: 'https://fortnite-api.com/images/ejemplo.png', price_vbucks: o.price_vbucks,
        regular_price_vbucks: o.price_vbucks, price_cents: Math.round(o.price_vbucks * 1.3), currency: 'PEN', leaves_at: iso(o.leaves ??= api.now() + o.days * 24 * H) });

    /** Cómo está un jugador: en modo prueba lo decide su nombre; en modo real, `api.players`. */
    function player(name, platform, test) {
        const n = String(name || '').trim();
        const acc = (o) => [{ name: 'Tienda0001', friendship: 'complete', ready_at: null, problem: '', missing_vbucks: 0, ...o }], in30 = iso(api.now() + 30 * H);
        const by = !test ? (api.players[n] === undefined ? { status: 'ready' } : api.players[n]) : /noexiste/i.test(n) ? null : /repetido/i.test(n) ? { ambiguous: true } : /sinbot/i.test(n) ? { status: 'not_added' }
            : /espera/i.test(n) ? { status: 'waiting_friendship', readyAt: Date.parse(in30), friends: acc({ friendship: 'waiting', ready_at: in30 }) }
            : /sinpavos/i.test(n) ? { status: 'unavailable', owner: acc({ problem: 'vbucks', missing_vbucks: 800 }) } : /desconectada/i.test(n) ? { status: 'unavailable', owner: acc({ problem: 'disconnected' }) } : { status: 'ready', friends: acc({}) };
        if (!by || (by.platform && by.platform !== platform)) return null;
        if (by.ambiguous && platform === 'epic') return 'ambiguous';
        return { id: crypto.createHash('md5').update(`${platform}|${n.toLowerCase()}`).digest('hex'), name: by.name || n, platform, ...by };
    }
    /** Lo que el panel calcula de UN objeto, contando los que van antes en la cola: en qué está y a qué hora sale (null = ya
     *  puede, o no se sabe). `each`: lo fija la prueba ({ [offer_id]: { status, at } }) · `first`: salen ya, por otra cuenta. */
    function forecast(p, id, code) {
        const now = api.now(), left = p.readyAt > now ? p.readyAt : null, y = young(p);
        if (p.each?.[id]) return { at: null, ...p.each[id] };
        if (p.status === 'unknown') return { status: 'unknown', at: null };
        if (p.first?.includes(id) || code === '' || (p.status === 'waiting_friendship' && !left)) return { status: 'ready', at: null };
        if (p.status === 'unavailable' && code !== 'no_slots' && y && !(left && left <= y)) return { status: 'waiting_friendship', at: y };
        return { status: p.status, at: ['waiting_friendship', 'unavailable'].includes(p.status) ? left : null };
    }
    /** Lo que dice de todos juntos: si ninguno sale ya, lo del primero (del más caro al más barato); si una parte sale ya, lo del último. */
    function delivery(p, list) {
        const f = list?.length ? list : [forecast(p)], waits = f.filter((x) => x.status !== 'ready');
        const last = waits.reduce((a, x) => (!a || (a.at != null && (x.at == null || x.at > a.at)) ? x : a), null), part = !!last && waits.length < f.length, { status, at } = part ? last : f[0];
        const left = at ? Math.max(0, at - api.now()) : 0, time = `${Math.floor(left / H)} h ${Math.floor((left % H) / 60_000)} min`;
        // `owner`: las cuentas que agregó, con su problema (faltan pavos, hay que volver a vincularla…) · `needs`: lo que dice needs_owner
        return { status, needs_owner: p.needs ?? !!p.owner, friend_accounts: p.owner ?? p.friends ?? [], ready_at: iso(at), add_accounts: status === 'not_added' || p.full ? ['Tienda0001', 'Tienda0002'] : [],
            message: part ? (status === 'waiting_friendship' ? `Podemos enviarte una parte ahora y el resto en ${time}, cuando se cumplan las 48 horas de amistad.` : at ? `Podemos enviarte una parte ahora y el resto en ${time}.` : 'Podemos enviarte una parte ahora y el resto en cuanto sea posible.') : {
                ready: '¡Todo listo! Ya podemos enviarte tu regalo.',
                waiting_friendship: `Ya casi: Fortnite exige 48 horas de amistad antes de regalar. Podremos enviarlo en ${time}.`,
                pending_acceptance: 'Recibimos tu solicitud de amistad: la aceptamos en unos minutos y desde ahí cuentan 48 horas.',
                not_added: 'Agrega como amigo en Fortnite a una de estas cuentas: Tienda0001 o Tienda0002. Fortnite exige 48 horas de amistad antes de poder enviar regalos.',
                unavailable: at ? `Nuestras cuentas llegaron a su límite de regalos por ahora. Podremos enviarlo en ${time}.` : 'Ahora mismo no podemos enviarlo desde nuestras cuentas. Te lo enviaremos en cuanto sea posible.', unknown: 'Fortnite no respondió. Inténtalo en unos minutos.',
            }[status] };
    }
    const byPrice = (list) => [...list].sort((a, b) => b.price_vbucks - a.price_vbucks);
    /** Lo antes que podría salir si cada uno hiciera lo que le toca (los pavos no cuentan). `alone`: sin los regalos que van antes. */
    const earliest = (p, id, alone = false) => {
        const f = forecast(alone ? { ...p, each: null } : p, id);
        return f.at ?? (['not_added', 'pending_acceptance'].includes(f.status) ? api.now() + 48 * H : api.now());
    };
    /** Si ninguno de los objetos se puede enviar, el mensaje dice por qué. */
    function nothing(items) {
        const why = [...new Set(items.map((i) => (i.deliverable ? '' : i.reason)))];
        if (!items.length || why.includes('')) return null;
        if (why.length > 1) return 'Ahora mismo no podemos enviarte ninguno de esos objetos. Elige otros de la tienda.';
        const [one, many] = { not_in_shop: ['Ese objeto ya no está en la tienda de Fortnite.', 'Esos objetos ya no están en la tienda de Fortnite.'],
            leaves_before_delivery: ['Ese objeto sale de la tienda de Fortnite antes de que podamos enviártelo.', 'Esos objetos salen de la tienda de Fortnite antes de que podamos enviártelos.'],
            already_sent: ['Ese objeto ya se envió a este jugador.', 'Esos objetos ya se enviaron a este jugador.'], already_queued: ['Ese objeto ya está pedido para este jugador.', 'Esos objetos ya están pedidos para este jugador.'],
            already_owned: ['Este jugador ya tiene ese objeto.', 'Este jugador ya tiene esos objetos.'], gifts_disabled: Array(2).fill('Este jugador no acepta regalos: puede activarlos en los ajustes de su cuenta de Epic.') }[why[0]];
        return items.length > 1 ? many : one;
    }
    function find(body, test) {
        const platform = body.platform || 'epic';
        if (!['epic', 'psn', 'xbl'].includes(platform)) return fail(400, 'invalid_request', 'platform no es válido.');
        if (!body.player_name && !body.player_id) return fail(400, 'invalid_request', 'Falta player_name.');
        const p = player(body.player_name ?? body.player_id, platform, test);
        if (!p) return fail(404, 'player_not_found', `No hay ningún jugador que se llame ${body.player_name}. Revisa mayúsculas, espacios y símbolos.`);
        if (p === 'ambiguous') return fail(409, 'player_ambiguous', 'Hay varios jugadores con ese nombre: indica si es de PlayStation o Xbox.');
        return p;
    }

    /** Por qué espera un objeto, si no lo dicen ya la prueba (`api.code`) o el propio objeto. */
    const waitCode = (p) => (p.owner ? (p.owner.some((a) => a.problem === 'vbucks') ? 'no_vbucks' : 'account_unavailable')
        : { not_added: 'not_added', pending_acceptance: 'pending_acceptance', waiting_friendship: 'waiting_friendship', unavailable: 'no_slots' }[delivery(p).status] ?? '');
    /** Otra cuenta que agregó cumple sus 48 h antes de que se libere un envío: el panel espera a esa. */
    const young = (p) => { const at = Math.min(...(p.friends ?? []).filter((a) => a.friendship === 'waiting' && !a.problem).map((a) => Date.parse(a.ready_at))); return at < (p.readyAt ?? Infinity) ? at : null; };
    /** Cuándo lo intenta de nuevo, como el panel de verdad (desde el 2026-12-30): 30 s después de que una cuenta pueda, aunque falten días y
     *  contando los que van antes (`turn`); si no se sabe, en 15 min. Si para entonces ya no está en la tienda, 3 min antes de que salga. */
    const nextTry = (p, code, leaves, turn) => {
        const now = api.now(), at = code === 'no_slots' ? p.readyAt : code === 'waiting_friendship' ? (p.status === 'unavailable' ? young(p) : p.readyAt) : null, last = Date.parse(leaves ?? '') - 3 * 60_000;
        if (!code) return now;
        const next = Math.max(now + 60_000, at ? at + 30_000 : now + 15 * 60_000), own = next > last ? (last > now ? last : now + 60_000) : next;
        return turn < Date.parse(leaves ?? '') ? Math.max(own, turn + 30_000) : own;
    };
    const codeOf = (i, p) => i.waiting_code ?? api.code?.(i) ?? (p.each?.[i.offer_id]?.status === 'ready' ? '' : waitCode(p));
    /** `full`: con `delivery` y la hora de cada objeto en cola (GET /orders/{id}, POST /orders y el aviso de espera; la lista y los demás avisos no lo traen). */
    const view = (o, full = true) => {
        const { _p, _sig, ...rest } = o, p = _p(), wait = o.items.filter((i) => i.status === 'queued');
        return JSON.parse(JSON.stringify({ ...rest, items: o.items.map(({ _at, _fail, _told, _told_at, ...i }) => ({ ...i, ...(i.status === 'queued' ? { next_attempt_at: i.next_attempt_at ?? iso(nextTry(p, codeOf(i, p), i.leaves_at, forecast(p, i.offer_id, codeOf(i, p)).at)), ...(full && !api.old ? { ready_at: iso(forecast(p, i.offer_id, codeOf(i, p)).at) } : {}) } : {}),
            waiting_code: i.status === 'queued' ? codeOf(i, p) : '', error_code: i.error_code ?? '', sent_by_hand: !!i.sent_by_hand })), ...(full && wait.length ? { delivery: delivery(p, byPrice(wait).map((i) => forecast(p, i.offer_id, codeOf(i, p)))) } : {}) }));
    };
    const settle = (o) => {
        const s = o.items.map((i) => i.status), all = (x) => s.every((v) => v === x);
        o.status = all('sent') ? 'completed' : all('cancelled') ? 'cancelled' : s.some((v) => v === 'sending') || (s.includes('sent') && s.includes('queued')) ? 'processing'
            : s.includes('queued') ? 'queued' : s.includes('sent') ? 'partially_completed' : 'failed';
    };
    async function emit(type, o, item) {
        const event = { id: `evt_${crypto.randomBytes(16).toString('hex')}`, type, test: o?.test ?? true, created_at: iso(api.now()), data: o ? { order: view(o, type === 'order.item.waiting'), item: view(o, type === 'order.item.waiting').items.find((i) => i.id === item.id) } : {} };
        api.events.push(event);
        return api.deliver(event);
    }
    /** Manda un aviso firmado; devuelve el código con el que contestó la web. */
    api.deliver = async (event, { secret: s = api.secret, t, header } = {}) => {
        if (!api.hookUrl) return 0;
        const body = JSON.stringify(event);
        return fetch(api.hookUrl, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'KidStore-Signature': header ?? signGift(Buffer.from(body), s, t) } }).then((r) => r.status, () => 0);
    };
    api.ping = () => emit('ping');
    /** Un objeto termina (sent | failed | cancelled) o cambia; avisa como el panel de verdad. */
    api.finish = async (order, offerId, status, extra = {}) => {
        const o = typeof order === 'string' ? api.orders.find((x) => x.external_id === order) : order;
        const item = offerId ? o.items.find((i) => i.offer_id === offerId) : o.items[0];
        Object.assign(item, { status, waiting_reason: '', ...(status === 'sent' ? { sent_at: iso(api.now()), sent_from: 'Tienda0001', cancel_requested: false } : {}), ...(status === 'failed' ? { error: 'Fortnite rechazó el regalo: el jugador ya tiene este objeto.' } : {}), ...extra });
        settle(o);
        if (['sent', 'failed', 'cancelled'].includes(status) && !extra.quiet) await emit(`order.item.${status}`, o, item);
    };
    /** «order.item.waiting»: cuando un objeto queda en espera y, después, solo si cambia su motivo, su hora (5 minutos o más) o
     *  si hace falta el dueño. Devuelve cuántos mandó. */
    api.tellWaits = async () => {
        let n = 0;
        for (const o of api.orders) for (const i of o.items) {
            if (i.status !== 'queued') continue;
            const v = view(o), it = v.items.find((x) => x.id === i.id), now = { code: it.waiting_code, at: it.ready_at, owner: v.delivery.needs_owner }, had = i._told;
            if (!now.code || (o.test && had) || (had && had.code === now.code && had.owner === now.owner && (now.at === had.at || Math.abs(Date.parse(now.at) - Date.parse(had.at)) < 5 * 60_000))) continue;
            i._told = now; i._told_at = Date.now(); n++;
            await emit('order.item.waiting', o, i);
        }
        return n;
    };
    /** Lo que el panel haría solo: envía lo que ya se puede. */
    api.work = async () => {
        for (const o of api.orders) for (const i of o.items) {
            if (i.status !== 'queued' || api.now() < i._at) continue;
            const p = o._p();
            if (!o.test && forecast(p, i.offer_id).status !== 'ready') continue;
            if (o.test && /sinbot|sinpavos|desconectada/i.test(o.player.name)) continue;
            await api.finish(o, i.offer_id, i._fail ? 'failed' : 'sent', i._fail ? { error: 'Prueba: este regalo falla a propósito.' } : {});
        }
    };

    function handle(method, path, query, body, test) {
        if (method === 'GET' && path === '/me') return { status: 200, json: api.me ?? { shop: { name: 'Mi Tienda', contact: '999', currency: 'PEN', price_cents_per_100_vbucks: 130 }, key: { name: 'Mi web', test, used: { gifts: 0, vbucks: 0 } }, capacity: { accounts: 4, accepting_friends: 4, gifts_available_now: 17, vbucks: 14300 } } };
        if (method === 'GET' && path === '/accounts') return { status: 200, json: { accounts: [{ name: 'Tienda0001' }, { name: 'Tienda0002' }], friendship_hours: 48, instructions: 'Agrega como amigo a una de estas cuentas.' } };
        if (method === 'GET' && path === '/shop') return { status: 200, json: { updated_at: iso(api.now()), offers: api.offers.map(offer) } };
        if (method === 'POST' && path === '/customers/check') {
            const p = find(body, test);
            if (p.json) return p;
            const items = (body.offer_ids ?? []).slice(0, 20).map((id) => {
                const o = api.offers.find((x) => x.offer_id === id);
                if (!o) return { offer_id: id, deliverable: false, reason: 'not_in_shop' };
                const v = offer(o), from = earliest(p, id, false), ok = !v.leaves_at || Date.parse(v.leaves_at) > from;
                // `eligible`: por objeto, lo que diría Fortnite. Lo que ya se pidió o se envió lo sabe el panel.
                const has = (st) => api.orders.some((x) => x.test === test && x.player.id === p.id && x.items.some((i) => i.offer_id === id && st.includes(i.status)));
                const can = !body.check_eligibility ? null : has(['sent']) ? 'already_sent' : has(['queued', 'sending']) ? 'already_queued' : p.eligible?.[id] ?? (test && /yalotiene/i.test(p.name) ? 'already_owned' : 'ok');
                const no = can && !['ok', 'not_checked'].includes(can) ? can : ok ? '' : 'leaves_before_delivery';
                return { ...v, earliest_delivery_at: iso(from), deliverable: !no, ...(no ? { reason: no } : {}), ...(can ? { eligibility: can } : {}) };
            });
            const sells = byPrice(items.filter((i) => i.name && !['already_sent', 'already_queued', 'already_owned', 'gifts_disabled'].includes(i.reason))), msg = nothing(items);
            return { status: 200, json: { test, player: { id: p.id, name: p.name, platform: p.platform }, ...delivery(p, sells.map((i) => forecast(p, i.offer_id))), ...(msg ? { message: msg } : {}), items, checked_at: iso(api.now()) } };
        }
        if (method === 'POST' && path === '/orders') {
            if (!body.external_id || !Array.isArray(body.items) || !body.items.length || body.items.length > 20) return fail(400, 'invalid_request', 'Falta external_id o items.');
            if (new Set(body.items.map((i) => i.offer_id)).size !== body.items.length) return fail(400, 'invalid_request', 'Hay un objeto repetido.');
            const sig = JSON.stringify([String(body.player_name ?? body.player_id).toLowerCase(), body.platform || 'epic', body.items.map((i) => i.offer_id).sort()]);
            const old = api.orders.find((o) => o.external_id === body.external_id && o.test === test);
            if (old) return old._sig === sig ? { status: 200, json: view(old), headers: { 'Idempotent-Replayed': 'true' } } : fail(409, 'external_id_conflict', 'Ese número de pedido ya se usó para otra cosa.');
            const p = find(body, test);
            if (p.json) return p;
            const items = [], late = [];
            for (const it of body.items) {
                const o = api.offers.find((x) => x.offer_id === it.offer_id);
                if (!o) return fail(409, 'item_not_in_shop', 'Ese objeto ya no está en la tienda.', { offer_id: it.offer_id });
                const v = offer(o);
                if (it.expected_price_vbucks != null && it.expected_price_vbucks !== o.price_vbucks) return fail(409, 'price_changed', `El precio de ${o.name} cambió: ahora cuesta ${o.price_vbucks} pavos.`, { offer_id: o.offer_id, price_vbucks: o.price_vbucks });
                if (v.leaves_at && Date.parse(v.leaves_at) <= earliest(p, o.offer_id, true)) late.push(o.offer_id);
                items.push({ id: crypto.randomUUID(), offer_id: o.offer_id, name: o.name, image: v.image, price_vbucks: o.price_vbucks, price_cents: it.paid_cents ?? null, status: 'queued', error: '', waiting_reason: '', sent_at: null, sent_from: '',
                    leaves_at: v.leaves_at, cancel_requested: false, needs_check: test && /duda/i.test(p.name), ...(test && /duda/i.test(p.name) ? { waiting_code: 'epic_unavailable' } : {}), _at: api.now() + (test && /espera/i.test(p.name) ? 5 * 60_000 : api.sendDelay), _fail: test && /falla/i.test(p.name) });
            }
            if (late.length) return fail(409, 'cannot_deliver_in_time', 'El objeto sale de la tienda antes de que se pueda enviar (faltan las 48 horas de amistad).', { offer_ids: late, delivery: delivery(p) });
            const o = { id: crypto.randomUUID(), external_id: body.external_id, test, status: 'queued', player: { id: p.id, name: p.name, platform: p.platform }, items, created_at: iso(api.now()), _sig: sig, _p: () => { const q = player(body.player_name ?? p.name, p.platform, test); return q && q !== 'ambiguous' ? q : p; } };
            api.orders.push(o);
            return { status: 201, json: view(o) };
        }
        if (method === 'GET' && path === '/orders') {
            const list = api.orders.filter((o) => o.test === test && (!query.get('external_id') || o.external_id === query.get('external_id')));
            return { status: 200, json: { orders: [...list].reverse().map((o) => view(o, false)) } };
        }
        if (method === 'GET' && path === '/receipt' && api.receipt) {
            const list = (query.get('order_ids') || '').split(',').filter(Boolean).map((id) => api.orders.find((x) => x.id === id && x.test === test));
            if (!list.length || list.some((o) => !o)) return fail(404, 'not_found', 'No existe.', { order_id: 'x' });
            if (new Set(list.map((o) => o.player.id)).size > 1) return fail(409, 'different_players', 'Son de jugadores distintos.');
            if (list.some((o) => !o.items.some((i) => i.status === 'sent'))) return fail(409, 'not_sent', 'Todavía no se envió nada.');
            return { status: 200, bytes: api.receipt, headers: { 'Content-Type': 'image/jpeg' } };
        }
        const m = /^\/orders\/([^/]+)(?:\/(cancel|retry))?$/.exec(path);
        const o = m && api.orders.find((x) => x.id === m[1] && x.test === test);
        if (!o) return fail(404, 'not_found', 'No existe.');
        if (method === 'GET' && !m[2]) return { status: 200, json: view(o) };
        const named = (i) => !api.partial || !body.offer_ids || body.offer_ids.includes(i.offer_id);
        if (m[2] === 'cancel') {
            const queued = o.items.filter((i) => i.status === 'queued' && named(i)), sending = o.items.filter((i) => i.status === 'sending' && named(i));
            if (api.partial && body.offer_ids && !queued.length && !sending.length && o.items.some((i) => ['failed', 'cancelled'].includes(i.status) && named(i))) { for (const i of o.items) if (i.status === 'failed' && named(i)) i.status = 'cancelled'; settle(o); return { status: 200, json: { ...view(o), cancelled: 0, in_progress: 0 } }; }
            if (!queued.length && !sending.length) return fail(409, 'nothing_to_cancel', 'No hay nada que cancelar.');
            for (const i of queued) i.status = 'cancelled';
            for (const i of o.items) if (i.status === 'failed' && named(i)) i.status = 'cancelled'; // el panel cancela también los que ya fallaron
            for (const i of sending) i.cancel_requested = true;
            settle(o);
            for (const i of queued) void emit('order.item.cancelled', o, i);
            return { status: 200, json: { ...view(o), cancelled: queued.length, in_progress: sending.length } };
        }
        const failed = o.items.filter((i) => i.status === 'failed' && named(i));
        if (!failed.length) return fail(409, 'nothing_to_retry', 'No hay nada que reintentar.');
        for (const i of failed) Object.assign(i, { status: 'queued', error: '' });
        settle(o);
        return { status: 200, json: { ...view(o), retried: failed.length } };
    }

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://x'), chunks = [];
        for await (const c of req) chunks.push(c);
        const raw = Buffer.concat(chunks).toString();
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch { /* abajo */ }
        const key = String(req.headers.authorization || '').replace(/^Bearer /, '');
        const call = { method: req.method, path: url.pathname, query: url.searchParams, body, key };
        api.calls.push(call);
        const send = ({ status, json, bytes, headers = {} }) => { if (bytes) { res.writeHead(status, headers); return res.end(bytes); } res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers }); res.end(JSON.stringify(json)); };
        if (url.pathname === '/health') { const h = await api.health?.(call); return h === 'cut' ? req.socket.destroy() : send(h ?? { status: 200, json: { ok: true } }); } // sin clave
        if (!/^ks_(test|live)_/.test(key)) return send(fail(401, 'unauthorized', 'Falta la clave o no es válida.'));
        const special = await api.on?.(call);
        if (special === 'cut') return req.socket.destroy();
        if (special === 'cut-after') { handle(req.method, url.pathname, url.searchParams, body, /^ks_test_/.test(key)); return req.socket.destroy(); }
        if (special) return send(special);
        send(handle(req.method, url.pathname, url.searchParams, body, /^ks_test_/.test(key)));
    });
    await new Promise((r) => server.listen(port, '127.0.0.1', r));
    api.url = `http://127.0.0.1:${server.address().port}`;
    api.fail = fail;
    api.close = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
    api.reset = () => Object.assign(api, { skew: 0, calls: [], orders: [], events: [], players: {}, on: null, health: null, sendDelay: 0, me: null, receipt: null, partial: true, code: null, old: false, offers: api.offers.map(({ leaves: _l, ...o }) => o) });
    return api;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const api = await startGiftApi({ port: Number(process.argv[2]) || 3071, hookUrl: process.argv[3] || '' });
    api.sendDelay = 8_000;
    // Con una clave de prueba decide el nombre, igual que en el panel de verdad: noexiste, repetido, sinbot, espera, falla, sinpavos, desconectada, duda.
    setInterval(() => void api.tellWaits().then(api.work), 1_000);
    console.log(`Panel de regalos de mentira en ${api.url}${api.hookUrl ? ` · avisos a ${api.hookUrl}` : ''}`);
}
