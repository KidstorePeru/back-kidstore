// Región Ucrania (dic 2026): "<slug>-ua" es el mismo producto que el global (mismo grupo, interruptor y entrega).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { productGroup, proofFlowKeyFor, deliveryKind, isUkraineItem, baseProductId, fnRegion, nameWithRegion } from '../src/lib/paymentProof.js';
import { itemGame } from '../src/lib/reviewGames.js';

test('Los productos de región Ucrania van en el mismo grupo e interruptor que los globales', () => {
    for (const id of ['pavos-800', 'pavos-12500', 'pack-dorado-tactico', 'mainframe-break-pack', 'pack-inicio-cuervo-tormentoso', 'pack-vibras-tranquilas']) {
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

test('El equipo ve si es Global o Ucrania en el aviso y en el correo del pedido', async () => {
    assert.deepEqual(['pavos-800', 'pavos-800-ua', 'mainframe-break-pack', 'pack-vibras-tranquilas-ua'].map(fnRegion), ['global', 'ua', 'global', 'ua']);
    // Lo demás no se vende por región: sin etiqueta.
    for (const id of ['pase-batalla', 'club-turquia', 'club-xbox', 'v2:/abc123', 'tokens-80', 'cristales-60', 'otra-cosa', '', null, undefined]) assert.equal(fnRegion(id), null, String(id));
    const names = [
        [{ id: 'pavos-800', name: '800 V-Bucks' }, '800 V-Bucks · Global'],
        [{ id: 'pavos-800-ua', name: '800 V-Bucks · Región Ucrania' }, '800 V-Bucks · Región Ucrania'],
        [{ id: 'pavos-800-ua', name: '800 V-Bucks · Ukraine region' }, '800 V-Bucks · Ukraine region'],
        [{ id: 'pavos-800-ua', name: '800 V-Bucks' }, '800 V-Bucks · Región Ucrania'],
        [{ id: 'club-turquia', name: 'Club de Fortnite · Global' }, 'Club de Fortnite · Global'],
        [{ id: 'tokens-80', name: '80 Tokens' }, '80 Tokens'],
        [{ name: 'Sin código' }, 'Sin código'],
    ];
    for (const [item, want] of names) assert.equal(nameWithRegion(item), want);

    const { adminTexts } = await import('../src/lib/push.js');
    const { orderAdminEmail, orderClientEmail } = await import('../src/emails/templates.js');
    const items = [
        { id: 'pavos-800', name: '800 V-Bucks', price: 22.9, quantity: 1, image: '' },
        { id: 'pack-vibras-tranquilas-ua', name: 'Pack de Vibras tranquilas · Región Ucrania', price: 20.9, quantity: 1, image: '' },
    ];
    const order = { dbId: 7, orderId: 77, name: 'Ana', email: 'ana@prueba.test', total: 43.8, currency: 'PEN', paymentMethod: 'yape', items };
    assert.match(adminTexts.newOrder({ ...order, proof: true }).body, /^Ana · S\/ 43\.80 · Global \+ Ucrania · 800 V-Bucks · Global, Pack de Vibras tranquilas · Región Ucrania$/);
    assert.equal(adminTexts.newOrder({ ...order, items: [items[0], { id: 'tokens-80', name: '80 Tokens' }] }).body, 'Ana · S/ 43.80 · 800 V-Bucks · Global, 80 Tokens');
    // Un pedido larguísimo se corta por el final, nunca por las regiones.
    const many = adminTexts.newOrder({ ...order, items: [...Array(12).fill(items[0]), items[1]] }).body;
    assert.ok(many.length <= 240 && many.includes('· Global + Ucrania ·'));
    const html = orderAdminEmail(order).html;
    assert.ok(html.includes('800 V-Bucks · Global') && html.includes('Pack de Vibras tranquilas · Región Ucrania<'));
    assert.ok(!orderClientEmail(order).html.includes('V-Bucks · Global')); // el correo del cliente no cambia
});
