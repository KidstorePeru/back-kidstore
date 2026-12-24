// Avisos de un pedido nuevo: correo al cliente, correo al equipo y push al equipo. Si entran muchos pedidos seguidos (una
// tarde fuerte o alguien haciendo pedidos falsos), los primeros avisan uno por uno y el resto se junta en un solo aviso.
import { sendOrderEmails, sendTeamMail } from '../controllers/email.controller.js';
import { ordersBurstEmail } from '../emails/templates.js';
import { adminTexts, pushToAdmins } from './push.js';

const WINDOW_MS = 10 * 60_000;
const ONE_BY_ONE = 8;            // avisos sueltos cada 10 min
let groupMs = 3 * 60_000;        // cada cuánto sale el aviso conjunto
export const setGroupDelay = (ms) => { groupMs = ms; }; // pruebas

let recent = [];
let waiting = [];
let timer = null;

const pushOne = (o) => pushToAdmins(adminTexts.newOrder({
    dbId: o.dbId, orderId: o.orderId, name: o.customerName, total: o.total, currency: o.currency, items: o.items, proof: o.review,
}));

/** Nunca lanza. `mailClient: false`: esa dirección ya recibió demasiados correos nuestros (lib/mailGuard.js). */
export async function announceOrder(o, { mailClient = true, now = Date.now() } = {}) {
    try {
        recent = recent.filter((t) => now - t < WINDOW_MS);
        const alone = recent.length < ONE_BY_ONE;
        if (alone) recent.push(now);
        else {
            waiting.push(o);
            timer ??= setTimeout(flushOrderNews, groupMs);
            timer.unref();
        }
        if (!mailClient) console.warn(`⚠️ Pedido #${o.orderId}: no se le escribe al cliente, ese correo ya recibió demasiados avisos.`);
        await Promise.all([
            sendOrderEmails({ ...o, toClient: mailClient, toTeam: alone }),
            alone ? pushOne(o) : null,
        ]);
    } catch (err) {
        console.error('❌ Error avisando del pedido:', err?.message || err);
    }
}

/** Manda ya el aviso conjunto (al cumplirse el plazo o al apagar el servidor). */
export async function flushOrderNews() {
    clearTimeout(timer);
    timer = null;
    const list = waiting;
    waiting = [];
    if (!list.length) return;
    if (list.length === 1) {
        await Promise.all([sendOrderEmails({ ...list[0], toClient: false }), pushOne(list[0])]);
        return;
    }
    const mail = ordersBurstEmail({ orders: list });
    await Promise.all([
        pushToAdmins(adminTexts.ordersBurst({ orders: list })),
        sendTeamMail(mail).catch((err) => console.error('❌ Aviso conjunto de pedidos no enviado:', err?.message || err)),
    ]);
}
