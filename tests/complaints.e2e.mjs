// Libro de Reclamaciones de punta a punta, con un Postgres temporal propio (no toca .localdb ni ninguna base real).
// Uso:  npm run test:reclamos
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';

const PORT = 5443, WEB = 3943;
const dir = mkdtempSync(join(tmpdir(), 'ks-rec-pg-'));
const MAIL = mkdtempSync(join(tmpdir(), 'ks-rec-mail-'));
for (const k of Object.keys(process.env)) if (/^(RESEND|VAPID|RAILWAY|R2_|EYAD|KIDSTORE_)/.test(k)) delete process.env[k];
Object.assign(process.env, {
    DATABASE_URL: `postgresql://postgres:local@localhost:${PORT}/rec`, PGSSLMODE: 'disable', PORT: String(WEB),
    MAIL_PREVIEW_DIR: MAIL, ADMIN_EMAIL: 'equipo.prueba@example.com', STORAGE_DRIVER: 'local', INTERNAL_API_KEY: 'x', ADMIN_SESSION_TOKEN: 'prueba',
});
const pg = new EmbeddedPostgres({ databaseDir: join(dir, 'db'), user: 'postgres', password: 'local', port: PORT, persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {} });

let pool, C, L;
before(async () => {
    await pg.initialise(); await pg.start(); await pg.createDatabase('rec');
    pool = (await import('../src/db.js')).default;
    await import('../src/app.js'); // servidor completo
    C = await import('../src/controllers/complaints.controller.js');
    L = await import('../src/lib/complaints.js');
    for (let i = 0; i < 100; i++) { if (await fetch(`http://localhost:${WEB}/health`).then((r) => r.ok, () => false)) return; await sleep(100); }
    throw new Error('El servidor no arrancó');
}, { timeout: 90_000 });
after(async () => {
    // El servidor deja una conexión escuchando avisos (chatBus): no se espera al pool, se para la base y se cierra.
    pool?.on('error', () => {});
    await pg.stop();
    for (const d of [dir, MAIL]) await rm(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }).catch(() => {});
    setTimeout(() => process.exit(), 300); // el servidor web sigue escuchando
}, { timeout: 30_000 });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(path, { method = 'GET', body, admin = false, ip } = {}) {
    const res = await fetch(`http://localhost:${WEB}${path}`, {
        method, headers: { 'Content-Type': 'application/json', ...(admin ? { 'x-admin-key': 'prueba' } : {}), ...(ip ? { 'x-forwarded-for': ip } : {}) }, body: body && JSON.stringify(body),
    });
    return { status: res.status, ...(await res.json()) };
}
let n = 0;
const form = (extra = {}, email = 'ana@example.com') => ({
    requestId: `prueba-${String(++n).padStart(12, '0')}`, kind: 'reclamo', lang: 'ES', accept: true,
    consumer: { name: 'Ana Prueba', docType: 'DNI', docNumber: '12345678', address: 'Av. Ejemplo 123', phone: '999888777', email },
    itemType: 'producto', itemDescription: '800 pavos', amount: 19.9, currency: 'PEN',
    detail: 'No me llegó el producto que pagué.', request: 'Que me devuelvan el dinero.', ...extra,
});
const mails = (to) => readdirSync(MAIL).filter((f) => f.includes(to)).map((f) => readFileSync(join(MAIL, f), 'utf8').match(/Asunto: (.*) -->/)[1]);
const REPLY = 'Revisamos tu caso y te devolvimos S/ 19.90 a tu Yape.';

test('registra, numera de uno en uno, manda la copia y avisa al equipo', async () => {
    const a = await call('/complaints', { method: 'POST', body: form() });
    assert.equal(a.status, 201);
    assert.equal(a.emailed, true);
    assert.match(a.complaint.code, /^000001-20\d\d$/);
    assert.deepEqual(a.complaint.supplier, { name: '', ruc: '', address: '' }); // nunca se inventan
    assert.equal(mails('ana@example.com').length, 1);
    await sleep(200);
    assert.ok(mails('equipo.prueba')[0].includes('Libro de Reclamaciones'));
    // Varias a la vez: números seguidos, sin repetir ni saltar.
    const many = await Promise.all(Array.from({ length: 5 }, (_, i) => call('/complaints', { method: 'POST', body: form({}, `c${i}@example.com`) })));
    assert.deepEqual(many.map((m) => m.complaint.number).sort(), [2, 3, 4, 5, 6]);
});

