// Lo que responde el proveedor cuando no nos deja pasar: el equipo debe ver el motivo real, no uno supuesto.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

for (const k of Object.keys(process.env)) if (/^(EYAD|RAILWAY)/.test(k)) delete process.env[k];
process.env.EYAD_STORE_KEY = 'clave-de-prueba';
const { supplierCall } = await import('../src/lib/eyad.js');
const { testBuying } = await import('../src/lib/autoDelivery.js');

const realFetch = globalThis.fetch, realError = console.error;
afterEach(() => { globalThis.fetch = realFetch; console.error = realError; });
/** Respuestas de mentira por dirección; guarda lo que se envió y lo que se anotó en los registros. */
function fake(routes) {
    const sent = [], logs = [];
    globalThis.fetch = async (url, o) => {
        const path = new URL(url).pathname; sent.push({ path, body: JSON.parse(o.body) });
        const [status, body, headers = {}] = routes[path];
        return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
    };
    console.error = (...a) => logs.push(a.join(' '));
    return { sent, logs };
}
const CAPS = [200, { partner_policy: { observed_ip: '203.0.113.10', ip_enforced: false } }];

test('supplierCall: trae el código de la respuesta y si contestó su API o algo por delante', async () => {
    fake({ '/a': [403, { error: 'Demo keys are read-only and cannot place orders.' }, { 'x-request-id': 'req-1<b>' }], '/b': [403, '<html>Attention Required</html>', { 'cf-ray': '9abc-LIM' }], '/c': [200, '<html>', {}] });
    assert.deepEqual(await supplierCall('/a'), { http: 403, data: { error: 'Demo keys are read-only and cannot place orders.' }, rid: 'req-1b', plain: false });
    assert.deepEqual(await supplierCall('/b'), { http: 403, data: {}, rid: '9abc-LIM', plain: true });
    assert.equal((await supplierCall('/c')).http, 0); // un 200 que no es de su API no dice nada de una compra
});

test('probar permiso de compra: manda una compra vacía y entiende «faltan datos» como que no nos bloquea', async () => {
    // Lo que contesta de verdad a una compra vacía (23 dic 2026) es el 404; el 400, lo que dice su documentación.
    for (const answer of [[404, { error: 'Game not found' }], [400, { error: 'package_id and user_id required' }]]) {
        const { sent, logs } = fake({ '/store/api/order': answer });
        assert.deepEqual(await testBuying(), { state: 'open' });
        assert.deepEqual(sent, [{ path: '/store/api/order', body: {} }]); // una sola, sin paquete ni jugador: no puede comprar
        assert.equal(logs.length, 0);
    }
});

test('probar permiso de compra: si no llega respuesta pregunta otra vez, y los registros dicen qué falló', async () => {
    let n = 0, fails = 1; const logs = [];
    console.error = (...a) => logs.push(a.join(' '));
    globalThis.fetch = async (_url, o) => {
        assert.deepEqual(JSON.parse(o.body), {});
        if (++n <= fails) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        return new Response(JSON.stringify({ error: 'Game not found' }), { status: 404 });
    };
    assert.deepEqual(await testBuying(), { state: 'open' });
    assert.equal(n, 2); assert.equal(logs.length, 0);
    n = 0; fails = 9;
    assert.deepEqual(await testBuying(), { state: 'unsure', reason: 'EyadStore no respondió.' });
    assert.equal(n, 2); // dos intentos y se acabó
    assert.match(logs[0], /"why":"TimeoutError","ms":\d+/);
});

const ask = async (status, body, headers) => {
    const { logs } = fake({ '/store/api/capabilities': CAPS, '/store/api/order': [status, body, headers] });
    const r = await testBuying();
    assert.equal(logs.length, 1);
    assert.doesNotMatch(logs[0] + r.reason, /clave-de-prueba/);
    assert.match(r.reason, /[^.]\.$/); // frase cerrada, sin punto doble: detrás va más texto
    assert.ok(r.reason.length <= 300);
    return r;
};

