// Libro de Reclamaciones: registro público, lista y respuesta desde el panel, y recordatorio del plazo.
import pool from '../db.js';
import {
    cleanComplaint, createComplaint, recipients, copyAllowed, markCopySent, sheetView, getSupplier, saveSupplier, cleanSupplier, supplierComplete,
    listComplaints, complaintById, saveReply, markReplySent, markReplyOther, OTHER_WAYS, copyReached, replyMissed, setReplyMissed, markLetterSent, openSummary, dueReminders, daysLeft, isOpen, limaDay,
} from '../lib/complaints.js';
import { complaintCopyEmail, complaintReplyEmail } from '../emails/complaints.js';
import { sendEmail } from '../services/email.service.js';
import { alertAdmins } from '../lib/adminAlert.js';
import { adminTexts } from '../lib/push.js';
import { isOpenNow } from '../lib/hours.js';
import { rowId } from '../lib/ids.js';

const audit = (action, detail) => pool.query('INSERT INTO admin_audit (action, detail) VALUES ($1, $2)', [action, JSON.stringify(detail)]).catch(() => {});
const dayText = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('es-PE', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });

/** Un correo por destinatario: si a uno no le sale, al otro sí. Solo lanza error si no le salió a nadie. */
export async function mailEach(row, { subject, html }, { send = sendEmail, to: list = recipients(row) } = {}) {
    const out = { id: null, sent: [], missed: [] };
    let error;
    for (const to of list) {
        try { const r = await send(to, subject, html); out.id ??= r?.id || null; out.sent.push(to); }
        catch (err) { error = err; out.missed.push(to); }
    }
    if (!out.sent.length) throw error;
    if (error) console.error(`❌ Reclamo ${row.code}: un correo no salió:`, error.message);
    return out;
}

const copying = new Map(); // id → envío en curso: un reintento a la vez no manda otra copia
/** Manda la copia de la hoja (una sola vez). true = le salió al cliente. Nunca lanza error: la hoja ya quedó registrada. */
function sendCopy(row) {
    if (copying.has(row.id)) return copying.get(row.id);
    const job = (async () => {
        try {
            const now = await complaintById(row.id);
            if (now.copy_sent_at) return copyReached(now);
            if (!await copyAllowed(row)) return false;
            const { missed } = await mailEach(row, complaintCopyEmail(row));
            await markCopySent(row.id, missed);
            return !missed.includes(row.sheet.consumer.email);
        } catch (err) { // se le ofrece imprimirla o guardarla
            console.error(`❌ Reclamo ${row.code}: no salió la copia:`, err.message);
            return false;
        }
    })().finally(() => copying.delete(row.id));
    copying.set(row.id, job);
    return job;
}

/* ── Público ─────────────────────────────────────────────────────────────── */

/** Datos del proveedor que van en la hoja (la ley pide mostrarlos). Vacíos mientras no se completen en el panel. */
export const complaintInfoController = async (req, res) => {
    try {
        const supplier = await getSupplier();
        res.set('Cache-Control', 'public, max-age=60');
        res.json({ success: true, supplier });
    } catch (err) {
        console.error('❌ Libro de Reclamaciones: datos:', err.message);
        res.status(500).json({ success: false, error: 'Error al cargar los datos.' });
    }
};

export const createComplaintController = async (req, res) => {
    const EN = req.body?.lang === 'EN';
    const data = cleanComplaint(req.body);
    if (data.errors.length) {
        return res.status(400).json({ success: false, fields: data.errors, error: EN ? 'Some details are missing or invalid. Check the marked fields.' : 'Faltan datos o hay alguno mal escrito. Revisa los campos marcados.' });
    }
    try {
        const { row, isNew } = await createComplaint(data);
        // Primero el aviso: el plazo ya corre, aunque la copia falle o el servidor se reinicie mientras sale.
        if (isNew) alertAdmins(adminTexts.complaint({ id: row.id, code: row.code, kind: row.kind, name: row.sheet.consumer.name, due: dayText(row.due_on) }));
        const emailed = await sendCopy(row);
        res.set('Cache-Control', 'no-store');
        res.status(isNew ? 201 : 200).json({ success: true, emailed, complaint: sheetView(row) });
    } catch (err) {
        console.error('❌ Reclamo no registrado:', err.message);
        res.status(500).json({ success: false, error: EN ? "We couldn't register it. Please try again." : 'No se pudo registrar. Inténtalo de nuevo.' });
    }
};

