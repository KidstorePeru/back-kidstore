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
    assert.equal(itemGame('lunita-980-uid', ''), 'wuthering-waves');
    assert.equal(itemGame('algo-de-la-tienda', 'https://fortnite-api.com/images/cosmetics/x.png'), 'fortnite');
    assert.equal(itemGame('desconocido', '/otra-cosa/x.png'), null);
    assert.deepEqual(orderGames([{ product_id: 'tokens-800' }, { product_id: 'pavos-1000' }, { product_id: 'tokens-1200' }]),
        ['honor-of-kings', 'fortnite']);
    assert.ok(isReviewGame('genshin-impact'));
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
});
