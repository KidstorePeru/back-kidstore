// Club de Fortnite Global (dic 2026): el cliente elige activarlo con un código (kidstoreperu.net) o con su cuenta.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { clubCodeOption, deliveryKind, needsAccess } = await import('../src/lib/paymentProof.js');
const { parseClubCode, clubCodeText, clubRedeemUrl } = await import('../src/lib/club.js');
const { autoText } = await import('./mensajes.mjs');
const { orderStatusEmail } = await import('../src/emails/templates.js');

test('solo el Club Global (solo o con productos sin acceso) da a elegir el código', () => {
    assert.equal(clubCodeOption(['club-turquia']), true);
    assert.equal(clubCodeOption(['club-turquia', 'club-turquia']), true);
    // Lo que va por UID no necesita su cuenta: igual puede elegir.
    assert.equal(clubCodeOption(['club-turquia', 'lattices-100']), true);
    // Con algo que sí necesita su cuenta (o el Club vía Xbox) se sigue pidiendo el acceso.
    assert.equal(clubCodeOption(['club-turquia', 'pavos-1000']), false);
    assert.equal(clubCodeOption(['club-turquia', 'pase-batalla']), false);
    assert.equal(clubCodeOption(['club-xbox']), false);
    assert.equal(clubCodeOption(['pavos-1000']), false);
    assert.equal(clubCodeOption([]), false);
    // Sigue siendo un pedido "con acceso" por si elige que lo activemos nosotros.
    assert.equal(deliveryKind(['club-turquia']), 'access');
    assert.equal(needsAccess(deliveryKind(['club-turquia'])), true);
});

test('el código se reconoce solo, en el enlace o en el mensaje completo', () => {
    const msg = 'Tu código del Club de Fortnite: KS-5P7P-KTCB-V0PQ\nCanjéalo aquí: https://www.kidstoreperu.net/club#codigo=KS-5P7P-KTCB-V0PQ\nVale hasta que se active. No lo compartas.';
    assert.equal(parseClubCode(msg), 'KS-5P7P-KTCB-V0PQ');
    assert.equal(parseClubCode('  ks-5p7p-ktcb-v0pq '), 'KS-5P7P-KTCB-V0PQ');
    assert.equal(parseClubCode('https://www.kidstoreperu.net/club#codigo=KS-AAAA-BBBB-CCCC'), 'KS-AAAA-BBBB-CCCC');
    assert.equal(parseClubCode('KS-12'), null);
    assert.equal(parseClubCode('hola'), null);
    assert.equal(parseClubCode(''), null);
    assert.equal(parseClubCode(null), null);
    assert.equal(parseClubCode('XKS-AAAA-BBBB-CCCC'), null);
});