/* ── Panel ───────────────────────────────────────────────────────────────── */

const adminView = (row) => ({
    ...sheetView(row), dueOn: row.due_on, daysLeft: daysLeft(row.due_on), open: isOpen(row), copySentAt: row.copy_sent_at,
    draft: row.reply && !row.reply_sent_at ? row.reply : null, // respuesta guardada cuyo correo no salió
    letterSentAt: row.letter_sent_at, sentBy: row.reply_via, copyMissed: row.copy_missed, replyMissed: row.reply_missed,
});

export const adminComplaintsController = async (req, res) => {
    try {
        if (req.query.summary === '1') {
            const [summary, supplier] = await Promise.all([openSummary(), getSupplier()]);
            return res.json({ success: true, ...summary, supplierComplete: supplierComplete(supplier) });
        }
        const [rows, supplier] = await Promise.all([listComplaints(), getSupplier()]);
        res.json({ success: true, complaints: rows.map(adminView), supplier, supplierComplete: supplierComplete(supplier) });
    } catch (err) {
        console.error('❌ Reclamos (panel):', err.message);
        res.status(500).json({ success: false, error: 'Error al cargar los reclamos.' });
    }
};

const sending = new Set(); // dos clics seguidos no mandan dos respuestas

/**
 * Envía la respuesta por correo. Si no sale, queda guardada y se puede corregir y volver a enviar, o anotar que se envió
 * por otro medio (`sentBy`): si no, una hoja con un correo que no existe quedaría pendiente para siempre.
 */
export const adminReplyComplaintController = async (req, res) => {
    const id = rowId(req.params.id);
    const reply = typeof req.body?.reply === 'string' ? req.body.reply.replace(/\r\n?/g, '\n').trim() : '';
    if (reply.length < 20 || reply.length > 5000) {
        return res.status(400).json({ success: false, error: 'Escribe la respuesta completa (entre 20 y 5000 caracteres).' });
    }
    const sentBy = req.body.sentBy;
    if (sentBy !== undefined && !OTHER_WAYS.includes(sentBy)) return res.status(400).json({ success: false, error: 'Elige por dónde la enviaste.' });
    if (sending.has(id)) return res.status(409).json({ success: false, error: 'Ya se está enviando.' });
    sending.add(id);
    try {
        const current = await complaintById(id);
        if (!current) return res.status(404).json({ success: false, error: 'Reclamo no encontrado.' });
        if (sentBy && !current.reply) return res.status(409).json({ success: false, error: 'Primero intenta enviarla por correo desde aquí.' });
        const row = await saveReply(id, reply);
        if (!row) return res.status(409).json({ success: false, error: 'Este reclamo ya fue respondido.' });
        if (sentBy) {
            const noted = await markReplyOther(id, sentBy);
            audit('complaint_reply', { complaintId: id, code: row.code, sentBy });
            return res.json({ success: true, complaint: adminView(noted) });
        }
        let mail;
        try {
            mail = await mailEach(row, complaintReplyEmail(row));
        } catch (err) {
            console.error(`❌ Reclamo ${row.code}: no salió la respuesta:`, err.message);
            return res.status(502).json({ success: false, code: 'mail_failed', error: 'La respuesta quedó guardada, pero el correo no salió. Vuelve a intentarlo en unos minutos o envíasela por otro medio.' });
        }
        const done = await markReplySent(id, mail);
        audit('complaint_reply', { complaintId: id, code: row.code });
        res.json({ success: true, complaint: adminView(done) });
    } catch (err) {
        console.error('❌ Reclamo: respuesta:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo guardar la respuesta.' });
    } finally {
        sending.delete(id);
    }
};

