// Mensajes automáticos del chat del pedido (dic 2026). Los escribe "KidStore" en cada paso para
// que el cliente siempre sepa qué sigue, sin esperar a que alguien del equipo conteste:
//   received  — al llegar el comprobante (con aviso si estamos fuera de horario)
//   confirmed — pago confirmado: pide el acceso con el botón seguro (pases: agregar a un bot, 48 h;
//               Marvel Rivals: ya se está cargando a su UID, no pide nada)
//   access    — el cliente envió el acceso
//   delivered — pedido entregado (el acceso ya se borró)
//   rejected  — pago no confirmado: cómo corregirlo
// Para cambiar un texto, edítalo aquí (ES y EN). No mandan correo: el cambio de estado ya lo hace.
import pool from '../db.js';
import { addMessage } from './chat.js';
import { accessGames, deliveryKind, needsAccess, orderGroup } from './paymentProof.js';

// Horario de atención (hora de Perú, UTC-5, sin horario de verano): 9:00 a. m. – 12:00 a. m.
export const OPEN_HOUR = 9;
export function isOpenNow(date = new Date()) {
    const limaHour = (date.getUTCHours() + 24 - 5) % 24;
    return limaHour >= OPEN_HOUR;
}

const epic = (g) => (g === 'Fortnite' ? 'Fortnite (Epic Games)' : g);
const firstName = (name) => String(name || '').trim().split(/\s+/)[0]?.slice(0, 30) || '';

// Cómo se llama lo que compró, según el grupo del pedido (ver lib/paymentProof.js → orderGroup).
const WHAT = {
    ES: { pavos: 'tus V-Bucks', paquetes: 'tu paquete', club: 'tu Club de Fortnite', pases: 'tu pase',
          wrcores: 'tus Wild Cores', wrpaquetes: 'tu paquete de Wild Rift', mrlattices: 'tus Lattices',
          pgocoins: 'tus Pokémonedas', pgopases: 'tu pase de Pokémon GO', pgoentradas: 'tu entrada de Pokémon GO', mixed: 'tu pedido' },
    EN: { pavos: 'your V-Bucks', paquetes: 'your bundle', club: 'your Fortnite Crew', pases: 'your pass',
          wrcores: 'your Wild Cores', wrpaquetes: 'your Wild Rift bundle', mrlattices: 'your Lattices',
          pgocoins: 'your PokéCoins', pgopases: 'your Pokémon GO pass', pgoentradas: 'your Pokémon GO ticket', mixed: 'your order' },
};
const DONE = {
    ES: { pavos: 'Tus V-Bucks ya están en tu cuenta', paquetes: 'Tu paquete ya está en tu cuenta', club: 'Tu Club de Fortnite ya está activo en tu cuenta',
          pases: 'Tu pase ya está en tu cuenta', wrcores: 'Tus Wild Cores ya están en tu cuenta',
          wrpaquetes: 'Tu paquete de Wild Rift ya está en tu cuenta', mrlattices: 'Tus Lattices ya están en tu cuenta',
          pgocoins: 'Tus Pokémonedas ya están en tu cuenta', pgopases: 'Tu pase de Pokémon GO ya está en tu cuenta',
          pgoentradas: 'Tu entrada de Pokémon GO ya está activa en tu cuenta',
          mixed: 'Tu pedido ya fue entregado' },
    EN: { pavos: 'Your V-Bucks are in your account', paquetes: 'Your bundle is in your account', club: 'Your Fortnite Crew is active on your account',
          pases: 'Your pass is in your account', wrcores: 'Your Wild Cores are in your account',
          wrpaquetes: 'Your Wild Rift bundle is in your account', mrlattices: 'Your Lattices are in your account',
          pgocoins: 'Your PokéCoins are in your account', pgopases: 'Your Pokémon GO pass is in your account',
          pgoentradas: 'Your Pokémon GO ticket is active on your account',
          mixed: 'Your order was delivered' },
};

