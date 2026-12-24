// Imágenes mínimas con cabecera de verdad (tipo y medidas) para las pruebas. `seed` cambia el contenido y, con él, su huella.
const pad = (head, size, seed) => Buffer.concat([head, Buffer.alloc(Math.max(0, size - head.length), seed)]);

export function png({ width = 1080, height = 1920, size = 400, seed = 7 } = {}) {
    const head = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head);
    head.writeUInt32BE(13, 8);
    head.write('IHDR', 12, 'latin1');
    head.writeUInt32BE(width, 16);
    head.writeUInt32BE(height, 20);
    return pad(head, size, seed);
}
export function jpg({ width = 1080, height = 1920, size = 400, seed = 7 } = {}) {
    const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
    const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255]);
    return pad(Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]), size, seed);
}
export function webp({ width = 1080, height = 1920, size = 400, seed = 7 } = {}) {
    const head = Buffer.alloc(32);
    head.write('RIFF', 0, 'latin1');
    head.write('WEBPVP8X', 8, 'latin1');
    head.writeUIntLE(width - 1, 24, 3);
    head.writeUIntLE(height - 1, 27, 3);
    return pad(head, size, seed);
}
export const b64 = (buffer) => buffer.toString('base64');
