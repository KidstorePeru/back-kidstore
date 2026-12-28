// Revisión automática de reseñas (dic 2026). Las reseñas se publican solas, sean buenas o malas;
// solo se retienen para que un administrador las mire las que podrían tener datos personales
// (teléfono, correo, enlace) o insultos. Una queja ("tardó", "mala atención", "estafa") NO se retiene.

import { cleanName } from './cleanText.js';
import { hasHandle, hasLink, hasLongNumber, hasMail, plain } from './links.js';

/** "Diego Pérez" → "Diego P." (lo que se muestra en la web). */
export function publicName(name) {
    const parts = cleanName(String(name || '')).trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return 'Cliente';
    const first = parts[0].slice(0, 24);
    return parts[1] ? `${first} ${parts[1][0].toUpperCase()}.` : first;
}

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

/**
 * Devuelve el motivo para retener la reseña, o null si se puede publicar.
 * @returns {null | 'insulto' | 'correo' | 'enlace' | 'numero'}
 */
export function reviewHoldReason(comment) {
    const raw = String(comment || '');
    if (!raw.trim()) return null;
    if (hasMail(raw)) return 'correo';
    if (hasLink(raw) || hasHandle(raw)) return 'enlace';
    if (hasLongNumber(raw)) return 'numero';
    const text = plain(raw);
    if (INSULT_RE.test(text) || INSULT_RE.test(deLeet(text))) return 'insulto';
    return null;
}

export const HOLD_LABELS = {
    insulto: 'posible insulto',
    correo: 'tiene un correo',
    enlace: 'tiene un enlace o un usuario de otra red',
    numero: 'tiene un número largo (teléfono, DNI o ID)',
};
