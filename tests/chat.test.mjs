// Chat del pedido: cifrado del acceso a la cuenta y correo de aviso (dic 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.CHAT_VAULT_KEY = 'clave-solo-para-pruebas-' + 'x'.repeat(20);
const { sealAccess, openAccess, vaultReady } = await import('../src/lib/accessVault.js');
const { chatMessageEmail } = await import('../src/emails/templates.js');

test('el acceso se cifra y se descifra igual', () => {
    assert.equal(vaultReady(), true);
    const data = { login: 'jugador@prueba.test', password: 'Clave-ñ-123 "con comillas"' };
    const sealed = sealAccess(data);
    assert.deepEqual(openAccess(sealed), data);
    // Nunca queda en claro dentro de lo guardado
    assert.ok(!Buffer.from(sealed, 'base64').toString('utf8').includes('Clave'));
    assert.ok(!sealed.includes('jugador'));
});

test('cada cifrado es distinto aunque el acceso sea el mismo', () => {
    const data = { login: 'a', password: 'b' };
    assert.notEqual(sealAccess(data), sealAccess(data));
});

test('si alguien altera lo guardado, no se abre', () => {
    const buf = Buffer.from(sealAccess({ login: 'a', password: 'secreta' }), 'base64');
    buf[buf.length - 1] ^= 1;
    assert.equal(openAccess(buf.toString('base64')), null);
    assert.equal(openAccess('no-es-base64-valido'), null);
    assert.equal(openAccess(''), null);
    assert.equal(openAccess(null), null);
});

test('correo de mensaje nuevo: ES/EN, escapa HTML y no rompe con imagen', () => {
    const es = chatMessageEmail({ orderId: 123, name: 'Ana', text: '<b>hola</b>', lang: 'ES', trackUrl: 'https://kidstoreperu.com/mi-pedido?c=x' });
    assert.ok(es.subject.includes('123'));
    assert.ok(!es.html.includes('<b>hola</b>'));
    const en = chatMessageEmail({ orderId: 5, name: 'Bo', image: true, lang: 'EN', trackUrl: 'https://kidstoreperu.com/mi-pedido?c=y' });
    assert.ok(/message|reply/i.test(en.subject + en.html));
});

