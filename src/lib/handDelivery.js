// Pedido con algo que entrega el equipo (pavos en la cuenta del cliente) y algo que sale solo (un regalo que espera sus 48 h):
// lo entregado a mano se marca aparte, con sus capturas (dic 2026). El pedido sigue en curso, deja de pedirle nada al equipo y
// pasa solo a «Entregado» cuando sale lo que falta. La marca es order_items.done_at.
import pool from '../db.js';
import { activationLinkText } from './activationLink.js';
import { finishOrder, missingOf } from './autoDelivery.js';
import { accountsLeft, accountsOf, addMessage, purgeAccess, stillOpen, withLockedOrder } from './chat.js';
import { notifyOrder } from './chatBus.js';
import { bold, lit } from './chatFormat.js';
import { notifyCustomer } from './chatNotice.js';
import { clubState } from './club.js';
import { isGift, tooLate } from './giftRules.js';
import { whatIsLeft } from './gifts.js';
import { offHoursInfo } from './hours.js';
import { CLUB_CODE_PRODUCT, directModes } from './paymentProof.js';
import { publicName } from './productNames.js';
import { tiktokCoins } from './tiktok.js';

const LIVE = ['queued', 'sending', 'processing'], OPEN = ['held', 'failed', 'cancelled'];
const itemsOf = async (orderId, db) => (await db.query(
    `SELECT id, product_id, name, quantity, done_at IS NOT NULL AS done, details->>'server' AS server, details->>'platform' AS platform
       FROM order_items WHERE order_id = $1 ORDER BY id`, [orderId])).rows;
/** El último intento de cada unidad. */
const rowsOf = async (orderId, db) => (await db.query(
    'SELECT DISTINCT ON (item_id, unit) id, item_id, unit, status, info FROM supplier_orders WHERE order_id = $1 ORDER BY item_id, unit, id DESC', [orderId])).rows;
const LIST = { ES: new Intl.ListFormat('es'), EN: new Intl.ListFormat('en') };
/** «800 V-Bucks y Pico ×2». En League of Legends, de qué servidor son: LAN y LAS son dos cuentas y pueden llevar los mismos RP. */
const named = (items, lang) => LIST[lang === 'EN' ? 'EN' : 'ES'].format(items.map((i) => `${lit(publicName({ id: i.product_id, name: i.name }, lang))}${
    /^lol-/.test(i.product_id) && /^LA[NS]$/.test(i.server ?? '') ? ` · ${i.server}` : ''}${i.quantity > 1 ? ` ×${i.quantity}` : ''}`));
/** Accesos que siguen guardados, como los pide accountsLeft. */
const accessesOf = async (orderId, db) => (await db.query("SELECT id, meta->>'item' AS item FROM order_messages WHERE order_id = $1 AND kind = 'access' AND secret_enc IS NOT NULL", [orderId]))
    .rows.map((m) => ({ ...m, id: Number(m.id) }));
/** ¿Falta que nos mande la cuenta de alguno de esos productos? */
async function needsAccount(orderId, items, db) {
    const of = (list) => accountsOf(list.map((i) => ({ ...i, id: i.product_id }))), need = of(items);
    return need.length > 0 && accountsLeft(need, await accessesOf(orderId, db), { all: of(await itemsOf(orderId, db)) }).left > 0;
}

/**
 * El equipo ya entregó esos productos a mano.
 * @param {number[]} ids líneas del pedido (order_items.id)
 * @param {{ stored?: { key: string, type: string }[], link?: string|null }} [o] stored: capturas ya guardadas · link: el del Nitro de prueba
 * @returns {Promise<{ why: 'status'|'item'|'auto', name?: string } | { again: true } | { names: string[], left: string[], delivered: boolean }>}
 *   auto: ese producto se está entregando solo · again: ya estaban marcados (se repitió el envío): no se hizo nada
 */
