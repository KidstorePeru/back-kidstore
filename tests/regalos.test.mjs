// Regalos de la tienda de Fortnite: reglas, firma de los avisos y textos (sin base de datos ni red).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { badGiftKey, giftMode, giftReady, keyMark } from '../src/lib/giftApi.js';
import { checkGiftSignature, hookSecrets, signGift } from '../src/lib/giftHook.js';
import { giftPlatform, giftPlayer, giftTarget, isGift, limaWhen, paidEnough, shopDay, wouldGift } from '../src/lib/giftRules.js';
import { botsTip, giftLeftText, giftStepText } from '../src/lib/giftTexts.js';
import { BOTS, ENOUGH_BOTS } from '../src/lib/bots.js';
import { autoText } from '../src/lib/chatAuto.js';
import { plainChat } from '../src/lib/chatFormat.js';

const words = (t) => plainChat(t, true).split(/\s+/).length;

test('la clave decide el modo; una de prueba en Railway no atiende clientes', () => {
    const on = { RAILWAY_ENVIRONMENT: 'production' };
    assert.equal(giftMode({}), 'off'); assert.equal(giftMode({ KIDSTORE_API_KEY: ' ks_live_abc ' }), 'live'); assert.equal(giftMode({ KIDSTORE_API_KEY: 'ks_test_abc' }), 'test');
    assert.equal(badGiftKey({ KIDSTORE_API_KEY: 'whsec_x' }), true); assert.equal(badGiftKey({}), false);
    assert.equal(giftReady({ KIDSTORE_API_KEY: 'ks_test_abc', ...on }), false); assert.equal(giftReady({ KIDSTORE_API_KEY: 'ks_test_abc' }), true); assert.equal(giftReady({ KIDSTORE_API_KEY: 'ks_live_abc', ...on }), true);
    assert.match(keyMark({ KIDSTORE_API_KEY: 'ks_live_abc' }), /^[0-9a-f]{8}$/);
});

test('firma de los avisos: solo vale la del secreto, sobre el cuerpo tal cual y de los últimos 5 minutos', () => {
    const body = Buffer.from('{"id":"evt_1","n":"ñ"}'), now = Date.now(), t = Math.floor(now / 1000), head = signGift(body, 's1', t);
    assert.equal(checkGiftSignature(body, head, ['s1'], now), 'ok');
    assert.equal(checkGiftSignature(body, head, ['otro', 's1'], now), 'ok');
    assert.equal(checkGiftSignature(body, `${head},v1=${'0'.repeat(64)}`, ['s1'], now), 'ok');
    assert.equal(checkGiftSignature(Buffer.from('{"id":"evt_1","n":"n"}'), head, ['s1'], now), 'bad');
    assert.equal(checkGiftSignature(body, head, ['otro'], now), 'bad');
    assert.equal(checkGiftSignature(body, head.replace(`t=${t}`, `t=${t - 1}`), ['s1'], now), 'bad');
    assert.equal(checkGiftSignature(body, head, ['s1'], now + 301_000), 'old');
    for (const h of [undefined, '', 't=1', 'v1=aa', `t=${t},v1=zz`, `t=${t},v1=`, 'x'.repeat(5000)]) assert.equal(checkGiftSignature(body, h, ['s1'], now), 'bad');
    assert.equal(checkGiftSignature(body, head, [], now), 'nosecret');
    assert.deepEqual(hookSecrets({ KIDSTORE_WEBHOOK_SECRET: ' a , b,' }), ['a', 'b']);
});

test('a quién va cada regalo: nombre y plataforma de su línea', () => {
    assert.deepEqual(giftTarget({ gameName: ' Ana  99 ', platform: 'PlayStation' }, { epicUser: 'Otro', platform: 'xbox' }), { player: 'Ana 99', platform: 'psn', raw: ' Ana  99 ' });
    assert.deepEqual(giftTarget(null, { epicUser: 'Otro', platform: 'xbox' }), { player: 'Otro', platform: 'epic', raw: 'Otro' });
    for (const [said, want] of [['epic', 'epic'], ['Epic Games', 'epic'], ['PSN', 'psn'], ['playstation', 'psn'], ['Xbox', 'xbl'], ['xbl', 'xbl'], ['', 'epic'], [null, 'epic']]) assert.equal(giftPlatform(said), want);
    for (const bad of ['', ' ', 'a', '\u200b\u200b\u200b', 'x'.repeat(41), 5, null]) assert.equal(giftPlayer(bad), null);
    assert.ok(isGift(`v2:/${'a1'.repeat(32)}`)); assert.ok(!isGift('pavos-800')); assert.ok(!isGift('v2:/xyz'));
});