test('mensajes automáticos: nombre, idioma, pavos y fuera de horario', async () => {
    const { autoText, isOpenNow } = await import('./mensajes.mjs');
    const off = { when: 'mañana a las 9:00 a. m.', joke: 'El admin está AFK… 👀', hours: 'Lun–Vie …' };
    const r = autoText('received', { name: 'Ana María López', orderId: 123, off });
    assert.ok(r.startsWith('¡Hola, Ana!'));
    assert.ok(r.includes('#123') && r.includes('Ahora estamos cerrados: lo revisamos mañana a las 9:00 a. m.') && r.includes('AFK') && !r.includes('Lun–Vie'));
    assert.ok(!autoText('received', { off: null }).includes('cerrados'));
    assert.ok(autoText('confirmed', {}).includes('tus V-Bucks') && autoText('confirmed', {}).includes('Epic Games'));
    assert.ok(autoText('confirmed', { group: 'paquetes' }).includes('tu paquete'));
    assert.ok(autoText('confirmed', { kind: 'xbox', group: 'club' }).includes('cuenta de Xbox'));
    // Pases: regalo, sin contraseña, con el Epic ID
    const gift = autoText('confirmed', { kind: 'gift', group: 'pases', epicId: 'Jugador123' });
    assert.ok(gift.includes('«Jugador123»') && gift.includes('48 h') && gift.includes('KIDSTORE0001') && !gift.includes('Enviar acceso'));
    assert.ok(!gift.includes('solicitud de amistad'));
    assert.ok(autoText('delivered', { kind: 'gift', group: 'pases' }).includes('Ya te enviamos tu pase. Acéptalo en Fortnite.'));
    assert.ok(!autoText('delivered', { kind: 'gift', group: 'pases' }).includes('borramos el acceso'));
    assert.ok(autoText('delivered', { group: 'club' }).includes('activo en tu cuenta'));
    // Wild Rift: su cuenta (no la de Epic), de Latinoamérica y no entrar a Wild Rift mientras tanto
    const wr = autoText('confirmed', { kind: 'wildrift', group: 'wrcores' });
    assert.ok(wr.includes('tus Wild Cores') && wr.includes('cuenta de Wild Rift') && wr.includes('debe ser de Latinoamérica') && !/LAN|LAS/.test(wr) && !wr.includes('Epic'));
    const wrAccess = autoText('access', { kind: 'wildrift' });
    assert.ok(wrAccess.includes('Wild Rift') && !wrAccess.includes('Fortnite') && !wrAccess.includes('Epic'));
    assert.ok(autoText('delivered', { kind: 'wildrift', group: 'wrpaquetes' }).includes('paquete de Wild Rift'));
    assert.ok(autoText('confirmed', { kind: 'wildrift', group: 'wrcores', lang: 'EN' }).includes('Wild Rift account'));
    const multi = autoText('confirmed', { kind: 'multi', group: 'mixed', games: ['Fortnite', 'Wild Rift'] });
    assert.ok(multi.includes('Epic Games') && multi.includes('Wild Rift'));
    assert.ok(autoText('access', { kind: 'multi', games: ['Fortnite', 'Wild Rift'] }).includes('Fortnite ni en Wild Rift'));
    // Pokémon GO: su cuenta (Trainer Club o Facebook), nunca Epic
    const pgo = autoText('confirmed', { kind: 'pokemongo', group: 'pgocoins' });
    assert.ok(pgo.includes('tus Pokémonedas') && pgo.includes('cuenta de Pokémon GO') && pgo.includes('Central de Entrenadores Pokémon, Facebook o Google') && !pgo.includes('Epic'));
    const pgoAccess = autoText('access', { kind: 'pokemongo' });
    assert.ok(pgoAccess.includes('Pokémon GO') && !pgoAccess.includes('Fortnite'));
    assert.ok(autoText('delivered', { kind: 'pokemongo', group: 'pgoentradas' }).includes('entrada de Pokémon GO'));
    const pgoMulti = autoText('confirmed', { kind: 'multi', group: 'mixed', games: ['Wild Rift', 'Pokémon GO'] });
    assert.ok(pgoMulti.includes('Wild Rift y Pokémon GO') && !pgoMulti.includes('Epic'));
    // Marvel Rivals: por UID, nunca pide contraseña ni acceso
    const mr = autoText('confirmed', { kind: 'uid', group: 'mrlattices', uid: '123456789' });
    assert.ok(mr.includes('tus Lattices') && mr.includes('«123456789»') && !mr.includes('botón') && !mr.includes('Epic'));
    assert.equal(autoText('access', { kind: 'uid' }), null);
    const mrDone = autoText('delivered', { kind: 'uid', group: 'mrlattices' });
    assert.ok(mrDone.includes('Tus Lattices ya están en tu cuenta') && !mrDone.includes('acceso'));
    assert.ok(autoText('confirmed', { kind: 'uid', group: 'mrlattices', lang: 'EN' }).includes('your Lattices'));
    assert.ok(autoText('delivered', { lang: 'EN', name: 'Bo' }).includes('All set, Bo'));
    assert.equal(autoText('no-existe'), null);
    // Horario de Perú (UTC-5): Lun–Vie 9:00–23:00, Sáb–Dom 14:00–23:00
    assert.equal(isOpenNow(new Date('2026-12-04T13:59:00Z')), false); // vie 8:59
    assert.equal(isOpenNow(new Date('2026-12-04T14:00:00Z')), true);  // vie 9:00
    assert.equal(isOpenNow(new Date('2026-12-05T03:59:00Z')), true);  // vie 22:59
    assert.equal(isOpenNow(new Date('2026-12-05T04:00:00Z')), false); // vie 23:00
    assert.equal(isOpenNow(new Date('2026-12-05T14:00:00Z')), false); // sáb 9:00
    assert.equal(isOpenNow(new Date('2026-12-05T18:59:00Z')), false); // sáb 13:59
    assert.equal(isOpenNow(new Date('2026-12-05T19:00:00Z')), true);  // sáb 14:00
    assert.equal(isOpenNow(new Date('2026-12-07T04:30:00Z')), false); // dom 23:30
    const { nextOpeningLabel, offHoursInfo } = await import('../src/lib/hours.js');
    assert.equal(nextOpeningLabel('ES', new Date('2026-12-05T04:30:00Z')), 'mañana a las 2:00 p. m.'); // vie 23:30 → sáb
    assert.equal(nextOpeningLabel('ES', new Date('2026-12-05T06:00:00Z')), 'hoy a las 2:00 p. m.');    // sáb 1:00
    assert.equal(nextOpeningLabel('ES', new Date('2026-12-07T04:30:00Z')), 'mañana a las 9:00 a. m.'); // dom 23:30 → lun
    assert.equal(nextOpeningLabel('EN', new Date('2026-12-07T07:00:00Z')), 'today at 9:00 AM');        // lun 2:00
    assert.equal(offHoursInfo('ES', new Date('2026-12-04T20:00:00Z')), null);                          // vie 15:00: abierto
    const info = offHoursInfo('EN', new Date('2026-12-05T08:00:00Z'));                                  // sáb 3:00
    assert.ok(info && info.when === 'today at 2:00 PM' && info.joke.length > 10 && /Peru time/.test(info.hours));
});

