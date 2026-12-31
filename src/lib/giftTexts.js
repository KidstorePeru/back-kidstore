// Lo que se le escribe al cliente en el chat mientras su regalo de la tienda de Fortnite espera (lib/gifts.js). Un mensaje
// por paso. Las horas van exactas y en hora de Perú: «en 30 h» ya no sería cierto cuando lo lea.
import { BOTS, ENOUGH_BOTS } from './bots.js';
import { bold, lit } from './chatFormat.js';
import { limaWhen } from './giftRules.js';

const BOTS_PAGE = 'https://www.kidstoreperu.com/games/fortnite?tab=bots';
const join = (list, and) => (list.length < 2 ? list[0] ?? '' : `${list.slice(0, -1).join(', ')} ${and} ${list.at(-1)}`);

/** «de *hoy a las…*», pero «*del domingo…*». */
const beforeEs = (when) => (when.startsWith('el ') ? `*del ${when.slice(3)}*` : `de *${when}*`);

/** Tiene pocos de nuestros bots: se le recomienda agregar más. «» si ya tiene bastantes, o no se sabe cuántos. */
export function botsTip(added, EN) {
    if (!(added > 0) || added >= ENOUGH_BOTS) return '';
    return (EN ? `💡 You${added > 1 ? '' : ' only'} have *${added} of our ${BOTS} bots*. Add several more: after 48 hours, if one can't send it, another will 👇`
        : `💡 ${added > 1 ? 'Tienes' : 'Solo tienes'} *${added} de nuestros ${BOTS} bots*. Agrega varios más: pasadas 48 horas, si uno no puede, otro te lo envía 👇`) + `\n${BOTS_PAGE}`;
}

const BOT = {
    ES: [['el bot que agregaste', 'los bots que agregaste'], ['el bot que cumplió sus 48 horas', 'los bots que cumplieron sus 48 horas']],
    EN: [['the bot you added', 'the bots you added'], ['the bot past its 48 hours', 'the bots past their 48 hours']],
};
/** Ya somos amigos y todavía no sale: por qué, sin hablar de pavos ni de cuentas desconectadas (eso es del equipo).
 *  slots: sus bots ya usaron los 5 regalos que Fortnite deja cada 24 horas (readyAt: cuándo se libera otro) · young: antes
 *  que eso, otro de los que agregó cumple sus 48 horas (readyAt) · late: se libera
 *  cuando el objeto ya no estará en la tienda · owner: le toca al equipo · other: el panel no dijo por qué.
 *  again: ya se le había dado una hora y pasó · bots: los que ya cumplieron las 48 h · added: todos los que agregó ·
 *  part: va en el aviso de lo que ya se envió («Falta X»). */
function waitText(EN, { many, what, left, bots, added, why, readyAt, again, part }) {
    const n = (bots || added) > 1 ? 1 : 0, bot = BOT[EN ? 'EN' : 'ES'][added > bots && bots > 0 ? 1 : 0][n], when = readyAt ? limaWhen(readyAt, EN ? 'EN' : 'ES') : '';
    const line = part ? (EN ? `Still to go: ${left}.` : `${many ? 'Faltan' : 'Falta'} ${left}.`)
        : EN ? `*${many ? 'Your gifts are' : 'Your gift is'} still in line.*` : `*${many ? 'Tus regalos siguen' : 'Tu regalo sigue'} en la cola.*`;
    const tip = again ? '' : botsTip(added, EN), end = tip ? `\n\n${tip}` : EN ? " _You don't need to do anything else._" : ' _No tienes que hacer nada más._';
    const full = EN ? `We have a lot of orders and ${bot} ${n ? 'have' : 'has'} no gifts left to send: Fortnite allows *5 every 24 hours* per account.`
        : `Tenemos muchos pedidos y ${bot} ya no ${n ? 'tienen' : 'tiene'} envíos: Fortnite permite *5 regalos cada 24 horas* por cuenta.`;
    if (why === 'young' && when) return EN
        ? `⏳ ${again ? `*Sorry for the wait:* ${bot}` : `${line} We have a lot of orders and ${bot}`} can't send ${many ? 'them' : 'it'} right now.\n\nAnother one you added completes its 48 hours *${when}* (Peru time), and ${many ? `${part ? 'they' : what} start going out` : `${part ? 'it' : what} can go out`} from then.${end}`
        : `⏳ ${again ? `*Disculpa la espera:* ${bot}` : `${line} Tenemos muchos pedidos y ${bot}`} no ${n ? 'pueden' : 'puede'} ${many ? 'enviarlos' : 'enviarlo'} ahora.\n\nOtro de los que agregaste cumple las suyas *${when}* (hora de Perú) y desde ahí ${many ? 'van saliendo' : 'puede salir'}${part ? '' : ` ${what}`}.${end}`;
    if (why === 'slots' && when) return EN
        ? `⏳ ${again ? `*Sorry for the wait:* ${bot} still ${n ? 'have' : 'has'} no gifts left to send (Fortnite allows 5 every 24 hours per account).` : `${line} ${full}`}\n\nAnother one frees up *${when}* (Peru time), and ${many ? `${part ? 'they' : what} start going out` : `${part ? 'it' : what} can go out`} from then.${end}`
        : `⏳ ${again ? `*Disculpa la espera:* ${bot} todavía no ${n ? 'tienen' : 'tiene'} envíos (Fortnite permite 5 regalos cada 24 horas por cuenta).` : `${line} ${full}`}\n\nSe libera otro *${when}* (hora de Perú) y desde ahí ${many ? 'van saliendo' : 'puede salir'}${part ? '' : ` ${what}`}.${end}`;
    if (why === 'late') return EN ? `⏳ ${line} ${full}\n\n${part ? (many ? 'An item' : 'It') : many ? 'An item' : what} could leave the shop before another one frees up: our team already knows and will message you here.`
        : `⏳ ${line} ${full}\n\n${many ? 'Alguno podría' : part ? 'Podría' : `${what} podría`} irse de la tienda antes de que se libere otro: nuestro equipo ya está avisado y te escribe aquí.`;
    if (why === 'owner') return EN ? `🎁 ${line} We're getting ${bot} ready to send ${part ? (many ? 'them' : 'it') : `you ${what}`}. Our team already knows: ${many ? 'they go' : 'it goes'} out as soon as it's done, and we'll let you know here.${end}`
        : `🎁 ${line} Estamos preparando ${bot} para poder ${part ? (many ? 'enviártelos' : 'enviártelo') : `enviarte ${what}`}. Nuestro equipo ya está avisado: ${many ? 'salen' : 'sale'} apenas esté listo y te avisamos aquí.${end}`;
    return EN ? `⏳ ${line} We have a lot of orders and ${bot} can't send ${part ? (many ? 'them' : 'it') : `you ${what}`} yet. ${many ? 'They go' : 'It goes'} out on ${many ? 'their' : 'its'} own as soon as possible, and we'll let you know here.${end}`
        : `⏳ ${line} Tenemos muchos pedidos y ${bot} todavía no ${n ? 'pueden' : 'puede'} ${part ? (many ? 'enviártelos' : 'enviártelo') : `enviarte ${what}`}. ${many ? 'Salen solos' : 'Sale solo'} apenas se pueda y te avisamos aquí.${end}`;
}