export async function handOver(orderId, ids, { stored = [], link = null } = {}) {
    const out = await withLockedOrder(orderId, pool, async (c, state) => {
        if (state?.status !== 'processing') return { why: 'status' };
        const items = await itemsOf(orderId, c), chosen = items.filter((i) => ids.includes(i.id));
        if (!chosen.length || chosen.length !== new Set(ids).size) return { why: 'item' };
        const now = chosen.filter((i) => !i.done);
        if (!now.length) return { again: true };
        const rows = await rowsOf(orderId, c), live = now.find((i) => rows.some((r) => r.item_id === i.id && LIVE.includes(r.status)));
        if (live) return { why: 'auto', name: live.name };
        const mine = now.map((i) => i.id);
        await c.query('UPDATE order_items SET done_at = NOW() WHERE id = ANY($1)', [mine]);
        // Lo que no salió solo y al final hizo el equipo: ningún «Reintentar» lo vuelve a pedir. (Lo que pasó a «Vía Cuenta» ya es otro producto.)
        await c.query(`UPDATE supplier_orders s SET status = 'manual', reason = NULL, finished_at = NOW(), updated_at = NOW()
                         FROM order_items i WHERE i.id = s.item_id AND i.product_id = s.product_id AND s.id = ANY($1)`,
            [rows.filter((r) => mine.includes(r.item_id) && OPEN.includes(r.status)).map((r) => r.id)]);
        const o = (await c.query("SELECT id, order_id, lang, proof_key, access_token, customer_seen_at, form_data->>'name' AS name FROM orders WHERE id = $1", [orderId])).rows[0];
        const lang = o.lang === 'EN' ? 'EN' : 'ES';
        if (o.proof_key) {
            if (link) await addMessage(orderId, { sender: 'admin', kind: 'text', body: activationLinkText(link, lang), meta: { activationLink: link } }, c);
            for (const s of stored) await addMessage(orderId, { sender: 'admin', kind: 'image', imageKey: s.key, imageType: s.type, meta: { delivery: true } }, c);
        }
        return { o: { ...o, lang }, now, wiped: await forget(orderId, items.map((i) => ({ ...i, done: i.done || mine.includes(i.id) })), c) };
    });
    const failed = (err) => console.error('❌ Entregado a mano (cierre):', err.message);
    if (out.again) await finishOrder(orderId).catch(failed); // la vez anterior se cortó antes de cerrarlo: repetirlo lo termina
    if (out.why || out.again) return out;
    notifyOrder(orderId);
    const { o, now, wiped } = out;
    if (o.proof_key) await tellRest(o, now, wiped).catch((err) => console.error('❌ Entregado a mano (aviso al cliente):', err.message));
    // La entrega y sus capturas ya están guardadas: si algo falla desde aquí no es un error de guardado (el panel las borraría).
    let end, left = [];
    try {
        await finishOrder(orderId); // era lo último que faltaba: pasa a «Entregado», con sus avisos
        end = (await pool.query('SELECT status FROM orders WHERE id = $1', [orderId])).rows[0]?.status;
        left = missingOf(await itemsOf(orderId, pool), await rowsOf(orderId, pool));
    } catch (err) { failed(err); }
    return { names: now.map((i) => i.name), left: left.map((i) => i.name), delivered: end === 'delivered' };
}

/** Ya no hace falta entrar a una cuenta: su acceso se borra, como al terminar el pedido. Los de otras cuentas que faltan (o un QR
 *  de TikTok) se quedan. Devuelve si se borró alguno. */
async function forget(orderId, items, c) {
    const as = (i) => ({ ...i, id: i.product_id }), open = stillOpen(items.map(as)), need = accountsOf(open), key = (a) => `${a.game}${a.server ?? ''}`, coins = open.some((i) => !i.done && tiktokCoins(i.id));
    if (!need.length && !coins) return await purgeAccess(orderId, c) > 0;
    // Monedas ya cargadas: ni su QR ni su código hacen falta, aunque se siga entrando a otra cuenta.
    if (!coins) await c.query("UPDATE order_messages SET secret_enc = NULL WHERE order_id = $1 AND kind = 'status' AND secret_enc IS NOT NULL", [orderId]);
    const over = accountsOf(items.map(as)).filter((a) => !need.some((b) => key(b) === key(a))).flatMap((a) => a.names);
    if (!over.length) return false;
    return (await c.query("UPDATE order_messages SET secret_enc = NULL WHERE order_id = $1 AND kind = 'access' AND secret_enc IS NOT NULL AND meta->>'item' = ANY($2)", [orderId, over])).rowCount > 0;
}

