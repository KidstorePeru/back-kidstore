// Enlaces, correos, usuarios de otras redes y teléfonos escondidos en un texto del cliente. Lo usan las reseñas (para
// retenerlas) y los correos (para no mandar con nuestra marca el enlace de otra persona).

/** Une las formas de escribir lo mismo: letras «bonitas», números de ancho completo, puntos raros e invisibles en medio. */
export const plain = (raw) => String(raw || '').normalize('NFKC')
    .replace(/[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u20E3\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E007F}]/gu, '')
    .replace(/[\u3002\u2024\u2027\uFF61]/g, '.').normalize('NFD').replace(/[\u0300-\u036F]/g, '').toLowerCase();

const TLD = 'com|net|org|pe|io|gg|ly|xyz|shop|store|link|links|site|app|online|info|biz|top|club|vip|fun|live|pro|dev|ai|co|tv|cc|ru|cn|tk|ml|ga|cf|gq|icu|website|space|tech|digital|games|bet|casino|bot|chat|eu|us|uk|mx|cl|ar|br|ec|uy|py|cr|gl|ws|im|sh|pw|page|web|cloud|click|market|gift|gifts|deals|sale|life|world|today|news|media|email|group|ltd|inc|zone|run|lol|gd|ee';
// También son palabras («muy rápido.es genial», «todo bien.me encantó»): solo cuentan si algo más dice que es una dirección.
const WORD_TLD = 'me|es|la|no|si|de|se|su|is|it|in|to|at|be|do|so|my|am|as|by|pa|ve|bo|fr|pt|ca|mobi|ya|id|una|casa|mas';
const OWN = /(?<![\w.@-])(?:https?:\/\/)?(?:www\.)?kidstoreperu\.(?:com|net|pe)(?![\w-]|\.\w)(?:\/\S*)?/g;
const SCHEME = /\b(?:https?|hxxps?|ftp):\/\/\S|\bwww\s*\.\s*[a-z0-9]/;
const DOMAIN = new RegExp(`(?<![\\p{L}\\p{N}@-])(?:[\\p{L}\\p{N}-]+\\.)+(?:${TLD})(?![\\p{L}\\p{N}-])`, 'u');
const SPACED = /[a-z0-9-]{2,}\s*(?:\s\.\s*|\.\s+|[([]\s*(?:punto|dot|\.)\s*[)\]]|\spunto\s)\s*(?:com|net|shop|store|xyz)(?![a-z0-9])/;
const SERVICE = /(?<![a-z0-9-])(?:(?:t|wa|m|fb|ig|n9|telegram)\.me|(?:api|chat|web)\.whatsapp\.com|discord\.(?:gg|com)|(?:bit|cutt|rebrand|ow|adf)\.ly|instagr\.am|youtu\.be|linktr\.ee|wa\.link)(?![a-z0-9-])|(?<![a-z0-9-])(?:t|wa)\s*\.\s*me\s*\//;
const WORDY = new RegExp(`(?<![a-z0-9@.-])(?:[a-z0-9-]+\\.)+(?:${WORD_TLD})(?![a-z0-9-])(\\/[a-z0-9])?`, 'g');
const POINTS_TO = /(?:visit[ae]n?|entr[ae]n?|compr[ae]n?|ve|vayan|busc[ae]n?|mir[ae]n?|web|pagina|sitio|link|enlace)\s*(?:a|en|es|:|la|el)?\s*$/;

/** ¿Hay una dirección web? Nombrar nuestra propia web no cuenta. */
export function hasLink(raw) {
    const s = plain(raw).replace(OWN, ' ');
    if (SCHEME.test(s) || SERVICE.test(s) || DOMAIN.test(s) || SPACED.test(s)) return true;
    for (const m of s.matchAll(WORDY)) {
        const label = m[0].split('.')[0];
        const before = s.slice(0, m.index), after = s.slice(m.index + m[0].length);
        if (m[1] || /[\d-]/.test(label) || POINTS_TO.test(before) || (!before.trim() && !after.trim())) return true;
    }
    return false;
}