test('un reintento del mismo envío no crea otra hoja ni manda otro correo', async () => {
    const body = form({}, 'repite@example.com');
    const a = await call('/complaints', { method: 'POST', body });
    const b = await call('/complaints', { method: 'POST', body });
    assert.equal(b.status, 200);
    assert.equal(b.complaint.code, a.complaint.code);
    assert.equal(mails('repite@example.com').length, 1);
});

test('incompleta: no se registra ni gasta número', async () => {
    const bad = await call('/complaints', { method: 'POST', body: form({ detail: '' }) });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.fields, ['detail']);
    assert.equal((await call('/complaints', { method: 'POST', body: form({}, 'sigue@example.com') })).complaint.number, 8);
});

test('menor de edad: la copia llega también a su padre o madre', async () => {
    const r = await call('/complaints', { method: 'POST', body: form({ minor: true,
        guardian: { name: 'Luis Prueba', address: 'Av. Ejemplo 123', phone: '999111222', email: 'papa@example.com' } }, 'menor@example.com') });
    assert.equal(r.status, 201);
    assert.equal(mails('papa@example.com').length, 1);
});

test('el panel exige su clave; los datos del negocio se guardan y salen en las hojas nuevas', async () => {
    assert.equal((await call('/admin/complaints')).status, 401);
    assert.equal((await call('/admin/complaints/supplier', { method: 'PUT', body: {} })).status, 401);
    assert.equal((await call('/admin/complaints?summary=1', { admin: true })).supplierComplete, false);
    assert.equal((await call('/admin/complaints/supplier', { method: 'PUT', admin: true, body: { ruc: '20131312954' } })).status, 400);
    const ok = await call('/admin/complaints/supplier', { method: 'PUT', admin: true, body: { name: 'Negocio de Prueba', ruc: '20131312955', address: 'Calle de Prueba 100' } });
    assert.equal(ok.supplierComplete, true);
    assert.equal((await call('/complaints/info')).supplier.name, 'Negocio de Prueba');
    assert.equal((await call('/complaints', { method: 'POST', body: form({}, 'nuevo@example.com') })).complaint.supplier.ruc, '20131312955');
    const list = (await call('/admin/complaints', { admin: true })).complaints;
    assert.equal(list.find((c) => c.number === 1).supplier.name, ''); // la hoja anterior no cambia
});

test('responder: sale por correo una sola vez; si el correo falla queda pendiente', async () => {
    const first = (await call('/admin/complaints', { admin: true })).complaints.find((c) => c.number === 1);
    assert.ok(first.open && first.daysLeft === 15);
    assert.equal((await call(`/admin/complaints/${first.id}/reply`, { method: 'POST', admin: true, body: { reply: 'corta' } })).status, 400);
    // Sin servicio de correo: queda guardada pero sigue pendiente.
    delete process.env.MAIL_PREVIEW_DIR;
    const failed = await call(`/admin/complaints/${first.id}/reply`, { method: 'POST', admin: true, body: { reply: REPLY } });
    process.env.MAIL_PREVIEW_DIR = MAIL;
    assert.equal(failed.status, 502);
    const draft = (await call('/admin/complaints', { admin: true })).complaints.find((c) => c.number === 1);
    assert.ok(draft.open && draft.draft === REPLY && draft.reply === null);
    // Dos clics a la vez: un solo correo.
    const two = await Promise.all([1, 2].map(() => call(`/admin/complaints/${first.id}/reply`, { method: 'POST', admin: true, body: { reply: `${REPLY} Gracias.` } })));
    assert.deepEqual(two.map((t) => t.status).sort(), [200, 409]);
    assert.equal(mails('ana@example.com').filter((s) => s.startsWith('Respuesta')).length, 1);
    const done = (await call('/admin/complaints', { admin: true })).complaints.find((c) => c.number === 1);
    assert.ok(!done.open && done.reply === `${REPLY} Gracias.`);
    assert.equal((await call(`/admin/complaints/${first.id}/reply`, { method: 'POST', admin: true, body: { reply: REPLY } })).status, 409);
    assert.equal(done.sentBy, 'mail');
    assert.equal((await call('/admin/complaints/9999/reply', { method: 'POST', admin: true, body: { reply: REPLY } })).status, 404);
});

