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
});

test('el «Pago confirmado» de la prueba de Nitro trae los pasos para activarlo', async () => {
    const { autoText } = await import('../src/lib/chatAuto.js');
    const es = autoText('confirmed', { kind: 'uid', mode: 'key', group: 'dcprueba' });
    for (const t of ['Cómo activarlo', '1️⃣', '2️⃣', '3️⃣', 'inicia sesión con tu cuenta de Discord', 'método de pago activo', '3 meses de Discord Nitro']) assert.ok(es.includes(t), t);
    assert.ok(autoText('confirmed', { kind: 'uid', mode: 'key', group: 'dcprueba', lang: 'EN' }).includes('How to activate it'));
});