test('probar permiso de compra: un rechazo dice su motivo, con el código para soporte', async () => {
    const ip = await ask(403, { error: 'Access from this network is not authorized.' }, { 'x-request-id': 'req-77' });
    assert.deepEqual(ip, { state: 'refused', ip: '203.0.113.10', locked: false,
        reason: 'EyadStore rechazó la conexión de nuestra tienda (error 403). No acepta la dirección (IP) de nuestro servidor. Dijo: «Access from this network is not authorized». Código para su soporte: req-77.' });
    const demo = await ask(403, { error: 'Demo keys are read-only and cannot place orders.' });
    assert.match(demo.reason, /La clave es de prueba y no puede comprar/); assert.equal(demo.ip, undefined); // no es por la IP
    const other = await ask(403, { code: 'FORBIDDEN' });
    assert.match(other.reason, /Dijo: «FORBIDDEN»/); assert.doesNotMatch(other.reason, /\(IP\)|de prueba/); assert.equal(other.ip, undefined); // no inventa la causa
    assert.match((await ask(403, { error: { code: 'FORBIDDEN', message: 'Orders disabled' } })).reason, /Dijo: «Orders disabled»/);
    assert.match((await ask(403, { error: 'Not allowed.', code: 'OTHER_HOLD' })).reason, /Dijo: «Not allowed» \(OTHER_HOLD\)\.$/);
    assert.match((await ask(403, {})).reason, /No dijo por qué/);
    assert.match((await ask(403, '<html></html>', { 'cf-ray': 'abc-LIM' })).reason, /pudo cortarla un filtro de su web\. Código para su soporte: abc-LIM\.$/);
    assert.match((await ask(401, { error: 'Invalid API key' })).reason, /La clave de EyadStore no funciona/);
    await ask(403, { error: 'network '.repeat(60) }, { 'x-request-id': 'r'.repeat(200) }); // cabe en la columna
});

test('probar permiso de compra: si no contesta lo esperado, no se sabe (ni verde ni «hazlas a mano»)', async () => {
    for (const [status, body, say] of [
        [400, '<html>400 Bad Request</html>', /error \(400\)/], [400, { error: 'Invalid JSON' }, /Invalid JSON/], [404, { error: 'Unknown endpoint' }, /Unknown endpoint/],
        [429, { error: 'Rate limit exceeded.' }, /Rate limit exceeded/], [500, { error: 'Internal server error' }, /tuvo un error \(500\)\. Dijo: «Internal server error»/],
        [503, { error: 'Service temporarily unavailable' }, /tuvo un error \(503\)/], [200, '<html>', /no respondió/],
    ]) {
        const r = await ask(status, body);
        assert.equal(r.state, 'unsure', String(status));
        assert.match(r.reason, say);
        assert.doesNotMatch(r.reason, /jugador|paquete/); // la prueba no lleva ninguno
        assert.equal(r.ip, undefined);
    }
});

test('retención por conexión nueva: dice qué IP autorizar y dónde, no «proveedor no disponible»', async () => {
    // Respuesta real del 23 dic 2026 (con una IP de documentación).
    const hold = { error: 'Supplier temporarily unavailable. Please try again.', code: 'NEW_NETWORK_HOLD', ip: '203.0.113.77', steps: ['…'], help: 'Security > API access > add this IP (2FA code), then retry' };
    const r = await ask(403, hold, { 'x-request-id': 'bff8dfe327e84d6c9b38acef13cf45da' });
    assert.deepEqual(r, { state: 'refused', reason: 'EyadStore pide autorizar la conexión de nuestro servidor: en su web, Security → API access, agrega la IP 203.0.113.77 y confirma con tu código de verificación. Código para su soporte: bff8dfe327e84d6c9b38acef13cf45da.' });
    assert.match((await ask(403, { ...hold, ip: '<b>no es una IP</b>' })).reason, /agrega la IP de nuestro servidor y confirma/);
});
