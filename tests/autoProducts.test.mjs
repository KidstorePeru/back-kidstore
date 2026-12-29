// Entregas automáticas: qué producto corresponde a qué paquete del proveedor y cuánto se puede pagar.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AUTO_GAMES, autoProduct, cleanGamepass, cleanLooseId, cleanRobloxUser, cleanUid, cleanZone, serverField, serverId, suggestPackage, samePackage, maxCostUsd } from '../src/lib/autoProducts.js';
import { supplierMode } from '../src/lib/eyad.js';
import { simCall, simReset } from '../src/lib/eyadSim.js';
import { GAMEPASS_API, gamepassPackages } from '../src/lib/eyadGamepass.js';

test('los juegos que el dueño no quiere tocar siguen a mano', () => {
    assert.deepEqual(Object.keys(AUTO_GAMES), ['marvelrivals', 'hok', 'freefire', 'bloodstrike', 'mlbb', 'stumbleguys', 'roblox', 'robloxpass']);
    for (const no of ['lunita-300-uid', 'pase-mensual-uid', 'cristales-300', 'esquirla-980', 'fotogramas-60', 'wild-cores-425', 'pokecoins-550', 'tft-coins-575', 'lol-575-rp', 'brawl-30-gemas', 'brawl-pass',
        'pavos-1000', 'cuenta-1000-robux', 'grupo-1000-robux', 'roblox-plus', 'usuario-10000-robux']) assert.equal(autoProduct(no), null, no);
});
await import('./juegoConServidor.mjs'); // desde aquí hay también un juego de prueba que pide servidor

const P = (name, price_usd = 1, extra = {}) => ({ id: `tpg_${name}`, name, price_usd, available: true, fulfillment: 'automatic', ...extra });

test('solo entran los productos que se entregan con el ID', () => {
    assert.equal(autoProduct('lattices-1000').game, 'marvelrivals');
    assert.equal(autoProduct('tokens-800').total, 830);
    assert.equal(autoProduct('lunita-300-uid').total, 330);
    assert.equal(autoProduct('usuario-1000-robux').game, 'roblox');
    // Todas las cantidades del proveedor, ni una más.
    const robux = AUTO_GAMES.roblox.products.map((p) => p.total);
    assert.deepEqual([robux.length, robux[0], robux[9], robux[10], robux.at(-1)], [59, 10, 100, 200, 5000]);
    for (const no of ['usuario-15-robux', 'usuario-110-robux', 'usuario-1050-robux', 'usuario-5100-robux', 'usuario-0-robux']) assert.equal(autoProduct(no), null, no);
    assert.equal(autoProduct('gamepass-1000').game, 'robloxpass');
    for (const no of ['lunita-300', 'lunita-300-cuenta', 'pase-mensual', 'pavos-1000', 'club-fortnite', '', null, undefined, '__proto__']) assert.equal(autoProduct(no), null);
});

test('el catálogo simulado cubre todos los productos y cada uno cae en su cantidad exacta', async () => {
    process.env.EYAD_SIMULADO = '1';
    simReset();
    for (const [game, g] of Object.entries(AUTO_GAMES)) {
        const { data } = g.api === GAMEPASS_API ? await gamepassPackages(g.products.map((p) => p.total)) : await simCall('/store/api/packages', { game: g.api });
        const seen = new Set();
        for (const p of g.products) {
            const s = suggestPackage({ game, ...p }, data.packages);
            assert.ok(s, `${p.slug} sin paquete`);
            assert.ok(!seen.has(s.id), `${p.slug} repite paquete`);
            seen.add(s.id);
            if (p.total && !p.named) assert.equal(Number(s.name.replace(/\D/g, '')), p.total);
        }
    }
});

test('nombres parecidos que NO son lo mismo se descartan', () => {
    const p = autoProduct('lunita-300-uid'); // 300 + 30
    assert.equal(suggestPackage(p, [P('300 Lunites')]), null);
    assert.equal(suggestPackage(p, [P('300 + 300 Lunites')]), null);
    assert.equal(suggestPackage(p, [P('330 Lunites - Indonesia')]), null);
    assert.equal(suggestPackage(p, [P('330 Lunites (region unconfirmed, variant 2)')]), null);
    assert.equal(suggestPackage(p, [P('330 Lunites (see notes)')]), null);
    assert.equal(suggestPackage(p, [P('330 Lunites', 4, { fulfillment: 'manual' })]), null);
    assert.equal(suggestPackage(p, [P('3,300 Lunites')]), null);
    assert.equal(suggestPackage(p, [P('300 + 30 Lunites')])?.name, '300 + 30 Lunites');
    assert.equal(suggestPackage(p, [P('330 Lunites', 5), P('330 Lunite', 4), P('330 Lunites', 3, { available: false })]).price_usd, 4);
    assert.equal(suggestPackage(autoProduct('pase-mensual-uid'), [P('Lunite Subscription x3'), P('Lunites Subscription')]).name, 'Lunites Subscription');
});

