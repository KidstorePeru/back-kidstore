// La reseña al entregar (dic 2026): estrellas en el correo de entrega y un solo recordatorio, al día siguiente y de día.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askAt, askDays, askTime } from '../src/lib/reviewAsk.js';
import { orderStatusEmail, reviewAskEmail } from '../src/emails/templates.js';
import { customerTexts } from '../src/lib/push.js';

const lima = (d) => new Date(d.getTime() - 5 * 3600_000).toISOString().slice(0, 16);
const at = (local, days) => lima(askAt(Date.parse(`${local}:00-05:00`), days));

test('el recordatorio sale al día siguiente a la misma hora, entre las 11 a. m. y las 8 p. m. de Lima', () => {
    assert.equal(at('2026-12-28T15:20'), '2026-12-29T15:20');
    assert.equal(at('2026-12-28T09:05'), '2026-12-29T11:00');
    assert.equal(at('2026-12-28T22:50'), '2026-12-29T20:00'); // en UTC ya es el día siguiente
    assert.equal(at('2026-12-29T00:10'), '2026-12-30T11:00');
    assert.equal(at('2026-12-31T12:00', 6), '2027-01-06T12:00');
    // Lo que se activa o se acredita después, más tarde.
    assert.deepEqual([askDays(), askDays({ modes: ['uid'] }), askDays({ modes: ['key'] }), askDays({ clubCode: true }), askDays({ modes: ['uid', 'pass'], clubCode: true })], [1, 1, 2, 3, 6]);
});

test('un recordatorio atrasado no sale de madrugada', () => {
    const time = (h) => askTime(Date.parse(`2026-12-28T${h}:30:00-05:00`));
    assert.deepEqual(['03', '09', '10', '21', '22', '23'].map(time), [false, false, true, true, false, false]);
});

const TRACK = 'https://x.test/mi-pedido?c=abc', base = { orderId: 7, name: 'Ana Pérez', items: [{ name: '800 V-Bucks', quantity: 1 }], proof: true, trackUrl: TRACK };
const stars = (html) => [...html.matchAll(/href="([^"]*estrellas=[^"]*)"/g)].map((m) => m[1]);

test('correo de entrega: cinco estrellas, cada una abre su pedido con esa nota', () => {
    for (const lang of ['ES', 'EN']) {
        const html = orderStatusEmail({ ...base, status: 'delivered', lang }).html;
        assert.deepEqual(stars(html), [1, 2, 3, 4, 5].map((n) => `${TRACK}&amp;estrellas=${n}`), lang);
        assert.match(html, lang === 'EN' ? /How did it go, Ana\?.*Check your account and tap/s : /¿Qué tal te fue, Ana\?.*Revisa tu cuenta y toca/s);
        assert.doesNotMatch(html, /undefined|null/);
        assert.doesNotMatch(html, /<td style="padding:[^"]*36px/); // toda celda con margen lateral se adapta al celular
    }
    // Lo que aún tiene que activar o que se le acredite: primero eso.
    const code = { clubCode: true, codes: [{ code: 'KS-AAAA', url: 'https://www.kidstoreperu.net/club#codigo=KS-AAAA' }], onlyClub: true };
    for (const more of [code, { modes: ['key'] }, { modes: ['pass'] }]) {
        const html = orderStatusEmail({ ...base, status: 'delivered', ...more }).html;
        assert.match(html, /Cuando ya lo tengas en tu cuenta, toca las estrellas/);
        assert.equal(stars(html).length, 5);
    }
    const withCode = orderStatusEmail({ ...base, status: 'delivered', ...code }).html;
    assert.ok(withCode.indexOf('KS-AAAA') < withCode.indexOf('estrellas=1'), 'el código va antes que las estrellas');
    // Sin entregar, o en un pedido por WhatsApp, no se piden.
    for (const o of [{ status: 'processing' }, { status: 'refunded' }, { status: 'delivered', proof: false }]) assert.equal(stars(orderStatusEmail({ ...base, ...o }).html).length, 0);
});

test('recordatorio: corto, con las estrellas, y dice que es el único', () => {
    const es = reviewAskEmail({ ...base, orderId: 7 }), en = reviewAskEmail({ ...base, lang: 'EN' });
    assert.equal(es.subject, '¿Qué tal te fue con tu pedido #7? — KidStore');
    assert.match(es.html, /Toca las estrellas.*¿Algo no salió bien\?.*Es el único recordatorio/s);
    assert.match(en.html, /Tap the stars.*only reminder/s);
    for (const m of [es, en]) { assert.equal(stars(m.html).length, 5); assert.doesNotMatch(m.html, /undefined|null|<td style="padding:[^"]*36px/); }
    const push = customerTexts.reviewAsk({ orderId: 7, token: 'abc', lang: 'ES' });
    assert.deepEqual([push.title, push.url, push.tag], ['⭐ ¿Qué tal te fue con tu pedido? · #7', '/mi-pedido?c=abc', 'review-7']);
    // Un nombre que parece publicidad no sale.
    assert.doesNotMatch(reviewAskEmail({ ...base, name: 'gana.dinero.com' }).html, /gana/);
});
