// «Tengo un problema» tras la entrega (dic 2026): siempre queda el aviso en el chat y siempre se alerta al equipo,
// también si el equipo ya había reabierto el chat o el cliente acababa de escribir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIL_DIR = mkdtempSync(join(tmpdir(), 'ks-problema-'));
process.env.MAIL_PREVIEW_DIR = MAIL_DIR;
process.env.ADMIN_EMAIL = 'equipo.prueba@example.com';
for (const k of ['RESEND_API_KEY', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY']) delete process.env[k]; // sin push: va por correo

const { reportProblem, hasOpenProblem, setChatState, canReopen } = await import('../src/lib/chat.js');
const { alertAdmins } = await import('../src/lib/adminAlert.js');
const { adminTexts } = await import('../src/lib/push.js');

/** Base de datos de mentira: un pedido y los avisos de su chat. */
function fakeDb(order, statuses = [], { failInsert = false } = {}) {
    const state = { order: { status: 'delivered', received_at: null, delivered_at: new Date().toISOString(), chat_state: null, ...order }, statuses: [...statuses] };
    const log = [];
    let saved;
    const query = async (sql, params = []) => {
        const q = sql.trim();
        if (q === 'BEGIN') { saved = structuredClone(state); log.push('BEGIN'); return { rows: [] }; }
        if (q === 'COMMIT') { log.push('COMMIT'); return { rows: [] }; }
        if (q === 'ROLLBACK') { Object.assign(state, saved); log.push('ROLLBACK'); return { rows: [] }; }
        if (/FROM orders .*FOR UPDATE/s.test(q)) return { rows: [{ ...state.order }] };
        if (/^SELECT body FROM order_messages/.test(q)) {
            const last = state.statuses.filter((s) => s === 'problem' || s === 'chat_open').pop();
            return { rows: last ? [{ body: last }] : [] };
        }
        if (/^UPDATE orders SET chat_state = 'open', received_at = NULL/.test(q)) { Object.assign(state.order, { chat_state: 'open', received_at: null }); return { rows: [], rowCount: 1 }; }
        if (/^UPDATE orders SET chat_state = \$2/.test(q)) { state.order.chat_state = params[1]; return { rows: [], rowCount: 1 }; }
        if (/^INSERT INTO order_messages/.test(q)) {
            if (failInsert) throw new Error('sin conexión');
            state.statuses.push(params[3]);
            return { rows: [{ id: state.statuses.length }] };
        }
        throw new Error(`Consulta no esperada: ${q}`);
    };
    return { state, log, query, connect: async () => ({ query, release: () => log.push('release') }) };
}

test('primer aviso: abre el chat y deja «problem»', async () => {
    const db = fakeDb({}, ['delivered']);
    assert.equal(await reportProblem(1, db), 'new');
    assert.deepEqual(db.state.statuses, ['delivered', 'problem']);
    assert.equal(db.state.order.chat_state, 'open');
    assert.deepEqual(db.log, ['BEGIN', 'COMMIT', 'release']);
});

test('el equipo ya había reabierto el chat: el aviso se guarda igual', async () => {
    const db = fakeDb({ chat_state: 'open' }, ['delivered', 'chat_open']);
    assert.equal(await hasOpenProblem(1, db), false);
    assert.equal(await reportProblem(1, db), 'new');
    assert.equal(db.state.statuses.at(-1), 'problem');
    assert.equal(await hasOpenProblem(1, db), true);
    // Problema anterior ya resuelto, chat cerrado y vuelto a abrir: un problema nuevo también avisa.
    const again = fakeDb({ chat_state: 'open' }, ['delivered', 'problem', 'chat_closed', 'chat_open']);
    assert.equal(await reportProblem(1, again), 'new');
});

test('tocar dos veces no duplica el aviso', async () => {
    const db = fakeDb({}, ['delivered']);
    assert.equal(await reportProblem(1, db), 'new');
    assert.equal(await reportProblem(1, db), 'already');
    assert.equal(db.state.statuses.filter((s) => s === 'problem').length, 1);
});

test('chat abierto sin ningún aviso: no se da por reportado', async () => {
    const db = fakeDb({ chat_state: 'open' }, ['delivered']);
    assert.equal(await hasOpenProblem(1, db), false);
    assert.equal(await reportProblem(1, db), 'new');
});

const ago = (hours) => new Date(Date.now() - hours * 3600_000).toISOString();

test('dijo «lo recibí» por error: durante 48 h desde la entrega puede deshacerlo y el chat se reabre', async () => {
    const order = { status: 'delivered', delivered_at: ago(47), received_at: ago(46), chat_state: null };
    assert.equal(canReopen(order), true);
    const db = fakeDb(order, ['delivered', 'received']);
    assert.equal(await reportProblem(1, db), 'new');
    assert.equal(db.state.order.chat_state, 'open');
    assert.equal(db.state.order.received_at, null);
    assert.equal(await hasOpenProblem(1, db), true);
    // Pasadas las 48 h, sin haber confirmado, o si el equipo cerró el chat: no.
    assert.equal(canReopen({ ...order, delivered_at: ago(49) }), false);
    assert.equal(canReopen({ ...order, received_at: null }), false);
    assert.equal(canReopen({ ...order, chat_state: 'closed' }), false);
    assert.equal(canReopen({ ...order, status: 'refunded' }), false);
});

test('sin confirmar la recepción se puede avisar hasta 7 días después de la entrega', async () => {
    const at = (h) => fakeDb({ delivered_at: ago(h) }, ['delivered']);
    assert.equal(await reportProblem(1, at(6 * 24)), 'new');
    const late = at(8 * 24);
    assert.equal(await reportProblem(1, late), 'late');
    assert.deepEqual(late.state.statuses, ['delivered']);
    // Si el equipo dejó el chat abierto, siempre se puede.
    assert.equal(await reportProblem(1, fakeDb({ delivered_at: ago(8 * 24), chat_state: 'open' }, ['delivered', 'chat_open'])), 'new');
});

test('no aplica si ya confirmó, si el equipo cerró el chat o si no está entregado', async () => {
    for (const [order, expected] of [
        [{ received_at: ago(40), delivered_at: ago(49) }, 'received'],
        [{ chat_state: 'closed' }, 'closed'],
        [{ status: 'refunded' }, 'not_delivered'],
        [{ status: 'processing' }, 'not_delivered'],
    ]) {
        const db = fakeDb(order, ['delivered']);
        assert.equal(await reportProblem(1, db), expected);
        assert.deepEqual(db.state.statuses, ['delivered'], expected);
    }
});

test('si falla al guardar, no queda abierto sin aviso y se puede reintentar', async () => {
    const db = fakeDb({}, ['delivered'], { failInsert: true });
    await assert.rejects(reportProblem(1, db), /sin conexión/);
    assert.equal(db.state.order.chat_state, null);
    assert.deepEqual(db.log, ['BEGIN', 'ROLLBACK', 'release']);
});

test('panel: cerrar y reabrir deja su aviso; si falla, no queda a medias', async () => {
    const db = fakeDb({ chat_state: 'open' }, ['delivered', 'problem']);
    assert.equal(await setChatState(1, 'closed', db), true);
    assert.deepEqual(db.state.statuses, ['delivered', 'problem', 'chat_closed']);
    assert.equal(await setChatState(1, 'open', db), true);
    assert.equal(db.state.statuses.at(-1), 'chat_open');
    assert.equal(await hasOpenProblem(1, db), false); // el problema viejo no revive
    assert.equal(await setChatState(1, 'open', db), true); // ya estaba abierto: sin aviso repetido
    assert.equal(db.state.statuses.length, 4);

    const broken = fakeDb({ chat_state: 'closed' }, ['delivered', 'problem', 'chat_closed'], { failInsert: true });
    await assert.rejects(setChatState(1, 'open', broken), /sin conexión/);
    assert.equal(broken.state.order.chat_state, 'closed'); // se puede reintentar

    const paid = fakeDb({ status: 'processing' });
    assert.equal(await setChatState(1, 'closed', paid), false);
    assert.equal(paid.state.order.chat_state, null);
});

test('sin avisos push, el problema manda su correo aunque acabe de salir otro de ese chat', async () => {
    const who = { dbId: 7, orderId: 123, name: 'Ana' };
    const mails = () => readdirSync(MAIL_DIR).length;
    const pause = () => new Promise((r) => setTimeout(r, 5)); // el archivo lleva la hora en el nombre
    await alertAdmins(adminTexts.message({ ...who, text: 'Hola' }));
    assert.equal(mails(), 1);
    await pause();
    await alertAdmins(adminTexts.message({ ...who, text: '¿Hola?' }));
    assert.equal(mails(), 1); // los mensajes siguen con un correo cada 30 min
    await pause();
    await alertAdmins(adminTexts.problem(who));
    assert.equal(mails(), 2);
    await pause();
    await alertAdmins(adminTexts.message({ ...who, text: 'No me llegó' }));
    assert.equal(mails(), 2); // lo que escribe después no manda otro
});

test('si el correo del problema falla, se reintenta; y un fallo no silencia el siguiente aviso', async () => {
    const who = { dbId: 8, orderId: 456, name: 'Luis' };
    const mails = () => readdirSync(MAIL_DIR).length;
    const before = mails();
    const off = () => { delete process.env.MAIL_PREVIEW_DIR; }; // sin esto ni Resend, sendEmail lanza error
    const on = () => { process.env.MAIL_PREVIEW_DIR = MAIL_DIR; };

    off();
    setTimeout(on, 30); // el servicio vuelve entre el primer intento y el reintento
    await alertAdmins(adminTexts.problem(who), { retryMs: [120] });
    assert.equal(mails(), before + 1);

    const other = { ...who, dbId: 9 };
    off();
    await alertAdmins(adminTexts.problem(other), { retryMs: [5, 5] }); // nunca sale (y no lanza error)
    on();
    assert.equal(mails(), before + 1);
    await alertAdmins(adminTexts.message({ ...other, text: 'No me llegó' }));
    assert.equal(mails(), before + 2);
});

test('si el correo del problema no llega a salir, lo que escribe el cliente sí manda el suyo', async () => {
    const mails = () => readdirSync(MAIL_DIR).length;
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const off = () => { delete process.env.MAIL_PREVIEW_DIR; };
    const on = () => { process.env.MAIL_PREVIEW_DIR = MAIL_DIR; };
    const msg = (who) => alertAdmins(adminTexts.message({ ...who, text: 'No me llegó' }));

    // Con un correo reciente de ese chat (menos de 30 min) y el problema fallando del todo.
    const a = { dbId: 20, orderId: 20, name: 'Eva' };
    const start = mails();
    await msg(a); await pause(5);
    off(); await alertAdmins(adminTexts.problem(a), { retryMs: [5] }); on();
    await msg(a);
    assert.equal(mails(), start + 2);

    // Escribe mientras se reintenta, con y sin correo previo de ese chat.
    for (const [dbId, before] of [[21, false], [22, true]]) {
        const who = { dbId, orderId: dbId, name: 'Eva' };
        await pause(5);
        const from = mails();
        if (before) { await msg(who); await pause(5); }
        off();
        const problem = alertAdmins(adminTexts.problem(who), { retryMs: [300] });
        await pause(10);
        on(); await msg(who); off();
        await problem;
        on();
        assert.equal(mails(), from + (before ? 2 : 1), `chat ${dbId}`);
        await pause(5); await msg(who); // su correo ya salió: vuelve la pausa de 30 min
        assert.equal(mails(), from + (before ? 2 : 1), `chat ${dbId}, después`);
    }
});
