// Correos: WhatsApp del cliente, frases con la hora de apertura y nombres reales de la tienda. Ejecutar: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderAdminEmail, orderStatusEmail } from '../src/emails/templates.js';
import { BRAND } from '../src/emails/shell.js';
import { looksLikeProduct, publicName } from '../src/lib/productNames.js';
import { nextOpeningLabel } from '../src/lib/hours.js';

test('correo al equipo: el WhatsApp del cliente abre su chat aunque escriba el número sin +51', () => {
    const html = (phone) => orderAdminEmail({ orderId: 1, name: 'Ana', email: 'ana@example.com', phone, total: 10, paymentMethod: 'yape', items: [{ id: 'pavos-1000', name: '1.000 V-Bucks', price: 10, quantity: 1 }] }).html;
    const links = (phone) => [...html(phone).matchAll(/wa\.me\/([^"?]*)"/g)].map((m) => m[1]).filter((n) => n !== BRAND.waNumber); // el del pie es el nuestro
    for (const [phone, wa] of [['987 654 321', '51987654321'], ['+51 987654321', '51987654321'], ['51987654321', '51987654321'], ['0987654321', '51987654321'],
        ['+54 9 11 2345-6789', '5491123456789'], ['+34 612 345 678', '34612345678']]) {
        assert.deepEqual(links(phone), [wa, wa], phone); // el teléfono y el botón
        assert.ok(html(phone).includes(phone));
    }
    // Sin número al que escribir no hay enlace ni botón; lo que puso se sigue viendo.
    for (const phone of ['', null, undefined, '12345', 'no tengo']) {
        assert.deepEqual(links(phone), [], String(phone));
        assert.doesNotMatch(html(phone), /Escribir al cliente por WhatsApp/);
    }
    assert.match(html('12345'), /Teléfono[\s\S]{0,300}12345/);
});

test('pago confirmado fuera de horario: ninguna frase termina en «a. m..»', () => {
    const cases = [{ kind: 'access' }, { kind: 'access', club: true }, { kind: 'uid' }, { kind: 'uid', modes: ['key'] }, { kind: 'gift' }];
    for (const lang of ['ES', 'EN']) for (const day of ['2026-12-24T12:00:00Z', '2026-12-26T17:00:00Z']) for (const c of cases) for (const proof of [true, false]) {
        const { html } = orderStatusEmail({ orderId: 9, status: 'processing', lang, proof, off: { when: nextOpeningLabel(lang, new Date(day)) }, ...c });
        assert.doesNotMatch(html.replace(/<[^>]+>/g, ''), /[^.]\.\.(?!\.)/, `${lang} ${JSON.stringify(c)}`);
    }
});

test('«Depósito dulce» es una mochila de Fortnite: sale con su nombre; un aviso de depósito, no', () => {
    for (const name of ['Depósito dulce', 'Deposito dulce']) assert.equal(publicName({ id: 'v2:/abc123', name }), name);
    for (const name of ['Deposita 50 soles', 'Haz un depósito a mi cuenta', 'Depósito en BCP hoy', 'Deposite aquí']) assert.ok(!looksLikeProduct(name), name);
});