test('¿lo pagado cubre los pavos de hoy?', () => {
    const p = { currency: 'PEN', method: 'Yape' };
    assert.ok(paidEnough({ ...p, price: 10.4, total: 10.4, sum: 10.4 }, 800));
    assert.ok(!paidEnough({ ...p, price: 10.39 - 0.02, total: 10.37, sum: 10.37 }, 800));
    assert.ok(!paidEnough({ ...p, price: 10.4, total: 5, sum: 10.4 }, 800));
    assert.ok(!paidEnough({ ...p, price: 0, total: 0, sum: 0 }, 800));
    assert.ok(paidEnough({ currency: 'USD', method: 'PayPal', price: 19.5, total: 6.4, sum: 19.5, rate: 3.5 }, 1500));
    assert.ok(!paidEnough({ currency: 'USD', method: 'PayPal', price: 19.5, total: 3, sum: 19.5, rate: 3.5 }, 1500));
});

test('solo se vuelve a pedir solo lo que se canceló', () => {
    assert.equal(wouldGift([]), true); assert.equal(wouldGift([{ status: 'cancelled' }]), true);
    for (const status of ['queued', 'sending', 'processing', 'completed', 'failed', 'held', 'manual']) assert.equal(wouldGift([{ status: 'cancelled' }, { status }]), false, status);
});

test('fechas en hora de Perú', () => {
    const now = Date.parse('2026-12-25T03:00:00Z'); // jueves 24, 10 p. m.
    assert.equal(limaWhen('2026-12-25T04:15:00Z', 'ES', now), 'hoy a las 11:15 p. m.');
    assert.equal(limaWhen('2026-12-25T06:05:00Z', 'ES', now), 'mañana a la 1:05 a. m.');
    assert.equal(limaWhen('2026-12-27T00:00:00Z', 'ES', now), 'el sábado 26 de diciembre a las 7:00 p. m.');
    assert.equal(limaWhen('2026-12-27T00:00:00Z', 'EN', now), 'on Saturday, December 26 at 7:00 PM');
    assert.equal(new Date(shopDay(now)).toISOString(), '2026-12-25T00:00:00.000Z');
});

