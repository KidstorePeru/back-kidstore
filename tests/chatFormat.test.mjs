// Negrita y cursiva de los mensajes del chat (src/lib/chatFormat.js). Los mismos casos en el front: tests/chatFormat.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { bold, chatHtml, chatTokens, lit, plainChat } = await import('../src/lib/chatFormat.js');
const { autoText } = await import('../src/lib/chatAuto.js');
const show = (s, auto) => chatTokens(s, auto).map((x) => { const t = x.i ? `<i>${x.t}</i>` : x.t; return x.b ? `<b>${t}</b>` : t; }).join('');

test('formato: se escribe como en WhatsApp', () => {
    for (const [said, seen] of JSON.parse(readFileSync(new URL('./chatFormat.casos.json', import.meta.url), 'utf8'))) assert.equal(show(said), seen, said);
});

const ODD = ['_Ana_', '*Ana*', 'El _Pro_ 99', 'ana_1_x', 'a*b*c', '*', '_', '\\', 'x\\', '\\_a_', '\\*a*', '**a**', '__a__', '(_a_)', '» _a_ «', '¡*Yo*!', 'Ana\\*', '"_a_"', '🎮_Ana_', '[_x_]', '1️⃣_a_', '*_a_*', '_*a*_'];
test('mensajes automáticos: el dato del cliente sale tal cual, lleve los signos que lleve', () => {
    for (const v of ODD) {
        assert.equal(plainChat(lit(v), true), v, v);
        assert.equal(show(`Hola ${lit(v)} fin`, true), `Hola ${v} fin`, v);
        assert.equal(show(`A tu usuario ${bold(`«${lit(v)}»`)}.`, true), `A tu usuario <b>«${v}»</b>.`, v);
        for (const lang of ['ES', 'EN']) {
            for (const mode of ['uid', 'user', 'group']) assert.ok(plainChat(autoText('confirmed', { kind: 'uid', mode, group: 'rbxusuario', uid: v, epicId: v, lang }), true).includes(lang === 'EN' ? `"${v}"` : `«${v}»`), `${mode} ${lang} ${v}`);
            assert.ok(plainChat(autoText('confirmed', { kind: 'gift', group: 'fntienda', items: [v], epicId: v, lang }), true).includes(lang === 'EN' ? `"${v}"` : `«${v}»`), v);
            const done = autoText('delivered', { kind: 'gift', group: 'fntienda', items: [v], name: v.replace(/\s/g, ''), lang });
            assert.ok(plainChat(done, true).includes(` ${v}. `) && plainChat(done, true).includes(`, ${v.replace(/\s/g, '')}!`), `${v}: ${done}`);
            assert.ok(plainChat(autoText('access', { access: { got: [[v]], open: [[v]], left: 1, first: true, news: true }, lang }), true).split(v).length > 2, v);
        }
    }
});

const off = { when: 'mañana a las 9:00 a. m.', joke: 'El admin está AFK… 👀', hours: '' };
test('mensajes automáticos: ninguna marca queda a la vista y todos resaltan algo sin pasarse', () => {
    const uid = ['uid', 'user', 'pass', 'group', 'key', 'server', 'mixed'].map((mode) => ({ kind: 'uid', mode, modes: [mode], group: 'rbxusuario', uid: '123', epicId: 'ana_1', link: 'https://discord.gg/x_y' }));
    const mix = { kind: 'uid', mode: 'mixed', modes: ['uid', 'user', 'pass', 'group', 'key', 'server'], group: 'mixed' };
    const kinds = ['access', 'xbox', 'wildrift', 'pokemongo', 'genshin', 'hsr', 'zzz', 'wuwa', 'tft', 'lol', 'brawl', 'rocketleague', 'roblox', 'discord'].map((kind) => ({ kind, codeToo: true, lanLas: true }));
    const gift = { kind: 'gift', group: 'fntienda', items: ['Kim K festiva', 'Otro'], epicId: 'ana_1', rest: true };
    const each = [...uid, mix, ...kinds, { kind: 'multi', games: ['Fortnite', 'Roblox'] }, gift, { ...gift, giftAuto: true }, { ...gift, giftAuto: true, items: ['Kim K festiva'], rest: false }, { club: true }, { clubCode: true }, ...['gift', 'pavos', 'packs', 'club', 'code'].map((invite) => ({ invite }))];
    for (const key of ['received', 'confirmed', 'access', 'club_code', 'club_access', 'via_account', 'delivered', 'rejected', 'new_proof', 'refunded']) for (const o of each) for (const lang of ['ES', 'EN']) for (const x of [{}, { off }, { shot: 2, name: 'Ana', some: true, already: true, amount: 'S/ 5' }]) {
        const t = autoText(key, { ...o, ...x, lang });
        if (!t) continue;
        const seen = plainChat(t, true), at = `${key} ${JSON.stringify({ ...o, ...x })} ${lang}`;
        assert.doesNotMatch(seen.replaceAll('ana_1', '').replaceAll('x_y', ''), /[*_\\\uE000-\uE002]/, at);
        assert.doesNotMatch(seen, /\n{3}|^\s|\s$| {2}|undefined|null|\.\.(?!\.)| [.,]/, at);
        const strong = chatTokens(t, true).filter((k) => k.b);
        assert.ok(strong.length > 0, at);
        assert.ok(strong.reduce((n, k) => n + k.t.length, 0) < seen.length * 0.55, `demasiada negrita: ${at}`);
    }
});

