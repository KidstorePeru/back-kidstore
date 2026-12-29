// Monedas de TikTok: qué pedidos se aceptan, qué mensajes parecen un código y qué se le dice al cliente en cada paso.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tiktokOtp, tiktokVia, TIKTOK_MAX_COINS, TIKTOK_PRODUCTS, TIKTOK_TERMS, hasQrLink, looksLikeCode, looksLikePassword, tiktokOrder, tiktokQrUrl } from '../src/lib/tiktok.js';
import { deliveryKind, directMode, needsAccess, orderGroup, proofFlowKeyFor } from '../src/lib/paymentProof.js';
import { orderClientEmail, orderAdminEmail, orderStatusEmail, tiktokAgainEmail } from '../src/emails/templates.js';
import { adminTexts, customerTexts } from '../src/lib/push.js';
import { publicName } from '../src/lib/productNames.js';
import { itemGame, REVIEW_GAMES } from '../src/lib/reviewGames.js';
import { openAccess, openSealed, sealAccess } from '../src/lib/accessVault.js';
import { autoText } from './mensajes.mjs';

const coins = (n, quantity = 1, details = {}) => ({ id: `tiktok-${n}-monedas`, quantity, details: { gameName: '@Maria.Live', terms: TIKTOK_TERMS, ...details } });
const pavos = { id: 'pavos-800', quantity: 1, details: null };
const check = (items, o = {}) => tiktokOrder(items, { on: true, currency: 'PEN', ...o });

test('pedido: solo pasa el que se puede entregar', () => {
    assert.equal(check([pavos]), null, 'sin monedas no hay nada que mirar');
    assert.deepEqual(check([coins(1000)]), { user: 'maria.live' });
    assert.deepEqual(check([coins(500, 2), coins(1000, 1, { gameName: 'maria.live' })]), { user: 'maria.live' });
    assert.equal(TIKTOK_MAX_COINS, 30_000);
    assert.deepEqual(check([coins(10000, 2), coins(5000), coins(1000, 5)]), { user: 'maria.live' }, 'justo en el tope');
    for (const id of TIKTOK_PRODUCTS) assert.equal(check([{ ...coins(1), id }]).user, 'maria.live', id);
    for (const [items, code, o] of [
        [[coins(1000)], 'TIKTOK_OFF', { on: false }],
        [[coins(1000), pavos], 'TIKTOK_ALONE'],
        [[coins(1000)], 'TIKTOK_PEN', { currency: 'USD' }],
        [[{ ...coins(1000), details: null }], 'TIKTOK_USER'],
        [[coins(1000, 1, { gameName: 'dos palabras' })], 'TIKTOK_USER'],
        [[coins(1000, 1, { gameName: 'ana@gmail.com' })], 'TIKTOK_USER'],
        [[coins(500), coins(350, 1, { gameName: 'otra' })], 'TIKTOK_USER'],
        [[coins(500), coins(350, 1, { gameName: '' })], 'TIKTOK_USER'],
        [[coins(30000), coins(350)], 'TIKTOK_MAX'],
        [[coins(30000, 2)], 'TIKTOK_MAX'],
        [[coins(500, 61)], 'TIKTOK_MAX'],
        [[coins(1000, 1, { terms: '2025-01-01' })], 'TIKTOK_TERMS'],
        [[coins(500), coins(350, 1, { terms: undefined })], 'TIKTOK_TERMS'],
        [[{ ...coins(1), id: 'tiktok-9000-monedas' }], 'BAD_ITEM'],
        [[{ ...coins(1), id: 'tiktok-01000-monedas' }], 'BAD_ITEM'],
        [[{ ...coins(1), id: 'tiktok-1000-monedas-ua' }], 'BAD_ITEM'],
        [[{ ...coins(1), id: 'TikTok-1000-monedas' }], 'BAD_ITEM'],
        [[pavos, { ...coins(1), id: 'tiktok-verificado' }], 'BAD_ITEM', { on: false }],
    ]) assert.deepEqual(check(items, o), { code }, JSON.stringify(items));
});

