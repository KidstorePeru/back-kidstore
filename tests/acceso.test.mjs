// Acceso a las cuentas del pedido: cuántas pide, cuáles faltan y qué dice el mensaje automático (dic 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgresql://nadie@127.0.0.1:1/nada'; // no se conecta: solo lo pide db.js al cargar
const { accountsOf, accountsLeft } = await import('../src/lib/chat.js');
const { addAutoMessage, autoText, read } = await import('./mensajes.mjs');

const pavos = { id: 'pavos-2400', name: '2.400 V-Bucks' };
const cristales = { id: 'cristales-300', name: '300 Cristales de Génesis' };
const luna = { id: 'bendicion-welkin', name: 'Bendición de la Luna Welkin' };
const hsr = { id: 'esquirla-300', name: '300 Esquirlas Oníricas' };
const regalo = { id: 'v2:/17fe9b7908485ae800e611cbff3108d419b46d243de656a1678d62ebf1431087', name: 'Kim K festiva' };
const porUsuario = { id: 'usuario-1000-robux', name: '1.000 Robux' };
const porCuenta = { id: 'cuenta-1000-robux', name: '1.000 Robux' };
const club = { id: 'club-turquia', name: 'Club de Fortnite' };
const games = (list) => list.map((a) => a.game);

test('una cuenta por juego, no por producto; los regalos y lo que va sin acceso no piden ninguna', () => {
    assert.deepEqual(accountsOf([cristales, cristales, luna]), [{ game: 'genshin', ids: [cristales.id, luna.id], names: [cristales.name, luna.name] }]);
    assert.deepEqual(games(accountsOf([cristales, pavos, hsr])), ['genshin', 'fortnite', 'hsr']);
    assert.deepEqual(games(accountsOf([regalo, cristales, porUsuario])), ['genshin']);
    assert.deepEqual(accountsOf([regalo]), []);
    assert.equal(accountsOf([{ id: 'pavos-2400', name: `  Pavos\n${'x'.repeat(200)}` }])[0].names[0].length <= 80, true);
});

test('cada acceso con su producto cierra su cuenta', () => {
    const all = accountsOf([cristales, luna, pavos]);
    assert.deepEqual(games(accountsLeft(all, []).open), ['genshin', 'fortnite']);
    // Cualquiera de los productos de esa cuenta vale por ella; repetirlo no cierra otra
    for (const item of [cristales.name, luna.name]) assert.deepEqual(games(accountsLeft(all, [{ id: 1, item }, { id: 2, item }]).open), ['fortnite']);
    assert.deepEqual(accountsLeft(all, [{ id: 1, item: luna.name }, { id: 2, item: pavos.name }]), { open: [], left: 0 });
});

test('un acceso de antes, sin producto, vale por uno cualquiera: se sabe cuántos faltan', () => {
    const all = accountsOf([cristales, pavos, hsr]);
    assert.equal(accountsLeft(all, [{ id: 1 }]).left, 2);
    assert.equal(accountsLeft(all, [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]).left, 0);
    assert.equal(accountsLeft(accountsOf([pavos]), [{ id: 1 }]).left, 0);
});

test('Robux que pasan a «Vía Cuenta»: lo que llegó antes es de otra cuenta y falta la de Roblox', () => {
    const all = accountsOf([pavos, porCuenta]);
    assert.deepEqual(games(accountsLeft(all, [{ id: 3 }], { moved: 5 }).open), ['roblox']);
    assert.deepEqual(games(accountsLeft(all, [{ id: 3, item: pavos.name }], { moved: 5 }).open), ['roblox']);
    assert.equal(accountsLeft(all, [{ id: 3 }, { id: 9 }], { moved: 5 }).left, 0);
});