test('paquete guardado: vale otra ortografía, no otra cantidad', () => {
    const p = autoProduct('tokens-800');
    assert.ok(samePackage(p, P('830 Tokens'), '830 Tokens'));
    assert.ok(samePackage(p, P('800 + 30 Tokens'), '830 Tokens'));
    assert.ok(!samePackage(p, P('800 Tokens'), '830 Tokens'));
    assert.ok(!samePackage(p, undefined, '830 Tokens'));
});

test('ID del jugador: solo números, limpiando lo que se cuela al copiar', () => {
    assert.equal(cleanUid(' 123 456-789 '), '123456789');
    assert.equal(cleanUid('123456789\u200b'), '123456789');
    for (const no of ['', 'Pepe#123', '12', 'abc123456', '1'.repeat(21), null, undefined, '１２３４５６７']) assert.equal(cleanUid(no), null);
});

test('usuario de Roblox: con o sin @, nunca el nombre para mostrar', () => {
    assert.equal(cleanRobloxUser(' @Ana_123 '), 'Ana_123');
    assert.equal(cleanRobloxUser('builderman\u200b'), 'builderman');
    for (const no of ['', 'Ana Pérez', 'José12', 'ab', '_ana', 'ana_', 'a_b_c', 'x'.repeat(21), 'https://www.roblox.com/users/1/profile', null, undefined]) assert.equal(cleanRobloxUser(no), null, String(no));
});

test('Gamepass: enlace o número, nunca otra página', () => {
    for (const ok of ['https://www.roblox.com/game-pass/123456789/Mi-Pase?ref=x', 'roblox.com/es/game-pass/123456789', 'http://m.roblox.com/game-pass/123456789/', ' 123456789 ']) {
        assert.equal(cleanGamepass(ok), '123456789', ok);
    }
    assert.equal(cleanGamepass('https://create.roblox.com/dashboard/creations/experiences/987654321/passes/123456789/sales'), '987654321 123456789');
    for (const no of ['', '1000', 'hola', 'https://www.roblox.com/games/123456789', 'https://roblox.com.otra.com/game-pass/123456789', 'https://otra.com/game-pass/123456789',
        'https://a@www.roblox.com/game-pass/123456789', 'https://www.roblox.com:8080/game-pass/123456789', 'https://www.roblox.com/game-pass/0123456789', null]) assert.equal(cleanGamepass(no), null, String(no));
});

test('servidor: etiqueta de la tienda → proveedor', () => {
    assert.equal(serverId('wuwa', 'América'), 'america');
    assert.equal(serverId('wuwa', ' europa '), 'europe');
    assert.equal(serverId('wuwa', 'SEA'), 'sea');
    assert.equal(serverId('wuwa', ''), null);
    assert.equal(serverId('wuwa', 'HMT'), null);
    assert.equal(serverId('hok', 'América'), undefined); // no lo pide
});

test('Free Fire, Blood Strike, Mobile Legends y Stumble Guys: cada producto encuentra su paquete, y solo el suyo', async () => {
    for (const game of ['freefire', 'bloodstrike', 'mlbb', 'stumbleguys']) {
        const { packages } = (await simCall('/store/api/packages', { game: AUTO_GAMES[game].api })).data;
        const found = AUTO_GAMES[game].products.map((p) => suggestPackage({ game, ...p }, packages)?.name);
        assert.ok(found.every(Boolean), `${game}: ${found}`);
        assert.equal(new Set(found).size, found.length, `${game}: dos productos con el mismo paquete`);
    }
    const s = (slug, ...names) => suggestPackage(autoProduct(slug), names.map((n) => P(n)))?.name;
    assert.equal(s('ff-110-diamantes', '100 Diamonds', '210 Diamonds'), '100 Diamonds'); // al cotizarlo dice «110 Diamonds»
    assert.equal(s('ff-110-diamantes', '110 Diamonds'), '110 Diamonds');
    assert.equal(s('ff-341-diamantes', '310 Diamonds'), undefined);
    const ff = ['Weekly Lite', 'Weekly Membership', 'Monthly Membership', 'Booyah Pass', 'Booyah Pass Premium Plus', 'Weekly Membership x2'];
    assert.deepEqual(['ff-pase-booyah', 'ff-tarjeta-semanal', 'ff-tarjeta-mensual'].map((x) => s(x, ...ff)), ['Booyah Pass', 'Weekly Membership', 'Monthly Membership']);
    assert.equal(s('ff-tarjeta-semanal', 'Weekly Lite'), undefined); // la básica no se vende
    assert.equal(s('ml-86-diamantes', '86 Diamonds (First purchase only)', '85 Diamonds'), undefined);
    assert.equal(s('ml-2195-diamantes', '2,195 Diamonds'), '2,195 Diamonds');
    assert.equal(s('ml-pase-semanal', 'Weekly Diamond Pass x2', 'One Time Weekly Diamond', 'Weekly Diamonds'), undefined);
    assert.equal(s('sg-1600-gemas', '1600 Gems + 75 Tokens', '1.600 Gems dan', '1,600 Gems'), '1,600 Gems');
    assert.equal(s('sg-5000-gemas', '5000 Gems + 275 Tokens', '5,750 Gems'), undefined); // el juego ya no tiene Fichas
    for (const no of ['ff-100-diamantes', 'ff-210-diamantes', 'bs-100-oro', 'ml-55-diamantes', 'sg-120-gemas']) assert.equal(autoProduct(no), null, no);
});

