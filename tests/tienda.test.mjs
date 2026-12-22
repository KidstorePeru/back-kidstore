// Regalos de la tienda diaria de Fortnite (dic 2026): también se pagan con captura y se siguen por el chat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { productGroup, proofFlowKeyFor, deliveryKind, netInviteKind, orderGroup, needsAccess } from '../src/lib/paymentProof.js';
import { autoText } from '../src/lib/chatAuto.js';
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
    assert.match(shop, /Lo que elegiste de la tienda se entrega como regalo/);
    assert.match(shop, /«JugadorX»/);
    assert.doesNotMatch(shop, /Tu pase/);
    assert.match(autoText('confirmed', { kind: 'gift', group: 'pases' }), /Tu pase se entrega como regalo/);
    assert.match(autoText('confirmed', { kind: 'gift', group: 'mixed' }), /Tu pedido se entrega como regalo/);
    assert.match(autoText('confirmed', { kind: 'gift', group: 'fntienda', lang: 'EN' }), /What you picked from the shop is delivered/);
    assert.match(autoText('delivered', { kind: 'gift', group: 'fntienda' }), /tu regalo de la tienda como regalo|Te enviamos tu regalo de la tienda/);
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