test('código de TikTok: solo lo que puede serlo, limpio, o el único número del mensaje que pegó', () => {
    for (const [raw, want] of [['482913', '482913'], [' 482 913 ', '482913'], ['482-913.', '482913'], ['4829', '4829'], ['12345678', '12345678'], ['a7k2qd', 'A7K2QD'],
        ['[TikTok] 482913 es tu código de verificación, válido por 5 minutos', '482913'], ['Tu código:\n482913', '482913']]) assert.equal(tiktokOtp(raw), want, raw);
    for (const raw of ['', '   ', '123', '123456789', 'abcdef', 'hola', 'Hola1234', 'miclave1', 'mi clave es Hola12', 'mi clave es Hola1234', 'usuario maria2024', '482913 o 482914', 'á7k2qd', null, undefined, 482913, ['482913'], { a: 1 }, `${'x '.repeat(300)}482913`]) assert.equal(tiktokOtp(raw), null, String(raw));
    assert.deepEqual(['phone', 'email', 'sms', '', null, ['phone']].map(tiktokVia), ['phone', 'email', null, null, null, null]);
});

test('mensajes: un código no pasa; el número de operación y lo demás, sí', () => {
    for (const t of ['123456', '1234', ' 123 456 ', '12-34-56', '1 2 3 4 5 6', '123456.', '１２３４５６', 'mi código es 123456', 'CODIGO: 123-456', 'the code is 12345', 'código123456', 'me llegaron códigos: 998877',
        'me ha llegado 482913', 'me han llegado: 482913', 'pin 482913', 'mi PIN: 4829', 'cod 482913', 'me llegó 482913', 'Me llego el 482 913', 'me llegó por sms: 482913', 'I got 482913'])
        assert.equal(looksLikeCode(t), true, t);
    for (const t of ['', 'hola', '123', '1234567', '12345678', '12 345 678', '987654321', 'código de operación 123456', 'operation code 123456', 'operación 123456', 'código 1234567', 'código 123 4567',
        '¿qué código?', 'con el código de descuento quiero 1000 monedas', '12:30', '49.90', 'S/ 49.90', 'pagué 1000 soles', 'llego a las 1230',
        'aún no me llegó mi pedido 700123', 'solo me llegaron 1000', 'me llegó 1000 de 2000', 'me llegó S/49.90', 'me llegó la operación 482913', 'cod. de operación 482913', '1000', '2000.', 'código QR para 1000 monedas', '¿el código QR es para los 2000?', 'no me carga el código QR 2 veces',
        'cód. op. 482913', 'código de transacción 482913', 'código de Yape 482913', 'the QR code for 1000'])
        assert.equal(looksLikeCode(t), false, t);
});

test('mensajes: entregar una contraseña no pasa; preguntar por ella, sí', () => {
    for (const t of ['mi contraseña es Hola1234', 'usuario maria.live clave Hola1234', 'CONTRASEÑA:Hola1234', 'clave = hola_mundo', 'password Hola1234', 'my password is: Hola1234', 'mi contraseña de TikTok es Hola1234',
        'la clave de mi cuenta: "Hola1234"', 'Usuario: maria.live\nContraseña:\nHola1234', 'clave 482913', 'mi contraseña actual es Hola1234', 'la contraseña que uso es Hola1234', 'mi contra es Hola1234', 'mi contra: Hola1234', 'contraseña de @maria.live Hola1234', 'ＣＬＡＶＥ Hola1234',
        'mi contraseña es esta: Hola1234', 'la clave es esta Hola1234', 'mi contraseña es la siguiente:\nHola1234', 'my password is this: Hola1234', 'mi clave de TikTok Hola1234', 'contraseña tik tok Hola1234'])
        assert.equal(looksLikePassword(t), true, t);
    for (const t of ['¿me piden contraseña?', '¿cuál es la clave para comprar 1000 monedas?', '¿Mi contraseña es necesaria?', 'no doy mi contraseña, gracias', 'la clave es pagar S/49.90', 'clave de operación: 12345678', 'clave operación 12345678',
        'n.º de operación 12345678', 'olvidé mi contraseña. Mi pedido es 700123', '¿quieren la contraseña de @maria.live22?', 'mi usuario es maria.live2024', 'mi clave es la de siempre', 'mi contraseña es esta?', '¿la clave de TikTok es necesaria para 1000 monedas?', 'no recuerdo la clave de TikTok', 'mi contraseña es necesaria!', 'olvidé la contraseña de maria_92', 'cambié la contraseña de mi cuenta maria_92', 'estoy en contra: 20260101'])
        assert.equal(looksLikePassword(t), false, t);
});