test('el Club que ya fue con un código no pide su cuenta', () => {
    const all = accountsOf([club, cristales]);
    assert.deepEqual(games(accountsLeft(all, [], { clubCode: true }).open), ['genshin']);
    assert.deepEqual(games(accountsLeft(accountsOf([club, pavos, cristales]), [], { clubCode: true }).open), ['fortnite', 'genshin']);
});

test('mensaje automático: el primero dice cuál falta y los demás son cortos', () => {
    const o = { kind: 'multi', games: ['Genshin Impact', 'Fortnite'] };
    const one = { got: [[cristales.name]], open: [[pavos.name]], left: 1, first: true, news: true };
    const first = autoText('access', { ...o, access: one });
    assert.match(first, /Recibimos el acceso de 300 Cristales de Génesis de forma segura\. Falta el de 2\.400 V-Bucks: envíalo con el botón verde/);
    assert.match(first, /código de verificación/);
    assert.match(autoText('access', { ...o, lang: 'EN', access: one }), /We still need the one for 2\.400 V-Bucks: send it with the green/);

    const last = { got: [[pavos.name]], open: [], left: 0, first: false, news: true };
    assert.equal(autoText('access', { ...o, access: last }), '🔒 Recibimos también el acceso de 2.400 V-Bucks. Ya tenemos todo: ¡empezamos con tu pedido!');
    assert.equal(autoText('access', { ...o, lang: 'EN', access: last }), "🔒 We also received the access for 2.400 V-Bucks. We have everything now: we're on it!");
    assert.equal(autoText('access', { ...o, access: { ...last, news: false } }), '🔒 Recibimos de nuevo el acceso de 2.400 V-Bucks.');
    assert.equal(autoText('access', { ...o, access: { got: [], open: [], left: 2, first: false, news: true } }), '🔒 Recibimos otro acceso. Faltan 2 más.');
    // Dos juegos con la misma cuenta, y una cuenta con varios productos
    assert.match(autoText('access', { ...o, access: { got: [[cristales.name, luna.name], [hsr.name]], open: [[pavos.name]], left: 1, first: true, news: true } }), /el acceso de 300 Cristales de Génesis y 300 Esquirlas Oníricas/);
    assert.match(autoText('access', { ...o, access: { ...one, got: [['A', 'B', 'C']] } }), /el acceso de A y 2 más de forma segura/);
});

test('con una sola cuenta el mensaje es el de siempre', () => {
    const text = autoText('access', { kind: 'genshin' });
    assert.match(text, /^🔒 Recibimos tu acceso de forma segura\. ¡Ya estamos con tu pedido!/);
    assert.equal(autoText('access', { kind: 'genshin', access: { got: [[cristales.name]], open: [], left: 0, first: true, news: true } }), text);
});

/** Mensaje que deja addAutoMessage en un pedido con esos productos (sin base de datos: se contestan sus consultas). */
async function said(key, products, { club: row = {}, access = null, lang = 'ES' } = {}) {
    let body = null;
    const db = { query: async (sql, params) => {
        if (/FROM orders o/.test(sql)) return { rows: [{ order_id: 1, lang, name: 'Ana', products: products.map((p) => p.id), details: [], names: products.map((p) => ({ ...p, qty: 1 })) }] };
        if (/clubCode/.test(sql)) return { rows: [{ choice: null, code_sent: false, code_last: true, ...row }] };
        if (/SELECT EXISTS/.test(sql)) return { rows: [{ trouble: false }] };
        if (/INSERT INTO order_messages/.test(sql)) { body = params[3]; return { rows: [{ id: 1 }], rowCount: 1 }; }
        throw new Error(`consulta inesperada: ${sql.slice(0, 60)}`);
    } };
    await addAutoMessage(1, key, db, { alone: true, access });
    return read(body);
}

