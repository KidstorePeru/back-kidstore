// Regalos de la tienda diaria de Fortnite (dic 2026): también se pagan con captura y se siguen por el chat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { productGroup, proofFlowKeyFor, deliveryKind, netInviteKind, orderGroup, needsAccess } from '../src/lib/paymentProof.js';
import { addAutoMessage, autoText, read } from './mensajes.mjs';
import { itemGame } from '../src/lib/reviewGames.js';
import { orderStatusEmail } from '../src/emails/templates.js';
import { deliveredExtras } from '../src/lib/netInvite.js';

const OFFER = 'v2:/17fe9b7908485ae800e611cbff3108d419b46d243de656a1678d62ebf1431087';

test('un objeto de la tienda (código de oferta de Epic) va por su propio interruptor', () => {
    assert.equal(productGroup(OFFER), 'fntienda');
    assert.equal(proofFlowKeyFor(OFFER), 'flow:comprobante:tienda');
    assert.equal(productGroup('v2:/'), null);
    assert.equal(productGroup('v2:/zz-no-hex'), null);
});

test('se entrega como regalo (sin contraseña), igual que los pases', () => {
    assert.equal(deliveryKind([OFFER]), 'gift');
    assert.equal(deliveryKind([OFFER, 'pase-batalla']), 'gift');
    assert.equal(deliveryKind([OFFER, 'pavos-800']), 'access'); // con acceso a la cuenta se entrega todo
    assert.equal(needsAccess(deliveryKind([OFFER])), false);
    assert.equal(orderGroup([OFFER]), 'fntienda');
});

