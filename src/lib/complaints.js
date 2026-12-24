// Libro de Reclamaciones virtual (dic 2026): Ley 29571 art. 150-152 y DS 011-2011-PCM (modif. DS 101-2022-PCM).
// Aquí van las reglas de la hoja (qué datos pide, plazo, número) y lo que se guarda en la tabla `complaints`.
// La hoja no se borra ni se edita: hay que conservarla al menos 2 años e Indecopi puede pedir copia.
import pool from '../db.js';
import { mailbox } from './mailGuard.js';

export const KINDS = ['reclamo', 'queja'];
export const DOC_TYPES = ['DNI', 'CE', 'Pasaporte', 'RUC', 'Otro'];
export const REPLY_DAYS = 15; // días hábiles, improrrogables
export const BOOK_CODE = 'KS-WEB'; // código de identificación del libro (lo elige el proveedor)
export const REMIND_DAYS = 3;  // desde cuántos días hábiles antes se recuerda al equipo
const COPIES_PER_DAY = 5;      // copias por correo al mismo destinatario en 24 h (nadie usa el formulario para llenar un buzón)
const LOCK = 7120262;          // candado para numerar sin huecos ni repetidos

// Más estricto que el de la caja: con un correo que el servicio rechaza no saldrían ni la copia ni la respuesta.
const EMAIL_RE = /^[a-z0-9_%+&'-]+(\.[a-z0-9_%+&'-]+)*@([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]([a-z0-9-]*[a-z0-9])$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;
const line = (v, max) => (typeof v === 'string' ? v.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max + 1) : '');
const text = (v, max) => (typeof v === 'string'
    ? v.replace(/\r\n?/g, '\n').replace(CONTROL, ' ').replace(/\n{4,}/g, '\n\n\n').trim().slice(0, max + 1) : '');
const between = (s, min, max) => s.length >= min && s.length <= max;

/** Número sin espacios ni puntos («12.345.678»); en DNI y RUC tampoco cuentan los guiones («20-12345678-9»). */
export const cleanDoc = (type, raw) => line(raw, 60).toUpperCase().replace(type === 'DNI' || type === 'RUC' ? /[\s.-]/g : /[\s.]/g, '');

/** Documento con el formato de su tipo (DNI 8 números, RUC 11 con dígito verificador; el resto, letras y números). */
export function validDoc(type, number) {
    if (type === 'DNI') return /^\d{8}$/.test(number);
    if (type === 'RUC') return validRuc(number);
    return DOC_TYPES.includes(type) && /^[A-Z0-9-]{4,20}$/.test(number);
}

/** RUC peruano: 11 números y el último es el dígito verificador (módulo 11). */
export function validRuc(ruc) {
    if (!/^(10|15|16|17|20)\d{9}$/.test(ruc)) return false;
    const sum = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2].reduce((n, w, i) => n + w * Number(ruc[i]), 0);
    return (11 - (sum % 11)) % 10 === Number(ruc[10]);
}

