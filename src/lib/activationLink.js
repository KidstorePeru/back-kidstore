// Prueba de Discord Nitro de 3 meses (dic 2026): no entramos a su cuenta; le enviamos un link de
// activación por el chat. El panel lo pega al marcar «Entregado» (o solo el link en la caja del chat) y
// aquí se arma el mensaje. Se guarda como texto con meta.activationLink: el cliente lo ve como tarjeta
// con el botón «Activar mi Nitro» y los pasos. Mismo formato en el front: src/lib/activationLink.ts.
import { directModes } from './paymentProof.js';

export const MAX_ACTIVATION_LINK = 500;

/** La primera dirección https del texto (sin la puntuación final), o null si no hay una válida. */
export function parseActivationLink(text) {
    const m = String(text || '').match(/https:\/\/[^\s<>"']+/i);
    if (!m) return null;
    const url = m[0].replace(/[.,;:!?)\]]+$/, '');
    if (url.length > MAX_ACTIVATION_LINK) return null;
    try {
        const u = new URL(url);
        return u.protocol === 'https:' && u.hostname.includes('.') ? url : null;
    } catch {
        return null;
    }
}

/** ¿Lleva algo que se entrega con un link de activación? (la prueba de Nitro: modo 'key', sola o con otros productos) */
export const usesActivationLink = (productIds = []) => directModes(productIds).includes('key');

/** Texto del mensaje (lo que ven el panel, el aviso y el correo; el cliente lo ve como tarjeta). */
export function activationLinkText(url, lang = 'ES') {
    return lang === 'EN'
        ? `🔗 Your link to activate Discord Nitro (3 months):\n${url}`
        : `🔗 Tu link para activar Discord Nitro (3 meses):\n${url}`;
}

export const activationLinkPush = (lang = 'ES') => (lang === 'EN'
    ? '🔗 Your Discord Nitro activation link is ready. Tap to see it.'
    : '🔗 Tu link para activar Discord Nitro está listo. Toca para verlo.');