/** «Ya te entregamos X» y qué falta. Si ya no falta nada no se escribe: enseguida le llega el aviso de la entrega. */
async function tellRest(o, now, wiped) {
    const EN = o.lang === 'EN', rows = await rowsOf(o.id, pool), missing = missingOf(await itemsOf(o.id, pool), rows);
    if (!missing.length) return;
    // Los Robux de un Gamepass comprado todavía no están en su cuenta (igual que en autoDelivery.js → finishNow), y el link del Nitro caduca.
    const is = (mode) => (i) => directModes([i.product_id]).includes(mode), pass = now.filter(is('pass')), here = now.filter((i) => !pass.includes(i));
    const link = now.some(is('key')) && (await pool.query("SELECT 1 FROM order_messages WHERE order_id = $1 AND meta->>'activationLink' IS NOT NULL LIMIT 1", [o.id])).rowCount > 0;
    const text = [
        here.length ? `${EN ? '✅ *Already delivered:*' : '✅ *Ya te entregamos:*'} ${named(here, o.lang)}.${wiped ? (EN ? ' 🔒 We deleted the access you sent us.' : ' 🔒 Ya borramos el acceso que nos enviaste.') : ''}` : '',
        pass.length ? (EN ? `🎟️ *We bought your Gamepass* (${named(pass, o.lang)}): Roblox credits those Robux in *about 5 days*.` : `🎟️ *Ya compramos tu Gamepass* (${named(pass, o.lang)}): Roblox te acredita esos Robux en *unos 5 días*.`) : '',
        link ? (EN ? '🔗 The Nitro link is above in this chat and *is valid for 24 hours*: activate it as soon as you can.' : '🔗 El link del Nitro está arriba en este chat y *vale 24 horas*: actívalo apenas puedas.') : '',
        await restText(o, missing, rows, EN),
    ].filter(Boolean).join('\n\n');
    const said = await withLockedOrder(o.id, pool, async (c, state) => (state?.status === 'processing' // salió mientras tanto: ya le avisó la entrega
        ? addMessage(o.id, { sender: 'admin', kind: 'text', body: text, meta: { auto: 'hand_done' } }, c) : null));
    if (!said) return;
    notifyOrder(o.id);
    notifyCustomer(o, { text, fmt: true, auto: true, image: false }).catch((err) => console.error('❌ Aviso de chat al cliente:', err?.message || err));
}
/** Qué falta y qué va a pasar con eso. Lo que hace el equipo, lo que ya se está enviando y el regalo que espera, cada uno por su lado. */
async function restText(o, missing, rows, EN) {
    const last = (i) => rows.filter((r) => r.item_id === i.id && LIVE.includes(r.status)), what = (list) => bold(named(list, o.lang));
    // Si sale de la tienda antes de poder enviárselo, no se le promete (igual que en su página y en el panel).
    // Tampoco el que el panel ya rechazó por eso (si quizá le llegó, primero hay que saberlo).
    const never = (i) => rows.some((r) => r.item_id === i.id && ['held', 'failed'].includes(r.status) && !r.info?.check && (r.info?.slotLate || r.info?.late || r.info?.code === 'item_not_in_shop'));
    const gone = missing.filter((i) => isGift(i.product_id) && (never(i) || last(i).some((r) => r.info?.slotLate || tooLate(r.info ?? {}))));
    const hand = missing.filter((i) => !last(i).length && !gone.includes(i)), alone = missing.filter((i) => last(i).length && !gone.includes(i));
    const buys = alone.filter((i) => !isGift(i.product_id)), gifts = alone.filter((i) => isGift(i.product_id)), out = [];
    if (hand.length) {
        // ¿Falta una cuenta que nos tiene que mandar? El Club que puede ir con un código no la necesita.
        const crew = await clubState(o.id, missing.map((i) => i.product_id)), free = crew && crew.choice !== 'access' && (crew.option || crew.choice === 'code');
        const ask = await needsAccount(o.id, hand.filter((i) => !(free && i.product_id === CLUB_CODE_PRODUCT)), pool);
        // El Club que todavía no dijo cómo activar: le toca a él, no al equipo.
        const pick = !ask && crew?.option && !crew.choice && !crew.codeSent && hand.some((i) => i.product_id === CLUB_CODE_PRODUCT) && !(await accessesOf(o.id, pool)).length;
        const off = !ask && !pick && offHoursInfo(o.lang);
        out.push(EN ? `⏳ *Still to go:* ${what(hand)}. ${ask ? 'To continue we need your account access: your order page tells you which one.' : pick ? 'Choose on your order page how to activate your Crew: with a code or with your account.' : `We'll get to it${off ? ` ${bold(off.when)}, as soon as we open,` : ''} and let you know here.`}`
            : `⏳ *Aún falta:* ${what(hand)}. ${ask ? 'Para seguir necesitamos el acceso a tu cuenta: en la página de tu pedido dice cuál.' : pick ? 'Elige en la página de tu pedido cómo activar tu Club: con un código o con tu cuenta.' : `Seguimos con eso${off ? ` ${bold(off.when)}, apenas abramos,` : ''} y te avisamos aquí.`}`);
    }
    if (buys.length) out.push(EN ? `⏳ *Still to go:* ${what(buys)}. ${buys.length > 1 ? "They're on their" : "It's on its"} way: we'll let you know here.` : `⏳ *Aún falta:* ${what(buys)}. Ya ${buys.length > 1 ? 'van' : 'va'} en camino: te avisamos aquí.`);
    if (gone.length) {
        const many = gone.length > 1;
        out.push(EN ? `⚠️ ${what(gone)} may leave the shop before we can send ${many ? 'them' : 'it'}. Message us here: we'll choose another one or give you your money back.`
            : `⚠️ ${what(gone)} ${many ? 'pueden' : 'puede'} salir de la tienda antes de que podamos ${many ? 'enviártelos' : 'enviártelo'}. Escríbenos aquí: elegimos otro o te devolvemos tu dinero.`);
    }
    if (gifts.length) {
        const many = gifts.length > 1, it = many ? 'They go' : 'It goes', add = gifts.some((i) => last(i).some((r) => ['not_added', 'pending_acceptance'].includes(r.info?.friend)));
        const known = add ? null : await whatIsLeft(o, gifts.map((i) => i.id)).then(async (w) => (w && await w.claim() ? w.text : null)).catch(() => null);
        out.push(known ?? (EN ? `⏳ *Still to go:* ${what(gifts)}. ${add ? `${it} out on ${many ? 'their' : 'its'} own after *48 hours of friendship* in Fortnite. If you haven't added our accounts yet, your order page tells you which ones.` : `${it} out on ${many ? 'their' : 'its'} own as soon as Fortnite allows it: we'll let you know here.`}`
            : `⏳ *Aún falta:* ${what(gifts)}. ${many ? 'Salen solos' : 'Sale solo'} ${add ? 'al cumplir *48 horas de amistad* en Fortnite. Si aún no agregaste nuestras cuentas, en la página de tu pedido dice cuáles.' : 'apenas Fortnite lo permita: te avisamos aquí.'}`));
    }
    return out.join('\n\n');
}