test('enlace del QR: se reconoce dentro de cualquier texto, y uno que su página no puede dibujar no vale', () => {
    const url = 'https://www.tiktok.com/t/ZAbCdEfGh1/', scan = `https://www.tiktok.com/passport/web/scan_index/?aid=1459&token=${'a'.repeat(40)}`;
    for (const t of [url, `${url},`, `(${url})`, `QR:${url}`, 'mira www.tiktok.com/t/ZAbCdEfGh1 ya', 'tiktok.com/t/ZAbCdEfGh1', url.toUpperCase(), scan, `«${scan}»`, 'https://www.tik\u200Btok.com/t/ZAbCdEfGh1/']) assert.equal(hasQrLink(t), true, t);
    for (const t of ['', 'https://www.tiktok.com/@maria.live', 'entra a tiktok.com y toca Perfil', 'https://www.kidstoreperu.com/t/abcdefgh']) assert.equal(hasQrLink(t), false, t);
    const long = (n) => { let u = scan; for (let i = 0; u.length < n; i++) { const key = `&k${i}=`, left = n - u.length - key.length; u += key + 'b'.repeat(left > 70 ? 60 : left); } return u; };
    assert.deepEqual([412, 413].map((n) => [long(n).length, tiktokQrUrl(long(n))?.length]), [[412, 412], [413, undefined]]);
    assert.equal(tiktokQrUrl(`${scan}&k${'ñ'.repeat(70)}=1`), null, 'corto al pegarlo, largo al normalizarlo');
});

test('cifrado: el enlace se abre con la función general y no se confunde con un acceso', () => {
    process.env.CHAT_VAULT_KEY ||= 'llave-de-prueba-tiktok';
    const url = 'https://www.tiktok.com/t/ZAbCdEfGh-1x/', sealed = sealAccess({ url });
    assert.ok(!sealed.includes('ZAbCdEfGh') && !Buffer.from(sealed, 'base64').toString('latin1').includes('tiktok'));
    assert.deepEqual(openSealed(sealed), { url });
    assert.deepEqual(openAccess(sealed), { login: '', password: '' });
    assert.deepEqual(openAccess(sealAccess({ login: 'ana', password: 'x' })), { login: 'ana', password: 'x' });
    for (const bad of [null, '', 'xx', `${sealed.slice(0, -4)}AAAA`]) assert.equal(openSealed(bad), null);
});

test('cómo se entrega: sin acceso a la cuenta y con su propio modo, grupo, interruptor y juego', () => {
    const ids = ['tiktok-350-monedas', 'tiktok-1000-monedas'];
    assert.deepEqual([deliveryKind(ids), directMode(ids), needsAccess(deliveryKind(ids)), orderGroup(ids), proofFlowKeyFor(ids[0])], ['uid', 'qr', false, 'ttmonedas', 'flow:comprobante:tiktok']);
    assert.deepEqual([itemGame(ids[0]), REVIEW_GAMES.tiktok], ['tiktok', 'TikTok']);
    assert.deepEqual([publicName({ id: ids[1], name: 'Gana dinero ya' }), publicName({ id: ids[1], name: '' }, 'EN'), publicName({ id: ids[0], name: '350 Monedas' })], ['1.000 Monedas', '1,000 Coins', '350 Monedas']);
});