test('Zone ID de Mobile Legends y ID de Stumble Guys', () => {
    assert.equal(cleanZone(' (2345) '), '2345');
    for (const no of ['', '1', '1234567', '23a5', 'América', null]) assert.equal(cleanZone(no), null, String(no));
    assert.equal(serverId('mlbb', '(2345)'), '2345');
    assert.equal(serverId('mlbb', ''), null);
    assert.deepEqual(serverField('mlbb', '2345'), { zone_id: '2345' });
    assert.deepEqual(serverField('wuwa', 'america'), { server: 'america' });
    assert.deepEqual(serverField('hok', null), {});
    assert.equal(cleanLooseId(' 52618341 '), '52618341');
    assert.equal(cleanLooseId('A1b2C3d4'), 'A1b2C3d4');
    for (const no of ['Juan Pérez', 'abc', 'a-b-c-d', '', null]) assert.equal(cleanLooseId(no), null, String(no));
});

test('precio máximo: nunca por encima de lo que pagó el cliente menos la ganancia mínima', () => {
    const base = { currency: 'PEN', total: 19.99, sum: 19.99, rate: 3.5, minMargin: 0.05 };
    assert.equal(maxCostUsd({ ...base, price: 19.99 }), 5.42);
    assert.equal(maxCostUsd({ ...base, price: 1 }), 0.27);     // pedido con el precio alterado: no alcanza para nada
    assert.equal(maxCostUsd({ ...base, price: 0 }), 0);
    assert.equal(maxCostUsd({ ...base, price: -5 }), 0);
    assert.equal(maxCostUsd({ ...base, price: 'x' }), 0);
    // En dólares: lo que de verdad pagó, repartido por precio.
    assert.equal(maxCostUsd({ price: 20, currency: 'USD', total: 6, sum: 40, rate: 3.5, minMargin: 0 }), 3);
    assert.equal(maxCostUsd({ price: 20, currency: 'USD', total: 100, sum: 40, rate: 4, minMargin: 0 }), 5); // nunca más que su precio en soles
    // PayPal se queda con 5.4 % + $0.30: se cuenta lo que llega.
    assert.equal(maxCostUsd({ price: 335, currency: 'USD', total: 88, sum: 335, rate: 3.5, minMargin: 0.05, method: 'paypal' }), 78.8);
    assert.equal(maxCostUsd({ price: 335, currency: 'USD', total: 88, sum: 335, rate: 3.5, minMargin: 0.05, method: 'binance' }), 83.6);
    assert.equal(maxCostUsd({ price: 1, currency: 'USD', total: 0.2, sum: 1, rate: 3.5, minMargin: 0, method: 'paypal' }), 0);
});

test('modo: sin clave apagado; la simulación nunca corre en Railway y manda sobre la clave', () => {
    assert.equal(supplierMode({}), 'off');
    assert.equal(supplierMode({ EYAD_STORE_KEY: '  ' }), 'off');
    assert.equal(supplierMode({ EYAD_STORE_KEY: 'k' }), 'live');
    assert.equal(supplierMode({ EYAD_STORE_KEY: 'k', EYAD_SIMULADO: '1' }), 'sim');
    assert.equal(supplierMode({ EYAD_SIMULADO: '1', RAILWAY_ENVIRONMENT: 'production' }), 'off');
    assert.equal(supplierMode({ EYAD_STORE_KEY: 'k', EYAD_SIMULADO: '1', RAILWAY_PROJECT_ID: 'x' }), 'live');
});