// A qué cuenta entramos, quién envía el código de verificación y en qué juego no debe entrar,
// según cómo se entrega (ver lib/paymentProof.js → deliveryKind).
const ACCOUNT = {
    ES: {
        access: 'tu cuenta de Epic Games (la que usas en Fortnite)',
        xbox: 'tu cuenta de Xbox (la vinculada a Epic Games)',
        wildrift: 'tu cuenta de Wild Rift (la que usas para iniciar sesión: Riot, Google, Facebook o Xbox; debe ser de LAN o LAS)',
        pokemongo: 'tu cuenta de Pokémon GO (la que usas para iniciar sesión: Central de Entrenadores Pokémon, Facebook o Google)',
        multi: (games) => `las cuentas de cada juego de tu pedido (${games.join(' y ')}). Envíanos el acceso de cada una por separado`,
    },
    EN: {
        access: 'your Epic Games account (the one you use in Fortnite)',
        xbox: 'your Xbox account (the one linked to Epic Games)',
        wildrift: 'your Wild Rift account (the one you sign in with: Riot, Google, Facebook or Xbox; it must be LAN or LAS)',
        pokemongo: 'your Pokémon GO account (the one you sign in with: Pokémon Trainer Club, Facebook or Google)',
        multi: (games) => `the account of each game in your order (${games.join(' and ')}). Send us the access for each one separately`,
    },
};
const CODE_FROM = {
    ES: { access: 'Epic Games', xbox: 'Xbox o Epic Games', wildrift: 'Riot, Google, Facebook o Xbox',
          pokemongo: 'la Central de Entrenadores Pokémon, Facebook o Google', multi: 'alguna de tus cuentas' },
    EN: { access: 'Epic Games', xbox: 'Xbox or Epic Games', wildrift: 'Riot, Google, Facebook or Xbox',
          pokemongo: 'Pokémon Trainer Club, Facebook or Google', multi: 'one of your accounts' },
};
const GAME = {
    ES: { access: 'Fortnite', xbox: 'Fortnite', wildrift: 'Wild Rift', pokemongo: 'Pokémon GO', multi: (games) => games.join(' ni en ') },
    EN: { access: 'Fortnite', xbox: 'Fortnite', wildrift: 'Wild Rift', pokemongo: 'Pokémon GO', multi: (games) => games.join(' or ') },
};
// En "multi" el texto depende de los juegos del pedido (Fortnite aparece como "Fortnite (Epic Games)").
const pick = (map, kind, games = []) => {
    const v = map[kind] || map.access;
    return typeof v === 'function' ? v(games.length ? games : ['Fortnite']) : v;
};

const T = {
    ES: {
        received: ({ name, orderId, open }) =>
            `¡Hola${name ? `, ${name}` : ''}! 👋 Recibimos tu comprobante del pedido #${orderId}.\n\n` +
            'Lo estamos verificando y te avisamos aquí mismo. No tienes que hacer nada más por ahora.' +
            (open ? '' : '\n\n🌙 Ahora estamos fuera de horario (atendemos de 9:00 a. m. a 12:00 a. m., hora de Perú). Lo revisamos apenas abramos.'),
        confirmed: ({ kind, what, epicId, uid, games }) => kind === 'uid'
            ? `✅ ¡Pago confirmado! Ya estamos cargando ${what}${uid ? ` a tu UID «${uid}»` : ' a tu UID'}.\n\n` +
              'No necesitamos tu contraseña ni ningún acceso: no tienes que hacer nada más. Te avisamos aquí apenas estén en tu cuenta.'
            : kind === 'gift'
            ? `Tu pase se entrega como regalo dentro de Fortnite 🎁\n\n` +
              '👉 Si aún no lo hiciste, agrega como amigo a uno de nuestros bots desde Fortnite o la app de Epic Games ' +
              '(del KIDSTORE0001 al KIDSTORE0020; están en la pestaña «Agregar Bots» de Fortnite en nuestra web).\n\n' +
              `Epic Games exige 48 h de amistad antes de poder enviar regalos. Si nos agregaste hace más de 48 h, te lo enviamos hoy mismo${epicId ? ` a tu Epic ID «${epicId}»` : ''}. ` +
              'Ten activada la opción «Recibir regalos» en Fortnite. No necesitamos tu contraseña.'
            : `Para cargar ${what} necesitamos entrar a ${pick(ACCOUNT.ES, kind, games.map(epic))}.\n\n` +
              '👉 Toca el botón verde «Enviar acceso de forma segura». Tu contraseña viaja cifrada, solo la ve nuestro equipo y se borra sola al terminar.\n\n' +
              '⚠️ Nunca escribas tu contraseña en un mensaje del chat.',
        access: ({ kind, games }) =>
            '🔒 Recibimos tu acceso de forma segura. ¡Ya estamos con tu pedido!\n\n' +
            `Si ${pick(CODE_FROM.ES, kind)} te envía un código de verificación a tu correo o celular, escríbelo aquí. ` +
            `Mientras tanto, no inicies sesión en ${pick(GAME.ES, kind, games)} ni cambies tu contraseña hasta que te avisemos.`,
        delivered: ({ name, kind, group, what, shot }) => kind === 'gift'
            ? `🎁 ¡Listo${name ? `, ${name}` : ''}! Te enviamos ${what} como regalo. Acéptalo cuando te aparezca la notificación en Fortnite.` +
              (shot ? ' Arriba te dejamos la captura del envío 📸' : '') + '\n\n¡Gracias por comprar en KidStore! 💜'
            : kind === 'uid'
            ? `🎉 ¡Listo${name ? `, ${name}` : ''}! ${DONE.ES[group] || DONE.ES.mixed}.` +
              (shot ? ' Arriba te dejamos la captura de la entrega 📸' : '') + '\n\n¡Gracias por comprar en KidStore! 💜'
            : `🎉 ¡Listo${name ? `, ${name}` : ''}! ${DONE.ES[group] || DONE.ES.mixed}.` +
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
        confirmed: ({ kind, what, epicId, uid, games }) => kind === 'uid'
            ? `✅ Payment confirmed! We're loading ${what}${uid ? ` to your UID "${uid}"` : ' to your UID'}.\n\n` +
              "We don't need your password or any access: you don't have to do anything else. We'll let you know here as soon as they're in your account."
            : kind === 'gift'
            ? 'Your pass is delivered as an in-game gift in Fortnite 🎁\n\n' +
              "👉 If you haven't yet, add one of our bots as a friend from Fortnite or the Epic Games app " +
              '(KIDSTORE0001 to KIDSTORE0020; they\'re in the "Add Bots" tab of Fortnite on our website).\n\n' +
              `Epic Games requires 48 h of friendship before gifts can be sent. If you added us more than 48 h ago, we'll send it today${epicId ? ` to your Epic ID "${epicId}"` : ''}. ` +
              'Keep "Receive gifts" turned on in Fortnite. We don\'t need your password.'
            : `To load ${what} we need to log in to ${pick(ACCOUNT.EN, kind, games.map(epic))}.\n\n` +
              '👉 Tap the green "Send access securely" button. Your password is encrypted, only our team sees it and it\'s deleted automatically when we finish.\n\n' +
              '⚠️ Never type your password in a chat message.',
        access: ({ kind, games }) =>
            "🔒 We received your access securely. We're on it!\n\n" +
            `If ${pick(CODE_FROM.EN, kind)} sends a verification code to your email or phone, type it here. ` +
            `Meanwhile, please don't log in to ${pick(GAME.EN, kind, games)} or change your password until we tell you.`,
        delivered: ({ name, kind, group, what, shot }) => kind === 'gift'
            ? `🎁 All set${name ? `, ${name}` : ''}! We sent you ${what} as a gift. Accept it when the notification shows up in Fortnite.` +
              (shot ? ' We left you a screenshot above 📸' : '') + '\n\nThanks for shopping at KidStore! 💜'
            : kind === 'uid'
            ? `🎉 All set${name ? `, ${name}` : ''}! ${DONE.EN[group] || DONE.EN.mixed}.` +
              (shot ? ' We left you the delivery screenshot above 📸' : '') + '\n\nThanks for shopping at KidStore! 💜'
            : `🎉 All set${name ? `, ${name}` : ''}! ${DONE.EN[group] || DONE.EN.mixed}.` +
              (shot ? ' We left you the delivery screenshot above 📸' : '') + '\n\n' +
              "For your security we deleted the access you sent us; you can change your password if you like. Thanks for shopping at KidStore! 💜",
        rejected: () =>
            "If you think this is a mistake, send us another screenshot of the payment here showing the amount, date and transaction number, and we'll check it. 🙏",
    },
};

