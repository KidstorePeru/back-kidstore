// Comprobante de pago que sube el cliente al comprar (imagen en base64 dentro del pedido).
// El navegador ya la reduce y la convierte a JPEG; aquí se valida por su contenido real
// (no por lo que diga el navegador) y se limita el tamaño.
import crypto from 'node:crypto';

export const MAX_PROOF_BYTES = 3 * 1024 * 1024; // 3 MB ya decodificada

const TYPES = [
    { type: 'image/jpeg', ext: 'jpg',  test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
    { type: 'image/png',  ext: 'png',  test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
    { type: 'image/webp', ext: 'webp', test: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
];

/**
 * @returns {{ buffer: Buffer, type: string, ext: string } | { error: string }}
 */
export function parseProof(proof) {
    const data = typeof proof?.data === 'string' ? proof.data.replace(/^data:[^;]+;base64,/, '') : '';
    if (!data || !/^[A-Za-z0-9+/=\s]+$/.test(data)) return { error: 'El comprobante no es una imagen válida.' };
    // base64 ocupa ~4/3: se descarta antes de decodificar si es demasiado grande.
    if (data.length > Math.ceil(MAX_PROOF_BYTES * 4 / 3) + 16) return { error: 'La imagen del comprobante es demasiado grande (máximo 3 MB).' };
    const buffer = Buffer.from(data, 'base64');
    if (buffer.length < 100 || buffer.length > MAX_PROOF_BYTES) return { error: 'La imagen del comprobante no es válida.' };
    const kind = TYPES.find((t) => t.test(buffer));
    if (!kind) return { error: 'El comprobante debe ser una imagen (JPG, PNG o WEBP).' };
    return { buffer, type: kind.type, ext: kind.ext };
}

/** Clave del archivo: comprobantes/AAAA/MM/<aleatorio>.<ext> (sin datos del cliente). */
export function proofKey(ext) {
    const d = new Date();
    const month = String(d.getUTCMonth() + 1).padStart(2, '0');
    return `comprobantes/${d.getUTCFullYear()}/${month}/${crypto.randomBytes(16).toString('hex')}.${ext}`;
}

/** Código para que el cliente siga su pedido sin cuenta (/mi-pedido?c=…). */
export const newAccessToken = () => crypto.randomBytes(18).toString('base64url');

// ── Qué pedidos exigen comprobante ─────────────────────────────────────────────
// Productos con flujo de comprobante + chat, y un interruptor del panel por grupo
// (site_config = true): Fortnite pavos, paquetes y pases (pases incluye el Club de Fortnite),
// Wild Rift (Wild Cores y paquetes), Marvel Rivals (Lattices, por UID) y Pokémon GO
// (Pokémonedas, pases y entradas): un interruptor por juego fuera de Fortnite.
// Mismo criterio en el front: src/lib/paymentProof.ts.
/** Paquetes de Wild Rift (sus slugs no siguen un patrón: añadir aquí y en el front los nuevos). */
export const WR_BUNDLES = ['regalo-estelacornio', 'bendicion-celestial'];
/**
 * Pases de Fortnite y de Pokémon GO. Van en lista porque otros juegos también usan "pase-…"
 * (Honkai: pase-expreso, Wuthering Waves: pase-mensual) y no deben tratarse como Fortnite.
 * Añadir aquí y en el front cada pase nuevo.
 */
export const FN_PASES = ['pase-batalla', 'pase-og', 'pase-musical', 'pase-lego'];
export const PGO_PASES = ['pase-go-deluxe', 'pase-go-deluxe-plus', 'pase-iniciacion'];

export const PROOF_FLOW_KEY = 'flow:comprobante'; // pavos (el primero; se mantiene el nombre)
export const PROOF_FLOW_KEYS = {
    pavos: PROOF_FLOW_KEY,
    paquetes: 'flow:comprobante:paquetes',
    pases: 'flow:comprobante:pases',
    wildrift: 'flow:comprobante:wildrift',
    marvelrivals: 'flow:comprobante:marvelrivals',
    pokemongo: 'flow:comprobante:pokemongo',
};

/**
 * Grupo del producto: 'pavos' | 'paquetes' | 'club' | 'pases' | 'wrcores' | 'wrpaquetes' | 'mrlattices'
 * | 'pgocoins' | 'pgopases' | 'pgoentradas' | null (sin este flujo).
 */
export function productGroup(productId) {
    const id = String(productId || '');
    if (/^pavos-\d+$/.test(id)) return 'pavos';
    if (/^(pack-[a-z0-9-]+|[a-z0-9-]+-pack)$/.test(id)) return 'paquetes';
    if (/^club-(turquia|xbox)$/.test(id)) return 'club';
    if (FN_PASES.includes(id)) return 'pases';
    if (/^wild-cores-\d+$/.test(id)) return 'wrcores';
    if (WR_BUNDLES.includes(id)) return 'wrpaquetes';
    if (/^lattices-\d+$/.test(id)) return 'mrlattices';
    if (/^pokecoins-\d+$/.test(id)) return 'pgocoins';
    if (PGO_PASES.includes(id)) return 'pgopases';
    if (/^entrada-[a-z0-9-]+$/.test(id)) return 'pgoentradas';
    return null;
}

/** Juego de cada grupo fuera de Fortnite (cada uno con un solo interruptor). */
const GAME_OF = {
    wrcores: 'wildrift', wrpaquetes: 'wildrift',
    mrlattices: 'marvelrivals',
    pgocoins: 'pokemongo', pgopases: 'pokemongo', pgoentradas: 'pokemongo',
};

/** Interruptor que manda en ese producto (null = ninguno). */
export function proofFlowKeyFor(productId) {
    const g = productGroup(productId);
    if (!g) return null;
    if (g === 'club') return PROOF_FLOW_KEYS.pases;
    return PROOF_FLOW_KEYS[GAME_OF[g] || g];
}

export const itemNeedsProof = (productId) => proofFlowKeyFor(productId) !== null;

/**
 * Cómo se entrega el pedido:
 *  - 'gift'      pases de Fortnite: regalo dentro del juego (amistad de 48 h en Epic), sin acceso
 *  - 'xbox'      Club vía Xbox: entramos a su cuenta de Xbox
 *  - 'wildrift'  Wild Rift: entramos a su cuenta de Wild Rift (Riot, Google, Facebook o Xbox)
 *  - 'pokemongo' Pokémon GO: entramos a su cuenta de Pokémon GO (Central de Entrenadores, Facebook o Google)
 *  - 'multi'     varios juegos con acceso en el mismo pedido: una cuenta de cada juego
 *  - 'uid'       Marvel Rivals: se recarga con su UID, sin acceso a la cuenta
 *  - 'access'    el resto: entramos a su cuenta de Epic (o con la que inicia sesión en Fortnite)
 * Los Lattices van por UID: en un pedido mixto no cambian cómo se entrega lo demás.
 */
export const isWildRift = (id) => GAME_OF[productGroup(id)] === 'wildrift';
export const isPokemonGo = (id) => GAME_OF[productGroup(id)] === 'pokemongo';
const byUid = (id) => productGroup(id) === 'mrlattices';

/** Juegos con acceso a la cuenta en el pedido, para los textos (p. ej. ['Fortnite', 'Wild Rift']). */
export function accessGames(productIds = []) {
    const ids = productIds.map(String).filter((id) => !byUid(id));
    return [
        ids.some((id) => productGroup(id) && !GAME_OF[productGroup(id)]) && 'Fortnite',
        ids.some(isWildRift) && 'Wild Rift',
        ids.some(isPokemonGo) && 'Pokémon GO',
    ].filter(Boolean);
}

export function deliveryKind(productIds = []) {
    const all = productIds.map(String);
    const ids = all.filter((id) => !byUid(id));
    if (all.length && !ids.length) return 'uid';
    if (ids.length && ids.every((id) => productGroup(id) === 'pases')) return 'gift';
    const wr = ids.filter(isWildRift).length;
    const pgo = ids.filter(isPokemonGo).length;
    const rest = ids.length - wr - pgo; // Fortnite (u otros productos sin este flujo)
    if ([wr, pgo, rest].filter((n) => n > 0).length > 1) return 'multi';
    if (wr) return 'wildrift';
    if (pgo) return 'pokemongo';
    if (ids.includes('club-xbox')) return 'xbox';
    return 'access';
}

/** ¿Hay que pedirle el acceso a su cuenta? (no en regalos ni en recargas por UID) */
export const needsAccess = (kind) => kind !== 'gift' && kind !== 'uid';

/** Grupo del pedido completo: el de sus productos si todos son del mismo, o 'mixed'. */
export function orderGroup(productIds = []) {
    const groups = [...new Set(productIds.map(productGroup))];
    return groups.length === 1 && groups[0] ? groups[0] : 'mixed';
}
