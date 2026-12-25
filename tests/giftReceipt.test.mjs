// La foto del panel de regalos: si el almacenamiento no contesta, el pedido se entrega sin foto y no espera a nadie.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { jpg } from './imagen.mjs';

for (const k of Object.keys(process.env)) if (/^(STORAGE|RAILWAY|R2_|KIDSTORE_)/.test(k)) delete process.env[k];
Object.assign(process.env, {
    DATABASE_URL: 'postgresql://nadie@127.0.0.1:1/nada', KIDSTORE_API_URL: 'http://panel.falso', KIDSTORE_API_KEY: 'ks_live_prueba_local',
    R2_ACCOUNT_ID: 'cuenta', R2_ACCESS_KEY_ID: 'a', R2_SECRET_ACCESS_KEY: 'b', R2_BUCKET: 'c',
});
const pool = (await import('../src/db.js')).default, { giftReceipts } = await import('../src/lib/giftReceipt.js');
pool.query = async () => ({ rows: [{ api: 'pedido-1', who: 'ana|epic', num: '5001', currency: 'PEN' }, { api: 'pedido-1', who: 'ana|epic', num: '5001', currency: 'PEN' }] });

const real = globalThis.fetch, seen = [];
let finish;
globalThis.fetch = async (input) => {
    const req = input instanceof Request ? input : new Request(input), url = new URL(req.url);
    seen.push(`${req.method} ${url.host} ${url.pathname}${url.search}`);
    if (url.host === 'panel.falso') return new Response(jpg({ seed: 3 }), { headers: { 'content-type': 'image/jpeg' } });
    assert.match(url.host, /r2\.cloudflarestorage\.com$/); // nada sale a internet
    if (req.method === 'PUT') return new Promise((ok) => { finish = () => ok(new Response('')); });
    return new Response(null, { status: 204 });
};
after(() => { globalThis.fetch = real; });

test('una foto por jugador, sin esperar más de 8 segundos al almacenamiento; si se guarda tarde, se borra', async () => {
    const start = Date.now();
    assert.deepEqual(await giftReceipts(1), []);
    assert.ok(Date.now() - start < 11_000, `${Date.now() - start} ms`);
    assert.deepEqual(seen.filter((s) => s.includes('panel.falso')), ['GET panel.falso /receipt?order_ids=pedido-1&reference=%235001']);
    const key = seen.find((s) => s.startsWith('PUT ')).split(' ')[2];
    finish();
    await new Promise((ok) => { setTimeout(ok, 200); });
    assert.ok(seen.some((s) => s.startsWith('DELETE ') && s.endsWith(key)), seen.join('\n'));
});
