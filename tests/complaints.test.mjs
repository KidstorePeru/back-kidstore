// Libro de Reclamaciones: datos mínimos de la hoja, plazo de 15 días hábiles, RUC y correos.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanComplaint, dueDay, daysLeft, sheetCode, validRuc, validDoc, cleanSupplier, supplierComplete, sheetView } from '../src/lib/complaints.js';
import { complaintCopyEmail, complaintReplyEmail } from '../src/emails/complaints.js';
import { adminTexts } from '../src/lib/push.js';

const base = (extra = {}) => ({
    requestId: 'aaaaaaaa-1111-2222-3333-444444444444', kind: 'reclamo', lang: 'ES', accept: true,
    consumer: { name: 'Ana Prueba', docType: 'DNI', docNumber: '12345678', address: 'Av. Ejemplo 123, Lima', phone: '+51 999 888 777', email: 'Ana@Example.com' },
    itemType: 'producto', itemDescription: '800 pavos', orderRef: '#1234', amount: '19.9', currency: 'PEN',
    detail: 'No me llegó el producto que pagué.', request: 'Que me devuelvan el dinero.', ...extra,
});

test('hoja completa: queda limpia', () => {
    const c = cleanComplaint(base());
    assert.deepEqual(c.errors, []);
    assert.equal(c.sheet.consumer.email, 'ana@example.com');
    assert.deepEqual(c.sheet.item, { type: 'producto', description: '800 pavos', orderRef: '1234', amount: 19.9, currency: 'PEN' });
    assert.equal(c.sheet.replyVia, 'email');
    assert.equal(c.sheet.guardian, null);
});

test('sin los datos mínimos no se registra y dice qué falta', () => {
    assert.deepEqual(cleanComplaint(null).errors.sort(),
        ['accept', 'address', 'amount', 'detail', 'docNumber', 'email', 'itemDescription', 'kind', 'name', 'phone', 'request', 'requestId'].sort());
    assert.deepEqual(cleanComplaint(base({ accept: 'true' })).errors, ['accept']);
    assert.deepEqual(cleanComplaint(base({ amount: '-1' })).errors, ['amount']);
    assert.deepEqual(cleanComplaint(base({ amount: 'abc' })).errors, ['amount']);
    assert.deepEqual(cleanComplaint(base({ detail: 'x'.repeat(3001) })).errors, ['detail']);
    const one = (extra) => cleanComplaint(base({ consumer: { ...base().consumer, ...extra } }));
    for (const email of ['ana', 'ana@x', 'a b@x.com', 'a@x.com,b@y.com', '<a@x.com>', 'ana@gmail.com.', 'ana@gmail..com', 'ana.@gmail.com', '.ana@gmail.com', 'josé@gmail.com', 'ana@-x.com']) {
        assert.deepEqual(one({ email }).errors, ['email'], email);
    }
    for (const email of ['Ana.Prueba+ks@mail.example.com.pe', "o'brien@example.com", 'a_b-c@ex-ample.co', 'x@example.xn--p1ai']) assert.deepEqual(one({ email }).errors, [], email);
    for (const phone of ['(01) 234-5678', '(+51) 999888777', '999.888.777', '+51 999 888 777']) assert.deepEqual(one({ phone }).errors, [], phone);
    for (const phone of ['123', 'llámame', '------']) assert.deepEqual(one({ phone }).errors, ['phone'], phone);
    for (const [docType, docNumber, saved] of [['Otro', '1234 5678 9012 3456 78', '123456789012345678'], ['Otro', 'V-12.345.678', 'V-12345678'], ['DNI', '12.345.678', '12345678'], ['RUC', '20-13131295-5', '20131312955']]) {
        assert.equal(one({ docType, docNumber }).sheet?.consumer.docNumber, saved, docNumber);
    }
    assert.deepEqual(one({ docType: 'Otro', docNumber: '1'.repeat(21) }).errors, ['docNumber']);
});

test('una queja puede ser solo por la atención: sin producto ni monto', () => {
    const c = cleanComplaint(base({ kind: 'queja', itemDescription: '', amount: '', itemType: 'servicio' }));
    assert.deepEqual(c.errors, []);
    assert.equal(c.sheet.item.amount, null);
});