test('pago confirmado: del regalo de Fortnite solo se habla si hay uno, y una sola vez', async () => {
    const gift = /Tu regalo de Fortnite va aparte/g, times = async (...items) => ((await said('confirmed', items)).match(gift) || []).length;
    assert.equal(await times(cristales, hsr), 0); // dos juegos con su cuenta, ningún regalo
    assert.equal(await times(porCuenta, hsr), 0);
    assert.equal(await times(pavos, cristales), 0);
    assert.equal(await times(regalo, cristales), 1);
    assert.equal(await times(regalo, cristales, hsr), 1);
    assert.equal(await times(regalo, club), 1); // el regalo no usa la cuenta con la que se activa el Club
    assert.equal(await times(regalo, pavos), 1);
    assert.equal(await times(regalo), 0); // el mensaje entero ya es el del regalo
    assert.doesNotMatch(await said('confirmed', [cristales, hsr], { lang: 'EN' }), /Your Fortnite gift/);
});

test('acceso recibido: con el Club ya enviado por código no se pide alejarse de Fortnite', async () => {
    const access = { got: [[cristales.name]], open: [], left: 0, first: true, news: true };
    const byCode = await said('access', [club, cristales], { club: { code_sent: true }, access });
    assert.match(byCode, /Genshin Impact/);
    assert.doesNotMatch(byCode, /Fortnite/);
    // Sin código, o si después del código prefirió que lo activemos nosotros, sí entramos a esa cuenta
    assert.match(await said('access', [club, cristales], { access }), /Fortnite/);
    assert.match(await said('access', [club, cristales], { club: { code_sent: true, choice: 'club_access', code_last: false }, access }), /Fortnite/);
});

const rp = (server, id = 'lol-1380-rp', name = '1.380 RP') => ({ id, name, server });

test('League of Legends en LAN y en LAS son dos cuentas, aunque sea el mismo producto', () => {
    const all = accountsOf([rp('LAN'), rp('LAS'), rp('LAS', 'lol-575-rp', '575 RP')]);
    assert.deepEqual(all, [
        { game: 'lol', server: 'LAN', ids: ['lol-1380-rp'], names: ['1.380 RP · LAN'] },
        { game: 'lol', server: 'LAS', ids: ['lol-1380-rp', 'lol-575-rp'], names: ['1.380 RP · LAS', '575 RP · LAS'] },
    ]);
    assert.deepEqual(accountsLeft(all, [{ id: 1, item: '1.380 RP · LAN' }]).open.map((a) => a.server), ['LAS']);
    assert.equal(accountsLeft(all, [{ id: 1, item: '1.380 RP · LAN' }, { id: 2, item: '575 RP · LAS' }]).left, 0);
    assert.equal(accountsOf([rp('LAN'), rp('LAN', 'lol-575-rp', '575 RP')]).length, 1);
    assert.deepEqual(accountsOf([rp('otro')]), [{ game: 'lol', ids: ['lol-1380-rp'], names: ['1.380 RP'] }]);
    assert.deepEqual(accountsOf([{ id: 'wild-cores-425', name: '425 Wild Cores', server: 'LAN' }])[0].server, undefined); // solo en League of Legends
});

test('Brawl Stars con otro juego: dice que de Brawl Stars solo hace falta el correo', async () => {
    const gemas = { id: 'brawl-30-gemas', name: '30 Gemas' };
    for (const [lang, only] of [['ES', /De Brawl Stars solo necesitamos el correo de tu Supercell ID, sin contraseña/], ['EN', /For Brawl Stars we only need your Supercell ID email, no password/]]) {
        assert.match(await said('confirmed', [gemas, cristales], { lang }), only);
        assert.doesNotMatch(await said('confirmed', [gemas], { lang }), only); // ya lo dice el mensaje entero
        assert.doesNotMatch(await said('confirmed', [pavos, cristales], { lang }), /Brawl Stars/);
    }
    // Con un regalo aparte, la cuenta a la que entramos es la misma de siempre: la de Brawl Stars
    const gift = await said('confirmed', [gemas, regalo]);
    assert.match(gift, /correo de tu Supercell ID/);
    assert.match(gift, /Tu regalo de Fortnite va aparte/);
    // Con el Club que ya fue con un código solo entramos a Brawl Stars: al entregar no se habla de una contraseña
    assert.doesNotMatch(await said('delivered', [gemas, club], { club: { code_sent: true } }), /contraseña/);
    assert.match(await said('delivered', [gemas, club], { club: { choice: 'club_access' } }), /cambiar tu contraseña/);
});

