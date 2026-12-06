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
// (site_config = true): Fortnite pavos, paquetes y pases (pases incluye el Club de Fortnite) y
// Wild Rift (Wild Cores y paquetes, un solo interruptor) y Marvel Rivals (Lattices, por UID).
// Mismo criterio en el front: src/lib/paymentProof.ts.
/** Paquetes de Wild Rift (sus slugs no siguen un patrón: añadir aquí y en el front los nuevos). */
export const WR_BUNDLES = ['regalo-estelacornio', 'bendicion-celestial'];

export const PROOF_FLOW_KEY = 'flow:comprobante'; // pavos (el primero; se mantiene el nombre)
export const PROOF_FLOW_KEYS = {
    pavos: PROOF_FLOW_KEY,
    paquetes: 'flow:comprobante:paquetes',
    pases: 'flow:comprobante:pases',
    wildrift: 'flow:comprobante:wildrift',
    marvelrivals: 'flow:comprobante:marvelrivals',
};

/** Grupo del producto: 'pavos' | 'paquetes' | 'club' | 'pases' | 'wrcores' | 'wrpaquetes' | 'mrlattices' | null (sin este flujo). */
export function productGroup(productId) {
    const id = String(productId || '');
    if (/^pavos-\d+$/.test(id)) return 'pavos';
    if (/^(pack-[a-z0-9-]+|[a-z0-9-]+-pack)$/.test(id)) return 'paquetes';
    if (/^club-(turquia|xbox)$/.test(id)) return 'club';
    if (/^pase-[a-z0-9-]+$/.test(id)) return 'pases';
    if (/^wild-cores-\d+$/.test(id)) return 'wrcores';
    if (WR_BUNDLES.includes(id)) return 'wrpaquetes';
    if (/^lattices-\d+$/.test(id)) return 'mrlattices';
    return null;
}

/** Interruptor que manda en ese producto (null = ninguno). */
export function proofFlowKeyFor(productId) {
    const g = productGroup(productId);
    if (!g) return null;
    if (g === 'club') return PROOF_FLOW_KEYS.pases;
    if (g === 'wrcores' || g === 'wrpaquetes') return PROOF_FLOW_KEYS.wildrift;
    if (g === 'mrlattices') return PROOF_FLOW_KEYS.marvelrivals;
    return PROOF_FLOW_KEYS[g];
}

export const itemNeedsProof = (productId) => proofFlowKeyFor(productId) !== null;

/**
 * Cómo se entrega el pedido:
 *  - 'gift'   pases: regalo dentro del juego (amistad de 48 h en Epic), sin acceso a la cuenta
 *  - 'xbox'   Club vía Xbox: entramos a su cuenta de Xbox
 *  - 'wildrift' Wild Rift: entramos a su cuenta de Wild Rift (Riot, Google, Facebook o Xbox)
 *  - 'multi'  Wild Rift + Fortnite en el mismo pedido: una cuenta de cada juego
 *  - 'uid'    Marvel Rivals: se recarga con su UID, sin acceso a la cuenta
 *  - 'access' el resto: entramos a su cuenta de Epic (o con la que inicia sesión en Fortnite)
 * Los Lattices van por UID: en un pedido mixto no cambian cómo se entrega lo demás.
 */
export const isWildRift = (id) => ['wrcores', 'wrpaquetes'].includes(productGroup(id));
const byUid = (id) => productGroup(id) === 'mrlattices';
export function deliveryKind(productIds = []) {
    const all = productIds.map(String);
    const ids = all.filter((id) => !byUid(id));
    if (all.length && !ids.length) return 'uid';
    if (ids.length && ids.every((id) => productGroup(id) === 'pases')) return 'gift';
    const wr = ids.filter(isWildRift).length;
    if (wr && wr === ids.length) return 'wildrift';
    if (wr) return 'multi';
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
