// Comprobante de pago: validación de la imagen y textos de los correos (dic 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProof, proofKey, newAccessToken, itemNeedsProof, proofFlowKeyFor, deliveryKind, orderGroup, MAX_PROOF_BYTES } from '../src/lib/paymentProof.js';
import { orderStatusEmail } from '../src/emails/templates.js';

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const fake = (head, size = 400) => Buffer.concat([head, Buffer.alloc(size - head.length, 7)]).toString('base64');

test('acepta JPG, PNG y WEBP por su contenido real', () => {
    assert.equal(parseProof({ data: fake(JPG_HEAD) }).type, 'image/jpeg');
    assert.equal(parseProof({ data: fake(PNG_HEAD) }).ext, 'png');
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);
    assert.equal(parseProof({ data: fake(webp) }).type, 'image/webp');
    // Con prefijo data:… también vale
    assert.equal(parseProof({ data: `data:image/png;base64,${fake(PNG_HEAD)}` }).type, 'image/png');
});

test('rechaza lo que no es imagen, vacío, base64 roto o demasiado grande', () => {
    assert.ok(parseProof({ data: Buffer.from('hola, esto es texto '.repeat(20)).toString('base64') }).error);
    assert.ok(parseProof({ data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">' + ' '.repeat(200)).toString('base64') }).error);
    assert.ok(parseProof({}).error);
    assert.ok(parseProof(null).error);
    assert.ok(parseProof({ data: '###no-base64###' }).error);
    assert.ok(parseProof({ data: fake(JPG_HEAD, 50) }).error, 'demasiado pequeña');
    assert.ok(parseProof({ data: fake(JPG_HEAD, MAX_PROOF_BYTES + 1024) }).error, 'más de 3 MB');
});

test('la clave del archivo no lleva datos del cliente y el código de seguimiento es aleatorio', () => {
    assert.match(proofKey('jpg'), /^comprobantes\/\d{4}\/\d{2}\/[0-9a-f]{32}\.jpg$/);
    const a = newAccessToken(), b = newAccessToken();
    assert.notEqual(a, b);
    assert.match(a, /^[A-Za-z0-9_-]{24}$/);
});

test('qué productos piden comprobante y con qué interruptor', () => {
    assert.ok(itemNeedsProof('pavos-800'));
    assert.ok(itemNeedsProof('pavos-13500'));
    assert.ok(!itemNeedsProof('pavos-800-extra'));
    assert.ok(!itemNeedsProof('club-fortnite'));
    assert.ok(!itemNeedsProof('roblox-800'));
    assert.ok(!itemNeedsProof(undefined));
    assert.equal(proofFlowKeyFor('pavos-800'), 'flow:comprobante');
    assert.equal(proofFlowKeyFor('pack-dorado-tactico'), 'flow:comprobante:paquetes');
    assert.equal(proofFlowKeyFor('mainframe-break-pack'), 'flow:comprobante:paquetes');
    assert.equal(proofFlowKeyFor('club-xbox'), 'flow:comprobante:pases');
    assert.equal(proofFlowKeyFor('pase-og'), 'flow:comprobante:pases');
    // Wild Rift: Wild Cores y paquetes con un solo interruptor
    assert.equal(proofFlowKeyFor('wild-cores-425'), 'flow:comprobante:wildrift');
    assert.equal(proofFlowKeyFor('wild-cores-50000'), 'flow:comprobante:wildrift');
    assert.equal(proofFlowKeyFor('regalo-estelacornio'), 'flow:comprobante:wildrift');
    assert.equal(proofFlowKeyFor('bendicion-celestial'), 'flow:comprobante:wildrift');
    // Pokémon GO: un interruptor para todo; sus pases NO son pases de Fortnite
    assert.equal(proofFlowKeyFor('pokecoins-550'), 'flow:comprobante:pokemongo');
    assert.equal(proofFlowKeyFor('pase-go-deluxe'), 'flow:comprobante:pokemongo');
    assert.equal(proofFlowKeyFor('pase-iniciacion'), 'flow:comprobante:pokemongo');
    assert.equal(proofFlowKeyFor('entrada-area-silvestre-2026'), 'flow:comprobante:pokemongo');
    // Pases de otros juegos (Honkai, Wuthering Waves): sin este flujo
    assert.equal(proofFlowKeyFor('pase-expreso'), null);
    assert.equal(proofFlowKeyFor('pase-mensual'), null);
    // Marvel Rivals: Lattices con su propio interruptor
    assert.equal(proofFlowKeyFor('lattices-100'), 'flow:comprobante:marvelrivals');
    assert.equal(proofFlowKeyFor('lattices-11680'), 'flow:comprobante:marvelrivals');
    assert.ok(!itemNeedsProof('lattices-x'));
    assert.ok(!itemNeedsProof('wild-cores-x'));
});

test('cómo se entrega: regalo (pases), Xbox o acceso a la cuenta', () => {
    assert.equal(deliveryKind(['pase-batalla', 'pase-og']), 'gift');
    assert.equal(deliveryKind(['club-xbox']), 'xbox');
    assert.equal(deliveryKind(['pase-og', 'pavos-800']), 'access'); // con acceso se puede todo
    assert.equal(deliveryKind(['pack-dorado-tactico']), 'access');
    assert.equal(orderGroup(['pavos-800', 'pavos-2400']), 'pavos');
    assert.equal(orderGroup(['pavos-800', 'pase-og']), 'mixed');
    assert.equal(deliveryKind(['wild-cores-1000', 'bendicion-celestial']), 'wildrift');
    assert.equal(deliveryKind(['wild-cores-1000', 'pavos-800']), 'multi');
    assert.equal(deliveryKind(['wild-cores-1000', 'pase-og']), 'multi');
    assert.equal(deliveryKind(['pokecoins-550', 'pase-go-deluxe']), 'pokemongo');
    assert.equal(deliveryKind(['pokecoins-550', 'pavos-800']), 'multi');
    assert.equal(deliveryKind(['pokecoins-550', 'wild-cores-1000']), 'multi');
    assert.equal(deliveryKind(['pokecoins-550', 'lattices-500']), 'pokemongo');
    assert.equal(deliveryKind(['pase-og', 'pase-lego']), 'gift');
    assert.equal(orderGroup(['pase-go-deluxe']), 'pgopases');
    // Lattices por UID: solos no piden acceso; mezclados no cambian lo demás
    assert.equal(deliveryKind(['lattices-500', 'lattices-1000']), 'uid');
    assert.equal(deliveryKind(['lattices-500', 'pavos-800']), 'access');
    assert.equal(deliveryKind(['lattices-500', 'pase-og']), 'gift');
    assert.equal(deliveryKind(['lattices-500', 'wild-cores-1000']), 'wildrift');
    assert.equal(orderGroup(['lattices-100', 'lattices-500']), 'mrlattices');
    const mail = orderStatusEmail({ orderId: 1, name: 'A', status: 'processing', proof: true, kind: 'uid' });
    assert.ok(mail.html.includes('UID') && !mail.html.includes('botón seguro'));
    assert.equal(orderGroup(['wild-cores-425', 'wild-cores-1000']), 'wrcores');
    assert.equal(orderGroup(['regalo-estelacornio']), 'wrpaquetes');
});

test('correos de estado: pago confirmado con comprobante y rechazo con motivo', () => {
    const base = { orderId: '123', name: 'Ana', items: [{ name: '800 V-Bucks', quantity: 1 }], trackUrl: 'https://x.test/mi-pedido?c=abc' };
    const ok = orderStatusEmail({ ...base, status: 'processing', proof: true });
    assert.match(ok.subject, /Pago confirmado/);
    assert.match(ok.html, /código de verificación/);
    assert.match(ok.html, /mi-pedido\?c=abc/);
    // Sin comprobante sigue el texto de siempre
    assert.match(orderStatusEmail({ ...base, status: 'processing' }).subject, /en proceso/);
    const en = orderStatusEmail({ ...base, status: 'processing', proof: true, lang: 'EN' });
    assert.match(en.subject, /Payment confirmed/);

    const no = orderStatusEmail({ ...base, status: 'rejected', note: 'No nos llegó <el> pago' });
    assert.match(no.html, /No nos llegó &lt;el&gt; pago/, 'el motivo se escapa');
    assert.equal(orderStatusEmail({ ...base, status: 'pending' }), null);
});