const MAIL = /[a-z0-9._%+-]+\s*(?:@|[([]\s*(?:at|arroba)\s*[)\]]|\sarroba\s)\s*[a-z0-9-]+\s*(?:\.|[([]\s*(?:punto|dot)\s*[)\]]|\spunto\s)\s*[a-z]{2,}/;
const MAIL_HOST = /[a-z0-9._-]{3,}\s*(?:@|\sarroba\s|\s)\s*(?:gmail|hotmail|outlook|yahoo|icloud|live)\s*(?:\.|\spunto\s)\s*(?:com|es|pe)\b/;
export const hasMail = (raw) => { const s = plain(raw); return MAIL.test(s) || MAIL_HOST.test(s); };

const NET = 'ig|insta|instagram|telegram|tele|tiktok|facebook|fb|discord|wsp|wspp|wasap|wasapp|whatsapp|watsap|snap|snapchat|twitter|kick|twitch';
const AT_USER = /(?<![a-z0-9._%+-])@(?!kidstore(?:peru)?(?![a-z0-9]))[a-z0-9_](?:[a-z0-9_.]{1,28})[a-z0-9_]/;
const HANDLE = new RegExp(`\\b(?:${NET})\\s*(?::|=|\\bes\\b)?\\s*@?(?=[a-z0-9_.]*[0-9_])(?=[a-z0-9_.]*[a-z_])(?!kidstore)[a-z0-9_.]{4,30}`);
const MY_NET = new RegExp(`\\bmi\\s+(?:${NET})\\s*(?::|=|\\bes\\b)\\s*@?[a-z0-9_.]{3,}`);
const CONTACT_ME = new RegExp(`\\b(?:sigueme|siganme|buscame|busquenme|agregame|agreguenme|hablame|hablenme|escribeme|escribanme|contactame|contactenme|dm me|add me|text me)\\b[^.!?\\n]{0,30}\\b(?:${NET})\\b`);
/** Usuario de otra red («@pepito», «ig: pepe_99», «escríbeme por telegram»). */
export const hasHandle = (raw) => { const s = plain(raw); return AT_USER.test(s) || HANDLE.test(s) || MY_NET.test(s) || CONTACT_ME.test(s); };

const DIGIT_WORDS = { cero: 0, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const WORD_NUM = new RegExp(`\\b(?:${Object.keys(DIGIT_WORDS).join('|')})\\b`, 'g');
/** Siete o más cifras seguidas aunque lleven separadores o vayan en palabras. Fechas, notas («10/10»), horas y precios no cuentan. */
export function hasLongNumber(raw, min = 7) {
    const s = plain(raw)
        .replace(/\b\d{1,2}\s*[/-]\s*\d{1,2}\s*[/-]\s*(?:20)?\d{2}\b/g, ' x ')
        .replace(/\b(?:10|\d)\s*\/\s*(?:10|5)\b/g, ' x ')
        .replace(/\b\d{1,2}:\d{2}\b/g, ' x ')
        .replace(/(?:s\/\.?|\$|usd)\s*\d[\d.,]*/g, ' x ')
        .replace(WORD_NUM, (w) => DIGIT_WORDS[w]);
    return new RegExp(`(?:\\d[\\s.,·•_*|/()+~-]{0,3}){${min},}`).test(s);
}

/** Corta los enlaces de un texto para que el programa de correo no los convierta en algo que se toca (el equipo los sigue leyendo). */
export const breakLinks = (raw) => String(raw ?? '').replace(/:\/\//g, ':\u200B//').replace(/([\p{L}\p{N}])\.(?=\p{L}{2})/gu, '$1.\u200B');

const TRUSTED = /^https:\/\/(?:www\.)?(?:roblox\.com|discord\.(?:gg|com))\/[^\s"'<>]*$/i;
const PURE_MAIL = /^[^\s@]+@[^\s@]+$/;
/** Un dato del cliente en un correo al equipo: se corta solo si es un enlace ajeno (un usuario, un correo o su Gamepass se copian tal cual). */
export const teamText = (raw) => {
    const s = String(raw ?? '');
    return TRUSTED.test(s) || PURE_MAIL.test(s) || !hasLink(s) ? s : breakLinks(s);
};
