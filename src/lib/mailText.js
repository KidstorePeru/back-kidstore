// Lo que un correo al cliente puede repetir de lo que escribió quien hizo el pedido. El correo del pedido no está
// comprobado: podría ser de otra persona, así que nada de frases, enlaces, teléfonos ni correos con nuestra marca.
import { cleanLine } from './cleanText.js';
import { hasLink, hasLongNumber } from './links.js';
import { SCAM } from './productNames.js';

/** Nombre de pila para saludar, o "" si no parece un nombre. */
export function mailName(raw) {
    const word = cleanLine(raw, 120).split(' ')[0] || '';
    if (hasLink(word) || word.includes('@') || SCAM.test(word)) return '';
    const name = word.replace(/[^\p{L}\p{N}'’_-]/gu, '').slice(0, 20);
    return /\p{L}{2}/u.test(name) && !/\d{5,}/.test(name) ? name : '';
}

/** Un dato corto (usuario, plataforma, servidor) o "" si trae algo más que eso. */
export function shortValue(raw, { digits = false } = {}) {
    const s = cleanLine(raw, 200).replace(/^@/, '');
    const ok = s && s.length <= 40 && s.split(' ').length <= 4 && !s.includes('@') && !hasLink(s) && !SCAM.test(s) && (digits || !hasLongNumber(s));
    return ok ? s : '';
}

const MAIL_HOSTS = /@(gmail|hotmail|outlook|yahoo|icloud|live)\.(com|es|pe|com\.pe)$/i;
/** «an•••@gmail.com»: para que reconozca su cuenta sin repetir el correo entero. */
export function maskMail(raw) {
    const s = cleanLine(raw, 255);
    return /^[\w.+-]{1,64}@/.test(s) && MAIL_HOSTS.test(s) ? `${s.slice(0, 2)}•••${s.slice(s.indexOf('@')).toLowerCase()}` : '';
}

// Un ID es solo números (o hexadecimal): «Llama al 999888777» no lo es.
const ID = /^[\da-f\s()-]+$/i;

/** Datos de la entrega que salen en el correo del cliente: { campo: valor seguro }. Notas y enlaces, nunca (los ve en su pedido). */
export function clientFields(formData = {}) {
    const out = {};
    for (const [k, v] of Object.entries(formData)) {
        if (['notes', 'name', 'phone', 'email', 'link', 'terms'].includes(k) || typeof v !== 'string') continue;
        const safe = k === 'gameAccount' && v.includes('@') ? maskMail(v) : shortValue(v, { digits: (k === 'uid' || k === 'server') && ID.test(v) });
        if (safe) out[k] = safe;
    }
    return out;
}
