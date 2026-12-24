// Comprobante de pago: validación de la imagen y textos de los correos (dic 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askedKind, codeLogin, parseProof, proofKey, newAccessToken, itemNeedsProof, proofFlowKeyFor, deliveryKind, directMode, directModes, accessGames, orderGroup, MAX_PROOF_BYTES, MIN_PROOF_SIDES, proofHash } from '../src/lib/paymentProof.js';
import { orderStatusEmail } from '../src/emails/templates.js';

import { b64, jpg, png, webp } from './imagen.mjs';

test('acepta JPG, PNG y WEBP por su contenido real', () => {
    assert.equal(parseProof({ data: b64(jpg()) }).type, 'image/jpeg');
    assert.equal(parseProof({ data: b64(png()) }).ext, 'png');
    assert.equal(parseProof({ data: b64(webp()) }).type, 'image/webp');
    // Con prefijo data:… también vale
    assert.equal(parseProof({ data: `data:image/png;base64,${b64(png())}` }).type, 'image/png');
});

test('la captura del pago tiene que poder abrirse y leerse; las recortadas y las muy largas valen', () => {
    const sides = MIN_PROOF_SIDES;
    for (const make of [jpg, png, webp]) {
        assert.equal(parseProof({ data: b64(make({ width: 720, height: 1600 })) }, { sides }).error, undefined);
        assert.equal(parseProof({ data: b64(make({ width: 700, height: 120 })) }, { sides }).error, undefined, 'tira recortada');
        assert.equal(parseProof({ data: b64(make({ width: 160, height: 1600 })) }, { sides }).error, undefined, 'captura muy larga');
        assert.match(parseProof({ data: b64(make({ width: 1, height: 1 })) }, { sides }).error, /pequeña/);
        assert.match(parseProof({ data: b64(make({ width: 150, height: 150 })) }, { sides }).error, /pequeña/);
        assert.equal(parseProof({ data: b64(make({ width: 60, height: 60 })) }).error, undefined, 'en el chat no se piden medidas');
    }
    // Pesan poco, pero abiertas ocuparían gigas en el navegador del equipo. Una captura larga de celular sí vale.
    assert.equal(parseProof({ data: b64(png({ width: 1440, height: 16000 })) }, { sides }).error, undefined);
    for (const [width, height] of [[65535, 65535], [30000, 30000], [1, 60000]]) {
        assert.match(parseProof({ data: b64(png({ width, height })) }).error, /mide demasiado/);
    }
    // Tiene la firma de un JPG, pero no es una imagen.
    const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(396, 7)]);
    assert.match(parseProof({ data: b64(broken) }).error, /No pudimos abrir tu captura/);
});

test('la misma captura da la misma huella; otra, otra', () => {
    assert.equal(proofHash(jpg()), proofHash(jpg()));
    assert.notEqual(proofHash(jpg()), proofHash(jpg({ seed: 8 })));
    assert.match(proofHash(jpg()), /^[0-9a-f]{64}$/);
});

