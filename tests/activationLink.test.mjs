// Prueba de Discord Nitro de 3 meses: se entrega con un link de activación (lib/activationLink.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseActivationLink, activationLinkText, usesActivationLink } from '../src/lib/activationLink.js';

test('parseActivationLink: la primera dirección https del texto', () => {
    assert.equal(parseActivationLink('https://discord.com/billing/promotions/AbC123xyz'), 'https://discord.com/billing/promotions/AbC123xyz');
    assert.equal(parseActivationLink('Aquí tu link: https://promos.discord.gg/AbC123. ¡Gracias!'), 'https://promos.discord.gg/AbC123');
    assert.equal(parseActivationLink('  (https://ejemplo.com/x?y=1)  '), 'https://ejemplo.com/x?y=1');
    assert.equal(parseActivationLink('http://discord.com/billing/promotions/abc'), null); // solo https
    assert.equal(parseActivationLink('discord.com/billing/promotions/abc'), null);
    assert.equal(parseActivationLink('https://localhost/abc'), null);
    assert.equal(parseActivationLink(''), null);
    assert.equal(parseActivationLink(`https://discord.com/${'a'.repeat(600)}`), null);
});

test('texto del link y qué pedidos lo usan', () => {
    const es = activationLinkText('https://discord.com/billing/promotions/abc');
    assert.ok(es.startsWith('🔗 Tu link para activar Discord Nitro (3 meses):') && es.endsWith('\nhttps://discord.com/billing/promotions/abc'));
    assert.ok(activationLinkText('https://x.com/a', 'EN').startsWith('🔗 Your link to activate Discord Nitro (3 months):'));
    assert.equal(usesActivationLink(['discord-nitro-boost-3-meses']), true);
    assert.equal(usesActivationLink(['discord-nitro-boost-mensual']), false);
    assert.equal(usesActivationLink(['pavos-1000']), false);
    // En un pedido con más cosas también hay que mandar el link, vaya donde vaya la prueba de Nitro
    assert.equal(usesActivationLink(['tokens-800', 'discord-nitro-boost-3-meses']), true);
    assert.equal(usesActivationLink(['pavos-1000', 'discord-nitro-boost-3-meses']), true);
});

test('el «Pago confirmado» de la prueba de Nitro trae los pasos para activarlo', async () => {
    const { autoText } = await import('./mensajes.mjs');
    const es = autoText('confirmed', { kind: 'uid', mode: 'key', group: 'dcprueba' });
    for (const t of ['Cómo activarlo', '1️⃣', '2️⃣', '3️⃣', 'inicia sesión con tu cuenta de Discord', 'método de pago activo', '3 meses de Discord Nitro']) assert.ok(es.includes(t), t);
    assert.ok(autoText('confirmed', { kind: 'uid', mode: 'key', group: 'dcprueba', lang: 'EN' }).includes('How to activate it'));
});

test('pedidos con varias entregas: el aviso no habla solo de una y añade lo que hace falta saber de cada una', async () => {
    const { autoText } = await import('./mensajes.mjs');
    const { orderStatusEmail } = await import('../src/emails/templates.js');
    const mix = { kind: 'uid', mode: 'mixed', modes: ['uid', 'key', 'pass'], group: 'mixed' };
    const es = autoText('confirmed', mix), en = autoText('confirmed', { ...mix, lang: 'EN' });
    assert.ok(es.includes('Ya estamos con tu pedido') && es.includes('Cómo activarlo') && es.includes('déjalo a la venta'));
    assert.ok(en.includes("We're working on your order") && en.includes('How to activate it') && en.includes('keep it on sale'));
    assert.ok(autoText('delivered', mix).includes('en unos 5 días'));
    // Una sola entrega: nada repetido
    const one = autoText('confirmed', { kind: 'uid', mode: 'key', modes: ['key'], group: 'dcprueba' });
    assert.equal(one.split('Cómo activarlo').length, 2);
    // Junto a algo que sí pide el acceso a la cuenta: también se explica el link
    assert.ok(autoText('confirmed', { kind: 'access', mode: 'key', modes: ['key'], group: 'mixed' }).includes('Discord Nitro de 3 meses'));
    const mail = orderStatusEmail({ orderId: 1, status: 'delivered', proof: true, kind: 'access', modes: ['key', 'pass'] }).html;
    assert.ok(mail.includes('5 días') && mail.includes('link'));
    assert.ok(!orderStatusEmail({ orderId: 1, status: 'delivered', proof: true, kind: 'access', modes: [] }).html.includes('5 días'));
});

test('pasar a Vía Cuenta: dice qué pasó, cómo enviar el acceso y que no lo escriba en el chat', async () => {
    const { autoText } = await import('./mensajes.mjs');
    const es = autoText('via_account'), en = autoText('via_account', { lang: 'EN' });
    for (const t of ['No pudimos enviar los Robux', 'Enviar acceso de forma segura', 'Nunca escribas tu contraseña', 'devolvamos el dinero']) assert.ok(es.includes(t), t);
    for (const t of ["couldn't send the Robux", 'Send access securely', 'Never type your password', 'money back']) assert.ok(en.includes(t), t);
    assert.match(autoText('via_account', { some: true }), /Una parte de tus Robux ya llegó.*Lo que falta lo cargamos/);
    assert.match(autoText('via_account', { already: true, lang: 'EN' }), /already sent us the access/);
});

test('entregado: los pasos no se repiten si el link ya va arriba en su tarjeta; si no, van completos', async () => {
    const { addAutoMessage, read } = await import('./mensajes.mjs');
    const said = async (sent, ids = ['discord-nitro-boost-3-meses'], lang = 'ES') => {
        let body = null;
        await addAutoMessage(1, 'delivered', { query: async (sql, params) => {
            if (/FROM orders o/.test(sql)) return { rows: [{ order_id: 9, lang, name: 'Ana', products: ids, details: [], names: ids.map((id) => ({ id, name: id, qty: 1 })) }] };
            if (/activationLink/.test(sql)) return { rows: [{ sent }] };
            if (/INSERT INTO order_messages/.test(sql)) body = params[3];
            return { rows: [{ id: 1 }] };
        } }, { shot: 1 });
        return read(body);
    };
    for (const [lang, how, day] of [['ES', /Cómo activarlo:/, /Vale 24 horas: actívalo/], ['EN', /How to activate it:/, /valid for 24 hours: activate/]]) for (const ids of [undefined, ['discord-nitro-boost-3-meses', 'lattices-100']]) {
        const full = await said(false, ids, lang), short = await said(true, ids, lang);
        assert.match(full, how); assert.doesNotMatch(short, how);
        assert.match(short, day); assert.ok(short.split(/\s+/).length <= 65, short);
    }
    assert.match(await said(true), /Arriba en este chat tienes el link para activar tu Discord Nitro de 3 meses y la captura 📸/);
});
