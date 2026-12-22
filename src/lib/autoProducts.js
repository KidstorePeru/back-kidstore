// Qué productos de la tienda se pueden entregar solos con el ID del jugador (dic 2026).
// Regla del usuario: solo lo que el proveedor entrega de forma automática; lo que su equipo hace a mano, no entra.
// Para sumar un juego: agregarlo aquí (y su comprobación del ID en el front: components/purchase/PlayerCheck.tsx).

/** `api` = juego en EyadStore. `total` = lo que recibe el cliente, con el bono de siempre (no el de primera compra). */
export const AUTO_GAMES = {
    marvelrivals: {
        name: 'Marvel Rivals', api: 'marvel_rivals', idLabel: 'UID', unit: 'lattices?',
        products: [100, 500, 1000, 2180, 5680, 11680].map((n) => ({ slug: `lattices-${n}`, label: `${n} Lattices`, total: n })),
    },
    hok: {
        name: 'Honor of Kings', api: 'hok', idLabel: 'ID de jugador', unit: 'tokens?',
        products: [[80], [240], [400], [560], [800, 30], [1200, 45], [2400, 108], [4000, 180], [8000, 360]]
            .map(([n, bonus = 0]) => ({ slug: `tokens-${n}`, label: `${n}${bonus ? ` + ${bonus}` : ''} Tokens`, total: n + bonus })),
    },
    wuwa: {
        name: 'Wuthering Waves (por UID)', api: 'wuthering', idLabel: 'UID', unit: 'lunites?',
        servers: { america: ['américa', 'america'], europe: ['europa', 'europe'], asia: ['asia'], sea: ['sea'] },
        products: [
            ...[[60], [300, 30], [980, 110], [1980, 260], [3280, 600], [6480, 1600]]
                .map(([n, bonus = 0]) => ({ slug: `lunita-${n}-uid`, label: `${n}${bonus ? ` + ${bonus}` : ''} Lunita`, total: n + bonus })),
            { slug: 'pase-mensual-uid', label: 'Suscripción Mensual', named: /^lunites? subscription$/i },
        ],
    },
};

const BY_SLUG = new Map(Object.entries(AUTO_GAMES).flatMap(([game, g]) => g.products.map((p) => [p.slug, { game, ...p }])));

/** Producto automatizable o null. */
export const autoProduct = (productId) => BY_SLUG.get(String(productId || '')) || null;

/** ID del jugador: solo números (sin espacios ni guiones que se cuelan al copiar). null = no es válido. */
export function cleanUid(raw) {
    const s = String(raw ?? '').replace(/[\s\u200b-\u200f\u2060\ufeff.-]/g, '');
    return /^\d{4,20}$/.test(s) ? s : null;
}

/** Servidor elegido en la tienda («América») → el del proveedor. undefined = el juego no lo pide; null = falta o no vale. */
export function serverId(game, label) {
    const servers = AUTO_GAMES[game]?.servers;
    if (!servers) return undefined;
    const v = String(label ?? '').trim().toLowerCase();
    return Object.keys(servers).find((id) => servers[id].includes(v)) ?? null;
}

const num = (s) => Number(String(s).replace(/[.,\s]/g, ''));

/**
 * Paquete del proveedor que corresponde a un producto nuestro. Solo acepta el nombre limpio («330 Lunites»,
 * «300 + 30 Lunites»): lo que trae notas, región o «variant» no se propone. Es una propuesta: la confirma el admin.
 */
export function suggestPackage(product, packages = []) {
    const g = AUTO_GAMES[product?.game];
    if (!g) return null;
    const re = new RegExp(`^(\\d[\\d.,]*)(?:\\s*\\+\\s*(\\d[\\d.,]*))?\\s*${g.unit}$`, 'i');
    const fits = packages.filter((p) => {
        if (/manual/i.test(p.fulfillment || '')) return false; // solo lo automático
        const name = String(p.name || '').trim();
        if (product.named) return product.named.test(name);
        const m = name.match(re);
        // «300 + 300» (bono de primera compra) suma otra cosa: no cuadra con el total y se descarta solo.
        return !!m && num(m[1]) + (m[2] ? num(m[2]) : 0) === product.total;
    });
    return fits.sort((a, b) => (b.available !== false) - (a.available !== false) || a.price_usd - b.price_usd)[0] || null;
}

/** ¿El paquete guardado sigue siendo el mismo? Su código es fijo por cantidad, pero el nombre puede cambiar de
 *  ortografía («330 Lunites» → «330 Lunite»): vale si el nombre es igual o si todavía cuadra con lo que vendemos. */
export const samePackage = (product, live, savedName) =>
    !!live && (live.name === savedName || !!suggestPackage(product, [live]));

/**
 * Lo máximo que se puede pagar al proveedor por una unidad, según lo que pagó el cliente: así un precio alterado en
 * el pedido o una subida del proveedor nunca termina en una venta a pérdida.
 * En dólares el total ya trae su propia conversión: se reparte entre los productos según su precio, y con PayPal se
 * cuenta lo que de verdad queda después de su comisión (5.4 % + $0.30, la misma que cobra la web al pagar).
 */
export function maxCostUsd({ price, currency, total, sum, rate, minMargin, method = '' }) {
    const p = Number(price), r = Number(rate);
    if (!(p > 0) || !(r > 0)) return 0;
    const pen = p / r;
    const net = String(method).toLowerCase() === 'paypal' ? Number(total) * 0.946 - 0.30 : Number(total);
    const paid = currency === 'USD' ? Math.min(pen, sum > 0 ? net * (p / sum) : 0) : pen;
    return Math.max(0, Math.floor(paid * (1 - minMargin) * 100) / 100);
}