/**
 * Texto de un mensaje automático (exportado para las pruebas).
 * @param {{ lang?: string, name?: string, orderId?: string|number, kind?: 'access'|'xbox'|'gift'|'wildrift'|'pokemongo'|'multi'|'uid',
 *           group?: string, epicId?: string, uid?: string, games?: string[], open?: boolean, shot?: boolean }} o
 */
export function autoText(key, { lang = 'ES', name = '', orderId = '', kind = 'access', group = 'pavos', epicId = '', uid = '', games = [], open = true, shot = false } = {}) {
    const L = T[lang] ? lang : 'ES';
    const tpl = T[L][key];
    if (!tpl) return null;
    const what = WHAT[L][group] || WHAT[L].mixed;
    // El acceso solo se confirma si de verdad lo pedimos (no en regalos ni recargas por UID).
    if (key === 'access' && !needsAccess(kind)) return null;
    return tpl({ name: firstName(name), orderId, kind, group, what, games,
        epicId: String(epicId || '').trim().slice(0, 40), uid: String(uid || '').trim().slice(0, 40), open, shot });
}

/**
 * Agrega un mensaje automático al chat del pedido. Usa `db` para ir dentro de una transacción.
 * @param {number} orderId id interno del pedido
 * @param {keyof typeof T.ES} key
 */
export async function addAutoMessage(orderId, key, db = pool, { shot = false } = {}) {
    const r = await db.query(
        `SELECT o.order_id, o.lang, o.form_data->>'name' AS name, o.form_data->>'gameName' AS epic_id, o.form_data->>'uid' AS uid,
                COALESCE(array_agg(oi.product_id) FILTER (WHERE oi.product_id IS NOT NULL), '{}') AS products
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
        kind: deliveryKind(o.products),
        games: accessGames(o.products),
        group: orderGroup(o.products),
        epicId: o.epic_id,
        uid: o.uid,
        open: isOpenNow(),
        shot,
    });
    if (!text) return null;
    return addMessage(orderId, { sender: 'admin', kind: 'text', body: text, meta: { auto: key } }, db);
}