test('días de descanso (BREAKS): cerrado, con la fecha de vuelta y sin frases de «quizás te atiende»', async () => {
    const { BREAKS, isOpenNow, offHoursInfo } = await import('../src/lib/hours.js');
    const { autoText } = await import('./mensajes.mjs');
    const at = (s) => new Date(`${s}-05:00`);
    assert.equal(isOpenNow(at('2026-12-24T21:59:00')), true);
    assert.equal(isOpenNow(at('2026-12-25T12:00:00')), false);
    assert.equal(isOpenNow(new Date(BREAKS[0].to)), true);
    // Año Nuevo: el 31 hasta las 9 p. m.; vuelve el sábado 2 a las 2 p. m.
    assert.deepEqual(['2026-12-31T20:59:00', '2026-12-31T21:00:00', '2027-01-01T12:00:00', '2027-01-02T13:59:00', '2027-01-02T14:00:00'].map((s) => isOpenNow(at(s))), [true, false, false, false, true]);
    for (const [day, es, en] of [['2026-12-24T23:43:00', 'el sábado a las 2:00 p. m.', 'on Saturday at 2:00 PM'], ['2026-12-25T12:00:00', 'mañana a las 2:00 p. m.', 'tomorrow at 2:00 PM'], ['2026-12-26T10:00:00', 'hoy a las 2:00 p. m.', 'today at 2:00 PM'],
        ['2026-12-31T21:30:00', 'el sábado a las 2:00 p. m.', 'on Saturday at 2:00 PM'], ['2027-01-01T12:00:00', 'mañana a las 2:00 p. m.', 'tomorrow at 2:00 PM']]) {
        for (let i = 0; i < 30; i++) for (const [lang, when] of [['ES', es], ['EN', en]]) {
            const off = offHoursInfo(lang, at(day));
            assert.equal(off.when, when);
            assert.doesNotMatch(off.joke, /quiz[aá]s|suerte|si el admin|sigue|lucky|might|still/i);
            const text = autoText('received', { lang, name: 'Ana', orderId: '1', off });
            assert.ok(text.includes(when) && text.includes(off.joke));
        }
    }
});

