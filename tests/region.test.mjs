// Región Ucrania (dic 2026): "<slug>-ua" es el mismo producto que el global (mismo grupo, interruptor y entrega).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { productGroup, proofFlowKeyFor, deliveryKind, isUkraineItem, baseProductId } from '../src/lib/paymentProof.js';
import { itemGame } from '../src/lib/reviewGames.js';

test('Los productos de región Ucrania van en el mismo grupo e interruptor que los globales', () => {
    for (const id of ['pavos-800', 'pavos-12500', 'pack-dorado-tactico', 'mainframe-break-pack', 'pack-inicio-cuervo-tormentoso']) {
        assert.equal(productGroup(`${id}-ua`), productGroup(id));
        assert.equal(proofFlowKeyFor(`${id}-ua`), proofFlowKeyFor(id));
        assert.ok(productGroup(id));
    }
    assert.equal(deliveryKind(['pavos-800-ua', 'mainframe-break-pack-ua']), 'access');
    assert.equal(itemGame('pavos-12500-ua', '/fortnite/pavos-12500-v2.webp'), 'fortnite');
});

test('Solo el sufijo final -ua marca la región Ucrania', () => {
    assert.equal(isUkraineItem('pavos-800-ua'), true);
    assert.equal(isUkraineItem('pavos-800'), false);
    assert.equal(isUkraineItem(null), false);
    assert.equal(baseProductId('pack-dorado-tactico-ua'), 'pack-dorado-tactico');
    assert.equal(baseProductId('pavos-800'), 'pavos-800');
});