test('pidió carta: sigue pendiente hasta confirmar que se envió', async () => {
    const c = (await call('/complaints', { method: 'POST', body: form({ replyVia: 'letter' }, 'carta@example.com') })).complaint;
    assert.equal((await call(`/admin/complaints/${c.id}/letter`, { method: 'POST', admin: true })).status, 409); // primero la respuesta
    assert.equal((await call(`/admin/complaints/${c.id}/reply`, { method: 'POST', admin: true, body: { reply: REPLY } })).complaint.open, true);
    assert.equal((await call(`/admin/complaints/${c.id}/letter`, { method: 'POST', admin: true })).complaint.open, false);
});

test('el correo no sale nunca: se anota que se envió por otro medio y la hoja se cierra', async () => {
    const open = async (extra, email) => (await call('/admin/complaints', { admin: true })).complaints.find((c) => c.code === extra.code && c.consumer.email === email);
    const say = (id, body) => call(`/admin/complaints/${id}/reply`, { method: 'POST', admin: true, body: { reply: REPLY, ...body } });
    for (const [replyVia, sentBy] of [['email', 'whatsapp'], ['letter', 'letter']]) {
        const c = (await call('/complaints', { method: 'POST', body: form({ replyVia }, `rebota-${replyVia}@example.com`), ip: '203.0.113.9' })).complaint;
        assert.equal((await say(c.id, { sentBy })).status, 409); // primero, por correo
        assert.equal((await say(c.id, { sentBy: 'paloma' })).status, 400);
        delete process.env.MAIL_PREVIEW_DIR;
        assert.equal((await say(c.id)).status, 502);
        process.env.MAIL_PREVIEW_DIR = MAIL;
        const r = await say(c.id, { sentBy });
        assert.ok(r.success && !r.complaint.open && r.complaint.sentBy === sentBy && r.complaint.reply === REPLY);
        assert.equal((await say(c.id)).status, 409); // ya no se cambia ni se vuelve a enviar
        assert.ok(await open(c, `rebota-${replyVia}@example.com`));
    }
    assert.equal(mails('rebota-email').filter((s) => s.startsWith('Respuesta')).length, 0);
});

test('de un menor: si a uno de los dos correos no le sale, al otro sí y queda anotado', async () => {
    const guardian = { name: 'Luis Prueba', address: 'Av. Ejemplo 123', phone: '999111222', email: 'rebota@example.com' };
    const { row } = await L.createComplaint(L.cleanComplaint(form({ minor: true, guardian }, 'hija@example.com')));
    const sent = [];
    const send = async (to) => { if (to.startsWith('rebota')) throw new Error('rechazado'); sent.push(to); return { id: 'm1' }; };
    const out = await C.mailEach(row, { subject: 'x', html: 'y' }, { send });
    assert.deepEqual([out.id, out.sent, out.missed, sent], ['m1', ['hija@example.com'], ['rebota@example.com'], ['hija@example.com']]);
    await assert.rejects(C.mailEach(row, { subject: 'x', html: 'y' }, { send: async () => { throw new Error('caído'); } }));
    await L.markCopySent(row.id, out.missed);
    assert.equal(L.copyReached(await L.complaintById(row.id)), true);
    await L.markCopySent(row.id, ['hija@example.com']);
    assert.equal(L.copyReached(await L.complaintById(row.id)), false);
    await L.saveReply(row.id, REPLY);
    await L.markReplySent(row.id, out);
    const view = async () => (await call('/admin/complaints', { admin: true })).complaints.find((c) => c.id === String(row.id));
    const count = async () => (await call('/admin/complaints?summary=1', { admin: true })).open;
    const resend = (body = {}) => call(`/admin/complaints/${row.id}/resend`, { method: 'POST', admin: true, body });
    const closed = await count();
    assert.ok(!(await view()).open && (await view()).replyMissed === 'rebota@example.com'); // le llegó a quien la registró
    // Al revés: si no le salió a quien la registró, sigue pendiente hasta reenviarla o anotarla.
    await L.setReplyMissed(row.id, ['hija@example.com']);
    assert.ok((await view()).open);
    assert.equal(await count(), closed + 1);
    delete process.env.MAIL_PREVIEW_DIR;
    assert.equal((await resend()).status, 502);
    process.env.MAIL_PREVIEW_DIR = MAIL;
    const again = await resend();
    assert.ok(again.success && !again.complaint.open && again.complaint.replyMissed === null && again.complaint.reply === REPLY);
    assert.equal(mails('hija@example.com').length, 1);
    assert.equal(mails('rebota@example.com').length, 0); // solo a quien le faltaba
    assert.equal((await resend()).status, 409);
    await L.setReplyMissed(row.id, ['hija@example.com']);
    assert.equal((await resend({ done: true })).complaint.open, false);
    assert.equal(mails('hija@example.com').length, 1);
    assert.equal((await call(`/admin/complaints/${row.id}/resend`, { method: 'POST', body: {} })).status, 401);
});

