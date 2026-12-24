// Límites por visitante y apagado del servidor (dic 2026). El resto, con base de datos, en servidor.e2e.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { perOrder, rateLimit, TOO_MANY } from '../src/middlewares/rateLimit.middleware.js';
import { closeGently } from '../src/lib/shutdown.js';
import { deviceToken } from '../src/lib/loginGuard.js';
import { network } from '../src/lib/network.js';
import { rowId } from '../src/lib/ids.js';

/** Pasa una petición por los límites; devuelve su código. `status`: con qué termina si la dejan pasar. */
function hit(chain, { ip = '1.1.1.1', token, status = 200 } = {}) {
    const done = [];
    const res = { statusCode: 200, setHeader() {}, once: (_e, fn) => done.push(fn), status(c) { this.statusCode = c; return this; }, json() { return this; } };
    let passed = 0;
    for (const mw of [chain].flat()) { const before = passed; mw({ ip, params: { token }, headers: {} }, res, () => { passed += 1; }); if (passed === before) break; }
    if (passed === [chain].flat().length) res.statusCode = status;
    done.forEach((fn) => fn());
    return res.statusCode;
}

test('límite por pedido: cada código con su cuenta, y un tope por IP más alto', () => {
    const chain = perOrder({ windowMs: 60_000, max: 3, ipMax: 8, message: 'x' });
    assert.deepEqual([1, 2, 3, 4].map(() => hit(chain, { token: 'a' })), [200, 200, 200, 429]);
    assert.deepEqual([1, 2, 3].map(() => hit(chain, { token: 'b' })), [200, 200, 200]);
    assert.equal(hit(chain, { token: 'c' }), 200);
    assert.equal(hit(chain, { token: 'd' }), 429, 'probando códigos al azar');
    assert.equal(hit(chain, { token: 'd', ip: '2.2.2.2' }), 200);
});

test('solo fallos: lo que sale bien no gasta intentos', () => {
    const limit = rateLimit({ windowMs: 60_000, max: 2, message: 'x', onlyFailures: true });
    for (let i = 0; i < 20; i++) assert.equal(hit(limit), 200);
    assert.deepEqual([401, 401, 429], [1, 2, 3].map(() => hit(limit, { status: 401 })));
});

test('«demasiados intentos» sale en el idioma de la web, y dice cuánto esperar', () => {
    const limit = rateLimit({ windowMs: 60_000, max: 0, message: TOO_MANY }), plain = rateLimit({ windowMs: 60_000, max: 0, message: 'Solo español.' });
    const say = (mw, body) => { let out; mw({ ip: '1.1.1.1', body, headers: {} }, { setHeader() {}, status() { return this; }, json(b) { out = b; } }, () => {}); return out; };
    assert.deepEqual([say(limit, {}).error, say(limit).error, say(limit, { lang: { EN: 1 } }).error], Array(3).fill('Demasiados intentos. Espera unos minutos e inténtalo de nuevo.'));
    assert.deepEqual([say(limit, { lang: 'EN' }).error, say(limit, { lang: 'EN' }).code], ['Too many attempts. Wait a few minutes and try again.', 'TOO_MANY']);
    assert.equal(say(plain, { lang: 'EN' }).error, 'Solo español.');
    assert.equal(say(limit, {}).retryAfter, 60);
});

test('red de casa: la IPv4 entera; de la IPv6, su mitad fija', () => {
    assert.equal(network('::ffff:190.1.2.3'), '190.1.2.3');
    assert.equal(network('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), network('2001:0DB8:0001:0002:1:2:3:4'));
    assert.notEqual(network('2001:db8:1:2::1'), network('2001:db8:1:3::1'));
    assert.equal(network('2001:db8::1'), network('2001:db8:0:0::99'));
    assert.equal(network(undefined), '');
    assert.notEqual(deviceToken(1), deviceToken(1));
    // Una casa con IPv6 tiene millones de direcciones: todas gastan el mismo cupo.
    const limit = rateLimit({ windowMs: 60_000, max: 3, message: 'x' });
    assert.deepEqual([1, 2, 3, 4].map((n) => hit(limit, { ip: `2001:db8:9:9::${n}` })), [200, 200, 200, 429]);
    assert.equal(hit(limit, { ip: '2001:db8:9:8::1' }), 200);
});

test('id de una fila: solo enteros que caben; lo demás no es un pedido', () => {
    assert.deepEqual([7, '7', '2147483647'].map(rowId), [7, 7, 2147483647]);
    for (const v of ['0', '-1', '1.5', '1e3', ' 7', '2147483648', '9'.repeat(30), 'abc', '', null, undefined, true, [7], { a: 1 }, NaN, Infinity, 1.5]) assert.equal(rowId(v), 0, String(v));
});

test('apagado: con una petición que nunca termina, no pasa del tiempo máximo', async () => {
    const server = http.createServer(() => {}); // nunca responde
    await new Promise((r) => { server.listen(0, r); });
    const stuck = fetch(`http://localhost:${server.address().port}/`).then(() => 'respondió', () => 'cortada');
    await new Promise((r) => { setTimeout(r, 200); });
    const started = Date.now(), steps = [];
    const clean = await closeGently(server, {
        release: () => steps.push('soltar'),
        flush: [async () => { steps.push('avisos'); }, () => new Promise(() => {}), async () => { throw new Error('correo caído'); }],
        end: async () => { steps.push('base'); }, maxMs: 4_000,
    });
    const took = Date.now() - started;
    assert.equal(clean, false);
    assert.ok(took < 4_600, `${took} ms`);
    assert.deepEqual(steps, ['soltar', 'avisos', 'base']);
    assert.equal(await stuck, 'cortada');
});