test('menor de edad: pide los datos de su padre, madre o representante', () => {
    assert.deepEqual(cleanComplaint(base({ minor: true })).errors, ['guardian.name', 'guardian.address', 'guardian.phone', 'guardian.email']);
    const c = cleanComplaint(base({ minor: true, guardian: { name: 'Luis Prueba', address: 'Av. Ejemplo 123', phone: '999888777', email: 'luis@example.com' } }));
    assert.deepEqual(c.errors, []);
    assert.equal(c.sheet.guardian.name, 'Luis Prueba');
});

test('plazo: 15 días hábiles desde el día siguiente, sin contar sábados ni domingos', () => {
    assert.equal(dueDay('2026-12-22'), '2027-01-12'); // martes
    assert.equal(dueDay('2026-12-25'), '2027-01-15'); // viernes
    assert.equal(dueDay('2026-12-26'), '2027-01-15'); // sábado: empieza a contar el lunes
    assert.equal(daysLeft('2027-01-12', '2026-12-22'), 15);
    assert.equal(daysLeft('2027-01-12', '2027-01-12'), 0);
    assert.equal(daysLeft('2027-01-11', '2027-01-12'), -1);
    assert.equal(daysLeft('2027-01-15', '2027-01-16'), -1); // venció el viernes y es sábado
    assert.equal(sheetCode(7, '2026-12-22'), '000007-2026');
});

test('RUC con dígito verificador y documentos', () => {
    assert.ok(validRuc('20131312955')); // SUNAT (RUC público)
    assert.ok(!validRuc('20131312954'));
    assert.ok(!validRuc('12345678901'));
    assert.ok(validDoc('DNI', '12345678') && !validDoc('DNI', '1234567') && validDoc('CE', '001234567') && !validDoc('Otra cosa', '1234567'));
    assert.deepEqual(cleanSupplier({ ruc: '20131312954' }).errors, ['ruc']);
    assert.deepEqual(cleanSupplier({}).errors, []); // vacío se puede guardar: el panel avisa que falta
    assert.ok(!supplierComplete({ name: 'X', ruc: '', address: 'Y' }));
});

const row = (extra = {}) => ({
    id: 1, number: 1, code: '000001-2026', kind: 'reclamo', lang: 'ES', supplier: { name: '', ruc: '', address: '' }, created_at: '2026-12-22T15:00:00Z',
    due_on: '2027-01-12', sheet: cleanComplaint(base({ detail: 'Hola <script>alert(1)</script>\nsegunda línea' })).sheet, reply: null, reply_sent_at: null, replied_at: null, ...extra,
});

test('correos: copia y respuesta, en su idioma y sin código del cliente', () => {
    const copy = complaintCopyEmail(row());
    assert.match(copy.subject, /reclamo N\.º 000001-2026/);
    assert.ok(copy.html.includes('15 días hábiles') && copy.html.includes('Ana Prueba') && copy.html.includes('S/ 19.90'));
    assert.ok(!copy.html.includes('<script>') && copy.html.includes('&lt;script&gt;'));
    const reply = complaintReplyEmail(row({ reply: 'Te devolvimos el dinero.\nGracias.', replied_at: '2026-12-23T15:00:00Z', lang: 'EN' }));
    assert.match(reply.subject, /Reply to your complaint No\. 000001-2026/);
    assert.ok(reply.html.includes('Te devolvimos el dinero.<br>Gracias.'));
});

test('el cliente no ve una respuesta que aún no se envió', () => {
    assert.equal(sheetView(row({ reply: 'borrador' })).reply, null);
});

test('avisos al equipo: siempre se muestran y abren Reclamos', () => {
    const a = adminTexts.complaint({ id: 1, code: '000001-2026', kind: 'queja', name: 'Ana', due: 'martes, 12 de enero' });
    assert.ok(a.urgent && a.url === '/admin?tab=reclamos' && a.title.includes('Queja N.º 000001-2026'));
    const d = adminTexts.complaintsDue({ day: '2027-01-12', list: [{ code: '000001-2026', left: -1 }, { code: '000002-2026', left: 0 }, { code: '000003-2026', left: 1 }] });
    assert.ok(d.title.includes('fuera de plazo') && d.body.includes('plazo vencido') && d.body.includes('vence hoy') && d.body.includes('queda 1 día hábil'));
});