/** Se marcó por error: vuelve a quedar por entregar. Las capturas y el mensaje de antes se quedan en el chat, y se le dice al
 *  cliente que aún falta (y, si hace falta, que mande otra vez su acceso, que se borró al marcarlo).
 *  El Club que ya fue con su código no se desmarca: el cliente ya lo tiene.
 *  @returns {Promise<{ why: 'status'|'item'|'code' } | { names: string[] }>} code: era solo ese Club */
export async function handBack(orderId, ids) {
    const out = await withLockedOrder(orderId, pool, async (c, state) => {
        if (state?.status !== 'processing') return { why: 'status' };
        const items = await itemsOf(orderId, c), byCode = (await clubState(orderId, items.map((i) => i.product_id), c))?.byCode;
        const now = items.filter((i) => i.done && ids.includes(i.id) && !(byCode && i.product_id === CLUB_CODE_PRODUCT)), mine = now.map((i) => i.id);
        if (!now.length) return { why: byCode && items.some((i) => i.done && ids.includes(i.id)) ? 'code' : 'item' };
        // Lo que no había salido solo (handOver lo cerró a esa misma hora) se puede volver a intentar.
        await c.query(`UPDATE supplier_orders s SET status = 'held', reason = 'Se había marcado como entregado y se deshizo.', updated_at = NOW()
                         FROM order_items i WHERE i.id = s.item_id AND i.order_id = $1 AND i.id = ANY($2) AND s.status = 'manual' AND s.finished_at = i.done_at`, [orderId, mine]);
        // Sus capturas (se guardaron a esa misma hora) ya no son las de la entrega: la reseña pública tomaría la equivocada.
        await c.query(`UPDATE order_messages m SET meta = m.meta - 'delivery' FROM order_items i
                        WHERE i.order_id = $1 AND i.id = ANY($2) AND m.order_id = $1 AND m.kind = 'image' AND m.created_at = i.done_at`, [orderId, mine]);
        await c.query('UPDATE order_items SET done_at = NULL WHERE id = ANY($1)', [mine]);
        const o = (await c.query('SELECT id, order_id, lang, proof_key, access_token, customer_seen_at FROM orders WHERE id = $1', [orderId])).rows[0];
        const text = o.proof_key ? await backText(o, now, c) : '';
        // La misma clave que «Ya te entregamos»: su página se actualiza y le llega el aviso igual.
        if (text) await addMessage(orderId, { sender: 'admin', kind: 'text', body: text, meta: { auto: 'hand_done' } }, c);
        return { names: now.map((i) => i.name), o, text };
    });
    if (out.why) return out;
    notifyOrder(orderId);
    if (out.text) notifyCustomer(out.o, { text: out.text, fmt: true, auto: true, image: false }).catch((err) => console.error('❌ Aviso de chat al cliente:', err?.message || err));
    return { names: out.names };
}
async function backText(o, items, c) {
    const EN = o.lang === 'EN', what = bold(named(items, o.lang)), ask = await needsAccount(o.id, items, c);
    return EN ? `🙏 *We spoke too soon:* we haven't delivered ${what} yet. ${ask ? "To load it we need your account access. If you had already sent it, it was deleted: please send it again from your order page." : "We'll get to it and let you know here."}`
        : `🙏 *Nos adelantamos:* todavía no te entregamos ${what}. ${ask ? 'Para hacerlo necesitamos el acceso a tu cuenta. Si ya lo habías enviado, se borró: envíalo otra vez desde la página de tu pedido.' : 'Seguimos con eso y te avisamos aquí.'}`;
}

