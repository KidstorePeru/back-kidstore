// Comprobante de pago que sube el cliente al comprar (imagen en base64 dentro del pedido).
// El navegador ya la reduce y la convierte a JPEG; aquí se valida por su contenido real
// (no por lo que diga el navegador) y se limita el tamaño.
import crypto from 'node:crypto';
import { imageSize } from './imageSize.js';

export const MAX_PROOF_BYTES = 3 * 1024 * 1024; // 3 MB ya decodificada
/** Medidas mínimas de la captura del pago. Un lado puede ser corto: hay quien recorta solo la franja con el monto y la
 *  operación, y la web achica las capturas muy largas. */
export const MIN_PROOF_SIDES = [200, 100];
/** Medidas máximas de cualquier imagen. La web nunca manda más de unos 6 megapíxeles; una de miles de millones pesa casi
 *  nada, pero al abrirla deja sin memoria al navegador del equipo. */
const MAX_PIXELS = 40_000_000, MAX_SIDE = 20_000;

const TYPES = [
    { type: 'image/jpeg', ext: 'jpg',  test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
    { type: 'image/png',  ext: 'png',  test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
    { type: 'image/webp', ext: 'webp', test: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
];

/**
 * @param {{ data?: string }} proof
 * @param {{ sides?: number[] }} [min] medidas mínimas (lado largo y lado corto), solo para la captura del pago
 * @returns {{ buffer: Buffer, type: string, ext: string } | { error: string }}
 */
export function parseProof(proof, { sides } = {}) {
    const data = typeof proof?.data === 'string' ? proof.data.replace(/^data:[^;]+;base64,/, '') : '';
    if (!data || !/^[A-Za-z0-9+/=\s]+$/.test(data)) return { error: 'El comprobante no es una imagen válida.' };
    // base64 ocupa ~4/3: se descarta antes de decodificar si es demasiado grande.
    if (data.length > Math.ceil(MAX_PROOF_BYTES * 4 / 3) + 16) return { error: 'La imagen del comprobante es demasiado grande (máximo 3 MB).' };
    const buffer = Buffer.from(data, 'base64');
    if (buffer.length < 100 || buffer.length > MAX_PROOF_BYTES) return { error: 'La imagen del comprobante no es válida.' };
    const kind = TYPES.find((t) => t.test(buffer));
    if (!kind) return { error: 'El comprobante debe ser una imagen (JPG, PNG o WEBP).' };
    const size = imageSize(buffer, kind.type);
    if (!size) return { error: 'No pudimos abrir tu captura: súbela de nuevo o hazle otra captura de pantalla.' };
    if (Math.max(size.width, size.height) > MAX_SIDE || size.width * size.height > MAX_PIXELS) {
        return { error: 'Esa imagen mide demasiado: hazle una captura de pantalla y sube esa.' };
    }
    if (sides && (Math.max(size.width, size.height) < sides[0] || Math.min(size.width, size.height) < sides[1])) {
        return { error: 'Tu captura es muy pequeña y no se puede leer: sube la imagen completa del pago.' };
    }
    return { buffer, type: kind.type, ext: kind.ext };
}

/** Huella de la imagen: la misma captura en dos pedidos da la misma. */
export const proofHash = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

/** Clave del archivo: comprobantes/AAAA/MM/<aleatorio>.<ext> (sin datos del cliente). */
export function proofKey(ext) {
    const d = new Date();
    const month = String(d.getUTCMonth() + 1).padStart(2, '0');
    return `comprobantes/${d.getUTCFullYear()}/${month}/${crypto.randomBytes(16).toString('hex')}.${ext}`;
}

/** Código para que el cliente siga su pedido sin cuenta (/mi-pedido?c=…). */
export const newAccessToken = () => crypto.randomBytes(18).toString('base64url');

// ── Qué pedidos exigen comprobante ─────────────────────────────────────────────
// Productos con flujo de comprobante + chat. Cada uno tiene un interruptor en el panel (site_config = true):
// Fortnite, uno por grupo (pavos, paquetes, pases + Club y regalos de la tienda); el resto de juegos, uno por
// juego (`flow:comprobante:<juego>`). Desde el 2026-12-07 TODOS los pedidos se completan en la web: un
// interruptor que no existe en la base de datos cuenta como ENCENDIDO (solo se apaga a propósito en el panel).
// Mismo criterio en el front: src/lib/paymentProof.ts (añadir ahí también cada grupo o producto nuevo).

/** Paquetes de Wild Rift (sus slugs no siguen un patrón: añadir aquí y en el front los nuevos). */
export const WR_BUNDLES = ['regalo-estelacornio', 'bendicion-celestial'];
/**
 * Pases de Fortnite y de Pokémon GO. Van en lista porque otros juegos también usan "pase-…"
 * (Honkai: pase-expreso, Wuthering Waves: pase-mensual) y no deben tratarse como Fortnite.
 * Añadir aquí y en el front cada pase nuevo.
 * pase-og y pase-musical ya no se venden: siguen aquí por los pedidos anteriores.
 */
export const FN_PASES = ['pase-batalla', 'pase-og', 'pase-musical', 'pase-lego'];
export const PGO_PASES = ['pase-go-deluxe', 'pase-go-deluxe-plus', 'pase-iniciacion'];

/** Juegos fuera de Fortnite: nombre para los textos. Cada uno tiene su interruptor `flow:comprobante:<clave>`. */
export const GAMES = {
    wildrift: 'Wild Rift',
    marvelrivals: 'Marvel Rivals',
    pokemongo: 'Pokémon GO',
    genshin: 'Genshin Impact',
    hsr: 'Honkai: Star Rail',
    zzz: 'Zenless Zone Zero',
    wuwa: 'Wuthering Waves',
    hok: 'Honor of Kings',
    freefire: 'Free Fire',
    bloodstrike: 'Blood Strike',
    mlbb: 'Mobile Legends',
    stumbleguys: 'Stumble Guys',
    tft: 'Teamfight Tactics',
    lol: 'League of Legends',
    brawl: 'Brawl Stars',
    rocketleague: 'Rocket League',
    roblox: 'Roblox',
    discord: 'Discord',
    tiktok: 'TikTok',
};

/**
 * Grupos de productos. `game`: juego (sin juego = Fortnite). `mode`: cómo se entrega sin acceso a la cuenta
 *   'uid'    se recarga con su UID / ID de jugador
 *   'user'   Robux con solo su usuario de Roblox (proveedor; lib/autoProducts.js)
 *   'pass'   Robux comprándole un Gamepass (Roblox se los acredita unos 5 días después)
 *   'group'  Robux desde nuestro grupo de Roblox a su usuario
 *   'key'    le enviamos un código o link de activación por el chat (prueba de Discord Nitro: link)
 *   'server' se aplica a su servidor de Discord (enlace de invitación)
 *   'qr'     TikTok: el cliente aprueba con un QR una sesión en su cuenta (lib/tiktok.js). Nunca su contraseña
 * Sin `mode`: entramos a su cuenta (con el acceso que envía por el botón seguro del chat).
 */
const GROUPS = [
    { id: 'pavos', test: /^pavos-\d+$/ },
    { id: 'paquetes', test: /^(pack-[a-z0-9-]+|[a-z0-9-]+-pack)$/ },
    { id: 'club', test: /^club-(turquia|xbox)$/ },
    { id: 'pases', list: FN_PASES },
    // Regalos de la tienda diaria de Fortnite: el carrito guarda el código de oferta de Epic ("v2:/<hex>").
    { id: 'fntienda', test: /^v2:\/[0-9a-f]+$/i },
    { id: 'wrcores', game: 'wildrift', test: /^wild-cores-\d+$/ },
    { id: 'wrpaquetes', game: 'wildrift', list: WR_BUNDLES },
    { id: 'mrlattices', game: 'marvelrivals', test: /^lattices-\d+$/, mode: 'uid' },
    { id: 'pgocoins', game: 'pokemongo', test: /^pokecoins-\d+$/ },
    { id: 'pgopases', game: 'pokemongo', list: PGO_PASES },
    { id: 'pgoentradas', game: 'pokemongo', test: /^entrada-[a-z0-9-]+$/ },
    { id: 'gicristales', game: 'genshin', test: /^cristales-\d+$/ },
    { id: 'gicrononucleos', game: 'genshin', test: /^crononucleos-\d+$/ },
    { id: 'giwelkin', game: 'genshin', list: ['bendicion-welkin'] },
    { id: 'hsresquirlas', game: 'hsr', test: /^esquirla-\d+$/ },
    { id: 'hsrpase', game: 'hsr', list: ['pase-expreso'] },
    { id: 'zzzfotogramas', game: 'zzz', test: /^fotogramas-\d+$/ },
    { id: 'zzzpase', game: 'zzz', list: ['inter-knot-membership'] },
    // Wuthering Waves: el carrito guarda el método en el slug (lunita-300-cuenta / lunita-300-uid).
    { id: 'wwlunita', game: 'wuwa', test: /^lunita-\d+-cuenta$/ },
    { id: 'wwpase', game: 'wuwa', list: ['pase-mensual-cuenta'] },
    { id: 'wwlunitauid', game: 'wuwa', test: /^lunita-\d+-uid$/, mode: 'uid' },
    { id: 'wwpaseuid', game: 'wuwa', list: ['pase-mensual-uid'], mode: 'uid' },
    { id: 'hoktokens', game: 'hok', test: /^tokens-\d+$/, mode: 'uid' },
    { id: 'ffdiamantes', game: 'freefire', test: /^ff-\d+-diamantes$/, mode: 'uid' },
    { id: 'ffbooyah', game: 'freefire', list: ['ff-pase-booyah'], mode: 'uid' },
    { id: 'fftarjetas', game: 'freefire', test: /^ff-tarjeta-(semanal|mensual)$/, mode: 'uid' },
    { id: 'bsoro', game: 'bloodstrike', test: /^bs-\d+-oro$/, mode: 'uid' },
    { id: 'mldiamantes', game: 'mlbb', test: /^ml-\d+-diamantes$/, mode: 'uid' },
    { id: 'mlsemanal', game: 'mlbb', list: ['ml-pase-semanal'], mode: 'uid' },
    { id: 'sggemas', game: 'stumbleguys', test: /^sg-\d+-gemas$/, mode: 'uid' },
    { id: 'tftcoins', game: 'tft', test: /^tft-coins-\d+$/ },
    { id: 'lolrp', game: 'lol', test: /^lol-\d+-rp$/ },
    { id: 'brgemas', game: 'brawl', test: /^brawl-\d+-gemas$/ },
    { id: 'brpases', game: 'brawl', list: ['brawl-pass', 'brawl-pass-plus', 'brawl-cup-pro-pass'] },
    { id: 'rlcreditos', game: 'rocketleague', test: /^creditos-\d+$/ },
    { id: 'rbxusuario', game: 'roblox', test: /^usuario-\d+-robux$/, mode: 'user' },
    { id: 'rbxpass', game: 'roblox', test: /^gamepass-\d+$/, mode: 'pass' },
    { id: 'rbxrobux', game: 'roblox', test: /^cuenta-\d+-robux$/ },
    { id: 'rbxplus', game: 'roblox', test: /^roblox-plus(-\d+)?$/ },
    { id: 'rbxgrupo', game: 'roblox', test: /^grupo-\d+-robux$/, mode: 'group' },
    { id: 'dcnitro', game: 'discord', list: ['discord-nitro-boost-mensual', 'discord-nitro-boost-1-ano'] },
    { id: 'dcprueba', game: 'discord', list: ['discord-nitro-boost-3-meses'], mode: 'key' },
    { id: 'dcmejoras', game: 'discord', test: /^discord-mejoras-[a-z0-9-]+$/, mode: 'server' },
    { id: 'ttmonedas', game: 'tiktok', test: /^tiktok-\d+-monedas$/, mode: 'qr' },
];
const BY_ID = Object.fromEntries(GROUPS.map((g) => [g.id, g]));

export const PROOF_FLOW_KEY = 'flow:comprobante'; // pavos (el primero; se mantiene el nombre)
export const PROOF_FLOW_KEYS = {
    pavos: PROOF_FLOW_KEY,
    paquetes: 'flow:comprobante:paquetes',
    pases: 'flow:comprobante:pases',
    tienda: 'flow:comprobante:tienda', // regalos de la tienda diaria de Fortnite
    ...Object.fromEntries(Object.keys(GAMES).map((g) => [g, `flow:comprobante:${g}`])),
};

/**
 * Región Ucrania (dic 2026): "pavos-800-ua" = 800 pavos para una cuenta con región Ucrania (se compran
 * en UAH). Mismo producto que el global: mismo grupo, juego y entrega. Igual en el front.
 */
export const isUkraineItem = (productId) => /-ua$/.test(String(productId || ''));
export const baseProductId = (productId) => String(productId || '').replace(/-ua$/, '');

/** Grupo del producto ('pavos', 'wrcores', 'hoktokens'…) o null (sin este flujo). */
export function productGroup(productId) {
    const id = baseProductId(productId);
    const g = GROUPS.find((x) => (x.list ? x.list.includes(id) : x.test.test(id)));
    return g ? g.id : null;
}

/** Región de un producto de Fortnite que se vende por región (pavos y paquetes): 'global' | 'ua' | null. Igual en el front. */
export function fnRegion(productId) {
    const g = productGroup(productId);
    return g === 'pavos' || g === 'paquetes' ? (isUkraineItem(productId) ? 'ua' : 'global') : null;
}
/** Nombre con su región para los avisos al equipo: «800 V-Bucks · Global» (el de Ucrania ya la trae casi siempre). */
export function nameWithRegion({ id, name }) {
    const r = fnRegion(id);
    if (!name || !r || (r === 'ua' ? /ucrania|ukraine/i : /\bglobal\b/i).test(name)) return name;
    return `${name} · ${r === 'ua' ? 'Región Ucrania' : 'Global'}`;
}

/** «Global + Ucrania» si un pedido mezcla las dos regiones; si no, "". */
export const mixedRegions = (items) => new Set(items.map((i) => fnRegion(i.id)).filter(Boolean)).size > 1 ? 'Global + Ucrania' : '';

const groupOf = (id) => BY_ID[productGroup(id)];
/** Juego del producto fuera de Fortnite (clave de GAMES) o undefined. */
export const gameOf = (id) => groupOf(id)?.game;
/** Mobile Legends pide además su Zone ID, que se guarda en el dato `server`: en los avisos no se llama «Servidor». Igual en el front. */
export const usesZone = (id) => gameOf(id) === 'mlbb';
/** Cómo se entrega sin acceso ('uid' | 'user' | 'pass' | 'group' | 'key' | 'server') o undefined si entramos a su cuenta. */
const modeOf = (id) => groupOf(id)?.mode;

/** Interruptor que manda en ese producto (null = ninguno). */
export function proofFlowKeyFor(productId) {
    const g = groupOf(productId);
    if (!g) return null;
    if (g.game) return PROOF_FLOW_KEYS[g.game];
    if (g.id === 'club') return PROOF_FLOW_KEYS.pases;
    if (g.id === 'fntienda') return PROOF_FLOW_KEYS.tienda;
    return PROOF_FLOW_KEYS[g.id];
}

export const itemNeedsProof = (productId) => proofFlowKeyFor(productId) !== null;

/** Juegos con acceso a la cuenta en el pedido, para los textos (p. ej. ['Fortnite', 'Wild Rift']). */
export function accessGames(productIds = []) {
    const ids = productIds.map(String).filter((id) => !modeOf(id));
    const games = new Set(ids.map((id) => gameOf(id) || 'fortnite'));
    return [games.has('fortnite') && 'Fortnite', ...Object.keys(GAMES).filter((g) => games.has(g)).map((g) => GAMES[g])].filter(Boolean);
}

/** Grupos que se entregan como regalo dentro de Fortnite (amistad de 48 h con un bot, sin contraseña). */
const GIFT_GROUPS = ['pases', 'fntienda'];

/**
 * Cómo se entrega el pedido:
 *  - 'gift'      pases y regalos de la tienda de Fortnite: regalo dentro del juego (amistad de 48 h en Epic), sin acceso
 *  - 'xbox'      Club vía Xbox: entramos a su cuenta de Xbox
 *  - 'access'    resto de Fortnite: entramos a su cuenta de Epic (o con la que inicia sesión)
 *  - '<juego>'   un solo juego con acceso (clave de GAMES: 'wildrift', 'pokemongo', 'genshin'…)
 *  - 'multi'     varios juegos con acceso en el mismo pedido: una cuenta de cada juego
 *  - 'uid'       nada con acceso: UID, ID de jugador, grupo de Roblox, código o servidor de Discord
 * Lo que va sin acceso no cambia cómo se entrega lo demás de un pedido mixto.
 */
export function deliveryKind(productIds = []) {
    const all = productIds.map(String);
    const ids = all.filter((id) => !modeOf(id));
    if (all.length && !ids.length) return 'uid';
    if (ids.length && ids.every((id) => GIFT_GROUPS.includes(productGroup(id)))) return 'gift';
    const games = new Set(ids.map((id) => gameOf(id) || 'fortnite'));
    if (games.size > 1) return 'multi';
    const [g] = games;
    if (g && g !== 'fortnite') return g;
    if (ids.includes('club-xbox')) return 'xbox';
    return 'access';
}

const FN_GROUPS = ['pavos', 'paquetes', 'club', 'pases', 'fntienda'];

/**
 * Al entregar, a qué parte de la web automática (kidstoreperu.net) invita el correo: 'gift' (regalo de la tienda: ya
 * es amigo de uno de nuestros bots, los mismos de esa web), 'pavos', 'packs', 'club' o null (ninguna: pases solos,
 * otros juegos o cuentas de región Ucrania). Igual en el front: lib/paymentProof.ts.
 */
export function netInviteKind(productIds = []) {
    const groups = productIds.map((id) => productGroup(id));
    if (productIds.some(isUkraineItem) || !groups.every((g) => FN_GROUPS.includes(g))) return null;
    if (groups.includes('pavos')) return 'pavos';
    if (groups.includes('paquetes')) return 'packs';
    if (groups.includes('club')) return 'club';
    return groups.includes('fntienda') ? 'gift' : null;
}

/** Todas las formas de entrega sin acceso que lleva el pedido, sin repetir (también si además hay productos con acceso). */
export const directModes = (productIds = []) => [...new Set(productIds.map(modeOf).filter(Boolean))];
/** En los pedidos sin acceso ('uid'): cómo se entrega ('uid' | 'user' | 'pass' | 'group' | 'key' | 'server'), o 'mixed'
 *  si lleva varias: ninguna habla por las demás (ver directModes). */
export function directMode(productIds = []) {
    const m = directModes(productIds);
    return m.length > 1 ? 'mixed' : m[0] || null;
}

/** ¿Hay que pedirle el acceso a su cuenta? (no en regalos ni en entregas sin acceso) */
export const needsAccess = (kind) => kind !== 'gift' && kind !== 'uid';

/** Cómo se entra a lo que pide una cuenta, sin contar lo demás del pedido: Brawl Stars con un regalo de Fortnite es «brawl»,
 *  no «multi», porque solo se pide la cuenta de Brawl Stars. Si nada pide cuenta, lo mismo que deliveryKind. */
export function askedKind(ids) {
    const own = ids.filter((id) => needsAccess(deliveryKind([id])));
    return deliveryKind(own.length ? own : ids);
}

/** Juegos a los que se entra con el correo y un código que llega en ese momento (Supercell ID): no existe contraseña y nunca
 *  se pide. Vale con la clave de un juego o con la forma de entrega del pedido. Igual en el front: lib/paymentProof.ts. */
export const codeLogin = (kind) => kind === 'brawl';

/** Club de Fortnite Global: se puede activar con un código (ver lib/club.js). */
export const CLUB_CODE_PRODUCT = 'club-turquia';

/**
 * ¿El cliente puede elegir cómo activar el Club (con un código o con su cuenta)? Solo si el Club Global
 * es lo único del pedido que necesita entrar a su cuenta (lo que va por UID, código o grupo no cuenta).
 * Con pavos, pases u otro producto de su cuenta se sigue pidiendo el acceso (el equipo igual puede
 * enviarle un código desde el panel).
 */
export function clubCodeOption(productIds = []) {
    const ids = productIds.map(String).filter((id) => !modeOf(id));
    return ids.length > 0 && ids.every((id) => id === CLUB_CODE_PRODUCT);
}

/** Grupo del pedido completo: el de sus productos si todos son del mismo, o 'mixed'. */
export function orderGroup(productIds = []) {
    const groups = [...new Set(productIds.map(productGroup))];
    return groups.length === 1 && groups[0] ? groups[0] : 'mixed';
}
