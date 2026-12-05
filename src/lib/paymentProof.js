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
// Interruptor del panel (site_config): "flow:comprobante" = true. Por ahora solo pavos de
// Fortnite; para sumar productos se amplía esta función.
export const PROOF_FLOW_KEY = 'flow:comprobante';
export const itemNeedsProof = (productId) => /^pavos-\d+$/.test(String(productId || ''));