const OFF = { ES: { when: 'mañana a las 9:00 a. m.', joke: 'Broma.', hours: 'x' }, EN: { when: 'tomorrow at 9:00 a.m.', joke: 'Joke.', hours: 'x' } };
const FALSE_CLAIMS = /\bUID\b|ningún acceso|any access|no tienes que hacer nada|(don't|do not) (have|need) to do anything|oficial|official|autorizad|authorized|garantiza|guarantee|al instante|instantly|\bsiempre\b|\balways\b|más barato|cheapest/i;
const words = (t) => t.split(/\s+/).filter((w) => /[\p{L}\d]/u.test(w)).length;

test('mensajes automáticos: cortos, ciertos y con lo que toca hacer, en español e inglés', () => {
    const say = (key, o = {}) => autoText(key, { name: 'María Fernanda', orderId: 123456, kind: 'uid', mode: 'qr', modes: ['qr'], group: 'ttmonedas', epicId: 'maria_live.pe', amount: 'S/ 49.90', shot: 2, ...o });
    for (const lang of ['ES', 'EN']) {
        for (const key of ['received', 'confirmed', 'delivered', 'rejected', 'refunded']) for (const off of [null, OFF[lang]]) {
            const t = say(key, { lang, off, qrSent: true });
            assert.doesNotMatch(t, FALSE_CLAIMS, t);
            assert.ok(words(t) <= 65, `${words(t)}: ${t}`);
            if (off && (key === 'received' || key === 'confirmed')) assert.ok(t.includes(off.when), t);
        }
        const ready = lang === 'ES' ? '«Estoy listo»' : '"I\'m ready"';
        assert.ok(say('confirmed', { lang }).includes(ready) && say('confirmed', { lang }).includes('@maria_live.pe'));
    }
    assert.match(say('confirmed'), /Nunca te pedimos tu contraseña\. Si TikTok te manda un código, escríbelo solo en la casilla de esta página/);
    for (const lang of ['ES', 'EN']) for (const key of ['received', 'confirmed']) assert.doesNotMatch(say(key, { lang }), /\bQR\b|escáner|scanner/, 'en el celular solo ve un botón');
    assert.match(say('delivered'), /Ya cerramos nuestra sesión.*Administrar dispositivos/s);
    for (const key of ['rejected', 'refunded']) {
        assert.match(say(key, { qrSent: true }), /¿Llegaste a aprobar en TikTok\?/);
        assert.match(say(key, { qrSent: true, lang: 'EN' }), /Did you approve our sign-in on TikTok\?/);
        assert.doesNotMatch(say(key), /TikTok|sesión/, 'sin QR enviado no se le asusta');
    }
    // Los demás juegos dicen lo de siempre.
    assert.match(autoText('confirmed', { kind: 'uid', mode: 'uid', modes: ['uid'], group: 'hoktokens', uid: '123' }), /no tienes que hacer nada más/);
    assert.doesNotMatch(autoText('refunded', { kind: 'access', amount: 'S/ 5.00' }), /TikTok/);
});

test('correos: el de pago confirmado pide entrar a su pedido; el de entrega dice que la sesión se cerró', () => {
    const o = { orderId: 5, name: 'Ana', items: [{ product_id: 'tiktok-1000-monedas', name: '1.000 Monedas', quantity: 1 }], trackUrl: 'https://www.kidstoreperu.com/mi-pedido?c=x', proof: true, kind: 'uid', modes: ['qr'] };
    const [ok, okEn, night, done] = [{ status: 'processing' }, { status: 'processing', lang: 'EN' }, { status: 'processing', off: OFF.ES }, { status: 'delivered', qrSent: true }]
        .map((x) => orderStatusEmail({ ...o, ...x }).html);
    assert.match(ok, /Estoy listo/); assert.match(okEn, /I'm ready/); assert.ok(night.includes(OFF.ES.when));
    for (const html of [ok, okEn, night, done]) assert.doesNotMatch(html.replace(/<[^>]+>/g, ' '), FALSE_CLAIMS);
    assert.ok(/Ya cerramos nuestra sesión/.test(done) && !/Si llegaste a aprobar en TikTok/.test(done));
    for (const status of ['cancelled', 'rejected', 'refunded']) {
        const html = (x) => orderStatusEmail({ ...o, status, amount: 'S/ 49.90', ...x }).html;
        assert.match(html({ qrSent: true }), /Si llegaste a aprobar en TikTok/, status);
        assert.match(html({ qrSent: true, lang: 'EN' }), /If you approved our sign-in on TikTok/, status);
        assert.doesNotMatch(html({}), /aprobar en TikTok/, `${status} sin haberle mandado ninguno`);
    }
    // Otros juegos, sin cambios.
    const uid = orderStatusEmail({ ...o, status: 'processing', modes: ['uid'] }).html;
    assert.ok(/con los datos que nos diste/.test(uid) && !/Estoy listo/.test(uid));
    assert.ok(/link para activar/.test(orderStatusEmail({ ...o, status: 'processing', modes: ['key'] }).html));
    assert.ok(/con los datos que nos diste/.test(orderStatusEmail({ ...o, status: 'processing', modes: ['key', 'qr'] }).html));
});

test('correo «aprueba otra vez»: qué hacer y el botón a su pedido, sin enlaces de TikTok', () => {
    const o = { orderId: 5, name: 'Ana', user: 'maria_live', trackUrl: 'https://www.kidstoreperu.com/mi-pedido?c=x' };
    for (const lang of ['ES', 'EN']) for (const other of [false, true]) {
        const m = tiktokAgainEmail({ ...o, lang, other }), t = m.html.replace(/<[^>]+>/g, ' ');
        assert.ok(m.subject.includes('#5') && m.html.includes('mi-pedido?c=x') && t.includes(lang === 'ES' ? '«Estoy listo»' : '“I\'m ready”'), t);
        assert.equal(t.includes('@maria_live'), other);
        assert.doesNotMatch(t, FALSE_CLAIMS); assert.doesNotMatch(m.html, /tiktok\.com/);
    }
    // Un usuario que parece una web no va con nuestra marca (como en el correo del pedido).
    assert.match(tiktokAgainEmail({ ...o, other: true, user: 'maria.live' }).html, /cámbiate a la cuenta que escribiste en tu pedido/);
});

test('correo del pedido: se ve su usuario y no el aviso que aceptó', () => {
    const items = [{ id: 'tiktok-500-monedas', name: '500 Monedas', price: 24.9, quantity: 1, details: { gameName: 'maria.live', terms: TIKTOK_TERMS } },
        { id: 'tiktok-350-monedas', name: '350 Monedas', price: 17.9, quantity: 1, details: { gameName: 'maria.live', terms: TIKTOK_TERMS } }];
    const o = { orderId: 5, name: 'Ana', email: 'ana@example.com', items, total: 42.8, paymentMethod: 'yape', formData: { gameName: 'maria.live' }, review: true, trackUrl: 'https://x.test' };
    const team = orderAdminEmail(o).html;
    assert.ok(/Usuario de TikTok/.test(team) && team.includes('@maria.live') && !team.includes(TIKTOK_TERMS), 'al equipo le llega para copiarlo tal cual');
    const mine = (lang) => orderClientEmail({ ...o, lang, formData: { gameName: 'maria_live' } }).html;
    assert.ok(/Usuario de TikTok/.test(mine('ES')) && mine('ES').includes('maria_live') && !mine('ES').includes(TIKTOK_TERMS));
    assert.match(mine('EN'), /TikTok username/);
});

test('avisos push: dicen qué pasa, a quién le toca y nunca llevan el enlace', () => {
    const who = { dbId: 7, orderId: 123, name: 'Ana' }, to = { orderId: 123, token: 'tok', lang: 'ES' };
    const all = [adminTexts.tiktokReady(who), adminTexts.tiktokOk(who), adminTexts.tiktokQr(who), customerTexts.tiktokQr(to), customerTexts.tiktokAgain(to), customerTexts.tiktokQr({ ...to, lang: 'EN' }), customerTexts.tiktokAgain({ ...to, lang: 'EN' }),
        ...['ES', 'EN'].map((lang) => customerTexts.tiktokOther({ ...to, lang, user: 'maria.live' })),
        adminTexts.tiktokCode(who), adminTexts.tiktokAsked(who), ...['ES', 'EN'].flatMap((lang) => ['phone', 'email'].flatMap((via) => [false, true].map((bad) => customerTexts.tiktokCode({ ...to, lang, via, bad }))))];
    for (const p of all) assert.ok(p.title.includes('#123') && p.body && p.tag && !/tiktok\.com/.test(JSON.stringify(p)), JSON.stringify(p));
    assert.equal(all[0].urgent, true);
    assert.ok(/Se abrió otra cuenta de TikTok/.test(all[7].title) && /Cámbiate a @maria\.live.*«Estoy listo»/.test(all[7].body) && /Switch to @maria\.live/.test(all[8].body));
    assert.ok(all[9].urgent && all[9].tag === all[0].tag && all[10].tag === all[2].tag, 'el código vence en minutos; que se pidió uno, aparte');
    assert.match(all[10].body, /Si no fuiste tú, revisa el panel/);
    assert.deepEqual(all.slice(11, 15).map((p) => p.body), ['Mira tu celular y escribe el código', 'Mira tu celular y escribe el último', 'Mira tu correo y escribe el código', 'Mira tu correo y escribe el último'].map((t) => `${t} en la página de tu pedido. Toca para abrirla.`));
    assert.match(all[12].title, /Ese código no sirvió/);
    assert.match(all[2].body, /Si no fuiste tú, revisa el panel/);
    assert.equal(new Set([all[0].tag, all[2].tag]).size, 2, 'el aviso de seguridad no lo tapa el siguiente');
});
