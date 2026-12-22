// Avisos push y revisión automática de reseñas (dic 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewHoldReason } from '../src/lib/reviewCheck.js';
import { cleanSubscription, adminTexts, customerTexts } from '../src/lib/push.js';

test('reseñas: buenas y malas se publican; se retienen insultos y datos personales', () => {
    // Se publican solas (también las quejas).
    for (const ok of [
        '', 'Excelente, llegó en 10 minutos', 'Tardó mucho, mala atención', 'Me parece una estafa, nunca respondieron',
        'Compré 12.500 V-Bucks a S/ 179.90', 'Recomiendo kidstoreperu.com', 'Todo bien 5 estrellas', 'Computadora y disputa resueltas',
    ]) assert.equal(reviewHoldReason(ok), null, ok);
    // Se retienen para que el equipo las mire.
    assert.equal(reviewHoldReason('Escríbeme a juan.perez@gmail.com'), 'correo');
    assert.equal(reviewHoldReason('mira www.otra-tienda.com'), 'enlace');
    assert.equal(reviewHoldReason('compren en mejorprecio.shop'), 'enlace');
    assert.equal(reviewHoldReason('llámame al 987 654 321'), 'numero');
    assert.equal(reviewHoldReason('mi UID es 200999999'), 'numero');
    assert.equal(reviewHoldReason('son unos conchatumadre'), 'insulto');
    assert.equal(reviewHoldReason('qué servicio de M1ERDA'), 'insulto');
    assert.equal(reviewHoldReason('Imbécil el que atiende'), 'insulto');
    assert.equal(reviewHoldReason('hijo de   puta'), 'insulto');
});

test('suscripción push: solo servicios de avisos reales y claves con formato válido', () => {
    const keys = { p256dh: 'B' + 'a'.repeat(86), auth: 'x'.repeat(22) };
    assert.ok(cleanSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys }));
    assert.ok(cleanSubscription({ endpoint: 'https://web.push.apple.com/QK7', keys }));
    assert.ok(cleanSubscription({ endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/x', keys }));
    assert.ok(cleanSubscription({ endpoint: 'https://wns2-bn3p.notify.windows.com/w/?token=x', keys }));
    assert.equal(cleanSubscription({ endpoint: 'https://169.254.169.254/latest', keys }), null);
    assert.equal(cleanSubscription({ endpoint: 'http://fcm.googleapis.com/fcm/send/abc', keys }), null);
    assert.equal(cleanSubscription({ endpoint: 'https://fcm.googleapis.com.evil.com/x', keys }), null);
    assert.equal(cleanSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'x', auth: keys.auth } }), null);
    assert.equal(cleanSubscription(null), null);
});

test('textos de los avisos', () => {
    const n = adminTexts.newOrder({ dbId: 7, orderId: 517901846, name: 'Ana', total: 49.9, currency: 'PEN', items: [{ name: '980 Lunita' }], proof: true });
    assert.equal(n.title, '🧾 Pago por verificar · #517901846');
    assert.equal(n.url, '/admin?chat=7');
    assert.match(n.body, /Ana · S\/ 49\.90 · 980 Lunita/);
    assert.equal(adminTexts.newOrder({ dbId: 8, orderId: 1, items: [], proof: false }).url, '/admin?tab=pedidos');
    assert.equal(adminTexts.message({ dbId: 7, orderId: 1, name: 'Ana', text: '', image: true }).body, '📷 Envió una imagen');
    const review = (o) => adminTexts.review({ dbId: 7, orderId: 1, rating: 1, comment: '', ...o });
    assert.match(review({ status: 'approved' }).title, /de 1 estrella publicada/);
    assert.match(review({ status: 'private', rating: 2 }).title, /privada de 2 estrellas/);
    assert.equal(review({ status: 'private' }).url, '/admin?chat=7');
    assert.match(review({ status: 'pending' }).title, /por revisar/);
    assert.equal(review({ status: 'pending' }).url, '/admin?tab=resenas');

    const c = customerTexts.status({ status: 'processing', orderId: 5, token: 'tok_tok_tok_tok_tok', lang: 'EN' });
    assert.equal(c.title, '✅ Payment confirmed! · #5');
    assert.equal(c.url, '/mi-pedido?c=tok_tok_tok_tok_tok');
    assert.equal(customerTexts.status({ status: 'pending', orderId: 5, token: 't', lang: 'ES' }), null);
    assert.equal(customerTexts.status({ status: 'rejected', orderId: 5, token: 't', lang: 'ES', note: 'Monto incompleto' }).body, 'Monto incompleto');
});
