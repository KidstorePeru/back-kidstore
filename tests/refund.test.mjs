// Reembolsos, entrega con varias capturas y avisos al instante del panel (dic 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('reembolso: mensaje automático ES/EN con monto y capturas', async () => {
    const { autoText } = await import('../src/lib/chatAuto.js');
    const es = autoText('refunded', { name: 'Ana', amount: 'S/ 45.00', shot: 1 });
    assert.ok(es.includes('Ana, te devolvimos S/ 45.00'));
    assert.ok(es.includes('la captura del reembolso'));
    assert.ok(autoText('refunded', { amount: 'S/ 45.00', shot: 2 }).includes('las capturas del reembolso'));
    assert.ok(autoText('refunded', {}).includes('Te devolvimos tu dinero'));
    const en = autoText('refunded', { lang: 'EN', name: 'Ana', amount: '$12.50', shot: 1 });
    assert.ok(en.includes('Ana, we refunded you $12.50'));
    assert.ok(en.includes('refund screenshot'));
});

test('entrega con varias capturas: singular o plural en el chat y en el correo', async () => {
    const { autoText } = await import('../src/lib/chatAuto.js');
    const { orderStatusEmail } = await import('../src/emails/templates.js');
    assert.ok(autoText('delivered', { shot: 1 }).includes('la captura de la entrega'));
    assert.ok(autoText('delivered', { shot: 3 }).includes('las capturas de la entrega'));
    assert.ok(autoText('delivered', { shot: 3, kind: 'gift' }).includes('arriba tienes las capturas'));
    assert.ok(autoText('delivered', { shot: 1, kind: 'gift' }).includes('arriba tienes la captura'));
    assert.ok(autoText('delivered', { lang: 'EN', shot: 2 }).includes('delivery screenshots'));
    assert.ok(!autoText('delivered', { shot: 0 }).includes('captura'));
    assert.ok(orderStatusEmail({ orderId: 1, status: 'delivered', proof: true, shot: 2 }).html.includes('las capturas de la entrega'));
    assert.ok(orderStatusEmail({ orderId: 1, status: 'delivered', proof: true, shot: 1 }).html.includes('la captura de la entrega'));
});

test('correo de reembolso: monto, motivo y escapa el HTML', async () => {
    const { orderStatusEmail } = await import('../src/emails/templates.js');
    const mail = orderStatusEmail({ orderId: 77, status: 'refunded', proof: true, amount: 'S/ 30.00', note: 'Pago <b>duplicado</b>' });
    assert.ok(mail.subject.includes('Reembolso del pedido #77'));
    assert.ok(mail.html.includes('S/ 30.00'));
    assert.ok(mail.html.includes('Pago &lt;b&gt;duplicado&lt;/b&gt;'));
    assert.ok(!mail.html.includes('<b>duplicado</b>'));
    const en = orderStatusEmail({ orderId: 77, status: 'refunded', lang: 'EN', amount: '$10.00' });
    assert.ok(en.subject.includes('Refund for order #77'));
    assert.ok(en.html.includes('$10.00'));
});

test('aviso push del reembolso', async () => {
    const { customerTexts } = await import('../src/lib/push.js');
    const p = customerTexts.status({ status: 'refunded', orderId: 5, token: 'abc', lang: 'ES', amount: 'S/ 20.00' });
    assert.ok(p && p.title.includes('Reembolso'));
    assert.ok(p.body.includes('S/ 20.00'));
    const en = customerTexts.status({ status: 'refunded', orderId: 5, token: 'abc', lang: 'EN', amount: '$5.00' });
    assert.ok(en.title.includes('Refund'));
});

test('cierre del chat de un pedido reembolsado: abierto 48 h, luego se cierra', async () => {
    const { chatClosure, CHAT_GRACE_HOURS, FINAL_STATUSES } = await import('../src/lib/chat.js');
    assert.ok(FINAL_STATUSES.includes('refunded')); // se borra el acceso a la cuenta
    const now = Date.parse('2026-12-10T12:00:00Z');
    const h = (n) => new Date(now - n * 3600_000).toISOString();
    const base = { status: 'refunded', refunded_at: h(1), received_at: null, chat_state: null };
    assert.equal(chatClosure(base, now), null);
    assert.equal(chatClosure({ ...base, refunded_at: h(CHAT_GRACE_HOURS) }, now), 'timeout');
    assert.equal(chatClosure({ ...base, refunded_at: null, updated_at: h(CHAT_GRACE_HOURS + 1) }, now), 'timeout');
    assert.equal(chatClosure({ ...base, chat_state: 'open', refunded_at: h(200) }, now), null);
    assert.equal(chatClosure({ ...base, chat_state: 'closed' }, now), 'admin');
});

test('avisos al instante: cualquier pedido despierta al panel y la marca avanza', async () => {
    const { notifyOrder, lastOrderChange, subscribeAnyOrder, subscribeOrder } = await import('../src/lib/chatBus.js');
    const before = lastOrderChange();
    const any = subscribeAnyOrder();
    const one = subscribeOrder(42);
    const other = subscribeOrder(43);
    setTimeout(() => notifyOrder(42), 10);
    assert.equal(await any.wait(2000), true);
    assert.equal(await one.wait(2000), true);
    assert.equal(await other.wait(50), false); // otro pedido no se despierta
    assert.ok(lastOrderChange() > before);
    // Si el aviso llegó antes de esperar, no se pierde.
    const late = subscribeAnyOrder();
    notifyOrder(7);
    assert.equal(await late.wait(10), true);
});