/** El Club de ese pedido ya fue con su código (uno por cada Club): cuenta como entregado, aunque falte lo demás. Devuelve si con
 *  eso ya no falta nada. */
export async function clubDone(orderId) {
    await withLockedOrder(orderId, pool, async (c) => (await c.query(
        `UPDATE order_items SET done_at = NOW() WHERE order_id = $1 AND product_id = $2 AND done_at IS NULL
            AND (SELECT status FROM orders WHERE id = $1) = 'processing'
            AND (SELECT SUM(quantity) FROM order_items WHERE order_id = $1 AND product_id = $2)
                <= (SELECT COUNT(DISTINCT meta->>'clubCode') FROM order_messages WHERE order_id = $1 AND meta->>'clubCode' IS NOT NULL)`, [orderId, CLUB_CODE_PRODUCT])).rowCount
        && forget(orderId, await itemsOf(orderId, c), c)); // el acceso que mandó para el Club ya no hace falta
    const rows = await rowsOf(orderId, pool);
    return !rows.some((r) => LIVE.includes(r.status)) && !missingOf(await itemsOf(orderId, pool), rows).length;
}
/** Le mandamos su código y ahora prefiere que lo activemos con su cuenta: el Club vuelve a quedar por entregar. */
export const clubPending = (orderId) => pool.query('UPDATE order_items SET done_at = NULL WHERE order_id = $1 AND product_id = $2 AND done_at IS NOT NULL', [orderId, CLUB_CODE_PRODUCT]);
