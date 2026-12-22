// Qué productos de la tienda se pueden entregar solos con el ID del jugador (dic 2026).
// Reglas del usuario: solo lo que el proveedor entrega de forma automática (lo que su equipo hace a mano, no entra), y
// Fortnite, Wild Rift, Pokémon GO, Genshin, Wuthering Waves, Honkai: Star Rail, Zenless Zone Zero y TFT no se tocan.
// Para sumar un juego: agregarlo aquí (y su comprobación en el front: components/purchase/PlayerCheck.tsx).
import { GAMEPASS_API } from './eyadGamepass.js';

const INVISIBLE = /[\u200b-\u200f\u2060\ufeff]/g; // se cuelan al copiar y pegar

/** ID del jugador: solo números (sin espacios ni guiones que se cuelan al copiar). null = no es válido. */
export function cleanUid(raw) {
    const s = String(raw ?? '').replace(INVISIBLE, '').replace(/[\s.-]/g, '');
    return /^\d{4,20}$/.test(s) ? s : null;
}

/** Usuario de Roblox, con o sin @: 3 a 20 letras o números y como mucho un guion bajo en medio. Un espacio o un acento
 *  delatan el nombre para mostrar, que no sirve. */
export function cleanRobloxUser(raw) {
    const s = String(raw ?? '').replace(INVISIBLE, '').trim().replace(/^@\s*/, '');
    return /^(?=.{3,20}$)[a-z0-9]+(_[a-z0-9]+)?$/i.test(s) ? s : null;
}

/** Enlace de un Gamepass → «123456789», o «987654 123456789» (juego y pase) si es el del Creator Dashboard, que sirve
 *  también con el juego privado. */
export function cleanGamepass(raw) {
    const s = String(raw ?? '').replace(INVISIBLE, '').trim();
    if (/^([1-9]\d{3,17} )?[1-9]\d{4,17}$/.test(s)) return s;
    let u;
    try { u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`); } catch { return null; }
    if (!/^((www|web|m|create)\.)?roblox\.com$/.test(u.hostname) || u.port || u.username) return null;
    const pass = u.pathname.match(/^(?:\/[a-z-]{2,7})?\/game-pass(?:es)?\/([1-9]\d{4,17})(?:\/|$)/i);
    if (pass) return pass[1];
    const own = u.pathname.match(/^\/dashboard\/creations\/experiences\/([1-9]\d{3,17})\/passes\/([1-9]\d{4,17})(?:\/|$)/i);
    return own ? `${own[1]} ${own[2]}` : null;
}

/** Todas las cantidades de Robux que el proveedor envía con solo el usuario: de 10 en 10 hasta 100 y de 100 en 100 hasta
 *  5.000. Las mismas que vende la tienda (front: src/data/roblox.ts). */
const ROBUX = [...Array.from({ length: 10 }, (_, i) => (i + 1) * 10), ...Array.from({ length: 49 }, (_, i) => (i + 2) * 100)];

/** `api` = juego en EyadStore. `total` = lo que recibe el cliente, con el bono de siempre (no el de primera compra).
 *  Los que no van por UID: `field` = dónde guarda la tienda ese dato, `clean` = cómo se limpia, `idRule` = cómo debe ser,
 *  `missing` = qué decir si no existe, `failHint` = qué hacer si la compra falla.
 *  `aside` = apartado por ahora: no sale en el panel (ni se leen sus precios) mientras siga apagado. */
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
    roblox: {
        name: 'Roblox (solo con el usuario)', api: 'roblox_username', unit: 'robux',
        idLabel: 'usuario de Roblox', idRule: 'debe ser el usuario, no el nombre para mostrar: letras y números, sin espacios',
        field: 'gameName', clean: cleanRobloxUser, missing: 'No existe una cuenta de Roblox con el usuario',
        failHint: 'Puede ser porque la cuenta es nueva o llegó a su límite para recibir Robux: ofrécele cargarlos entrando a su cuenta con «Pasar a Vía Cuenta».',
        products: ROBUX.map((n) => ({ slug: `usuario-${n}-robux`, label: `${n} Robux`, total: n })),
    },
    robloxpass: {
        name: 'Roblox (por Gamepass)', api: GAMEPASS_API, unit: 'robux', aside: true,
        idLabel: 'enlace del Gamepass', idRule: 'debe ser el enlace de un Gamepass de roblox.com',
        field: 'link', clean: cleanGamepass,
        products: [500, 1000, 2000, 5000].map((n) => ({ slug: `gamepass-${n}`, label: `${n} Robux`, total: n })),
    },
};

/** Producto automatizable o null. */
export function autoProduct(productId) {
    for (const [game, g] of Object.entries(AUTO_GAMES)) {
        const p = g.products.find((x) => x.slug === productId);
        if (p) return { game, ...p };
    }
    return null;
}

/** Dónde guarda la tienda el ID del jugador de ese juego (details y form_data del pedido). */
export const idField = (game) => AUTO_GAMES[game].field || 'uid';
/** El ID limpio, como lo pide el proveedor; null = no es válido. */
export const cleanId = (game, raw) => (AUTO_GAMES[game].clean || cleanUid)(raw);
/** «el UID no es válido: solo lleva números». */
export const badId = (game) => `${AUTO_GAMES[game].idLabel} no es válido: ${AUTO_GAMES[game].idRule || 'solo lleva números'}.`;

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
