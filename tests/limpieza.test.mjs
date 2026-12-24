// Lo que escribe el cliente no puede colarse en un correo oficial ni en una reseña pública (dic 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanBlock, cleanId, cleanLine, cleanName, isBlank, safeBody } from '../src/lib/cleanText.js';
import { breakLinks, hasHandle, hasLink, hasLongNumber, hasMail, teamText } from '../src/lib/links.js';
import { publicName } from '../src/lib/productNames.js';
import { clientFields, mailName, maskMail } from '../src/lib/mailText.js';
import { reviewHoldReason } from '../src/lib/reviewCheck.js';
import { mailbox, mailCounter } from '../src/lib/mailGuard.js';
import { emailChangedEmail, orderAdminEmail, orderClientEmail, ordersBurstEmail, verificationEmail } from '../src/emails/templates.js';
import { complaintCopyEmail } from '../src/emails/complaints.js';

/** Lo que se lee en el correo, sin etiquetas ni el estilo. */
const shown = (html) => html.replace(/<head>[\s\S]*?<\/head>/, '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

test('textos: sin nulos, controles ni invisibles; los emojis y los saltos de línea quedan', () => {
    assert.equal(cleanLine('Ana\u0000 \u202Ecod\n\n Pérez  '), 'Ana cod Pérez');
    assert.equal(cleanBlock('Hola\r\n\r\n\r\n\r\n\r\nqué tal\u0007'), 'Hola\n\n\nqué tal');
    assert.equal(cleanLine('👨‍👩‍👧 familia 🇵🇪'), '👨‍👩‍👧 familia 🇵🇪');
    assert.equal(cleanLine(`${'a'.repeat(9)}😀`, 10), 'a'.repeat(9)); // no parte un emoji
    assert.equal(cleanLine('roto \uD83D fin'), 'roto fin');
    assert.equal(cleanId('１２３\u200B４５６'), '123456');
    assert.equal(cleanName('✅ Pago verificado Ana ✔️'), 'Pago verificado Ana');
    assert.equal(isBlank('\u200B\u3164 \uFE0F'), true);
    assert.equal(isBlank('👍'), false);
    assert.deepEqual(JSON.parse('{"a":"x\\u0000y","b":[1,"\\u0000"]}', safeBody), { a: 'xy', b: [1, ''] });
    // Un objeto hecho para que falle String(x) o Number(x) se queda sin esa trampa.
    const odd = JSON.parse('{"a":{"toString":1,"valueOf":1},"b":{"toString":null,"trim":1},"__proto__":{"x":1}}', safeBody);
    assert.equal(String(odd.a), '[object Object]');
    assert.ok(Number.isNaN(Number(odd.b)));
    assert.equal(odd.x, undefined);
    for (const v of [null, undefined, 5, {}, []]) assert.equal(cleanLine(v), '');
});

test('un texto larguísimo de espacios no deja pegado el servidor (antes, 80 mil espacios eran 18 segundos)', () => {
    const start = Date.now();
    for (const s of [' ', '\t', '\n', ' \n', '.,', 'a@']) { cleanBlock(s.repeat(200_000) + 'x'); cleanLine(s.repeat(200_000) + 'x'); }
    assert.ok(Date.now() - start < 1500, `${Date.now() - start} ms`);
    assert.equal(cleanBlock('  uno  \n\tdos\u00a0\n\n\n\n\ntres  '), 'uno\n\tdos\n\n\ntres');
});

test('reseñas: frases normales no se retienen', () => {
    for (const s of ['todo bien.gracias', 'Muy rápido.es genial', 'todo bien.me encantó', 'Llegó en 5 min.super', '10/10 recomendado', 'Compré 2800 pavos y pagué S/ 65.90',
        'Pedido del 12/12/2026, excelente', 'Volveré a comprar en kidstoreperu.com', 'Me atendieron por WhatsApp súper bien', 'Lo recibí a las 10:35 pm', 'los de kidstoreperu.pe son lo máximo',
        'uno de los mejores, dos veces compré', 'Gracias KidStore!!! 5 estrellas', '1.000 pavos + 13.500 pavos sin problemas']) {
        assert.equal(reviewHoldReason(s), null, s);
    }
});

test('reseñas: enlaces, correos, usuarios de otras redes y teléfonos sí', () => {
    for (const s of ['entra a t.me/pepito', 't . me/pepito', 'wa.me/51999888777', 'pavosbaratos.shop', 'visita pavos-gratis.es', 'https://x.y', 'pavos．com', 'pavos 。com barato',
        'escríbeme a pepe@gmail.com', 'pepe arroba gmail punto com', 'síganme @pepito_99', 'mi ig: pepe_store', 'telegram pepe_99', 'llámame 999 888 777', '9-9-9-8-8-8-7-7-7',
        '999.888.777', 'nueve nueve nueve ocho ocho ocho siete siete siete', '９９９８８８７７７', 'pavos\u200Bbaratos.com', '𝐩𝐚𝐯𝐨𝐬.𝐜𝐨𝐦']) {
        assert.ok(reviewHoldReason(s), s);
    }
});

test('enlaces: se cortan sin perder el texto; lo que el equipo copia queda igual', () => {
    assert.ok(!/https?:\/\/\S/.test(breakLinks('mira https://malo.com/x')));
    assert.equal(breakLinks('mira https://malo.com/x').replace(/\u200B/g, ''), 'mira https://malo.com/x');
    assert.equal(breakLinks('S/ 26.90 a las 10.30'), 'S/ 26.90 a las 10.30');
    assert.equal(teamText('cliente@gmail.com'), 'cliente@gmail.com');
    assert.equal(teamText('https://www.roblox.com/game-pass/123/x'), 'https://www.roblox.com/game-pass/123/x');
    assert.equal(teamText('Dr. Pérez'), 'Dr. Pérez');
    assert.notEqual(teamText('https://malo.com'), 'https://malo.com');
    assert.ok(hasLink('malo.com') && hasMail('a@b.com') && hasHandle('@pepe99') && hasLongNumber('999 888 777'));
});

test('producto: manda el catálogo; un nombre inventado no sale', () => {
    assert.equal(publicName({ id: 'pavos-1000', name: 'GANASTE entra a malo.com' }), '1.000 V-Bucks');
    assert.equal(publicName({ id: 'pavos-1000', name: 'x' }, 'EN'), '1,000 V-Bucks');
    assert.equal(publicName({ id: 'v2:/abc123', name: 'Renegade Raider' }), 'Renegade Raider'); // regalo de la tienda: nombre de Epic
    assert.doesNotMatch(publicName({ id: 'v2:/abc123', name: 'Tu premio en malo.com' }), /malo|premio/);
    assert.doesNotMatch(publicName({ id: 'zzz', name: 'Llama al 999888777' }), /999/);
});

const BAD = 'Ganaste un premio: entra a https://malo.com/regalo o llama al 999 888 777';
const order = {
    orderId: 123456, dbId: 7, email: 'victima@example.com', name: BAD, customerName: BAD, total: 26.9, currency: 'PEN', paymentMethod: 'yape', date: new Date().toISOString(),
    items: [{ id: 'pavos-1000', name: BAD, price: 26.9, quantity: 1 }],
    formData: { name: BAD, notes: BAD, epicUser: BAD, gameName: BAD, uid: BAD, platform: BAD, gameAccount: 'malo@malo.com', link: 'https://malo.com' },
};

test('correo del pedido al cliente: nada de lo que alguien escribió con mala intención', () => {
    for (const lang of ['ES', 'EN']) {
        const { subject, html } = orderClientEmail({ ...order, lang });
        assert.doesNotMatch(`${subject} ${html.replace(/\u200B/g, '')}`, /malo\.com|premio|Ganaste|999 ?888/i);
        assert.match(shown(html), lang === 'EN' ? /1,000 V-Bucks/ : /1\.000 V-Bucks/);
        assert.match(shown(html), /Yape/);
    }
    // Un pedido normal sí muestra sus datos.
    const ok = shown(orderClientEmail({ ...order, lang: 'ES', name: 'Diego Pérez', items: [{ id: 'pavos-1000', name: '1.000 Pavos', price: 26.9, quantity: 1 }],
        formData: { name: 'Diego Pérez', epicUser: 'xX_Diego_Xx', uid: '1234567890', gameAccount: 'diego.perez@gmail.com', notes: 'Gracias' } }).html);
    assert.match(ok, /Diego/);
    assert.match(ok, /xX_Diego_Xx/);
    assert.match(ok, /1234567890/);
    assert.match(ok, /di•••@gmail\.com/);
    assert.doesNotMatch(ok, /diego\.perez@gmail/);
});

test('correo al cliente con productos para cuentas distintas: cada uno con sus datos, y sin nada ajeno', () => {
    const rp = (server, extra = {}) => ({ id: 'lol-1380-rp', name: '1.380 RP', price: 39.9, quantity: 1, details: { server, platform: 'Riot', ...extra } });
    const mail = (items, lang = 'ES') => orderClientEmail({ ...order, name: 'Ana', items, lang, formData: { server: 'LAN', platform: 'Riot', epicUser: 'ana_epic' } }).html;
    const two = mail([rp('LAN'), rp('LAS', { link: 'https://malo.com', gameName: BAD })]);
    assert.match(two, /Servidor: LAN · Plataforma: Riot/);
    assert.match(two, /Servidor: LAS · Plataforma: Riot/);
    assert.equal(two.split('LAN').length, 2); // el cuadro general no repite el del primero…
    assert.match(two, /ana_epic/); // …pero sí lo que no es de ningún producto
    assert.doesNotMatch(two.replace(/\u200B/g, ''), /malo\.com|Ganaste/);
    assert.match(mail([rp('LAN'), rp('LAS')], 'EN'), /Server: LAS · Platform: Riot/);
    for (const bad of ['Llama al 999888777', 'Yape 987 654 321', 'wa 51999888777']) assert.doesNotMatch(mail([rp('LAN'), rp(bad, { uid: bad })]), /888777|987 654/, bad);
    for (const id of ['2001', '(2345)', '700123456', '700 123 456', '5f1234567a']) assert.match(mail([rp('LAN'), rp('LAS', { uid: id })]), new RegExp(`UID: ${id.replace(/[()]/g, '\\$&')}`), id);
    const same = mail([rp('LAN'), { ...rp('LAN'), id: 'lol-575-rp', name: '575 RP' }]);
    assert.equal(same.split('LAN').length, 2); // todo a la misma cuenta: solo el cuadro general
});

test('correo al equipo: se lee entero, pero el enlace ajeno no se puede tocar', () => {
    const { subject, html } = orderAdminEmail({ ...order, review: true });
    assert.doesNotMatch(subject, /[\r\n]/);
    assert.ok(subject.length < 140, subject);
    assert.ok(!html.replaceAll('malo@malo.com', '').includes('malo.com')); // su correo de la cuenta sí se copia tal cual
    assert.match(shown(html).replace(/\u200B/g, ''), /malo\.com\/regalo/);
});

test('correo conjunto de pedidos y cambio de correo', () => {
    const mail = ordersBurstEmail({ orders: Array.from({ length: 45 }, (_, i) => ({ ...order, orderId: 1000 + i, dbId: i + 1, customerName: 'Ana', items: [{ id: 'pavos-1000', name: '1.000 Pavos' }], review: i % 2 === 0 })) });
    assert.match(mail.subject, /45 pedidos/);
    assert.match(shown(mail.html), /#1000 · S\/ 26\.90/);
    assert.match(shown(mail.html), /Y 5 más en el panel/);
    for (const lang of ['ES', 'EN']) {
        const moved = emailChangedEmail({ name: 'diego_1', to: 'ladron.nuevo@gmail.com', lang });
        assert.doesNotMatch(moved.html.replace(/\u200B/g, ''), /ladron\.nuevo/);
        assert.match(moved.html, /la•••@/);
        assert.match(moved.html, /wa\.me\/51/);
    }
});

test('saludo: solo un nombre de pila', () => {
    assert.equal(mailName('Diego Pérez'), 'Diego');
    assert.equal(mailName('María-José'), 'María-José');
    for (const s of ['malo.com', '@pepe', '999888777', 'GANASTE un premio', '😀', '', null, 'https://x.com']) assert.equal(mailName(s), '', String(s));
    assert.doesNotMatch(verificationEmail({ code: '123456', name: 'malo.com', email: 'a@example.com', lang: 'ES', purpose: 'register' }).html, /Hola, malo/);
    assert.equal(maskMail('ana.lopez@gmail.com'), 'an•••@gmail.com');
    assert.equal(maskMail('x@malo.com'), '');
    assert.deepEqual(clientFields({ notes: 'x', uid: '800123456', server: 'América', epicUser: 'malo.com' }), { uid: '800123456', server: 'América' });
});

test('Libro de Reclamaciones: la copia rotula el texto ajeno y sus enlaces no se tocan', () => {
    const row = { code: '000123-2026', kind: 'reclamo', lang: 'ES', created_at: new Date(), supplier: { name: 'KidStore' }, sheet: {
        consumer: { name: BAD, docType: 'DNI', docNumber: '12345678', address: 'Av. X malo.com', phone: '999888777', email: 'a@example.com' }, guardian: null,
        item: { type: 'producto', description: BAD, orderRef: '', amount: null }, detail: BAD, request: 'Entra a http://malo.com', replyVia: 'email' } };
    const html = complaintCopyEmail(row).html;
    assert.ok(!html.includes('malo.com'));
    assert.match(shown(html), /Texto escrito por la persona que registró la hoja/);
    assert.match(shown(html).replace(/\u200B/g, ''), /malo\.com\/regalo/); // la copia sigue completa, como pide la ley
    assert.match(complaintCopyEmail({ ...row, lang: 'EN' }).html, /Text written by the person who filed the sheet/);
});

test('tope de correos por bandeja: cuenta igual con mayúsculas, «+algo» o puntos de Gmail', () => {
    assert.equal(mailbox('Ana.Lopez+tienda@Gmail.com'), mailbox('analopez@gmail.com'));
    assert.notEqual(mailbox('ana.lopez@hotmail.com'), mailbox('analopez@hotmail.com'));
    const take = mailCounter([[2, 1000], [3, 10_000]]);
    assert.deepEqual([0, 1, 2].map((t) => take('a@x.com', { now: t })), [true, true, false]);
    assert.equal(take('b@x.com', { now: 2 }), true);
    assert.equal(take('a@x.com', { now: 1500 }), true);
    assert.equal(take('a@x.com', { now: 3000 }), false); // tope del día
    assert.equal(take('a@x.com', { now: 3000, times: 4 }), true); // su propia cuenta: más margen
});
