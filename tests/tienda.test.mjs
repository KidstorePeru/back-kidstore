// Regalos de la tienda diaria de Fortnite (dic 2026): también se pagan con captura y se siguen por el chat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { productGroup, proofFlowKeyFor, deliveryKind, orderGroup, needsAccess } from '../src/lib/paymentProof.js';
import { autoText } from '../src/lib/chatAuto.js';
import { itemGame } from '../src/lib/reviewGames.js';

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
