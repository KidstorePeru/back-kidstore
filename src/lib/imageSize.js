// Ancho y alto reales de una imagen, leídos de su cabecera (sin librerías). null = no se puede abrir.

/** JPEG: se recorren sus bloques hasta el que lleva las medidas (SOF). */
function jpeg(b) {
    let i = 2;
    while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i += 1; continue; } // algunas apps dejan bytes sueltos entre bloques
        const marker = b[i + 1];
        if (marker === 0xff) { i += 1; continue; } // relleno
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; } // sin datos
        if (marker === 0xd9 || marker === 0xda) return null; // empieza la imagen y no hubo medidas
        const size = b.readUInt16BE(i + 2);
        if (size < 2) return null;
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
        }
        i += 2 + size;
    }
    return null;
}

const png = (b) => (b.length > 32 && b.toString('latin1', 12, 16) === 'IHDR' ? { width: b.readUInt32BE(16), height: b.readUInt32BE(20) } : null);

function webp(b) {
    if (b.length < 32) return null;
    const kind = b.toString('latin1', 12, 16);
    if (kind === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (kind === 'VP8 ' && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
        return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    }
    if (kind === 'VP8L' && b[20] === 0x2f) {
        const bits = b.readUInt32LE(21);
        return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
    }
    return null;
}

/** @returns {{ width: number, height: number } | null} */
export function imageSize(buffer, type) {
    try {
        const s = type === 'image/jpeg' ? jpeg(buffer) : type === 'image/png' ? png(buffer) : webp(buffer);
        return s && s.width > 0 && s.height > 0 ? s : null;
    } catch {
        return null; // cabecera cortada
    }
}
