// src/controllers/email.controller.js
import { sendEmail } from '../services/email.service.js';
import { orderClientEmail, orderAdminEmail } from '../emails/templates.js';
import { offHoursInfo } from '../lib/hours.js';

// Uno o varios correos del equipo, separados por comas (ADMIN_EMAIL=ana@…,beto@…).
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'no-reply@kidstoreperu.com').split(',').map((e) => e.trim()).filter(Boolean);

/** Correo al equipo. */
export const sendTeamMail = ({ subject, html }, replyTo) => sendEmail(ADMIN_EMAIL, subject, html, replyTo);

/**
 * Construye y envía los dos correos de un pedido (cliente + admin) de forma
 * independiente: si uno falla, el otro se envía igual y el fallo se registra.
 * Devuelve { client: bool, admin: bool } (true también si no tocaba enviarlo: `toClient` / `toTeam`). Nunca lanza.
 */
export const sendOrderEmails = async ({
    email, customerName, orderId, dbId = null, total, items = [],
    paymentMethod, formData = {}, currency = 'PEN', lang = 'ES', review = false, trackUrl = null, toClient = true, toTeam = true,
}) => {
    const clientLang = String(lang).toUpperCase() === 'EN' ? 'EN' : 'ES';
    const phone = formData?.phone;

    const client = orderClientEmail({
        orderId, name: customerName, email, items, total,
        currency, paymentMethod, formData, lang: clientLang, review, trackUrl,
        // Pedido fuera de horario: el correo dice desde cuándo se atiende (con una frase graciosa).
        offHours: offHoursInfo(clientLang),
    });
    const admin = orderAdminEmail({
        orderId, dbId, name: customerName, email, phone, items, total,
        currency, paymentMethod, formData, review,
    });

    const [clientRes, adminRes] = await Promise.allSettled([
        // Al cliente: «Responder» va a soporte. Al equipo: «Responder» le escribe al cliente.
        toClient && sendEmail(email, client.subject, client.html),
        toTeam && sendTeamMail(admin, email),
    ]);

    if (clientRes.status === 'rejected') {
        console.error(`❌ Email al cliente del pedido #${orderId} falló:`, clientRes.reason?.message || clientRes.reason);
    }
    if (adminRes.status === 'rejected') {
        console.error(`❌ Email al ADMIN (${ADMIN_EMAIL.join(', ')}) falló — pedido #${orderId}:`, adminRes.reason?.message || adminRes.reason);
    } else if (toTeam) {
        console.log(`📧 Aviso de pedido #${orderId} enviado al admin (${ADMIN_EMAIL.join(', ')})`);
    }

    return { client: clientRes.status === 'fulfilled', admin: adminRes.status === 'fulfilled' };
};