/** Ya tendría que haber salido y los envíos están detenidos: sin hora ni promesas, y sin contarle de quién es el problema. */
export function giftSlowText({ lang, items = [] }) {
    const EN = lang === 'EN', many = items.length !== 1, what = many ? (EN ? 'your gifts' : 'tus regalos') : bold(lit(items[0]));
    return EN ? `⏳ *Your order is taking longer than usual.* Your payment is confirmed and your order is saved: we'll send you ${what} as soon as we can and let you know here. Sorry for the wait.`
        : `⏳ *Tu pedido va a tardar más de lo normal.* Tu pago está confirmado y tu pedido está guardado: te enviamos ${what} apenas se pueda y te avisamos aquí. Disculpa la espera.`;
}

/** Ya se envió una parte: qué falta y por qué. `step`: 'unavailable' (con su `why`) o 'waiting_friendship' (con readyAt). */
export function giftLeftText(step, { lang, items = [], readyAt, why, bots, added, behind }) {
    const EN = lang === 'EN', many = items.length > 1;
    const left = many ? `*${items.length} ${EN ? 'gifts' : 'regalos'}*` : bold(lit(items[0]));
    if (step === 'unavailable') return waitText(EN, { many, left, bots, added, why, readyAt, part: true });
    const when = limaWhen(readyAt, EN ? 'EN' : 'ES'), tip = botsTip(added, EN);
    return (EN ? `⏳ Still to go: ${left}. ${many ? 'They go' : 'It goes'} out on ${many ? 'their' : 'its'} own *${when}* (Peru time)${behind ? ', when another gift frees up: Fortnite allows 5 every 24 hours per account' : `, when Fortnite's 48 hours of friendship are up`}.`
        : `⏳ ${many ? 'Faltan' : 'Falta'} ${left}. ${many ? 'Salen solos' : 'Sale solo'} *${when}* (hora de Perú)${behind ? ', cuando se libere otro envío: Fortnite permite 5 regalos cada 24 horas por cuenta' : ', al cumplirse las 48 horas de amistad que exige Fortnite'}.`) + (tip ? `\n\n${tip}` : '');
}

/** «full»: la cuenta que agregó tiene la lista de amigos llena y no lo aceptará: le toca agregar otra.
 *  @param {'not_added'|'full'|'pending_acceptance'|'waiting_friendship'|'unavailable'} step
 *  @param {{ lang?: string, items?: string[], accounts?: string[], readyAt?: string|null, leavesAt?: number|null, why?: string, again?: boolean, bots?: number, added?: number, behind?: boolean, spread?: boolean }} o
 *    leavesAt: cuándo sale de la tienda el primero de esos objetos · why, again, bots, added: ver waitText
 *    behind: a `readyAt` ya habrá cumplido las 48 h, pero recién ahí hay un envío libre (sus bots ya usaron los suyos, o los usan los que van antes) · spread: van a horas distintas, y esa es la primera */