test('correo de «mensaje nuevo»: con formato, escapado y cortado sin dejar signos sueltos', () => {
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    assert.equal(chatHtml('*Hola* <b>x</b>\n_ya_', { esc }), '<strong>Hola</strong> &lt;b&gt;x&lt;/b&gt;<br><em>ya</em>');
    assert.equal(chatHtml('uno *dos tres* cuatro', { esc, max: 7 }), 'uno <strong>dos…</strong>');
    assert.equal(chatHtml('uno *dos* tres', { esc, max: 7 }), 'uno <strong>dos</strong>…'); // corta justo al acabar un trozo: también se nota
    assert.equal(chatHtml('uno *dos*', { esc, max: 7 }), 'uno <strong>dos</strong>');
    assert.equal(chatHtml('*_ya_*', { esc }), '<strong><em>ya</em></strong>');
    assert.equal(chatHtml('Epic ID: _Ana_', { esc, fmt: false }), 'Epic ID: _Ana_'); // uno de antes
    assert.equal(chatHtml(`a ${lit('*b*')}`, { esc, auto: true }), 'a *b*');
});

test('regalos: «Acepta el regalo» cuando se nombra el producto, para que concuerde con cualquiera', () => {
    const said = (items, lang = 'ES') => plainChat(autoText('delivered', { kind: 'gift', group: 'fntienda', items, lang }), true);
    assert.match(said(['Alas de Cristal']), /Alas de Cristal\. Acepta el regalo en Fortnite\./);
    assert.match(said(['Capa Roja', 'Mochila Estelar']), /Mochila Estelar\. Acepta los regalos en Fortnite\./);
    assert.match(said(['Crystal Wings'], 'EN'), /Crystal Wings\. Accept the gift in Fortnite\./);
    assert.match(said([]), /tu regalo\. Acéptalo en Fortnite\./);
    assert.match(said(['A', 'B', 'C'], 'EN'), /3 gifts\. Accept them in Fortnite\./);
});

test('chat: un mensaje de antes va tal cual; a una página abierta desde antes le llega el texto sin signos', async () => {
    const pool = (await import('../src/db.js')).default, { addMessage, listMessages } = await import('../src/lib/chat.js');
    const real = pool.query, saved = [];
    pool.query = async (sql, p) => {
        if (/^\s*INSERT/.test(sql)) { saved.push({ id: saved.length + 1, sender: p[1], kind: p[2], body: p[3], meta: p[4] ? JSON.parse(p[4]) : null }); return { rows: [{ id: saved.length }] }; }
        return { rows: saved };
    };
    try {
        saved.push({ id: 1, sender: 'admin', kind: 'text', body: 'Epic ID: _Ana_', meta: { auto: 'confirmed' } });
        await addMessage(1, { sender: 'admin', body: 'Hola *Ana*', meta: { fmt: true } });
        await addMessage(1, { sender: 'admin', body: 'Epic ID: _Luna_' }); // desde un panel abierto antes de que hubiera formato
        await addMessage(1, { sender: 'admin', body: `*Listo* ${lit('_Ana_')}`, meta: { auto: 'delivered' } });
        await addMessage(1, { sender: 'customer', body: 'ok *gracias*' });
        await addMessage(1, { sender: 'admin', kind: 'image', imageKey: 'x' });
        const seen = async (fmt) => (await listMessages(1, 0, fmt)).map((m) => [m.text, m.fmt]);
        assert.deepEqual(await seen(true), [['Epic ID: _Ana_', undefined], ['Hola *Ana*', true], ['Epic ID: _Luna_', undefined], ['*Listo* \\_Ana_', true], ['ok *gracias*', undefined], [undefined, undefined]]);
        assert.deepEqual(await seen(), [['Epic ID: _Ana_', undefined], ['Hola Ana', undefined], ['Epic ID: _Luna_', undefined], ['Listo _Ana_', undefined], ['ok *gracias*', undefined], [undefined, undefined]]);
    } finally { pool.query = real; }
});