test('rechaza lo que no es imagen, vacío, base64 roto o demasiado grande', () => {
    assert.ok(parseProof({ data: Buffer.from('hola, esto es texto '.repeat(20)).toString('base64') }).error);
    assert.ok(parseProof({ data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">' + ' '.repeat(200)).toString('base64') }).error);
    assert.ok(parseProof({}).error);
    assert.ok(parseProof(null).error);
    assert.ok(parseProof({ data: '###no-base64###' }).error);
    assert.ok(parseProof({ data: b64(jpg().subarray(0, 50)) }).error, 'demasiado pequeña');
    assert.ok(parseProof({ data: b64(jpg({ size: MAX_PROOF_BYTES + 1024 })) }).error, 'más de 3 MB');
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
    assert.equal(proofFlowKeyFor('pase-expreso'), 'flow:comprobante:hsr'); // Honkai: no es un pase de Fortnite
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
    assert.ok(mail.html.includes('preparando tu entrega') && !mail.html.includes('botón seguro'));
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

test('resto de juegos: un interruptor por juego y cómo se entrega', () => {
    const keys = {
        'cristales-300': 'genshin', 'crononucleos-300': 'genshin', 'bendicion-welkin': 'genshin', 'esquirla-980': 'hsr', 'pase-expreso': 'hsr',
        'fotogramas-60': 'zzz', 'inter-knot-membership': 'zzz', 'lunita-300-cuenta': 'wuwa', 'lunita-300-uid': 'wuwa',
        'pase-mensual-cuenta': 'wuwa', 'pase-mensual-uid': 'wuwa', 'tokens-800': 'hok', 'tft-coins-575': 'tft', 'lol-575-rp': 'lol', 'lol-60200-rp': 'lol',
        'brawl-30-gemas': 'brawl', 'brawl-2000-gemas': 'brawl', 'brawl-pass': 'brawl', 'brawl-pass-plus': 'brawl', 'brawl-cup-pro-pass': 'brawl',
        'ff-341-diamantes': 'freefire', 'ff-pase-booyah': 'freefire', 'ff-tarjeta-semanal': 'freefire', 'ff-tarjeta-mensual': 'freefire', 'bs-540-oro': 'bloodstrike', 'ml-257-diamantes': 'mlbb', 'ml-pase-semanal': 'mlbb', 'sg-800-gemas': 'stumbleguys',
        'creditos-500': 'rocketleague', 'cuenta-500-robux': 'roblox', 'roblox-plus': 'roblox', 'roblox-plus-1000': 'roblox',
        'grupo-1000-robux': 'roblox', 'usuario-1000-robux': 'roblox', 'gamepass-1000': 'roblox', 'discord-nitro-boost-mensual': 'discord', 'discord-nitro-boost-3-meses': 'discord',
        'discord-mejoras-x14-1-mes': 'discord',
    };
    for (const [id, game] of Object.entries(keys)) assert.equal(proofFlowKeyFor(id), `flow:comprobante:${game}`, id);
    // Con acceso a la cuenta: el tipo es la clave del juego
    assert.equal(deliveryKind(['cristales-300', 'crononucleos-60', 'bendicion-welkin']), 'genshin');
    assert.equal(deliveryKind(['lunita-300-cuenta']), 'wuwa');
    assert.equal(deliveryKind(['lol-575-rp', 'lol-1380-rp']), 'lol');
    assert.equal(deliveryKind(['lol-575-rp', 'tft-coins-575']), 'multi'); // cada juego pide su acceso, aunque ambos sean de Riot
    assert.equal(deliveryKind(['brawl-30-gemas', 'brawl-pass']), 'brawl');
    assert.equal(deliveryKind(['brawl-30-gemas', 'lol-575-rp']), 'multi');
    // Con un regalo o algo por ID solo se pide la cuenta de Brawl Stars: el correo tampoco habla de una contraseña
    for (const [ids, kind] of [[['brawl-30-gemas', 'v2:/abc'], 'brawl'], [['pase-batalla', 'brawl-pass'], 'brawl'], [['brawl-30-gemas', 'ff-341-diamantes'], 'brawl'], [['cristales-300', 'v2:/abc'], 'genshin'],
        [['brawl-30-gemas', 'lol-575-rp'], 'multi'], [['v2:/abc'], 'gift'], [['ff-341-diamantes'], 'uid'], [['v2:/abc', 'ff-341-diamantes'], deliveryKind(['v2:/abc', 'ff-341-diamantes'])], [[], deliveryKind([])]]) assert.equal(askedKind(ids), kind, ids.join());
    for (const [lang, only] of [['ES', /Solo necesitamos el correo de tu Supercell ID, sin contraseña/], ['EN', /We only need your Supercell ID email, no password/]]) {
        const html = (ids) => orderStatusEmail({ orderId: 1, name: 'Ana', status: 'processing', proof: true, lang, kind: askedKind(ids) }).html;
        for (const ids of [['brawl-pass'], ['brawl-30-gemas', 'v2:/abc']]) { assert.match(html(ids), only); assert.doesNotMatch(html(ids), /tu contraseña por WhatsApp|your password/); }
        for (const ids of [['lol-575-rp'], ['brawl-30-gemas', 'lol-575-rp'], ['v2:/abc']]) assert.doesNotMatch(html(ids), only);
    }
    assert.deepEqual(['brawl', 'lol', 'multi', 'access', 'uid', 'gift', null].map(codeLogin), [true, false, false, false, false, false, false]);
    assert.equal(deliveryKind(['cuenta-500-robux', 'roblox-plus']), 'roblox');
    assert.equal(deliveryKind(['discord-nitro-boost-mensual']), 'discord');
    assert.equal(deliveryKind(['creditos-500', 'pavos-800']), 'multi'); // dos cuentas aunque ambas sean de Epic
    assert.deepEqual(accessGames(['creditos-500', 'pavos-800', 'tokens-80']), ['Fortnite', 'Rocket League']);
    // Sin acceso: UID, ID de jugador, grupo de Roblox, código o servidor de Discord
    assert.equal(deliveryKind(['lunita-300-uid']), 'uid');
    assert.equal(deliveryKind(['tokens-800']), 'uid');
    for (const id of ['ff-341-diamantes', 'ff-pase-booyah', 'ff-tarjeta-semanal', 'ff-tarjeta-mensual', 'bs-540-oro', 'ml-257-diamantes', 'ml-pase-semanal', 'sg-800-gemas']) assert.equal(directMode([id]), 'uid', id);
    assert.equal(directMode(['tokens-800']), 'uid');
    assert.equal(directMode(['grupo-1000-robux']), 'group');
    assert.equal(directMode(['usuario-1000-robux']), 'user');
    assert.equal(directMode(['gamepass-1000']), 'pass');
    assert.equal(deliveryKind(['usuario-80-robux']), 'uid'); // no se le pide el acceso a su cuenta
    assert.equal(directMode(['discord-nitro-boost-3-meses']), 'key');
    assert.equal(directMode(['discord-mejoras-x14-3-meses']), 'server');
    assert.equal(deliveryKind(['grupo-1000-robux', 'cuenta-500-robux']), 'roblox');
    // Varias entregas sin acceso: ninguna habla por las demás, y no importa el orden
    assert.equal(directMode(['tokens-800', 'tokens-80']), 'uid');
    assert.equal(directMode(['tokens-800', 'discord-nitro-boost-3-meses']), 'mixed');
    assert.deepEqual(directModes(['discord-nitro-boost-3-meses', 'tokens-800', 'tokens-80']), ['key', 'uid']);
    assert.deepEqual(directModes(['pavos-800']), []);
    assert.equal(orderGroup(['tokens-80', 'tokens-800']), 'hoktokens');
    // Lo que no es de ningún grupo sigue sin este flujo
    assert.equal(proofFlowKeyFor('pase-mensual'), null);
    assert.equal(proofFlowKeyFor('rl-bulk-500'), null);
});
