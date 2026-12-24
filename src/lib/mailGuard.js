// Freno de correos al cliente. El correo de un pedido lo escribe quien compra y nadie ha comprobado que sea suyo: sin tope,
// cualquiera podría llenarle la bandeja a otra persona con correos nuestros. Al llegar al tope se deja de escribir a esa
// dirección, pero el pedido se guarda igual (puede ser alguien que ya pagó).
const HOUR = 3600_000, DAY = 24 * HOUR;

/** La misma bandeja escrita de otra forma: mayúsculas, «+algo» y, en Gmail, puntos. */
export function mailbox(email) {
    const [user = '', host = ''] = String(email || '').trim().toLowerCase().split('@');
    const base = user.split('+')[0];
    return host === 'gmail.com' || host === 'googlemail.com' ? `${base.replace(/\./g, '')}@gmail.com` : `${base}@${host}`;
}

/** Contador por bandeja, en memoria. `rules`: [cuántos, en cuánto tiempo][]. take() apunta uno si cabe. */
export function mailCounter(rules) {
    const sent = new Map(); // bandeja -> instantes
    const longest = Math.max(...rules.map((r) => r[1]));
    setInterval(() => { const now = Date.now(); for (const [k, t] of sent) if (now - t[t.length - 1] > longest) sent.delete(k); }, HOUR).unref();
    return (email, { times = 1, now = Date.now() } = {}) => {
        const key = mailbox(email);
        const list = (sent.get(key) || []).filter((t) => now - t < longest);
        if (rules.some(([max, ms]) => list.filter((t) => now - t < ms).length >= max * times)) return false;
        list.push(now);
        sent.set(key, list);
        return true;
    };
}

/** Correos de «recibimos tu pedido»: 5 por hora y 10 al día (cuatro veces más si compró con la sesión de ese correo). */
const orderMail = mailCounter([[5, HOUR], [10, DAY]]);
export const takeOrderMail = (email, { own = false } = {}) => orderMail(email, { times: own ? 4 : 1 });

/** «Perdí el enlace de mi pedido»: uno cada 5 min y 5 al día. */
export const takeLinksMail = mailCounter([[1, 5 * 60_000], [5, DAY]]);
