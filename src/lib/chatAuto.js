// Mensajes automáticos del chat del pedido (dic 2026). Los escribe "KidStore" en cada paso para
// que el cliente siempre sepa qué sigue, sin esperar a que alguien del equipo conteste:
//   received  — al llegar el comprobante (con aviso si estamos fuera de horario)
//   confirmed — pago confirmado: pide el acceso con el botón seguro
//   access    — el cliente envió el acceso
//   delivered — pedido entregado (el acceso ya se borró)
//   rejected  — pago no confirmado: cómo corregirlo
// Para cambiar un texto, edítalo aquí (ES y EN). No mandan correo: el cambio de estado ya lo hace.
import pool from '../db.js';
import { addMessage } from './chat.js';

// Horario de atención (hora de Perú, UTC-5, sin horario de verano): 9:00 a. m. – 12:00 a. m.
export const OPEN_HOUR = 9;
export function isOpenNow(date = new Date()) {
    const limaHour = (date.getUTCHours() + 24 - 5) % 24;
    return limaHour >= OPEN_HOUR;
}

const firstName = (name) => String(name || '').trim().split(/\s+/)[0]?.slice(0, 30) || '';

const T = {
    ES: {
        received: ({ name, orderId, open }) =>
            `¡Hola${name ? `, ${name}` : ''}! 👋 Recibimos tu comprobante del pedido #${orderId}.\n\n` +
            'Lo estamos verificando y te avisamos aquí mismo. No tienes que hacer nada más por ahora.' +
            (open ? '' : '\n\n🌙 Ahora estamos fuera de horario (atendemos de 9:00 a. m. a 12:00 a. m., hora de Perú). Lo revisamos apenas abramos.'),
        confirmed: ({ pavos }) =>
            `Para cargar ${pavos ? 'tus V-Bucks' : 'tu pedido'} necesitamos entrar a ${pavos ? 'tu cuenta de Epic Games (la que usas en Fortnite)' : 'tu cuenta'}.\n\n` +
            '👉 Toca el botón verde «Enviar acceso de forma segura». Tu contraseña viaja cifrada, solo la ve nuestro equipo y se borra sola al terminar.\n\n' +
            '⚠️ Nunca escribas tu contraseña en un mensaje del chat.',
        access: ({ pavos }) =>
            '🔒 Recibimos tu acceso de forma segura. ¡Ya estamos con tu pedido!\n\n' +
            `Si ${pavos ? 'Epic Games' : 'el juego'} te envía un código de verificación a tu correo, escríbelo aquí. ` +
            `Mientras tanto, no inicies sesión${pavos ? ' en Fortnite' : ''} ni cambies tu contraseña hasta que te avisemos.`,
        delivered: ({ name, pavos, shot }) =>
            `🎉 ¡Listo${name ? `, ${name}` : ''}! ${pavos ? 'Tus V-Bucks ya están en tu cuenta' : 'Tu pedido ya fue entregado'}.` +
            (shot ? ' Arriba te dejamos la captura de la entrega 📸' : '') + '\n\n' +
            'Por seguridad borramos el acceso que nos enviaste; si quieres, puedes cambiar tu contraseña. ¡Gracias por comprar en KidStore! 💜',
        rejected: () =>
            'Si crees que es un error, envíanos aquí otra captura del pago donde se vean el monto, la fecha y el n.º de operación, y lo revisamos. 🙏',
    },
    EN: {
        received: ({ name, orderId, open }) =>
            `Hi${name ? ` ${name}` : ''}! 👋 We received the payment proof for order #${orderId}.\n\n` +
            "We're checking it and will let you know right here. You don't need to do anything else for now." +
            (open ? '' : "\n\n🌙 We're currently closed (we're open 9:00 AM – 12:00 AM, Peru time). We'll check it as soon as we open."),
        confirmed: ({ pavos }) =>
            `To load ${pavos ? 'your V-Bucks' : 'your order'} we need to log in to ${pavos ? 'your Epic Games account (the one you use in Fortnite)' : 'your account'}.\n\n` +
            '👉 Tap the green "Send access securely" button. Your password is encrypted, only our team sees it and it\'s deleted automatically when we finish.\n\n' +
            '⚠️ Never type your password in a chat message.',
        access: ({ pavos }) =>
            "🔒 We received your access securely. We're on it!\n\n" +
            `If ${pavos ? 'Epic Games' : 'the game'} sends a verification code to your email, type it here. ` +
            `Meanwhile, please don't log in${pavos ? ' to Fortnite' : ''} or change your password until we tell you.`,
        delivered: ({ name, pavos, shot }) =>
            `🎉 All set${name ? `, ${name}` : ''}! ${pavos ? 'Your V-Bucks are in your account' : 'Your order was delivered'}.` +
            (shot ? ' We left you the delivery screenshot above 📸' : '') + '\n\n' +
            "For your security we deleted the access you sent us; you can change your password if you like. Thanks for shopping at KidStore! 💜",
        rejected: () =>
            "If you think this is a mistake, send us another screenshot of the payment here showing the amount, date and transaction number, and we'll check it. 🙏",
    },
};

/** Texto de un mensaje automático (exportado para las pruebas). */
export function autoText(key, { lang = 'ES', name = '', orderId = '', pavos = true, open = true, shot = false } = {}) {
    const tpl = (T[lang] || T.ES)[key];
    return tpl ? tpl({ name: firstName(name), orderId, pavos, open, shot }) : null;
}

/**
 * Agrega un mensaje automático al chat del pedido. Usa `db` para ir dentro de una transacción.
 * @param {number} orderId id interno del pedido
 * @param {keyof typeof T.ES} key
 */
export async function addAutoMessage(orderId, key, db = pool, { shot = false } = {}) {
    const r = await db.query(
        `SELECT o.order_id, o.lang, o.form_data->>'name' AS name,
                COALESCE(BOOL_AND(oi.product_id ~ '^pavos-'), TRUE) AS pavos
           FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id
          WHERE o.id = $1
          GROUP BY o.id`,
        [orderId],
    );
    const o = r.rows[0];
    if (!o) return null;
    const text = autoText(key, {
        lang: o.lang === 'EN' ? 'EN' : 'ES',
        name: o.name,
        orderId: o.order_id,
        pavos: o.pavos,
        open: isOpenNow(),
        shot,
    });
    if (!text) return null;
    return addMessage(orderId, { sender: 'admin', kind: 'text', body: text, meta: { auto: key } }, db);
}
