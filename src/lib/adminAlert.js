// Aviso al equipo: primero push; si no llegó a ningún dispositivo (sin VAPID o sin celulares
// suscritos), un correo a ADMIN_EMAIL, como mucho uno cada 30 min por chat/tema. Así un mensaje,
// un acceso enviado o un problema del cliente no pasan desapercibidos. Un problema (urgent) manda su
// correo siempre, aunque el cliente haya escrito un minuto antes, y se reintenta si falla. Nunca lanza error.
import { pushToAdmins } from './push.js';
import { sendEmail } from '../services/email.service.js';
import { adminAlertEmail } from '../emails/templates.js';

const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').split(',').map((e) => e.trim()).filter(Boolean);
const EMAIL_GAP = 30 * 60 * 1000;
const lastEmail = new Map(); // tag -> instante del último correo

const RETRY_MS = [5_000, 30_000]; // reintentos del correo de un aviso urgente

/** always: avisos que ya vienen espaciados (el estado del panel de regalos): su correo no espera los 30 minutos. */
export async function alertAdmins({ urgent = false, ...payload }, { retryMs = RETRY_MS, always = false } = {}) {
    try {
        const sent = await pushToAdmins(urgent ? { ...payload, urgent } : payload); // urgent: /sw.js lo muestra siempre
        if (sent > 0 || !ADMIN_EMAIL.length) return;
        const tag = payload.tag || payload.title;
        const now = Date.now();
        if (!urgent && !always && now - (lastEmail.get(tag) || 0) < EMAIL_GAP) return;
        // Se marca antes de enviar: dos avisos casi a la vez no mandan dos correos. Uno urgente, al revés: solo cuando
        // ya salió, para no callar lo que el cliente escriba mientras se reintenta.
        if (urgent) lastEmail.delete(tag); else lastEmail.set(tag, now);
        if (lastEmail.size > 2000) for (const [k, t] of lastEmail) if (now - t > EMAIL_GAP) lastEmail.delete(k);
        const { subject, html } = adminAlertEmail(payload);
        const waits = urgent ? retryMs : [];
        for (let i = 0; ; i++) {
            try {
                await sendEmail(ADMIN_EMAIL, subject, html);
                if (urgent) lastEmail.set(tag, Date.now());
                return;
            } catch (err) {
                if (i < waits.length) { await new Promise((r) => setTimeout(r, waits[i])); continue; }
                // No salió: que el próximo aviso de este chat sí pueda mandar su correo.
                if (lastEmail.get(tag) === now) lastEmail.delete(tag);
                throw err;
            }
        }
    } catch (err) {
        console.error('❌ Aviso al equipo:', err?.message || err);
    }
}
