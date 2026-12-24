// Limpieza de los textos que escribe el cliente (pedido, chat, reseñas, reclamos).
// Se usa \u{…} a propósito: ningún carácter invisible queda escrito en este archivo.

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g; // no toca tabulador ni saltos de línea
// Invisibles que cambian el orden o esconden texto. U+200D no está: une los emojis compuestos.
const INVISIBLE = /[\u00AD\u061C\u180E\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;
const ANY_INVISIBLE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u2028-\u202F\u205F-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E007F}]/gu;
/** Marcas de «verificado» que un cliente puede ponerse en el nombre para parecer del equipo o un pago ya aprobado. */
const CHECKS = /[\u2705\u2611\u2713\u2714\u{1F5F8}\u{1F5F9}]\uFE0F?/gu;

/** Mitades sueltas de un emoji: la base de datos las rechaza. */
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const str = (v) => (typeof v === 'string' ? v : '');

/** Corta sin partir un emoji por la mitad. */
export function cut(text, max) {
    const s = text.slice(0, max);
    return /[\uD800-\uDBFF]$/.test(s) ? s.slice(0, -1) : s;
}

/** Texto de una sola línea: sin caracteres de control ni invisibles, espacios simples. */
export function cleanLine(raw, max = 200) {
    return cut(str(raw).replace(CONTROL, '').replace(INVISIBLE, '').replace(LONE, '').replace(/\s+/g, ' ').trim(), max).trim();
}

/** Texto de varias líneas (chat, notas, reseñas): conserva los saltos de línea, como mucho dos seguidos. */
export function cleanBlock(raw, max = 1000) {
    return cut(str(raw).replace(/\r\n?/g, '\n').replace(/[\u2028\u2029]/g, '\n').replace(CONTROL, '').replace(INVISIBLE, '').replace(LONE, '')
        // Línea por línea y no con /\s+$/gm: con miles de espacios seguidos esa búsqueda dejaba el servidor pegado minutos.
        .split('\n').map((line) => line.trimEnd()).join('\n').replace(/\n{4,}/g, '\n\n\n').trim(), max).trim();
}

/** Identificadores (UID, Zone ID, servidor): cualquier invisible estorba y los números de ancho completo pasan a normales. */
export function cleanId(raw, max = 120) {
    return cleanLine(str(raw).normalize('NFKC').replace(ANY_INVISIBLE, ''), max);
}

/** Nombre de una persona: además, sin marcas de verificación. */
export const cleanName = (raw, max = 120) => cleanLine(str(raw).replace(CHECKS, ''), max);

/** ¿Queda algo que se vea? (un nombre hecho solo de caracteres invisibles no cuenta). */
export const isBlank = (text) => !str(text).replace(ANY_INVISIBLE, '').trim();

/** Nombres con los que un cuerpo a propósito raro haría fallar cualquier String(x) o Number(x). Ningún formulario los usa. */
const TRAPS = new Set(['toString', 'valueOf', 'toJSON', '__proto__', 'constructor']);

/** Para express.json: PostgreSQL no guarda el carácter nulo y toda la petición fallaría. */
export const safeBody = (key, value) => {
    if (TRAPS.has(key)) return undefined;
    return typeof value === 'string' && value.includes('\u0000') ? value.replaceAll('\u0000', '') : value;
};
