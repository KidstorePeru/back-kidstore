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
