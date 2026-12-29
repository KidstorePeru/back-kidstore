// Monedas de TikTok (dic 2026). Nunca con su contraseña: el equipo abre el inicio de sesión de TikTok en su computadora, manda
// ese QR a la página del pedido y el cliente lo aprueba desde su app. A algunas cuentas TikTok les manda además un código: el
// equipo se lo pide en una casilla de esa misma página (nunca por el chat). Pasos, todos con el pedido en «processing» (cada
// uno es un aviso del chat, status 'tt_…'):
//   tt_ready  el cliente tocó «Estoy listo»: solo entonces se le puede mandar un QR (dura unos 2 minutos)
//   tt_qr     se le mandó el QR (el enlace va cifrado y con vencimiento; nunca en el texto, los avisos ni los respaldos)
//   tt_ok     dice que ya lo aprobó            tt_open   el equipo ya entró: carga las monedas
//   tt_again  hace falta otro QR               tt_other  lo mismo, porque se abrió otra cuenta: tiene que cambiarse a la del pedido
//   tt_code   TikTok le mandó un código (meta: `via`, a dónde; `bad`, si el anterior no sirvió) y aquí se le pide
//   tt_code_sent  lo escribió: va cifrado y se borra al usarlo, al reemplazarlo o a los minutos
// Mismas reglas en el front: src/lib/tiktok.ts. Sin base de datos (una prueba del front lo importa): los pasos se guardan en
// lib/tiktokSteps.js.
import { plain } from './links.js';

/** Tope por pedido: el paquete más grande a la venta (decisión del dueño, 29 dic 2026; antes 2.000). Es lo más que puede costar
 *  una captura falsa o una cuenta bloqueada: por eso el dinero se mira en el banco antes de confirmar. */
export const TIKTOK_MAX_COINS = 30_000;
/** Versión del aviso que el cliente acepta antes de comprar (18 años, su cuenta, que se abre una sesión). Viaja en el dato
 *  `terms` del producto y el servidor lo exige. Al cambiar lo que dice el aviso, cambiarla en los dos lados. */
export const TIKTOK_TERMS = '2026-12-29';
/** Cuánto vale el QR en la página del cliente. El de TikTok dura unos 2 minutos y el equipo tarda unos segundos en pegarlo. */
export const TIKTOK_QR_SECONDS = 100;
/** Cuánto vale su «Estoy listo». */
export const TIKTOK_READY_SECONDS = 15 * 60;
/** Cuánto espera la casilla a que escriba el código que le mandó TikTok, y cuánto se guarda ese código. */
export const TIKTOK_CODE_SECONDS = 10 * 60;
export const TIKTOK_CODE_KEEP_SECONDS = 5 * 60;

/** A dónde manda TikTok ese código: mensaje de texto o correo. */
export const tiktokVia = (raw) => (raw === 'phone' || raw === 'email' ? raw : null);
/** El código que escribió, limpio («123 456» → «123456»), o null si no puede ser uno: de 4 a 8 cifras, o 6 letras y números. Si pegó el
 *  mensaje entero de TikTok, el único número de ese largo que tenga. */
export function tiktokOtp(raw) {
    if (typeof raw !== 'string' || raw.length > 400) return null;
    const t = raw.replace(/[\s\u200b.–—-]/g, '').toUpperCase();
    if (/^\d{4,8}$/.test(t) || /^(?=\D*\d)[A-Z0-9]{6}$/.test(t)) return t;
    const found = /\s/.test(raw.trim()) ? raw.split(/[^\p{L}\p{N}_@]+/u).filter((n) => /^\d{4,8}$/.test(n)) : null; // no el final de «Hola1234»
    return found?.length === 1 ? found[0] : null;
}

/** Monedas de un producto («tiktok-1000-monedas» → 1000) o 0 si no es de TikTok. */
export const tiktokCoins = (id) => Number(/^tiktok-(\d+)-monedas$/.exec(id)?.[1] ?? 0);

