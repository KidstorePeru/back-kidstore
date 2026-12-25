// Lo que se le escribe al cliente en el chat mientras su regalo de la tienda de Fortnite espera (lib/gifts.js). Un mensaje
// por paso. Las horas van exactas y en hora de Perú: «en 30 h» ya no sería cierto cuando lo lea.
import { bold, lit } from './chatFormat.js';
import { limaWhen } from './giftRules.js';

const join = (list, and) => (list.length < 2 ? list[0] ?? '' : `${list.slice(0, -1).join(', ')} ${and} ${list.at(-1)}`);

/** «de *hoy a las…*», pero «*del domingo…*». */
const beforeEs = (when) => (when.startsWith('el ') ? `*del ${when.slice(3)}*` : `de *${when}*`);

/** «full»: la cuenta que agregó tiene la lista de amigos llena y no lo aceptará: le toca agregar otra.
 *  @param {'not_added'|'full'|'pending_acceptance'|'waiting_friendship'|'unavailable'} step
 *  @param {{ lang?: string, items?: string[], accounts?: string[], readyAt?: string|null, leavesAt?: number|null }} o
 *    leavesAt: cuándo sale de la tienda el primero de esos objetos */
export function giftStepText(step, { lang, items = [], accounts = [], readyAt, leavesAt } = {}) {
    const EN = lang === 'EN', L = EN ? 'EN' : 'ES', many = items.length !== 1;
    // Con varios objetos no se listan todos: el mensaje es de la amistad, no del pedido.
    const what = items.length === 1 ? bold(lit(items[0])) : EN ? 'your gifts' : 'tus regalos';
    const addBy = leavesAt ? leavesAt - 48 * 3600_000 : null;
    const list = accounts.length ? join(accounts.slice(0, 3).map((a) => bold(lit(a))), EN ? 'or' : 'o') : '';
    const rule = EN ? `\n\nFortnite requires *48 hours of friendship* before a gift. Once they're up, ${many ? 'they go' : 'it goes'} out on ${many ? 'their' : 'its'} own.`
            + (addBy && addBy > Date.now() ? `\n\n⏰ Add it before *${limaWhen(addBy, L).replace(/^on /, '')}* (Peru time): after that, ${many ? 'an item would leave' : 'it would leave'} the shop before we can send it.` : '')
        : `\n\nFortnite exige *48 horas de amistad* antes de un regalo. Apenas se cumplan, ${many ? 'salen solos' : 'sale solo'}.`
            + (addBy && addBy > Date.now() ? `\n\n⏰ Agrégala antes ${beforeEs(limaWhen(addBy, L))} (hora de Perú): después, ${many ? 'alguno se iría' : 'se iría'} de la tienda antes de poder enviártelo.` : '');
    if (EN) return {
        not_added: `🎁 To send you ${what}, add ${list || 'one of our accounts'} as a friend in Fortnite.${rule}`,
        full: `🤝 The account you added can't take more friends. To send you ${what}, also add ${list}.${rule}`,
        pending_acceptance: `🤝 *We got your friend request.* We accept it in a few minutes, and Fortnite's 48 hours start from there. We'll send you ${what} as soon as they're up. _You don't need to do anything else._`,
        waiting_friendship: `🤝 *We're friends in Fortnite now.* ${many ? 'Your gifts go' : `${what} goes`} out on ${many ? 'their' : 'its'} own when the 48 hours are up${readyAt ? `: *${limaWhen(readyAt, L)}* (Peru time)` : ''}. _You don't need to do anything else._`,
        unavailable: `🎁 We're friends in Fortnite, but we can't send you ${what} right now. We'll send ${many ? 'them' : 'it'} as soon as we can and let you know here. _You don't need to do anything else._`,
    }[step];
    return {
        not_added: `🎁 Para enviarte ${what}, agrega como amigo en Fortnite a ${list || 'una de nuestras cuentas'}.${rule}`,
        full: `🤝 La cuenta que agregaste ya no admite más amigos. Para enviarte ${what}, agrega también a ${list}.${rule}`,
        pending_acceptance: `🤝 *Recibimos tu solicitud de amistad.* La aceptamos en unos minutos y desde ahí cuentan las 48 horas que exige Fortnite. Apenas se cumplan te enviamos ${what}. _No tienes que hacer nada más._`,
        waiting_friendship: `🤝 *Ya somos amigos en Fortnite.* ${many ? 'Tus regalos salen solos' : `${what} sale solo`} cuando se cumplan las 48 horas${readyAt ? `: *${limaWhen(readyAt, L)}* (hora de Perú)` : ''}. _No tienes que hacer nada más._`,
        unavailable: `🎁 Ya somos amigos en Fortnite, pero en este momento no podemos enviarte ${what}. Te ${many ? 'los' : 'lo'} enviamos apenas se pueda y te avisamos aquí. _No tienes que hacer nada más._`,
    }[step];
}