test('dos envíos iguales a la vez: una hoja, una copia y un aviso', async () => {
    const body = form({}, 'doble@example.com');
    const two = await Promise.all([1, 2].map(() => call('/complaints', { method: 'POST', body, ip: '203.0.113.7' })));
    assert.deepEqual(two.map((t) => t.status).sort(), [200, 201]);
    assert.ok(two.every((t) => t.emailed) && two[0].complaint.code === two[1].complaint.code);
    assert.equal(mails('doble@example.com').length, 1);
});

test('recordatorio: una vez al día, solo las que vencen pronto y en horario de atención', async (t) => {
    // Un día de descanso (hours.js) no se manda: la prueba usa la fecha de hoy, así que los quita mientras corre.
    const { BREAKS } = await import('../src/lib/hours.js'), rest = BREAKS.splice(0);
    t.after(() => { BREAKS.push(...rest); });
    const noon = (day) => new Date(`${day}T17:00:00Z`); // 12 m. en Lima
    const today = L.limaDay();
    await pool.query('UPDATE complaints SET due_on = $1::date WHERE number = 2', [today]);
    await pool.query('UPDATE complaints SET due_on = $1::date - 7 WHERE number = 3', [today]);
    const night = new Date(`${today}T08:00:00Z`); // 3 a. m.
    assert.equal(await C.remindComplaints(night), 0);
    await pool.query('UPDATE complaints SET reminded_on = NULL');
    const open = (d) => { const w = new Date(`${d}T12:00:00Z`).getUTCDay(); return w === 0 || w === 6 ? new Date(`${d}T21:00:00Z`) : noon(d); };
    assert.equal(await C.remindComplaints(open(today)), 2);
    assert.equal(await C.remindComplaints(open(today)), 0);
    const s = await call('/admin/complaints?summary=1', { admin: true });
    assert.equal(s.overdue, 1);
    assert.equal(s.soon, 2);
});

test('muchas hojas con el mismo correo: se registran todas, pero no le llenan el buzón', async () => {
    for (let i = 0; i < 5; i++) {
        const { row } = await L.createComplaint(L.cleanComplaint(form({}, 'victima@example.com')));
        assert.equal(await L.copyAllowed(row), true);
        await L.markCopySent(row.id);
    }
    const sixth = await call('/complaints', { method: 'POST', body: form({}, 'victima@example.com'), ip: '203.0.113.8' });
    assert.equal(sixth.status, 201);
    assert.equal(sixth.emailed, false); // la web le ofrece imprimirla
    assert.equal(mails('victima@example.com').length, 0);
    // Ni escribiendo el mismo buzón de otra forma.
    assert.equal((await call('/complaints', { method: 'POST', body: form({}, 'victima+2@example.com'), ip: '203.0.113.9' })).emailed, false);
});