const validPhone = (p) => /^[+(\d][\d\s()+.-]{5,19}$/.test(p) && p.replace(/\D/g, '').length >= 6;

/** Persona de la hoja (consumidor, o padre/madre/apoderado si es menor). `prefix` va en los errores. */
function person(raw, prefix, errors) {
    const p = {
        name: line(raw?.name, 120), address: line(raw?.address, 200), phone: line(raw?.phone, 20),
        email: line(raw?.email, 120).toLowerCase(),
    };
    if (!between(p.name, 3, 120)) errors.push(`${prefix}name`);
    if (!between(p.address, 5, 200)) errors.push(`${prefix}address`);
    if (!validPhone(p.phone)) errors.push(`${prefix}phone`);
    if (!between(p.email, 6, 120) || !EMAIL_RE.test(p.email)) errors.push(`${prefix}email`);
    return p;
}

/**
 * Lo que manda el formulario → la hoja limpia, o la lista de campos que faltan. Una hoja sin los datos mínimos no se
 * da por presentada (reglamento, art. 5): por eso se rechaza aquí y se le dice al cliente qué completar.
 */
export function cleanComplaint(body) {
    const b = body && typeof body === 'object' ? body : {};
    const errors = [];
    const kind = KINDS.includes(b.kind) ? b.kind : null;
    if (!kind) errors.push('kind');
    const docType = DOC_TYPES.includes(b.consumer?.docType) ? b.consumer.docType : '';
    const consumer = { ...person(b.consumer, '', errors), docType, docNumber: cleanDoc(docType, b.consumer?.docNumber) };
    if (!validDoc(consumer.docType, consumer.docNumber)) errors.push('docNumber');
    const minor = b.minor === true;
    const guardian = minor ? person(b.guardian, 'guardian.', errors) : null;

    const hasAmount = b.amount !== '' && b.amount !== null && b.amount !== undefined;
    const amount = hasAmount ? Number(b.amount) : null;
    const item = {
        type: b.itemType === 'servicio' ? 'servicio' : 'producto',
        description: line(b.itemDescription, 300),
        orderRef: line(b.orderRef, 40).replace(/^#/, ''),
        amount: amount === null ? null : Math.round(amount * 100) / 100,
        currency: b.currency === 'USD' ? 'USD' : 'PEN',
    };
    // Una queja puede ser solo por la atención: ahí el producto y el monto son opcionales.
    if (kind === 'queja' ? item.description.length > 300 : !between(item.description, 3, 300)) errors.push('itemDescription');
    if (item.orderRef.length > 40) errors.push('orderRef');
    if (hasAmount ? !(Number.isFinite(amount) && amount >= 0 && amount <= 100_000) : kind !== 'queja') errors.push('amount');

    const detail = text(b.detail, 3000);
    const request = text(b.request, 1500);
    if (!between(detail, 10, 3000)) errors.push('detail');
    if (!between(request, 5, 1500)) errors.push('request');
    if (b.accept !== true) errors.push('accept'); // reemplaza la firma en el libro virtual

    const requestId = typeof b.requestId === 'string' && /^[A-Za-z0-9-]{16,64}$/.test(b.requestId) ? b.requestId : null;
    if (!requestId) errors.push('requestId');
    if (errors.length) return { errors };
    return {
        errors,
        requestId, kind, lang: b.lang === 'EN' ? 'EN' : 'ES',
        sheet: { consumer, minor, guardian, item, detail, request, replyVia: b.replyVia === 'letter' ? 'letter' : 'email' },
    };
}

/* ── Fechas (hora de Lima) ───────────────────────────────────────────────── */

export const limaDay = (date = new Date()) => date.toLocaleDateString('en-CA', { timeZone: 'America/Lima' }); // YYYY-MM-DD
const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const isWeekend = (day) => [0, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay());

/**
 * Último día para responder: 15 días hábiles contados desde el día siguiente. No descuenta los feriados a propósito:
 * si hay alguno, el plazo legal vence un poco DESPUÉS de esta fecha, nunca antes.
 */
export function dueDay(from = limaDay(), days = REPLY_DAYS) {
    let day = from;
    for (let left = days; left > 0;) { day = addDays(day, 1); if (!isWeekend(day)) left -= 1; }
    return day;
}

/** Días hábiles que quedan (0 = vence hoy, negativo = ya venció). */
export function daysLeft(due, today = limaDay()) {
    let n = 0;
    for (let d = today; d < due;) { d = addDays(d, 1); if (!isWeekend(d)) n += 1; }
    for (let d = due; d < today;) { d = addDays(d, 1); if (!isWeekend(d)) n -= 1; }
    return n === 0 && due < today ? -1 : n; // venció el viernes y hoy es sábado: ya está vencido
}

export const sheetCode = (number, day) => `${String(number).padStart(6, '0')}-${day.slice(0, 4)}`;

/* ── Datos del proveedor (los pone el dueño en el panel; nunca se inventan) ── */

/** Datos del negocio para la hoja. Devuelve { value, errors }. Se pueden guardar a medias: el panel avisa qué falta. */
export function cleanSupplier(body) {
    const value = { name: line(body?.name, 150), ruc: line(body?.ruc, 20).replace(/\D/g, ''), address: line(body?.address, 200) };
    const errors = [];
    if (value.name && !between(value.name, 3, 150)) errors.push('name');
    if (value.ruc && !validRuc(value.ruc)) errors.push('ruc');
    if (value.address && !between(value.address, 8, 200)) errors.push('address');
    return { value, errors };
}
export const supplierComplete = (s) => !!(s?.name && s?.ruc && s?.address);

export async function getSupplier(db = pool) {
    const r = await db.query("SELECT value FROM shop_settings WHERE key = 'supplier'");
    const v = r.rows[0]?.value || {};
    return { name: v.name || '', ruc: v.ruc || '', address: v.address || '' };
}
export async function saveSupplier(value, db = pool) {
    await db.query(
        `INSERT INTO shop_settings (key, value) VALUES ('supplier', $1)
         ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()`, [JSON.stringify(value)]);
}

/* ── Base de datos ───────────────────────────────────────────────────────── */

const COLS = `id, number, code, kind, lang, sheet, supplier, created_at, due_on::text AS due_on, copy_sent_at,
    copy_missed, reply, replied_at, reply_sent_at, reply_via, reply_missed, letter_sent_at`;
// Pendiente: falta responder, el correo con la respuesta no le salió al cliente, o pidió carta y aún no se le envió.
const OPEN = `(reply_sent_at IS NULL OR (sheet->>'replyVia' = 'letter' AND letter_sent_at IS NULL)
    OR COALESCE(sheet->'consumer'->>'email' = ANY(string_to_array(reply_missed, ', ')), FALSE))`;

const missedList = (v) => (v ? v.split(', ') : []);
export const isOpen = (row) => !row.reply_sent_at || (row.sheet.replyVia === 'letter' && !row.letter_sent_at)
    || missedList(row.reply_missed).includes(row.sheet.consumer.email);

/** Registra la hoja con el número que sigue. El mismo envío repetido (reintento) devuelve la hoja ya registrada. */
export async function createComplaint({ requestId, kind, lang, sheet }, db = pool) {
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK]); // de uno en uno: numeración correlativa
        const prev = await client.query(`SELECT ${COLS} FROM complaints WHERE request_id = $1`, [requestId]);
        if (prev.rows[0]) { await client.query('COMMIT'); return { row: prev.rows[0], isNew: false }; }
        const supplier = await getSupplier(client);
        const day = limaDay();
        const { rows: [{ next }] } = await client.query('SELECT COALESCE(MAX(number), 0) + 1 AS next FROM complaints');
        const ins = await client.query(
            `INSERT INTO complaints (number, code, request_id, kind, lang, email, sheet, supplier, due_on)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${COLS}`,
            [next, sheetCode(next, day), requestId, kind, lang, sheet.consumer.email, JSON.stringify(sheet), JSON.stringify(supplier), dueDay(day)]);
        await client.query('COMMIT');
        return { row: ins.rows[0], isNew: true };
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

/** Correos que reciben la copia y la respuesta: el cliente y, si es menor, también su padre, madre o representante. */
export const recipients = (row) => [...new Set([row.sheet.consumer.email, row.sheet.guardian?.email].filter(Boolean))];

/** ¿Se les puede mandar otra copia? (la hoja se registra siempre; esto solo limita los correos). */
export async function copyAllowed(row, db = pool) {
    // Por bandeja: «ana+1@gmail.com» y «a.na@gmail.com» llegan al mismo buzón.
    const to = new Set(recipients(row).map(mailbox));
    const r = await db.query(
        `SELECT email, sheet->'guardian'->>'email' AS guardian FROM complaints WHERE copy_sent_at > NOW() - INTERVAL '24 hours'`);
    return r.rows.filter((c) => to.has(mailbox(c.email)) || (c.guardian && to.has(mailbox(c.guardian)))).length < COPIES_PER_DAY;
}
/** `missed` = correos a los que no les salió (de un menor, el suyo o el de su padre o madre). */
export const markCopySent = (id, missed = [], db = pool) =>
    db.query('UPDATE complaints SET copy_sent_at = NOW(), copy_missed = $2 WHERE id = $1', [id, missed.join(', ') || null]);
/** ¿Le llegó la copia al cliente? */
export const copyReached = (row) => !!row.copy_sent_at && !missedList(row.copy_missed).includes(row.sheet.consumer.email);

export async function complaintById(id, db = pool) {
    const r = await db.query(`SELECT ${COLS} FROM complaints WHERE id = $1`, [Number(id) || 0]);
    return r.rows[0] || null;
}

/** Primero las pendientes (la que vence antes, arriba); luego las respondidas, de la más nueva a la más vieja. */
export async function listComplaints(db = pool) {
    const r = await db.query(
        `SELECT ${COLS} FROM complaints
          ORDER BY ${OPEN} DESC, CASE WHEN ${OPEN} THEN due_on END ASC, number DESC LIMIT 1000`);
    return r.rows;
}

/** Guarda la respuesta. Mientras su correo no haya salido se puede corregir; después ya no. */
export async function saveReply(id, reply, db = pool) {
    const r = await db.query(
        `UPDATE complaints SET reply = $2, replied_at = NOW() WHERE id = $1 AND reply_sent_at IS NULL RETURNING ${COLS}`, [id, reply]);
    return r.rows[0] || null;
}
export async function markReplySent(id, { id: mailId = null, missed = [] } = {}, db = pool) {
    const r = await db.query(
        `UPDATE complaints SET reply_sent_at = NOW(), reply_via = 'mail', reply_mail_id = $2, reply_missed = $3
          WHERE id = $1 RETURNING ${COLS}`, [id, mailId, missed.join(', ') || null]);
    return r.rows[0];
}
/** Correos a los que la respuesta (ya enviada) no les salió, y lo que queda de esa lista tras reenviarla. */
export const replyMissed = (row) => (row.reply_sent_at ? missedList(row.reply_missed) : []);
export async function setReplyMissed(id, missed, db = pool) {
    const r = await db.query(`UPDATE complaints SET reply_missed = $2 WHERE id = $1 AND reply_sent_at IS NOT NULL RETURNING ${COLS}`, [id, missed.join(', ') || null]);
    return r.rows[0];
}
/** El correo no salía y el equipo envió la respuesta guardada por otro medio. Si fue por carta y pidió carta, ya está. */
export const OTHER_WAYS = ['whatsapp', 'letter', 'email']; // email = desde otro correo
export async function markReplyOther(id, way, db = pool) {
    const r = await db.query(
        `UPDATE complaints SET reply_sent_at = NOW(), reply_via = $2::varchar,
                letter_sent_at = CASE WHEN $2::varchar = 'letter' AND sheet->>'replyVia' = 'letter' THEN NOW() ELSE letter_sent_at END
          WHERE id = $1 AND reply IS NOT NULL AND reply_sent_at IS NULL RETURNING ${COLS}`, [id, way]);
    return r.rows[0] || null;
}
export async function markLetterSent(id, db = pool) {
    const r = await db.query(
        `UPDATE complaints SET letter_sent_at = NOW()
          WHERE id = $1 AND sheet->>'replyVia' = 'letter' AND reply IS NOT NULL AND letter_sent_at IS NULL RETURNING ${COLS}`, [id]);
    return r.rows[0] || null;
}

export async function openSummary(db = pool) {
    const r = await db.query(`SELECT due_on::text AS due_on FROM complaints WHERE ${OPEN}`);
    const left = r.rows.map((x) => daysLeft(x.due_on));
    return { open: left.length, soon: left.filter((n) => n <= REMIND_DAYS).length, overdue: left.filter((n) => n < 0).length };
}

/** Las que vencen pronto (o ya vencieron) y hoy aún no se recordaron. Las marca como recordadas. */
export async function dueReminders(today = limaDay(), db = pool) {
    const r = await db.query(
        `SELECT id, code, kind, due_on::text AS due_on FROM complaints
          WHERE ${OPEN} AND (reminded_on IS NULL OR reminded_on < $1::date) ORDER BY due_on`, [today]);
    const due = r.rows.filter((x) => daysLeft(x.due_on, today) <= REMIND_DAYS);
    if (due.length) await db.query('UPDATE complaints SET reminded_on = $1::date WHERE id = ANY($2)', [today, due.map((x) => x.id)]);
    return due.map((x) => ({ ...x, left: daysLeft(x.due_on, today) }));
}

/** La hoja como la ven el cliente (al registrarla) y el panel. */
export function sheetView(row) {
    return {
        id: String(row.id), number: row.number, code: row.code, book: BOOK_CODE, kind: row.kind, lang: row.lang,
        createdAt: row.created_at, supplier: row.supplier, ...row.sheet,
        reply: row.reply_sent_at ? row.reply : null, repliedAt: row.reply_sent_at,
    };
}
