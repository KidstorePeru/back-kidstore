// Reseñas por juego y datos por producto (dic 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { itemGame, orderGames, isReviewGame } from '../src/lib/reviewGames.js';

test('cada producto va a su juego (una reseña de pavos no sale en Pokémon GO)', () => {
    assert.equal(itemGame('pavos-1000', '/fortnite/pavos-1000-v2.webp'), 'fortnite');
    assert.equal(itemGame('club-xbox', ''), 'fortnite');
    assert.equal(itemGame('pokecoins-550', '/pokemon-go/x.webp'), 'pokemon-go');
    assert.equal(itemGame('wild-cores-425', '/wildrift/425-wc-v3.webp'), 'wild-rift');
    assert.equal(itemGame('tokens-800', ''), 'honor-of-kings');
    assert.equal(itemGame('lol-1380-rp', ''), 'league-of-legends');
    assert.equal(itemGame('desconocido', '/league-of-legends/1380-rp.webp'), 'league-of-legends');
    assert.ok(isReviewGame('league-of-legends'));
    for (const id of ['brawl-30-gemas', 'brawl-pass', 'brawl-cup-pro-pass']) assert.equal(itemGame(id, ''), 'brawl-stars', id);
    assert.ok(isReviewGame('brawl-stars'));
    assert.equal(itemGame('lunita-980-uid', ''), 'wuthering-waves');
    assert.equal(itemGame('algo-de-la-tienda', 'https://fortnite-api.com/images/cosmetics/x.png'), 'fortnite');
    assert.equal(itemGame('desconocido', '/otra-cosa/x.png'), null);
    assert.deepEqual(orderGames([{ product_id: 'tokens-800' }, { product_id: 'pavos-1000' }, { product_id: 'tokens-1200' }]),
        ['honor-of-kings', 'fortnite']);
    assert.ok(isReviewGame('genshin-impact'));
    assert.deepEqual(orderGames([{ product_id: 'ff-341-diamantes' }, { product_id: 'bs-540-oro' }, { product_id: 'ml-pase-semanal' }, { product_id: 'sg-800-gemas' }]),
        ['free-fire', 'blood-strike', 'mobile-legends', 'stumble-guys']);
    assert.ok(!isReviewGame('__proto__'));
});

test('pago confirmado: lista los datos de cada producto solo si son distintos', async () => {
    const { perItemLines, autoText } = await import('../src/lib/chatAuto.js');
    const two = perItemLines([
        { name: '800 Tokens', details: { uid: '111' } },
        { name: '980 Lunita', details: { uid: '222', server: 'América' } },
    ], 'ES');
    assert.deepEqual(two, ['• 800 Tokens → ID 111', '• 980 Lunita → ID 222 · Servidor América']);
    assert.deepEqual(perItemLines([{ name: 'a', details: { uid: '1' } }, { name: 'b', details: { uid: '1' } }]), []);
    assert.deepEqual(perItemLines([{ name: 'a', details: { uid: '1' } }]), []);
    assert.ok(perItemLines(two.map((_, i) => ({ name: `p${i}`, details: { uid: String(i) } })), 'EN')[0].includes('ID 0'));
    assert.ok(typeof autoText('confirmed', { kind: 'uid', group: 'hoktokens' }) === 'string');
    // Mobile Legends guarda su Zone ID en `server`: no se llama «Servidor»
    assert.deepEqual(perItemLines([
        { id: 'ml-257-diamantes', name: '257 Diamantes', details: { uid: '123456789', server: '2345' } },
        { id: 'ff-341-diamantes', name: '341 Diamantes', details: { uid: '555' } },
    ], 'ES'), ['• 257 Diamantes → ID 123456789 · Zone ID 2345', '• 341 Diamantes → ID 555']);
});
