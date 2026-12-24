// Código de verificación por correo (dic 2026): quien supera el código recibe un token secreto de un
// solo uso, y el registro / restablecimiento / cambio de correo lo exigen. Saber el correo no basta.
// También: pedidos con total que no cuadra o con productos desconocidos.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIL_DIR = mkdtempSync(join(tmpdir(), 'ks-mail-'));
process.env.MAIL_PREVIEW_DIR = MAIL_DIR;
delete process.env.RESEND_API_KEY;

const { sendVerificationController, verifyCodeController, consumeVerifiedEmail } = await import('../src/controllers/verification.controller.js');
const { saveOrderController } = await import('../src/controllers/orders.controller.js');

const fakeRes = () => ({
    statusCode: 200, body: null, headers: {},
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    setHeader(k, v) { this.headers[k] = v; },
});
const call = async (fn, body) => { const res = fakeRes(); await fn({ body, headers: {}, ip: '127.0.0.1' }, res); return res; };
const lastCode = (email) => {
    const file = readdirSync(MAIL_DIR).filter((f) => f.includes(email.replace(/[^a-z0-9@._-]/gi, '_'))).sort().pop();
    const html = readFileSync(join(MAIL_DIR, file), 'utf8');
    return html.match(/letter-spacing:0\.32em[^>]*>(\d{6})</)[1];
};

test('el código correcto entrega un token; el token es de un solo uso y solo para lo pedido', async () => {
    const email = 'cliente.prueba@example.com';
    assert.equal((await call(sendVerificationController, { email, purpose: 'register', username: 'cliente_1' })).statusCode, 200);
    // Pedir otro código antes de 60 s: no.
    const again = await call(sendVerificationController, { email, purpose: 'register' });
    assert.deepEqual([again.statusCode, again.body.code, again.body.error], [429, 'WAIT', 'Debes esperar 60 segundos antes de solicitar un nuevo código.']);
    assert.ok(again.body.retryAfter > 0 && again.body.retryAfter <= 60 && again.headers['Retry-After'] === again.body.retryAfter);
    assert.match((await call(sendVerificationController, { email, purpose: 'register', lang: 'EN' })).body.error, /^Please wait 60 seconds/);

    const code = lastCode(email);
    const wrong = code === '123456' ? '654321' : '123456';
    assert.equal((await call(verifyCodeController, { email, code: wrong })).statusCode, 400);
    const ok = await call(verifyCodeController, { email: email.toUpperCase(), code });
    assert.equal(ok.statusCode, 200);
    const token = ok.body.verifyToken;
    assert.ok(typeof token === 'string' && token.length >= 40);

    // Sin token, con otro token o para otra cosa: no vale (y no estropea la verificación real).
    assert.equal(consumeVerifiedEmail(email), false);
    assert.equal(consumeVerifiedEmail(email, 'x'.repeat(43), 'register'), false);
    assert.equal(consumeVerifiedEmail(email, token, 'reset'), false);
    // El dueño del token sí; una sola vez.
    assert.ok(consumeVerifiedEmail(email, token, 'register'));
    assert.equal(consumeVerifiedEmail(email, token, 'register'), false);
});

test('correo mal escrito: se dice en el idioma de la web y con su código', async () => {
    const { validateVerificationRequest } = await import('../src/middlewares/verificationValidator.middleware.js');
    const say = (body) => { const res = fakeRes(); let ok = false; validateVerificationRequest({ body }, res, () => { ok = true; }); return ok ? 'pasa' : [res.statusCode, res.body.code, res.body.error]; };
    assert.deepEqual(say({ email: 'ana@' }), [400, 'BAD_EMAIL', 'Debe ser un email válido.']);
    assert.deepEqual(say({ email: 'ana@', lang: 'EN' }), [400, 'BAD_EMAIL', 'Enter a valid email.']);
    assert.deepEqual(say({ email: { a: 1 }, lang: 'EN' }), [400, 'BAD_EMAIL', 'Enter a valid email.']);
    assert.deepEqual(say({}), [400, 'BAD_EMAIL', 'El email es requerido.']);
    assert.deepEqual(say({ email: '', lang: 'en' }), [400, 'BAD_EMAIL', 'Enter your email.']);
    assert.equal(say({ email: 'ana@example.com', lang: 'EN' }), 'pasa');
});

test('un saludo con texto libre no entra al correo (solo usuarios con formato válido)', async () => {
    const email = 'saludo.prueba@example.com';
    await call(sendVerificationController, { email, purpose: 'register', username: 'Tu cuenta será suspendida, llama al' });
    const file = readdirSync(MAIL_DIR).filter((f) => f.includes('saludo.prueba')).pop();
    const html = readFileSync(join(MAIL_DIR, file), 'utf8');
    assert.doesNotMatch(html, /suspendida/);
    assert.match(html, /Hola:/);
});

test('el código de 6 cifras no se adivina: 5 intentos y se anula', async () => {
    const email = 'intentos.prueba@example.com';
    await call(sendVerificationController, { email, purpose: 'register' });
    const code = lastCode(email);
    const wrong = code === '000001' ? '000002' : '000001';
    for (let i = 0; i < 4; i++) assert.equal((await call(verifyCodeController, { email, code: wrong })).statusCode, 400);
    assert.equal((await call(verifyCodeController, { email, code: wrong })).statusCode, 429);
    assert.equal((await call(verifyCodeController, { email, code })).statusCode, 404); // ya no hay código
});

const order = (over = {}) => ({
    email: 'pedido.prueba@example.com',
    order: {
        orderId: 123456789, total: 26.9, currency: 'PEN', paymentMethod: 'yape', lang: 'ES',
        formData: { name: 'Cliente' },
        items: [{ id: 'pavos-1000', name: '1.000 Pavos', price: 26.9, quantity: 1 }],
        ...over,
    },
});

test('pedido con total que no cuadra con los productos: se rechaza', async () => {
    let r = await call(saveOrderController, order({ total: 0 }));
    assert.equal(r.statusCode, 400);
    assert.equal(r.body.code, 'TOTAL_MISMATCH');
    r = await call(saveOrderController, order({ total: 22.9, items: [{ id: 'pavos-1000', name: 'x', price: 1, quantity: 1 }] }));
    assert.equal(r.body.code, 'TOTAL_MISMATCH');
    // Precio 0 (o menos): no hay ningún producto gratis.
    for (const price of [0, -5, 'abc', null]) {
        r = await call(saveOrderController, order({ items: [{ id: 'pavos-1000', name: 'x', price, quantity: 1 }] }));
        assert.equal(r.statusCode, 400);
        assert.equal(r.body.code, 'BAD_ITEM');
    }
    // En dólares: el total convertido (≈0.27 por sol + comisión) sí pasa; 0.01 no.
    r = await call(saveOrderController, order({ currency: 'USD', paymentMethod: 'paypal', total: 0.01 }));
    assert.equal(r.body.code, 'TOTAL_MISMATCH');
});

test('un producto desconocido exige la captura de pago (no se salta el comprobante)', async () => {
    const r = await call(saveOrderController, order({ items: [{ id: 'pavos-800x', name: 'x', price: 26.9, quantity: 1 }] }));
    assert.equal(r.statusCode, 400);
    assert.equal(r.body.code, 'PROOF_REQUIRED');
});
