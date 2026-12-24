// Nadie puede pedir una segunda conexión teniendo ya una: con varios pedidos repetidos a la vez se ocupaban todas, cada
// uno esperaba otra que nunca quedaba libre y la tienda entera se colgaba hasta reiniciar (24 dic 2026).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ??= 'postgresql://nadie@127.0.0.1:1/nada';
const { default: pool } = await import('../src/db.js');
const { saveOrderController } = await import('../src/controllers/orders.controller.js');

const real = { connect: pool.connect, query: pool.query, error: console.error };
afterEach(() => { Object.assign(pool, { connect: real.connect, query: real.query }); console.error = real.error; });

/** Base de mentira que cuenta las conexiones tomadas y anota si se pide otra por fuera. */
function fakePool({ insert }) {
    const seen = { held: 0, outside: [], inside: [] };
    // Los interruptores de comprobante, apagados: así no hace falta mandar una captura.
    pool.query = async (sql, args) => { if (seen.held) seen.outside.push(sql); return { rows: /site_config/.test(sql) ? args[0].map((key) => ({ key })) : [] }; };
    pool.connect = async () => {
        seen.held++;
        return {
            query: async (sql) => { seen.inside.push(sql); return /^\s*INSERT INTO orders/.test(sql) ? insert() : { rows: [] }; },
            release: () => { seen.held--; },
        };
    };
    return seen;
}
const send = async () => {
    const res = { code: 0, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await saveOrderController({ body: { email: 'cliente@example.com', order: { orderId: 123456789, total: 22.9, currency: 'PEN', paymentMethod: 'yape',
        items: [{ id: 'pavos-800', name: '800 V-Bucks', price: 22.9, quantity: 1 }], formData: { name: 'Ana' } } }, headers: {}, ip: '127.0.0.1' }, res);
    return res;
};

test('un pedido repetido responde con la conexión que ya tiene, sin pedir otra', async () => {
    const seen = fakePool({ insert: () => ({ rows: [] }) });
    const res = await send();
    assert.equal(res.code, 200, JSON.stringify(res.body));
    assert.equal(res.body.duplicate, true);
    assert.deepEqual(seen.outside, []);
    assert.ok(seen.inside.some((q) => /SELECT access_token/.test(q)));
    assert.equal(seen.held, 0);
});

test('si no hay conexión libre, el pedido falla con un error claro y no se queda esperando', async () => {
    fakePool({ insert: () => ({ rows: [] }) });
    pool.connect = async () => { throw new Error('timeout exceeded when trying to connect'); };
    console.error = () => {};
    assert.equal((await send()).code, 500);
});

test('el pool nunca espera para siempre', () => {
    assert.ok(pool.options.connectionTimeoutMillis > 0 && pool.options.statement_timeout > 0);
});