test('los mensajes del chat no le llaman "pase" a un regalo de la tienda', () => {
    const shop = autoText('confirmed', { kind: 'gift', group: 'fntienda', epicId: 'JugadorX' });
    assert.match(shop, /Te enviaremos lo que elegiste de la tienda como regalo a tu Epic ID «JugadorX»/);
    assert.doesNotMatch(shop, /pase\b/);
    assert.match(autoText('confirmed', { kind: 'gift', group: 'pases' }), /Te enviaremos tu pase como regalo dentro de Fortnite/);
    assert.match(autoText('confirmed', { kind: 'gift', group: 'mixed' }), /Te enviaremos tu pedido como regalo/);
    assert.match(autoText('confirmed', { kind: 'gift', group: 'fntienda', lang: 'EN' }), /We'll send what you picked from the shop as a gift/);
    assert.match(autoText('delivered', { kind: 'gift', group: 'fntienda' }), /Ya te enviamos tu regalo\. Acéptalo en Fortnite\./);
});

test('regalos: el chat nombra lo que compró; con 3 o más, repetidos o nombres larguísimos, dice cuántos', () => {
    const say = (key, items, lang) => autoText(key, { kind: 'gift', group: 'fntienda', epicId: 'JugadorX', items, lang });
    assert.match(say('confirmed', ['Kim K  festiva']), /Te enviaremos Kim K festiva como regalo a tu Epic ID «JugadorX»/);
    assert.match(say('confirmed', ['Kim K festiva', 'Santabrina']), /Te enviaremos Kim K festiva y Santabrina como regalo/);
    assert.match(say('confirmed', ['A', 'B', 'C']), /lo que elegiste \(3 productos\)/);
    assert.match(say('confirmed', ['A', 'A']), /lo que elegiste \(2 productos\)/);
    assert.match(say('confirmed', ['x'.repeat(61)]), /lo que elegiste de la tienda/);
    assert.match(say('confirmed', ['A', 'B'], 'EN'), /We'll send A and B as a gift to your Epic ID "JugadorX"/);
    assert.match(say('delivered', ['Kim K festiva']), /Ya te enviamos Kim K festiva\. Acepta el regalo en Fortnite\./);
    assert.match(say('delivered', ['A', 'B', 'C']), /Ya te enviamos tus 3 regalos\. Acéptalos en Fortnite\./);
    assert.match(say('delivered', ['A', 'B', 'C'], 'EN'), /We sent you your 3 gifts\. Accept them in/);
});

// Pedido completo con una base simulada: devuelve el texto que se guarda en el chat.
async function chatText(key, ids, { codeSent = false, lang = 'ES' } = {}) {
    let body = null;
    await addAutoMessage(1, key, { query: async (sql, params) => {
        if (/FROM orders o/.test(sql)) return { rows: [{ order_id: 9, lang, name: 'Ana', epic_id: 'JugadorX', uid: '', link: '', products: ids, details: [], names: ids.map((id) => ({ id, name: `«${id === OFFER ? 'Kim K festiva' : id}»`, qty: 1 })) }] };
        if (/code_sent/.test(sql)) return { rows: [{ choice: codeSent ? 'club_code' : null, code_sent: codeSent, code_last: true }] };
        if (/AS trouble/.test(sql)) return { rows: [{ trouble: false }] };
        if (/INSERT INTO order_messages/.test(sql)) body = params.find((x) => typeof x === 'string' && x.length > 60);
        return { rows: [{ id: 1, created_at: new Date() }] };
    } }, { shot: 1 });
    return read(body);
}

test('regalo junto a productos de otros juegos: solo se llama regalo a lo que va como regalo', async () => {
    const mix = [OFFER, 'usuario-400-robux'];
    const paid = await chatText('confirmed', mix), done = await chatText('delivered', mix), en = await chatText('delivered', mix, { lang: 'EN' });
    assert.match(paid, /Te enviaremos «Kim K festiva» como regalo/);
    assert.match(paid, /Lo demás de tu pedido va aparte: te avisamos aquí\./);
    assert.match(done, /Ya te enviamos «Kim K festiva»\. Acepta el regalo en Fortnite; arriba/);
    assert.match(done, /Lo demás de tu pedido también está entregado\./);
    assert.match(en, /The rest of your order was delivered too\./);
    for (const t of [paid, done, en]) assert.doesNotMatch(t, /robux/i);
    assert.doesNotMatch(await chatText('delivered', [OFFER]), /Lo demás/);
});

test('Diamantes de cada día: el aviso de entrarlos a recoger llega también en pedidos con varios productos', async () => {
    const ask = /Free Fire: entra al juego cada día para recoger los Diamantes de tu tarjeta\./;
    for (const ids of [['ff-pase-booyah', 'ff-tarjeta-semanal'], ['ff-tarjeta-mensual', 'ff-341-diamantes'], [OFFER, 'ff-tarjeta-semanal']]) assert.match(await chatText('delivered', ids), ask, ids.join());
    assert.match(await chatText('delivered', ['ff-pase-booyah', 'ff-tarjeta-semanal'], { lang: 'EN' }), /log in every day to collect your membership Diamonds/);
    assert.match(await chatText('delivered', ['ff-pase-booyah', 'ff-tarjeta-semanal']), /tarjeta\.\n\n¡Gracias por comprar en KidStore! 💜$/); // las gracias, al final
    assert.match(await chatText('delivered', ['ml-pase-semanal', 'ml-86-diamantes']), /Mobile Legends: entra al juego cada día/);
    const one = await chatText('delivered', ['ff-tarjeta-semanal']), two = await chatText('delivered', ['ff-tarjeta-semanal', 'ff-tarjeta-mensual']);
    assert.match(one, /Tu tarjeta ya está activa en tu cuenta de Free Fire: entra al juego cada día/);
    assert.match(two, /Tus tarjetas de Free Fire ya están activas: entra al juego cada día/);
    for (const t of [one, two, await chatText('delivered', ['ff-pase-booyah'])]) assert.doesNotMatch(t, ask); // no lo repite
    assert.doesNotMatch(await chatText('confirmed', ['ff-pase-booyah', 'ff-tarjeta-semanal']), ask);
    assert.match(await chatText('confirmed', ['ff-tarjeta-semanal', 'ff-tarjeta-mensual']), /tus tarjetas de Free Fire/);
});

test('Club entregado con código junto a otros productos: dice que todo llegó y recuerda el código', async () => {
    const both = await chatText('delivered', ['pavos-800', 'club-turquia'], { codeSent: true });
    assert.match(both, /Tu pedido ya fue entregado/);
    assert.match(both, /Ya borramos el acceso/);
    assert.match(both, /Tu código del Club está arriba en este chat\. Canjéalo aquí 👇\nhttps:\/\/www\.kidstoreperu\.net\/club\n/);
    assert.doesNotMatch(both, /⚡/); // con el código por canjear no se le invita a comprar otro
    const alone = await chatText('delivered', ['club-turquia', 'lattices-100'], { codeSent: true });
    assert.match(alone, /Tu código del Club de Fortnite está arriba/);
    assert.doesNotMatch(alone, /borramos el acceso/); // nunca nos dio su cuenta
});

test('mensaje de entrega: invita a la web automática con lo que toca, sin prometer precios, y los mensajes son cortos', () => {
    const PAGE = { gift: 'store', pavos: 'pavos', packs: 'packs', club: 'club' };
    const KIND = { gift: ['gift', 'fntienda'], pavos: ['access', 'pavos'], packs: ['access', 'paquetes'], club: ['access', 'club'] };
    for (const [invite, page] of Object.entries(PAGE)) for (const lang of ['ES', 'EN']) {
        const [kind, group] = KIND[invite];
        const o = { kind, group, name: 'Ana', items: ['Kim K festiva'], shot: 1, lang };
        const t = autoText('delivered', { ...o, invite });
        assert.ok(t.includes(` 👇\nhttps://www.kidstoreperu.net/${page}\n`), `${invite} ${lang}`); // completo y solo en su línea
        assert.equal(t.split('kidstoreperu.net').length, 2);
        assert.match(t, lang === 'EN' ? /Thanks for shopping at KidStore! 💜$/ : /¡Gracias por comprar en KidStore! 💜$/); // las gracias, al final
        assert.doesNotMatch(t, /al instante|más barato|lo mismo que|instantly|cheaper|same price|undefined|null/);
        assert.ok(t.split(/\s+/).length <= 65, `${invite} ${lang}: ${t.split(/\s+/).length} palabras`);
        assert.doesNotMatch(autoText('delivered', o), /kidstoreperu\.net/); // sin invitación no se le manda a ningún lado
        assert.doesNotMatch(autoText('confirmed', { ...o, invite }), /kidstoreperu\.net/);
    }
    assert.match(autoText('delivered', { kind: 'access', group: 'club', invite: 'club' }), /No compres otro antes: perderías el nuevo/);
    const code = autoText('delivered', { kind: 'access', group: 'club', clubCode: true, invite: 'club' });
    assert.doesNotMatch(code, /renuévalo/); // con código pendiente nunca se le invita a comprar otro
    const gift = autoText('confirmed', { kind: 'gift', group: 'fntienda', epicId: 'JugadorX', items: ['Kim K festiva'] });
    for (const x of ['KIDSTORE0001 al KIDSTORE0020', '48 h', '«Recibir regalos»']) assert.ok(gift.includes(x), x);
    assert.ok(gift.split(/\s+/).length <= 52, `${gift.split(/\s+/).length} palabras`);
});

test('la reseña de un regalo de la tienda cuenta para Fortnite', () => {
    assert.equal(itemGame(OFFER), 'fortnite');
});

// Igual que en el front (tests/netInvite.test.mjs).
const KINDS = [
    ['gift', [OFFER], [OFFER, OFFER], [OFFER, 'pase-batalla']],
    ['pavos', ['pavos-800'], [OFFER, 'pavos-800'], ['pavos-2400', 'club-turquia']],
    ['packs', ['mainframe-break-pack'], ['pack-dorado-tactico', 'pase-batalla'], ['club-turquia', 'mainframe-break-pack']],
    ['club', ['club-turquia'], ['club-xbox'], ['club-xbox', OFFER]],
    [null, [], ['pase-batalla'], ['tokens-80'], ['pavos-800', 'tokens-80'], ['pavos-800-ua'], ['pavos-800', 'mainframe-break-pack-ua'], ['discord-nitro-boost-3-meses'], [OFFER, 'cuenta-1000-robux'], ['producto-desconocido']],
];

test('invitación a kidstoreperu.net: cada pedido a lo suyo; pases solos, otros juegos y Ucrania, a nada', () => {
    for (const [kind, ...orders] of KINDS) for (const ids of orders) assert.equal(netInviteKind(ids), kind, ids.join() || 'vacío');
});

test('correo de entrega: la invitación va al final, solo al entregar y con el texto de lo que compró', () => {
    const base = { orderId: 9, name: 'Ana', items: [{ name: 'Producto', quantity: 1 }], proof: true, trackUrl: 'https://x.test/p?c=1', kind: 'access' };
    const PAGE = { gift: ['store', ''], pavos: ['pavos', '-pavos'], packs: ['packs', '-packs'], club: ['club', '-club'] };
    const TITLE = { gift: '¿Vas a pedir otro regalo?', pavos: '¿Vas a necesitar más pavos?', packs: '¿Quieres otro paquete?', club: '¿Vas a renovar tu Club?' };
    for (const [invite, [page, tag]] of Object.entries(PAGE)) {
        for (const lang of ['ES', 'EN']) {
            const html = orderStatusEmail({ ...base, status: 'delivered', invite, lang }).html;
            assert.ok(html.includes(`https://www.kidstoreperu.net/${page}?utm_source=kidstoreperu.com&amp;utm_medium=email&amp;utm_campaign=pedido-entregado-correo${tag}"`), `${invite} ${lang}`);
            assert.doesNotMatch(html, /al instante|más barato|instantly|cheaper|undefined/);
            assert.match(html, /con el saldo cargado|balance is loaded/); // sin saldo no es «a cualquier hora»
            assert.doesNotMatch(html, /<td style="padding:[^"]*36px/); // toda celda con margen lateral lleva ks-px (se adapta al celular)
            assert.equal(/lo mismo que aquí|the same as here/.test(html), invite === 'gift', `${invite} ${lang}`); // solo los regalos cuestan igual
        }
        const es = orderStatusEmail({ ...base, status: 'delivered', invite }).html;
        // Después del botón para abrir su pedido: confirmar y dejar reseña sigue siendo lo principal.
        assert.ok(es.indexOf(TITLE[invite]) > es.indexOf('https://x.test/p?c=1'), invite);
        for (const status of ['processing', 'refunded', 'cancelled', 'rejected']) {
            assert.doesNotMatch(orderStatusEmail({ ...base, status, invite }).html, /kidstoreperu\.net/, status);
        }
    }
    assert.match(orderStatusEmail({ ...base, status: 'delivered', invite: 'gift' }).html, /con el saldo cargado.*no esperas las 48 h otra vez/);
    // Comprar otro Club con uno activo lo hace perder: el aviso no puede faltar.
    assert.match(orderStatusEmail({ ...base, status: 'delivered', invite: 'club' }).html, /Espera a que termine.*pierdes el nuevo y no hay reembolso/);
    assert.doesNotMatch(orderStatusEmail({ ...base, status: 'delivered' }).html, /kidstoreperu\.net/);
});

test('correo de entrega con código del Club: recuerda canjearlo y no invita a comprar otro', () => {
    const base = { orderId: 9, name: 'Ana', items: [{ name: 'Club de Fortnite', quantity: 1 }], proof: true, trackUrl: 'https://x.test/p?c=1', kind: 'access', club: true, clubCode: true, invite: null };
    assert.match(orderStatusEmail({ ...base, status: 'delivered' }).html, /Tu código del Club está en el chat de tu pedido.*Canjear mi código.*espera a que termine antes de canjearlo/);
    assert.match(orderStatusEmail({ ...base, status: 'delivered', lang: 'EN' }).html, /Your Crew code is in your order chat.*Redeem my code/);
    assert.doesNotMatch(orderStatusEmail({ ...base, status: 'delivered' }).html, /kidstoreperu\.net/);
    assert.doesNotMatch(orderStatusEmail({ ...base, status: 'processing' }).html, /Canjear mi código/);
});

// Base de datos simulada: responde a las dos consultas de deliveredExtras.
const fakeDb = ({ choice = null, codeSent = false, codeLast = true, trouble = false } = {}) => ({
    query: async (sql) => ({ rows: [/code_sent/.test(sql) ? { choice, code_sent: codeSent, code_last: codeLast } : { trouble }] }),
});

test('deliveredExtras: sin invitación si hubo un problema o si falta canjear el código del Club', async () => {
    const none = { invite: null, clubCode: false };
    assert.deepEqual(await deliveredExtras(1, ['pavos-800'], fakeDb()), { invite: 'pavos', clubCode: false });
    assert.deepEqual(await deliveredExtras(1, ['pavos-800'], fakeDb({ trouble: true })), none);
    assert.deepEqual(await deliveredExtras(1, ['pase-batalla'], fakeDb()), none);
    assert.deepEqual(await deliveredExtras(1, ['club-turquia'], fakeDb({ choice: 'club_code', codeSent: true })), { invite: null, clubCode: true });
    assert.deepEqual(await deliveredExtras(1, ['club-turquia'], fakeDb({ choice: 'club_access' })), { invite: 'club', clubCode: false });
    assert.deepEqual(await deliveredExtras(1, ['club-turquia'], fakeDb({ choice: 'club_access', codeSent: true, codeLast: false })), { invite: 'club', clubCode: false }); // cambió de idea: lo activamos en su cuenta
    assert.deepEqual(await deliveredExtras(1, ['club-turquia'], fakeDb({ choice: 'club_access', codeSent: true, codeLast: true })), { invite: null, clubCode: true }); // no se pudo en su cuenta y le mandamos un código
    assert.deepEqual(await deliveredExtras(1, ['club-turquia'], fakeDb({ choice: 'club_code' })), none); // eligió código y no consta enviado
    assert.deepEqual(await deliveredExtras(1, ['club-xbox'], fakeDb({ codeSent: true })), { invite: 'club', clubCode: false }); // vía Xbox no va con código
});