test('el mensaje del código tiene el formato de siempre', () => {
    assert.equal(clubCodeText('KS-5P7P-KTCB-V0PQ'),
        'Tu código del Club de Fortnite: KS-5P7P-KTCB-V0PQ\n' +
        'Canjéalo aquí: https://www.kidstoreperu.net/club#codigo=KS-5P7P-KTCB-V0PQ\n' +
        'Vale hasta que se active. No lo compartas.');
    assert.match(clubCodeText('KS-5P7P-KTCB-V0PQ', 'EN'), /^Your Fortnite Crew code: KS-5P7P-KTCB-V0PQ\nRedeem it here: https:\/\/www\.kidstoreperu\.net\/club#codigo=KS-5P7P-KTCB-V0PQ\n/);
    assert.equal(clubRedeemUrl('KS-A1B2-C3D4-E5F6'), 'https://www.kidstoreperu.net/club#codigo=KS-A1B2-C3D4-E5F6');
});

test('pago confirmado: con el Club Global le pide elegir (no la contraseña de una)', () => {
    const club = autoText('confirmed', { kind: 'access', group: 'club', club: true });
    assert.match(club, /elige cómo quieres activar tu Club de Fortnite/);
    assert.match(club, /código/);
    assert.match(club, /botón seguro/);
    const en = autoText('confirmed', { lang: 'EN', kind: 'access', group: 'club', club: true });
    assert.match(en, /choose how you want to activate your Fortnite Crew/);
    // Sin la opción: igual que antes (pide el acceso).
    assert.match(autoText('confirmed', { kind: 'access', group: 'club' }), /Enviar acceso de forma segura/);
});

test('avisos de la elección y de la entrega con código', () => {
    // Al elegirlo aún no hay código: no parece que ya esté aquí, ni sale el enlace para canjearlo.
    assert.match(autoText('club_code', {}), /Estamos preparando tu código[^]*Te llegará por este chat en unos minutos, con un botón/);
    for (const lang of ['ES', 'EN']) for (const off of [undefined, { when: 'mañana a las 9:00', joke: '', hours: '' }])
        assert.doesNotMatch(autoText('club_code', { lang, off }), /https?:|dejamos aquí|right here/);
    assert.match(autoText('club_code', { off: { when: 'mañana a las 9:00', joke: '', hours: '' } }), /fuera de horario: te lo enviamos mañana a las 9:00/);
    assert.match(autoText('club_access', {}), /Enviar acceso de forma segura/);
    assert.match(autoText('club_access', { lang: 'EN' }), /Send access securely/);
    const done = autoText('delivered', { name: 'Ana Pérez', kind: 'access', group: 'club', clubCode: true });
    assert.match(done, /^🎉 ¡Listo, Ana! Tu código del Club de Fortnite está arriba/);
    assert.doesNotMatch(done, /borramos el acceso/);
    // Recién enviado: el código está justo encima, con su botón; no se repite el enlace.
    for (const [lang, said] of [['ES', /^🎉 ¡Listo, Ana! Toca «Canjear mi código» aquí arriba[^]*¿Tienes un Club activo\? Espera/], ['EN', /^🎉 All set, Ana! Tap “Redeem my code” above[^]*active Crew\? Wait/]]) {
        const now = autoText('delivered', { lang, name: 'Ana Pérez', kind: 'access', group: 'club', clubCode: true, codeNow: true });
        assert.match(now, said);
        assert.doesNotMatch(now, /https?:|borramos|deleted/);
        assert.ok(now.split(/\s+/).length <= 50, now);
    }
    // Si lo activamos con su cuenta, el aviso de siempre.
    assert.match(autoText('delivered', { kind: 'access', group: 'club' }), /borramos el acceso/);
});

test('correo de pago confirmado del Club: explica las dos opciones', () => {
    const mail = orderStatusEmail({ orderId: '123', name: 'Ana', status: 'processing', proof: true, kind: 'access', club: true });
    assert.match(mail.html, /tú mismo con un código/);
    assert.match(mail.html, /kidstoreperu\.net/);
    const plain = orderStatusEmail({ orderId: '123', name: 'Ana', status: 'processing', proof: true, kind: 'access' });
    assert.doesNotMatch(plain.html, /tú mismo con un código/);
});

test('correo de la entrega con código: lleva el código, su botón y el aviso; ni el asunto ni la vista previa lo muestran', () => {
    const codes = [{ code: 'KS-AAAA-BBBB-CCCC', url: clubRedeemUrl('KS-AAAA-BBBB-CCCC') }];
    for (const [lang, cta, note] of [['ES', 'Canjear mi código', /No lo compartas\.[^<]*espera a que termine/], ['EN', 'Redeem my code', /Don't share it\.[^<]*wait until it ends/]]) {
        const base = { orderId: '123', name: 'Ana', status: 'delivered', proof: true, kind: 'access', club: true, clubCode: true, lang, trackUrl: 'https://www.kidstoreperu.com/mi-pedido?c=x' };
        const mail = orderStatusEmail({ ...base, codes, onlyClub: true });
        assert.ok(mail.html.includes(`href="${codes[0].url}"`) && mail.html.includes(cta) && mail.html.includes('>KS-AAAA-BBBB-CCCC<'), lang);
        assert.match(mail.html, note);
        assert.doesNotMatch(mail.subject, /KS-/);
        assert.ok(mail.html.indexOf('KS-AAAA') > mail.html.indexOf('<h1'), 'no está en la vista previa');
        assert.doesNotMatch(mail.html, /entregado!|delivered!/);
        // Con otro producto en el pedido: la entrega de siempre, y además el código. Sin código a mano, la frase de antes.
        const both = orderStatusEmail({ ...base, codes, onlyClub: false }).html;
        assert.ok(/entregado!|delivered!/.test(both) && both.includes('KS-AAAA-BBBB-CCCC'));
        assert.match(orderStatusEmail(base).html, lang === 'EN' ? /in your order chat/ : /está en el chat de tu pedido/);
        assert.doesNotMatch(orderStatusEmail({ ...base, clubCode: false, codes: [] }).html, /KS-|Canjear|Redeem/);
    }
});