/** Usuario de TikTok sin @ y en minúsculas, o null si no puede serlo. Acepta también el enlace de su perfil. */
export function tiktokUser(raw) {
    const t = String(raw ?? '').trim(), link = /^(?:https?:\/\/)?(?:www\.|m\.)?tiktok\.com\/@([^/?#\s]+)/i.exec(t);
    const user = (link ? link[1] : t.replace(/^@/, '')).toLowerCase();
    // Regla de TikTok: letras, números, «_» y «.», sin terminar en punto; de 2 a 24.
    return /^[a-z0-9_.]{1,23}[a-z0-9_]$/.test(user) ? user : null;
}

/**
 * Enlace del QR con el que TikTok inicia sesión, o null si es cualquier otra cosa. Solo las dos formas que usa TikTok (leídas
 * de sus QR el 29 dic 2026): www.tiktok.com/t/<código>/ y www.tiktok.com/passport/web/scan_index/?…&token=…
 * TikTok tiene además enlaces que saltan a otra web (/link/v2?target=…): por eso no basta con mirar el dominio.
 */
export function tiktokQrUrl(raw) {
    const t = typeof raw === 'string' ? raw.trim() : '';
    if (!t || t.length > 600) return null;
    let u;
    try { u = new URL(t); } catch { return null; }
    if (u.protocol !== 'https:' || u.host !== 'www.tiktok.com' || u.username || u.password || u.hash) return null;
    const short = /^\/t\/([A-Za-z0-9_-]{6,60})\/?$/.exec(u.pathname);
    if (short) return u.search ? null : `https://www.tiktok.com/t/${short[1]}/`;
    if (!/^\/passport\/web\/scan_index\/?$/.test(u.pathname)) return null;
    const token = u.searchParams.getAll('token');
    if (token.length !== 1 || !/^[\w.=+/-]{20,200}$/.test(token[0])) return null;
    for (const [k, v] of u.searchParams) {
        if (k === 'token') continue;
        if (k === 'next_url' ? v !== 'https://www.tiktok.com/passport/web/scan_qrcode/' : !/^[\w.-]{0,80}$/.test(v)) return null;
    }
    return u.href.length > 412 ? null : u.href; // lo que cabe en el QR que dibuja su página (front: lib/qr.ts)
}

/** Cómo está dibujado el QR («3L6»: versión, nivel de corrección y máscara; front: lib/qrRead.ts), si viene bien escrito. */
export const qrLook = (raw) => (typeof raw === 'string' && /^(?:[1-9]|1[0-5])[LMQH][0-7]$/.test(raw) ? { look: raw } : {});

/* ── Solo en el servidor ─────────────────────────────────────────────────── */

/** ¿Ese texto lleva el enlace de un QR? Aunque vaya pegado a otros signos o sin https. */
export const hasQrLink = (raw) => /tiktok\.com\/+(?:t\/+[\w-]{6}|passport\/web\/scan_index)/.test(plain(raw));

/** Los paquetes a la venta: otro código «tiktok-…» no existe. */
export const TIKTOK_PRODUCTS = [350, 500, 1000, 2000, 3000, 4000, 5000, 10000, 20000, 30000].map((n) => `tiktok-${n}-monedas`);

/**
 * Revisa un pedido con monedas de TikTok antes de guardarlo. Van solas: se entregan con el cliente conectado, y el tope y el
 * aviso que acepta son para todo el pedido.
 * @param {{ id: string, quantity: number, details: Record<string, string> | null }[]} items ya limpios
 * @returns {null | { code: string } | { user: string }} null = no lleva ninguna; `user` = la cuenta, ya normalizada
 */
export function tiktokOrder(items, { on, currency }) {
    const mine = items.filter((i) => /^tiktok-/i.test(i.id));
    if (!mine.length) return null;
    if (mine.some((i) => !TIKTOK_PRODUCTS.includes(i.id))) return { code: 'BAD_ITEM' };
    if (!on) return { code: 'TIKTOK_OFF' };
    if (mine.length < items.length) return { code: 'TIKTOK_ALONE' };
    if (currency !== 'PEN') return { code: 'TIKTOK_PEN' };
    const [user, ...others] = new Set(mine.map((i) => tiktokUser(i.details?.gameName)));
    if (!user || others.length) return { code: 'TIKTOK_USER' };
    if (mine.reduce((n, i) => n + tiktokCoins(i.id) * i.quantity, 0) > TIKTOK_MAX_COINS) return { code: 'TIKTOK_MAX' };
    if (mine.some((i) => i.details?.terms !== TIKTOK_TERMS)) return { code: 'TIKTOK_TERMS' };
    return { user };
}

/** ¿Ese mensaje parece un código de verificación? Por el chat no se pide nunca (quedaría guardado): va en la casilla de su pedido. El número
 *  de operación de un pago (7 cifras o más, o dicho con su nombre) pasa, y las monedas también («código… 1000 monedas»).
 *  «Me llegó…» solo con 5 o 6 cifras justo después: con 4 son monedas (y con 5, si es una suma de paquetes), y «no me llegó mi pedido 700123» es un reclamo. Tampoco
 *  lo son el «código QR» del que hablamos nosotros ni las cantidades que se venden (1000 a 5000, y de 10000 a 30000 de 50 en 50), ni las cifras de su usuario, su correo o una fecha. */
export function looksLikeCode(raw) {
    const t = plain(raw).trim().replace(/codigos?\s+qr(?![a-z])|qr\s+codes?(?![a-z])/g, 'qr').replace(/s\/\.?\s+(?=\d)/g, 's/');
    if (/^(?:[1-5]000|(?:[12]\d\s?\d[05]|30\s?00)0)[.!]*$/.test(t)) return false;
    if (/^(?:\d[\s–—-]*){4,6}[.!]*$/.test(t)) return true;
    if (/operaci|operation|(?:^|[^a-z])op(?:er)?(?![a-z])|transac|transfer|voucher|yape|plin/.test(t)) return false;
    return (/(?:^|[^a-z])(?:codigo|code|cod|pin)s?(?![a-z])/.test(t)
            && /(?:^|(?:codigo|code|cod|pin)s?[.:]?|[^\w\s.,/–—-]|(?:^|\D)[\s,–—-])(?!(?:[1-5]000|(?:[12]\d\s?\d[05]|30\s?00)0)(?![\s–—-]?\d))\d(?:[\s–—-]?\d){3,5}(?![\w@]|[\s.,–—-]?\d)(?!\s*(?:monedas|coins|soles))/.test(t))
        || /(?:^|[^a-z])(?:me (?:lleg(?:o|a|aron)|han? llegado)|i (?:got|received))(?:\s+(?!pedido|orden|order|compra)[a-z]+){0,4}[\s:]*(?!(?:[1-5]000|(?:[12]\d\s?\d[05]|30\s?00)0)(?![\s–—-]?\d))\d(?:[\s–—-]?\d){4,5}(?![\s.,–—-]?\d)(?!\s*(?:monedas|coins|soles))/.test(t);
}
const WORD = /(?:^|[^a-z])(?:contrasen(?:a|ia)|clave|password|pass)s?(?![a-z])/.source;
const PASSWORD = new RegExp([
    // «mi contraseña es (esta:) …», «clave de mi cuenta de TikTok: …», «mi contra es …»
    `(?:${WORD}|(?:^|[^a-z])(?:mi|la)\\s+contra(?![a-z]))`,
    /(?:\s+(?:de|del|para|en|mi|la|el|que|uso|cuenta|usuario|correo|acceso|entrar|actual|nueva|anterior|secreta|tik\s?tok|for|of|my|the|account|@[\w.]+))*/.source,
    /(?:\s+(?:es|is)(?![a-z])(?:\s+(?:est[ae]|la\s+siguiente|this|the\s+following)(?![a-z]))?[\s:=]*|\s*[:=>→–—-]+\s*)(?=\S{6})\S*[\d@#$%&*+_^~]/.source,
    // «clave Perrito2020», «clave de @ana Perrito2020», «clave de TikTok Perrito2020»: pegada. Más lejos es un comentario: «olvidé la contraseña de maria_92».
    `|${WORD}${/(?:\s+(?:de\s+)?(?:@[\w.]+|tik\s?tok))?\s+(?!@)(?=\S{6})\S*[\d@#$%&*+_^~]/.source}`,
].join(''));
/** ¿Está entregando una contraseña? Tras «contraseña», «clave» o «password» (con «es», «:» o un espacio) va una palabra de 6 o
 *  más con alguna cifra o signo. Preguntar por ella no lo es, ni el número de una operación («clave de operación: 12345678»). */
export const looksLikePassword = (raw) => PASSWORD.test(plain(raw));
