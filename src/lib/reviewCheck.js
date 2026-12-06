// Revisión automática de reseñas (dic 2026). Las reseñas se publican solas, sean buenas o malas;
// solo se retienen para que un administrador las mire las que podrían tener datos personales
// (teléfono, correo, enlace) o insultos. Una queja ("tardó", "mala atención", "estafa") NO se retiene.

const strip = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// Palabras ofensivas (español de Perú y general + inglés). Se buscan como palabra completa.
const INSULTS = [
    'mierda', 'mierdas', 'puta', 'putas', 'puto', 'putos', 'putamadre', 'hijo de puta', 'hijos de puta', 'hdp', 'hdptm',
    'conchatumadre', 'conchatumare', 'conchetumadre', 'conchetumare', 'conchasumadre', 'conchesumadre', 'conchesumare',
    'ctm', 'csm', 'ctmr', 'cabron', 'cabrones', 'imbecil', 'imbeciles', 'idiota', 'idiotas', 'estupido', 'estupidos',
    'estupida', 'pendejo', 'pendejos', 'pendeja', 'maricon', 'maricones', 'cojudo', 'cojudos', 'cojuda', 'huevon', 'huevones',
    'malparido', 'malparidos', 'retrasado', 'retrasados', 'mongol', 'mongolo', 'subnormal', 'gonorrea', 'perra', 'zorra',
    'fuck', 'fucking', 'fucker', 'shit', 'bitch', 'asshole', 'motherfucker', 'bastard', 'dick', 'cunt', 'retard',
];
// "p*ta", "m1erda", "put4"… → letras.
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '*': '' };
const deLeet = (s) => s.replace(/[013457@$*]/g, (c) => LEET[c]);
const INSULT_RE = new RegExp(`(^|[^a-z])(${INSULTS.map((w) => w.replace(/ /g, '\\s+')).join('|')})(?=$|[^a-z])`);

const EMAIL_RE = /[a-z0-9._%+-]+\s*(@|\(at\)|\[at\])\s*[a-z0-9-]+\s*\.\s*[a-z]{2,}/i;
const URL_RE = /(https?:\/\/|www\.)\S+|\b[a-z0-9-]{2,}\.(com|net|org|pe|io|gg|ly|me|xyz|shop|store|link|site|app)\b/gi;
const OWN_SITE = /kidstoreperu\.(com|net|pe)/i; // nombrar nuestra propia web no retiene la reseña
const hasLink = (s) => [...s.matchAll(URL_RE)].some((m) => !OWN_SITE.test(m[0]));
// 7 o más dígitos seguidos (con espacios, puntos o guiones): teléfono, DNI, UID de una cuenta…
const DIGITS_RE = /(\d[\s.\-]?){7,}/;

/**
 * Devuelve el motivo para retener la reseña, o null si se puede publicar.
 * @returns {null | 'insulto' | 'correo' | 'enlace' | 'numero'}
 */
export function reviewHoldReason(comment) {
    const raw = String(comment || '');
    if (!raw.trim()) return null;
    if (EMAIL_RE.test(raw)) return 'correo';
    if (hasLink(raw)) return 'enlace';
    if (DIGITS_RE.test(raw)) return 'numero';
    const plain = strip(raw);
    if (INSULT_RE.test(plain) || INSULT_RE.test(deLeet(plain))) return 'insulto';
    return null;
}

export const HOLD_LABELS = {
    insulto: 'posible insulto',
    correo: 'tiene un correo',
    enlace: 'tiene un enlace',
    numero: 'tiene un número largo (teléfono, DNI o ID)',
};
