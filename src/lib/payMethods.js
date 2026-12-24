// Formas de pago que ofrece la web y su moneda (front: checkout → «currency»). Lista cerrada: el método llega por la API
// pública y sale en el panel y en los correos.
export const PAY_METHODS = {
    yape: { name: 'Yape', currency: 'PEN' },
    plin: { name: 'Plin', currency: 'PEN' },
    transferencia: { name: 'Transferencia', nameEN: 'Bank transfer', currency: 'PEN' },
    paypal: { name: 'PayPal', currency: 'USD' },
    binance: { name: 'Binance Pay', currency: 'USD' },
};

/** Código de la lista ('yape'…) o null. */
export const payMethod = (raw) => {
    const id = String(raw ?? '').trim().toLowerCase();
    return Object.hasOwn(PAY_METHODS, id) ? id : null;
};

/** Nombre para los correos. Un pedido antiguo con otro método sale tal cual. */
export const payMethodName = (raw, lang = 'ES') => {
    const m = PAY_METHODS[payMethod(raw)];
    return m ? (lang === 'EN' && m.nameEN) || m.name : String(raw || '—').slice(0, 50);
};