export function giftStepText(step, { lang, items = [], accounts = [], readyAt, leavesAt, why, again, bots, added, behind, spread } = {}) {
    const EN = lang === 'EN', L = EN ? 'EN' : 'ES', many = items.length !== 1;
    // Con varios objetos no se listan todos: el mensaje es de la amistad, no del pedido.
    const what = items.length === 1 ? bold(lit(items[0])) : EN ? 'your gifts' : 'tus regalos';
    if (step === 'unavailable') return waitText(EN, { many, what, bots, added, why, readyAt, again });
    const tip = botsTip(added, EN), end = tip ? `\n\n${tip}` : EN ? " _You don't need to do anything else._" : ' _No tienes que hacer nada más._';
    const addBy = leavesAt ? leavesAt - 48 * 3600_000 : null;
    // Que las agregue todas: cada una solo envía 5 regalos cada 24 horas.
    const three = accounts.slice(0, 3).map((a) => bold(lit(a))), all = join(three, EN ? 'and' : 'y'), list = join(three, EN ? 'or' : 'o');
    const more = three.length < 2 ? '' : EN ? ` *Best to add them all:* if one can't, another will.` : ' *Mejor si agregas todas:* si una no puede, otra sí.';
    const rule = EN ? `\n\nFortnite requires *48 hours of friendship* first. Then ${many ? 'they go' : 'it goes'} out on ${many ? 'their' : 'its'} own.`
            + (addBy && addBy > Date.now() ? `\n\n⏰ Do it before *${limaWhen(addBy, L).replace(/^on /, '')}* (Peru time): later, ${many ? 'an item' : 'it'} would leave the shop before we can send it.` : '')
        : `\n\nFortnite exige *48 horas de amistad* antes de un regalo. Apenas se cumplan, ${many ? 'salen solos' : 'sale solo'}.`
            + (addBy && addBy > Date.now() ? `\n\n⏰ Hazlo antes ${beforeEs(limaWhen(addBy, L))} (hora de Perú): después, ${many ? 'alguno ' : ''}saldría de la tienda sin poder enviártelo.` : '');
    // Ya somos amigos: la hora es la del panel, que cuenta los regalos que van antes. A veces es más tarde que las 48 horas.
    const at = readyAt ? limaWhen(readyAt, L) : '', from = `*${at.replace(/^on /, '')}*`, friends = EN
        ? `🤝 *We're friends in Fortnite now.* ${many ? (spread ? 'Your gifts start going' : 'Your gifts go') : `${what} goes`} out on ${many ? 'their' : 'its'} own ${behind && at ? `${spread ? `from ${from}` : `*${at}*`} (Peru time): the 48 hours are up before that, but no gift frees up until then (Fortnite allows 5 every 24 hours per account)` : spread && at ? `from ${from} (Peru time), as the 48 hours are up` : `when the 48 hours are up${at ? `: *${at}* (Peru time)` : ''}`}.${end}`
        : `🤝 *Ya somos amigos en Fortnite.* ${many ? (spread ? 'Tus regalos van saliendo solos' : 'Tus regalos salen solos') : `${what} sale solo`} ${behind && at ? `${spread ? 'desde ' : ''}*${at}* (hora de Perú): las 48 horas se cumplen antes, pero recién ahí se libera un envío (Fortnite permite 5 cada 24 horas por cuenta)` : spread && at ? `desde *${at}* (hora de Perú), al cumplirse las 48 horas` : `cuando se cumplan las 48 horas${at ? `: *${at}* (hora de Perú)` : ''}`}.${end}`;
    if (EN) return {
        not_added: `🎁 To send you ${what}, add ${all || 'one of our accounts'} as ${three.length > 1 ? 'friends' : 'a friend'} in Fortnite.${more}${rule}`,
        full: `🤝 The account you added can't take more friends. To send you ${what}, also add ${list}.${rule}`,
        pending_acceptance: `🤝 *We got your friend request.* We accept it in a few minutes, and Fortnite's 48 hours start from there. We'll send you ${what} as soon as they're up. _You don't need to do anything else._`,
        waiting_friendship: friends,
    }[step];
    return {
        not_added: `🎁 Para enviarte ${what}, agrega como ${three.length > 1 ? 'amigos' : 'amigo'} en Fortnite a ${all || 'una de nuestras cuentas'}.${more}${rule}`,
        full: `🤝 La cuenta que agregaste ya no admite más amigos. Para enviarte ${what}, agrega también a ${list}.${rule}`,
        pending_acceptance: `🤝 *Recibimos tu solicitud de amistad.* La aceptamos en unos minutos y desde ahí cuentan las 48 horas que exige Fortnite. Apenas se cumplan te enviamos ${what}. _No tienes que hacer nada más._`,
        waiting_friendship: friends,
    }[step];
}