test('pago confirmado de LAN y LAS: el chat avisa que son dos cuentas', async () => {
    for (const [lang, two] of [['ES', /son dos cuentas, una de LAN y otra de LAS: envíanos el acceso de cada una/], ['EN', /two accounts, one on LAN and one on LAS/]]) {
        assert.match(await said('confirmed', [rp('LAN'), rp('LAS')], { lang }), two);
        assert.doesNotMatch(await said('confirmed', [rp('LAN'), rp('LAN', 'lol-575-rp', '575 RP')], { lang }), two);
    }
});

test('el mensaje que pide el acceso dice lo mismo que el formulario, según con qué inicia sesión', async () => {
    const { autoText } = await import('../src/lib/chatAuto.js');
    const ask = (kind, via, lang = 'ES') => autoText('confirmed', { kind, via, lang, name: 'Ana', orderId: '1' });
    for (const kind of ['access', 'rocketleague']) {
        assert.match(ask(kind, ''), /elige con qué inicias sesión y escribe \*tu correo\* y tu contraseña/);
        assert.match(ask(kind, 'Google'), /segura»\* y escribe \*el correo de tu cuenta de Google\* y tu contraseña/);
        assert.match(ask(kind, 'Steam'), /y escribe \*tu usuario de Steam\* y/);
        assert.match(ask(kind, 'Facebook'), /y escribe \*tu correo o celular de Facebook\* y/);
        assert.match(ask(kind, 'LEGO'), /y escribe \*tu correo o usuario de LEGO\* y/);
        assert.match(ask(kind, 'Steam', 'EN'), /button and enter \*your Steam username\* and password/);
        assert.match(ask(kind, '', 'EN'), /choose how you sign in and enter \*your email\* and password/);
    }
    assert.match(ask('xbox', ''), /segura»\* y escribe \*el correo de tu cuenta de Xbox\*/);
    assert.doesNotMatch(ask('xbox', 'Xbox'), /elige con qué/);
    assert.match(autoText('club_access', { lang: 'ES' }), /elige con qué inicias sesión y escribe \*tu correo\*/);
    assert.doesNotMatch(ask('genshin', ''), /con qué inicias|tu correo/);
    // Los de HoYoverse y Roblox: con lo que dijo, en vez de la lista de todas.
    assert.match(ask('genshin', 'Google'), /entrar a \*tu cuenta de Genshin Impact\* con Google\./);
    assert.match(ask('hsr', 'X (Twitter)'), /entrar a \*tu cuenta de Honkai: Star Rail\* con X \(Twitter\)\./);
    assert.match(ask('zzz', 'HoYoverse', 'EN'), /log in to \*your Zenless Zone Zero account\* with HoYoverse\./);
    assert.match(ask('roblox', 'Roblox'), /entrar a \*tu cuenta de Roblox\*\./);
    assert.match(ask('roblox', 'Apple'), /entrar a \*tu cuenta de Roblox\* con Apple\./);
    const got = (kind, via, lang = 'ES') => autoText('access', { kind, via, lang });
    assert.match(got('genshin', 'Google'), /Si Google o HoYoverse te envía/);
    assert.match(got('genshin', 'HoYoverse'), /Si HoYoverse te envía/);
    assert.match(got('zzz', ''), /Si HoYoverse, Google, Apple, Facebook o X te envía/);
    assert.match(got('roblox', 'Google', 'EN'), /If Google or Roblox sends/);
});