test('textos: cortos, con el dato justo y sin nada roto', () => {
    const far = Date.now() + 90 * 3600_000;
    for (const lang of ['ES', 'EN']) for (const items of [['Pico_de *oro*'], ['Uno', 'Dos']]) for (const accounts of [[], ['KS_0001'], ['A1', 'A2', 'A3', 'A4']]) for (const x of [{}, { leavesAt: far, readyAt: new Date(far).toISOString() }, { leavesAt: Date.now() + 3600_000 }]) {
        for (const step of ['not_added', ...(accounts.length ? ['full'] : []), 'pending_acceptance', 'waiting_friendship', 'unavailable']) {
            const t = giftStepText(step, { lang, items, accounts, ...x });
            assert.ok(words(t) <= 65, `${step} ${lang}: ${words(t)}`);
            assert.doesNotMatch(plainChat(t, true), /undefined|null|NaN|\\|\*48| {2}/, t);
            if (items.length === 1) assert.ok(plainChat(t, true).includes('Pico_de *oro*'));
        }
        for (const why of ['slots', 'late', 'owner', 'other']) for (const [bots, added] of [[0, 0], [1, 1], [1, 3], [3, 4], [6, 9]]) for (const kind of ['', 'again', 'left']) {
            const o = { lang, items, why, bots, added, ...x, ...(x.readyAt ? { readyAt: new Date(Date.now() + 20 * 3600_000).toISOString() } : {}) }, t = kind === 'left' ? giftLeftText('unavailable', o) : giftStepText('unavailable', { ...o, again: !!kind }), text = plainChat(t, true);
            assert.ok(words(t) <= 75, `${why} ${lang}: ${words(t)} ${t}`); // con el consejo y su enlace
            assert.doesNotMatch(text, /undefined|null|NaN|\\| {2}|pavos|V-Bucks/i, t);
            if (items.length === 1) assert.ok(text.includes('Pico_de *oro*'), t);
            assert.equal(/se libera otro|another one frees up (today|tomorrow|on)/i.test(text), why === 'slots' && !!x.readyAt, t);
            // El consejo de agregar más: solo a quien tiene pocos, y no al repetir ni cuando ya lo ve el equipo.
            assert.equal(text.includes('?tab=bots'), added > 0 && added < ENOUGH_BOTS && kind !== 'again' && why !== 'late', t);
            assert.equal(/Falta|Still to go/.test(text), kind === 'left', t);
        }
    }
    assert.match(plainChat(giftStepText('not_added', { items: ['Pico'], accounts: ['KS1', 'KS2'], leavesAt: far }), true), /agrega como amigos en Fortnite a KS1 y KS2\. Mejor si agregas todas[\s\S]*Hazlo antes del? /);
    assert.doesNotMatch(giftStepText('not_added', { items: ['Pico'], accounts: ['KS1'], leavesAt: Date.now() + 3600_000 }), /Hazlo|Mejor/);
    assert.match(botsTip(1), new RegExp(`Solo tienes \\*1 de nuestros ${BOTS} bots\\*`)); assert.match(botsTip(3), /^💡 Tienes \*3 de/); assert.deepEqual([botsTip(0), botsTip(undefined), botsTip(ENOUGH_BOTS)], ['', '', '']);
    assert.match(plainChat(giftLeftText('waiting_friendship', { items: ['Pico'], readyAt: new Date(far).toISOString(), added: 7 }), true), /^⏳ Falta Pico\. Sale solo .*\(hora de Perú\), al cumplirse las 48 horas de amistad que exige Fortnite\.$/);
    // La hora es la del panel, que cuenta los envíos usados y los que van antes: a veces es más tarde que las 48 horas.
    for (const lang of ['ES', 'EN']) for (const items of [['Pico'], ['Uno', 'Dos']]) for (const behind of [false, true]) for (const spread of [false, true]) for (const h of [3, 30, 60]) {
        const at = new Date(Date.now() + h * 3600_000).toISOString(), o = { lang, items, readyAt: at, behind, spread: spread && items.length > 1, added: 2 }, t = plainChat(giftStepText('waiting_friendship', o), true), l = plainChat(giftLeftText('waiting_friendship', o), true);
        for (const x of [t, l]) { assert.ok(words(x) <= 75, x); assert.ok(x.includes(limaWhen(at, lang).replace(/^on /, '')), x); assert.doesNotMatch(x, /undefined|null| {2}|\.\.|pavos|from on /, x); assert.equal(/Fortnite permite 5|Fortnite allows 5/.test(x), behind, x); assert.doesNotMatch(x, /cola|go first/, x); }
        assert.equal(/van saliendo|start going/.test(t), o.spread, t);
    }
    // Agregó varios y ninguno cumple todavía las 48 h: en plural, como en «Mi pedido».
    assert.match(giftStepText('unavailable', { items: ['Pico'], why: 'late', bots: 0, added: 2 }), /los bots que agregaste ya no tienen envíos/);
    assert.match(giftStepText('unavailable', { items: ['Pico'], why: 'late', bots: 1, added: 2 }), /el bot que cumplió sus 48 horas ya no tiene envíos/);
    const off = { when: 'mañana a las 9:00 a. m.', joke: 'Broma', hours: '' };
    for (const lang of ['ES', 'EN']) for (const o of [{}, { off }]) for (const key of ['received', 'confirmed']) {
        const t = autoText(key, { kind: 'gift', group: 'fntienda', giftAuto: true, items: ['Kim K festiva'], name: 'Ana', orderId: '123456789', epicId: 'Ana', lang, ...o });
        assert.ok(words(t) <= 65, `${key} ${lang} ${words(t)}`);
        assert.doesNotMatch(t, /KIDSTORE0001|Broma/);
        if (key === 'confirmed') assert.doesNotMatch(t, /9:00/);
    }
});