test('con la tienda cerrada, los mensajes y el correo dicen cuándo: nada de «ya estamos» ni «hoy mismo»', async () => {
    const { autoText } = await import('./mensajes.mjs');
    const { offHoursInfo } = await import('../src/lib/hours.js');
    const { orderStatusEmail } = await import('../src/emails/templates.js');
    const gift = { kind: 'gift', group: 'pases', items: ['Pase de Batalla'], epicId: 'Ana' };
    const uses = [['confirmed', gift], ['confirmed', { ...gift, items: ['A', 'B'] }], ['access', {}],
        ...['uid', 'user', 'pass', 'group', 'key', 'server', 'mixed'].map((mode) => ['confirmed', { kind: 'uid', mode, modes: [mode], group: 'rbxusuario', uid: '123', epicId: 'Ana', link: 'discord.gg/x' }])];
    const NOW = /ya estamos|hoy mismo|en breve|shortly|we're (on|buying|applying|loading|working)|get it today/i;
    const at = (day, lang) => offHoursInfo(lang, new Date(day)); // hora UTC: Lima son 5 menos
    // Abierto (mar 10:59 p. m., dom 2:00 p. m.): el texto de siempre.
    for (const day of ['2026-12-23T03:59:00Z', '2026-12-20T19:00:00Z']) {
        assert.equal(at(day, 'ES'), null, day);
        for (const [key, o] of uses) assert.match(autoText(key, { ...o, off: at(day, 'ES') }), /[Yy]a estamos|hoy mismo|En breve|Te enviamos/);
    }
    // Cerrado: a las 11 p. m. en punto (lun, vie, sáb, dom), de madrugada y el domingo por la mañana.
    for (const [day, es, en] of [
        ['2026-12-22T04:00:00Z', 'mañana a las 9:00 a. m.', 'tomorrow at 9:00 AM'], ['2026-12-19T04:00:00Z', 'mañana a las 2:00 p. m.', 'tomorrow at 2:00 PM'],
        ['2026-12-20T04:00:00Z', 'mañana a las 2:00 p. m.', 'tomorrow at 2:00 PM'], ['2026-12-21T04:00:00Z', 'mañana a las 9:00 a. m.', 'tomorrow at 9:00 AM'],
        ['2026-12-22T07:00:00Z', 'hoy a las 9:00 a. m.', 'today at 9:00 AM'], ['2026-12-20T16:00:00Z', 'hoy a las 2:00 p. m.', 'today at 2:00 PM'],
    ]) {
        for (const [key, o] of uses) {
            const a = autoText(key, { ...o, off: at(day, 'ES') }), b = autoText(key, { ...o, lang: 'EN', off: at(day, 'EN') });
            assert.ok(a.includes(es) && /apenas abramos/.test(a) && !NOW.test(a), `${day} ${o.mode || key}: ${a}`);
            assert.ok(b.includes(en) && /as soon as we open/.test(b) && !NOW.test(b), `${day} ${o.mode || key}: ${b}`);
            assert.ok(!/undefined|null|\.\.|  /.test(a + b), a + b);
        }
        for (const o of [{ proof: true, kind: 'gift' }, { proof: true, kind: 'uid', modes: ['uid'] }, { proof: true, kind: 'uid', modes: ['key'] }, {}]) {
            const mail = (lang, off) => orderStatusEmail({ orderId: 9, status: 'processing', ...o, lang, off }).html;
            assert.ok(mail('ES', at(day, 'ES')).includes(es) && !/te llega hoy|[Yy]a estamos|En breve/.test(mail('ES', at(day, 'ES'))), `${day} ${o.modes || o.kind}`);
            assert.ok(mail('EN', at(day, 'EN')).includes(en) && !/get it today|shortly|are working|We're preparing/.test(mail('EN', at(day, 'EN'))), `${day} ${o.modes || o.kind}`);
            assert.match(mail('ES', null), /te llega hoy|ya estamos|Ya estamos|En breve/);
        }
    }
    assert.ok(autoText('confirmed', { ...gift, items: ['A', 'B'], off: at('2026-12-22T04:00:00Z', 'ES') }).includes('te los enviamos mañana'));
});

test('correo con los enlaces de los pedidos: escapa y lista cada pedido', async () => {
    const { trackLinksEmail } = await import('../src/emails/templates.js');
    const m = trackLinksEmail({ lang: 'ES', orders: [
        { orderId: 11, date: '5 dic 2026', status: 'Entregado', url: 'https://kidstoreperu.com/mi-pedido?c=a&b=<x>' },
        { orderId: 22, date: '4 dic 2026', status: 'Pago confirmado', url: 'https://kidstoreperu.com/mi-pedido?c=b' },
    ] });
    assert.ok(m.html.includes('Pedido #11') && m.html.includes('Pedido #22'));
    assert.ok(!m.html.includes('<x>'));
    assert.equal(trackLinksEmail({ lang: 'EN', orders: [] }).subject, 'Your KidStore orders');
});

test('entregado con captura: el mensaje y el correo la mencionan', async () => {
    const { autoText } = await import('./mensajes.mjs');
    const { orderStatusEmail } = await import('../src/emails/templates.js');
    assert.ok(autoText('delivered', { shot: true }).includes('Arriba tienes la captura 📸'));
    assert.ok(!autoText('delivered', { shot: false }).includes('captura'));
    assert.ok(orderStatusEmail({ orderId: 1, status: 'delivered', proof: true, shot: true }).html.includes('captura de la entrega'));
    assert.ok(!orderStatusEmail({ orderId: 1, status: 'delivered', proof: true }).html.includes('captura de la entrega'));
});

test('reseñas: en la web solo se ve el nombre y la inicial del apellido', async () => {
    const { publicName } = await import('../src/controllers/reviews.controller.js');
    assert.equal(publicName('Diego Pérez García'), 'Diego P.');
    assert.equal(publicName('  elena   ñuñez '), 'elena Ñ.');
    assert.equal(publicName('Ana'), 'Ana');
    assert.equal(publicName(''), 'Cliente');
    assert.equal(publicName(null), 'Cliente');
    assert.ok(publicName('X'.repeat(80)).length <= 24);
});

test('cierre del chat tras la entrega: recibido, 48 h, problema y panel', async () => {
    const { chatClosure, CHAT_GRACE_HOURS } = await import('../src/lib/chat.js');
    const now = Date.parse('2026-12-10T12:00:00Z');
    const h = (n) => new Date(now - n * 3600_000).toISOString();
    const base = { status: 'delivered', delivered_at: h(1), received_at: null, chat_state: null };
    assert.equal(chatClosure({ ...base, status: 'processing' }, now), null);
    assert.equal(chatClosure({ ...base, status: 'cancelled' }, now), 'cancelled');
    assert.equal(chatClosure(base, now), null); // recién entregado: abierto
    assert.equal(chatClosure({ ...base, received_at: h(0) }, now), 'received');
    assert.equal(chatClosure({ ...base, delivered_at: h(CHAT_GRACE_HOURS) }, now), 'timeout');
    // Sin delivered_at (pedidos antiguos) se usa updated_at
    assert.equal(chatClosure({ ...base, delivered_at: null, updated_at: h(CHAT_GRACE_HOURS + 1) }, now), 'timeout');
    // "Tengo un problema" o reabierto en el panel: sigue abierto aunque pasen las 48 h
    assert.equal(chatClosure({ ...base, chat_state: 'open', delivered_at: h(200) }, now), null);
    assert.equal(chatClosure({ ...base, chat_state: 'open', received_at: h(0) }, now), null);
    assert.equal(chatClosure({ ...base, chat_state: 'closed' }, now), 'admin');
});

test('correo de pago confirmado de un pase: agregar un bot y regalo, sin contraseña', async () => {
    const { orderStatusEmail } = await import('../src/emails/templates.js');
    const es = orderStatusEmail({ orderId: 9, status: 'processing', proof: true, kind: 'gift' });
    assert.ok(es.html.includes('nuestros bots') && !es.html.includes('solicitud de amistad') && !es.html.includes('botón seguro'));
    assert.ok(orderStatusEmail({ orderId: 9, status: 'processing', proof: true, kind: 'gift', lang: 'EN' }).html.includes('our bots'));
    assert.ok(orderStatusEmail({ orderId: 9, status: 'processing', proof: true }).html.includes('botón seguro'));
    assert.ok(orderStatusEmail({ orderId: 9, status: 'delivered', proof: true, kind: 'gift' }).html.includes('acéptalo'));
});

test('correos de la prueba de Discord Nitro: link de activación y requisitos', async () => {
    const { orderStatusEmail } = await import('../src/emails/templates.js');
    const es = orderStatusEmail({ orderId: 9, status: 'processing', proof: true, kind: 'uid', modes: ['key'] });
    for (const t of ['link para activar tu prueba de Discord Nitro', 'al menos 1 mes de creada', 'suscripción activa de Nitro', '0.99 US$', 'vale 24 horas', 'una vez por dirección IP']) assert.ok(es.html.includes(t), t);
    assert.ok(!es.html.includes('botón seguro'));
    assert.ok(orderStatusEmail({ orderId: 9, status: 'processing', proof: true, kind: 'uid', modes: ['key'], lang: 'EN' }).html.includes('US$0.99'));
    const done = orderStatusEmail({ orderId: 9, status: 'delivered', proof: true, kind: 'uid', modes: ['key'] }).html;
    assert.ok(done.includes('Tu link de activación está en el chat') && done.includes('Vale 24 horas'));
    // Otros pedidos sin acceso (UID) siguen igual
    assert.ok(!orderStatusEmail({ orderId: 9, status: 'processing', proof: true, kind: 'uid', mode: 'uid' }).html.includes('Discord'));
    assert.ok(!orderStatusEmail({ orderId: 9, status: 'delivered', proof: true, kind: 'uid' }).html.includes('link de activación'));
});

test('textos automáticos del resto de juegos', async () => {
    const { autoText } = await import('./mensajes.mjs');
    assert.ok(autoText('confirmed', { kind: 'genshin', group: 'gicristales' }).includes('cuenta de Genshin Impact (la que usas para iniciar sesión: HoYoverse, Google, Apple, Facebook o X)'));
    for (const group of ['gicristales', 'gicrononucleos', 'giwelkin']) for (const lang of ['ES', 'EN']) for (const t of ['confirmed', 'delivered'])
        assert.doesNotMatch(autoText(t, { kind: 'genshin', group, lang }), /undefined|tu pedido|your order/i, `${t} ${group} ${lang}`);
    assert.ok(autoText('confirmed', { kind: 'genshin', group: 'gicrononucleos' }).includes('tus Crononúcleos'));
    assert.ok(autoText('access', { kind: 'genshin' }).includes('no inicies sesión en Genshin Impact'));
    assert.ok(autoText('access', { kind: 'roblox' }).includes('Si Roblox, Google o Apple te envía un código'));
    // League of Legends: con acceso a la cuenta, solo LAN y LAS
    const lol = autoText('confirmed', { kind: 'lol', group: 'lolrp' });
    for (const t of ['tus RP de League of Legends', 'cuenta de League of Legends', 'LAN o LAS']) assert.ok(lol.includes(t), t);
    assert.ok(autoText('confirmed', { kind: 'lol', group: 'lolrp', lang: 'EN' }).includes('your League of Legends RP'));
    assert.ok(autoText('access', { kind: 'lol' }).includes('no inicies sesión en League of Legends'));
    assert.ok(autoText('delivered', { kind: 'lol', group: 'lolrp' }).includes('Tus RP ya están en tu cuenta de League of Legends'));
    // Brawl Stars: con su Supercell ID (correo y un código); no existe contraseña y nunca se pide
    for (const lang of ['ES', 'EN']) for (const group of ['brgemas', 'brpases', 'brpases2', 'mixed']) for (const t of ['confirmed', 'access', 'delivered']) {
        const text = autoText(t, { kind: 'brawl', group, lang });
        assert.doesNotMatch(text, /undefined|WhatsApp/, `${t} ${group} ${lang}`);
        assert.doesNotMatch(text.replace(/No necesitamos ninguna contraseña|We don't need any password/, ''), /contraseña|password/i, `${t} ${group} ${lang}`);
    }
    assert.match(autoText('confirmed', { kind: 'brawl', group: 'brgemas' }), /tus Gemas.*Brawl Stars[^]*correo de tu Supercell ID[^]*te llegará un código/);
    assert.match(autoText('access', { kind: 'brawl' }), /Supercell te enviará un código[^]*no inicies sesión en Brawl Stars/);
    assert.match(autoText('delivered', { kind: 'brawl', group: 'brpases' }), /Tu pase ya está activo en tu cuenta de Brawl Stars/);
    assert.ok(autoText('confirmed', { kind: 'rocketleague', group: 'rlcreditos' }).includes('cuenta de Epic Games (la que usas en Rocket League)'));
    assert.ok(autoText('confirmed', { kind: 'uid', group: 'hoktokens', uid: '777' }).includes('ID de jugador «777»'));
    for (const [group, es, en, id] of [['ffdiamantes', 'tus Diamantes de Free Fire', 'your Free Fire Diamonds', 'ID de jugador'], ['bsoro', 'tu Oro de Blood Strike', 'your Blood Strike Gold', 'ID de jugador'],
        ['mldiamantes', 'tus Diamantes de Mobile Legends', 'your Mobile Legends Diamonds', 'ID de usuario'], ['mlsemanal', 'tu Pase Semanal de Diamantes', 'your Weekly Diamond Pass', 'ID de usuario'],
        ['sggemas', 'tus Gemas de Stumble Guys', 'your Stumble Guys Gems', 'ID de usuario']]) {
        assert.ok(autoText('confirmed', { kind: 'uid', group, uid: '777' }).includes(`${es} a tu ${id} «777»`), group);
        assert.ok(autoText('confirmed', { kind: 'uid', group, uid: '777', lang: 'EN' }).includes(en), group);
        assert.ok(!/undefined/.test(autoText('delivered', { kind: 'uid', mode: 'uid', group })), group);
    }
    assert.ok(autoText('confirmed', { kind: 'uid', mode: 'group', group: 'rbxgrupo', epicId: 'Pepe' }).includes('14 días'));
    // Prueba de Discord Nitro: link de activación + requisitos (cuenta de 1 mes, sin Nitro antes, cobro temporal de 1 US$)
    const key = autoText('confirmed', { kind: 'uid', mode: 'key', group: 'dcprueba' });
    for (const t of ['link para activar', '1 mes de creada', 'suscripción activa de Nitro', '0.99 US$', 'vale 24 horas', 'una vez por dirección IP']) assert.ok(key.includes(t), t);
    assert.ok(!key.includes('código'));
    assert.ok(autoText('confirmed', { kind: 'uid', mode: 'key', group: 'dcprueba', lang: 'EN' }).includes('US$0.99'));
    // Al entregar también van los pasos para activarlo
    const done = autoText('delivered', { kind: 'uid', mode: 'key', group: 'dcprueba', name: 'Ana' });
    for (const t of ['¡Listo, Ana!', 'Arriba en este chat tienes el link', 'Cómo activarlo', '1️⃣', '0.99 US$', 'vale 24 horas']) assert.ok(done.includes(t), t);
    assert.equal(done.split('24 horas').length - 1, 1); // sin repetir
    assert.ok(autoText('delivered', { kind: 'uid', mode: 'key', group: 'dcprueba', lang: 'EN' }).includes('How to activate it'));
    assert.ok(!autoText('delivered', { kind: 'uid', mode: 'uid', group: 'hoktokens' }).includes('Cómo activarlo'));
    assert.ok(autoText('confirmed', { kind: 'uid', mode: 'server', group: 'dcmejoras', link: 'https://discord.gg/abc' }).includes('discord.gg/abc'));
    assert.equal(autoText('access', { kind: 'uid', mode: 'group' }), null);
    // Robux con solo el usuario: cita su usuario y no habla de UID ni pide el acceso
    const user = autoText('confirmed', { kind: 'uid', mode: 'user', group: 'rbxusuario', epicId: 'Ana_123' });
    assert.ok(user.includes('tus Robux a tu usuario de Roblox «Ana_123»') && !/UID|botón verde/.test(user));
    assert.ok(autoText('delivered', { kind: 'uid', mode: 'user', group: 'rbxusuario' }).includes('Tus Robux ya están en tu cuenta'));
    // Gamepass: los Robux no llegan al momento
    for (const [lang, days] of [['ES', 'unos 5 días'], ['EN', 'about 5 days']]) {
        for (const key of ['confirmed', 'delivered']) assert.ok(autoText(key, { kind: 'uid', mode: 'pass', group: 'rbxpass', lang }).includes(days), `${key} ${lang}`);
    }
    assert.ok(autoText('delivered', { kind: 'wuwa', group: 'wwlunita' }).includes('Tu Lunita ya está en tu cuenta'));
});

test('correo al admin: datos de cada producto cuando van a cuentas distintas', async () => {
    const { orderAdminEmail, itemDetailsLine, differentAccounts } = await import('../src/emails/templates.js');
    const a = { name: '1.000 Pavos', price: 20, quantity: 1, image: '', details: { platform: 'Xbox' } };
    const b = { name: 'Pase de batalla', price: 25, quantity: 1, image: '', details: { gameName: 'OtroJugador' } };
    assert.equal(itemDetailsLine(b.details), 'Usuario: OtroJugador');
    assert.equal(differentAccounts([a, b]), true);
    assert.equal(differentAccounts([a, { ...a }]), false);       // misma cuenta
    assert.equal(differentAccounts([a, { ...b, details: null }]), false); // solo uno tiene datos
    const base = { orderId: 77, name: 'Ana', email: 'ana@prueba.test', total: 45, paymentMethod: 'yape', formData: { platform: 'Xbox' } };
    const two = orderAdminEmail({ ...base, items: [a, b] }).html;
    assert.ok(two.includes('Inicia sesión con: Xbox') && two.includes('Usuario: OtroJugador'));
    const one = orderAdminEmail({ ...base, items: [a] }).html;
    assert.ok(!one.includes('Inicia sesión con: Xbox')); // un solo producto: ya sale en "Datos del pedido"
    // Mobile Legends: su Zone ID va en `server`, pero no se llama «Servidor»; en los demás juegos, sí
    const ml = { id: 'ml-257-diamantes', name: '257 Diamantes', price: 14.5, quantity: 1, details: { uid: '123456789', server: '2345' } };
    const ww = { id: 'lunita-60-uid', name: '60 Lunita', price: 5, quantity: 1, details: { uid: '900000001', server: 'América' } };
    assert.equal(itemDetailsLine(ml.details, ml.id), 'UID / ID: 123456789 · Zone ID: 2345');
    const { orderClientEmail } = await import('../src/emails/templates.js');
    for (const mail of [orderAdminEmail, orderClientEmail]) {
        const zone = mail({ ...base, items: [ml], formData: ml.details }).html;
        assert.ok(zone.includes('Zone ID') && zone.includes('2345') && !zone.includes('Servidor'));
        assert.ok(mail({ ...base, items: [ww], formData: ww.details }).html.includes('Servidor'));
    }
});