/**
 * La respuesta salió, pero a alguien no le llegó (en la hoja de un menor van dos correos). Se le reenvía el MISMO texto
 * solo a quien le faltó, o con `done` se anota que ya la tiene por otro medio.
 */
export const adminResendComplaintController = async (req, res) => {
    const id = rowId(req.params.id);
    if (sending.has(id)) return res.status(409).json({ success: false, error: 'Ya se está enviando.' });
    sending.add(id);
    try {
        const row = await complaintById(id);
        if (!row) return res.status(404).json({ success: false, error: 'Reclamo no encontrado.' });
        const list = replyMissed(row);
        if (!list.length) return res.status(409).json({ success: false, error: 'La respuesta ya les llegó a todos.' });
        let missed = [];
        if (req.body?.done !== true) {
            try {
                ({ missed } = await mailEach(row, complaintReplyEmail(row), { to: list }));
            } catch (err) {
                console.error(`❌ Reclamo ${row.code}: no salió el reenvío:`, err.message);
                return res.status(502).json({ success: false, code: 'mail_failed', error: 'El correo no salió otra vez. Inténtalo en unos minutos o envíasela por otro medio.' });
            }
        }
        const saved = await setReplyMissed(id, missed);
        audit('complaint_resend', { complaintId: id, code: row.code, otherWay: req.body?.done === true });
        res.json({ success: true, complaint: adminView(saved) });
    } catch (err) {
        console.error('❌ Reclamo: reenvío:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo reenviar.' });
    } finally {
        sending.delete(id);
    }
};

/** Pidió la respuesta por carta: el equipo confirma que ya la envió. */
export const adminComplaintLetterController = async (req, res) => {
    try {
        const row = await markLetterSent(rowId(req.params.id));
        if (!row) return res.status(409).json({ success: false, error: 'Primero envía la respuesta, o esta hoja no pidió carta.' });
        audit('complaint_letter', { complaintId: Number(row.id), code: row.code });
        res.json({ success: true, complaint: adminView(row) });
    } catch (err) {
        console.error('❌ Reclamo: carta:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo guardar.' });
    }
};

export const adminSupplierController = async (req, res) => {
    const { value, errors } = cleanSupplier(req.body);
    if (errors.length) {
        const names = { name: 'el nombre o razón social', ruc: 'el RUC (11 números; revisa que esté bien escrito)', address: 'la dirección' };
        return res.status(400).json({ success: false, error: `Revisa ${errors.map((e) => names[e]).join(' y ')}.` });
    }
    try {
        await saveSupplier(value);
        audit('complaint_supplier', value);
        res.json({ success: true, supplier: value, supplierComplete: supplierComplete(value) });
    } catch (err) {
        console.error('❌ Datos del negocio:', err.message);
        res.status(500).json({ success: false, error: 'No se pudieron guardar los datos.' });
    }
};

/* ── Recordatorio ────────────────────────────────────────────────────────── */

/** Una vez al día, dentro del horario de atención, avisa de las hojas sin responder que vencen pronto o ya vencieron. */
export async function remindComplaints(now = new Date()) {
    if (!isOpenNow(now)) return 0;
    const day = limaDay(now);
    const list = await dueReminders(day);
    if (list.length) await alertAdmins(adminTexts.complaintsDue({ list, day }));
    return list.length;
}
export function startComplaintReminders() {
    const run = () => remindComplaints().catch((err) => console.error('❌ Recordatorio de reclamos:', err.message));
    run();
    setInterval(run, 30 * 60 * 1000).unref();
}
