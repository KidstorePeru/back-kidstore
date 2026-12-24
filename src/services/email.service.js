import { Resend } from 'resend';
import dotenv from 'dotenv';

dotenv.config();

// Remitente configurable. El dominio debe estar verificado en Resend o TODOS
// los correos fallan. Ej: MAIL_FROM="KidStore <no-reply@kidstoreperu.com>"
const FROM = process.env.MAIL_FROM || 'KidStore <no-reply@kidstoreperu.com>';
// Si el cliente pulsa «Responder», la respuesta llega al correo de soporte (no a no-reply).
const REPLY_TO = process.env.MAIL_REPLY_TO || 'contacto@kidstoreperu.com';

// Cliente perezoso: si falta RESEND_API_KEY no queremos que el módulo reviente
// al importarse (tumbaría el guardado de pedidos, que ahora envía correos).
let _resend = null;
const getResend = () => {
    if (_resend) return _resend;
    if (!process.env.RESEND_API_KEY) return null;
    _resend = new Resend(process.env.RESEND_API_KEY);
    return _resend;
};

let previews = 0; // dos correos en el mismo milisegundo no se pisan

const sending = new Set();
/** Correos que están saliendo ahora mismo (al apagar el servidor se espera a que terminen). */
export const mailsSettled = () => Promise.allSettled([...sending]);

export const sendEmail = (to, subject, html, replyTo) => {
    const job = deliver(to, subject, html, replyTo);
    sending.add(job);
    const done = () => sending.delete(job);
    job.then(done, done);
    return job;
};

async function deliver(to, subject, html, replyTo) {
    // Solo en tu computadora (MAIL_PREVIEW_DIR, sin Resend): el correo se guarda como archivo
    // HTML para verlo en el navegador en vez de enviarse.
    if (process.env.MAIL_PREVIEW_DIR && !process.env.RESEND_API_KEY) {
        const { mkdir, writeFile } = await import('node:fs/promises');
        const { join } = await import('node:path');
        await mkdir(process.env.MAIL_PREVIEW_DIR, { recursive: true });
        const file = join(process.env.MAIL_PREVIEW_DIR,
            `${new Date().toISOString().replace(/[:.]/g, '-')}-${++previews}-${String(to).replace(/[^a-z0-9@._-]/gi, '_')}.html`);
        await writeFile(file, `<!-- Para: ${to} | Asunto: ${subject} -->\n${html}`);
        console.log(`📧 (local) correo "${subject}" → ${file}`);
        return { id: 'local-preview' };
    }
    const resend = getResend();
    if (!resend) {
        throw new Error('RESEND_API_KEY no configurada — correo no enviado');
    }
    try {
        const { data, error } = await resend.emails.send({
            from: FROM,
            to: Array.isArray(to) ? to : [to],
            subject,
            html,
            replyTo: replyTo || REPLY_TO,
        });

        if (error) throw error;
        return data;
    } catch (err) {
        console.error('❌ Error en Resend Service:', err?.message || err);
        throw new Error(`Fallo al enviar correo a ${to}: ${err?.message || 'desconocido'}`);
    }
}
