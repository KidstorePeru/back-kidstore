// Aviso al equipo: primero push; si no llegó a ningún dispositivo (sin VAPID o sin celulares
// suscritos), un correo a ADMIN_EMAIL, como mucho uno cada 30 min por chat/tema. Así un mensaje,
// un acceso enviado o un problema del cliente no pasan desapercibidos. Nunca lanza error.
import { pushToAdmins } from './push.js';
import { sendEmail } from '../services/email.service.js';
import { adminAlertEmail } from '../emails/templates.js';

const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').split(',').map((e) => e.trim()).filter(Boolean);
const EMAIL_GAP = 30 * 60 * 1000;
const lastEmail = new Map(); // tag -> instante del último correo

export async function alertAdmins(payload) {
    try {
        const sent = await pushToAdmins(payload);
        if (sent > 0 || !ADMIN_EMAIL.length) return;
        const tag = payload.tag || payload.title;
        const now = Date.now();
        if (now - (lastEmail.get(tag) || 0) < EMAIL_GAP) return;
        lastEmail.set(tag, now);
        if (lastEmail.size > 2000) for (const [k, t] of lastEmail) if (now - t > EMAIL_GAP) lastEmail.delete(k);
        const { subject, html } = adminAlertEmail(payload);
        await sendEmail(ADMIN_EMAIL, subject, html);
    } catch (err) {
        console.error('❌ Aviso al equipo:', err?.message || err);
    }
}
