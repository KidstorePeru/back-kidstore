// El archivo del respaldo (.ksb, dic 2026): cómo se escribe, se cifra y se vuelve a leer. No usa la base de datos ni las
// variables del servidor: lo comparten el respaldo diario (lib/backup.js) y scripts/restaurar-respaldo.mjs, que tiene que
// funcionar aunque el servidor ya no exista.
//
//   KSB1 (4) · huella de la clave (8) · IV (12) · tag (16) · datos: gzip cifrado con AES-256-GCM
//
// Por dentro, una línea JSON por cosa:
//   { v, at, tables: [{ name, columns: [{ name, type, generated?, seq? }], omitted? }] }   cabecera
//   { t: 'orders' }  y luego sus filas:  ["1","ana@…",null]     cada dato, el texto exacto que da Postgres (col::text)
//   { end: true, counts: { orders: 734 } }                      pie: si falta, el archivo está cortado
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { pipeline as pipe, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const VERSION = 1;
const MAGIC = Buffer.from('KSB1');
const PRINT = 8, IV = 12, TAG = 16;
const HEAD = MAGIC.length + PRINT + IV + TAG;
const SLICE = 256 * 1024;

/** Error con un mensaje en palabras, listo para mostrar. */
export class BackupError extends Error {
    constructor(code, message) { super(message); this.code = code; }
}
const damaged = () => new BackupError('DAMAGED', 'El archivo está dañado o incompleto: vuelve a descargarlo o usa el de otro día.');

/* ── Clave y código de recuperación ─────────────────────────────────────── */

const MIN_SECRET = 16;
/**
 * Clave de los respaldos a partir de una variable del servidor: BACKUP_KEY, CHAT_VAULT_KEY o, si no hay ninguna de las dos,
 * ADMIN_SESSION_TOKEN (siempre está: así hay respaldos sin configurar nada). De la clave no se puede volver a la variable.
 * `why`: 'missing' = no hay ninguna que sirva · 'short' = la que pusieron se adivinaría probando.
 */
export function keyFromEnv(env = process.env) {
    const own = (env.BACKUP_KEY || env.CHAT_VAULT_KEY || '').trim(), secret = own || (env.ADMIN_SESSION_TOKEN || '').trim();
    if (secret.length < MIN_SECRET) return { key: null, why: own ? 'short' : 'missing' };
    return { key: Buffer.from(crypto.hkdfSync('sha256', secret, 'kidstore', 'kidstore/respaldo/v1', 32)), why: 'ok' };
}
const hash = (key, what) => crypto.createHmac('sha256', key).update(`kidstore/respaldo/${what}`).digest();
/** Huella corta: dice si una clave es la de un archivo, sin dar ninguna pista de la clave. */
export const keyPrint = (key) => hash(key, 'huella').subarray(0, PRINT).toString('hex');

// Crockford: sin I, L, O ni U, que se confunden al copiar a mano. 32 bytes de clave + 3 de control = 56 letras justas.
const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CHECK = 3, CODE_LETTERS = 56;

/** La clave escrita para guardarla fuera de la web: «7K3M-9QXZ-…» (14 grupos de 4). Abre los archivos aunque se pierda el servidor. */
export function recoveryCode(key) {
    let bits = 0, n = 0, out = '';
    for (const byte of Buffer.concat([key, hash(key, 'codigo').subarray(0, CHECK)])) {
        n = (n << 8) | byte; bits += 8;
        while (bits >= 5) { bits -= 5; out += LETTERS[(n >> bits) & 31]; }
        n &= (1 << bits) - 1;
    }
    return out.match(/.{4}/g).join('-');
}

/** Del código a la clave. Da igual si va en minúsculas, con espacios o con una O en vez de un 0. */
export function keyFromCode(text) {
    const code = String(text ?? '').toUpperCase().replace(/[\s\-–—_.]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
    if (code.length !== CODE_LETTERS) throw new BackupError('BAD_CODE', `El código de recuperación tiene ${CODE_LETTERS} letras y números, y ahí hay ${code.length}. Cópialo entero.`);
    const bytes = [];
    let bits = 0, n = 0;
    for (const c of code) {
        const v = LETTERS.indexOf(c);
        if (v < 0) throw new BackupError('BAD_CODE', `«${c}» no se usa en el código de recuperación. Revisa esa letra.`);
        n = (n << 5) | v; bits += 5;
        if (bits >= 8) { bits -= 8; bytes.push((n >> bits) & 255); n &= (1 << bits) - 1; }
    }
    const all = Buffer.from(bytes), key = all.subarray(0, 32);
    if (!crypto.timingSafeEqual(all.subarray(32), hash(key, 'codigo').subarray(0, CHECK))) {
        throw new BackupError('BAD_CODE', 'El código de recuperación tiene alguna letra cambiada. Revísalo con el que guardaste.');
    }
    return key;
}

/* ── Escribir ────────────────────────────────────────────────────────────── */

export const header = (tables, at = new Date()) => ({ v: VERSION, at: at.toISOString(), tables });

/**
 * Comprime y cifra `lines` (textos que acaban en salto de línea) y devuelve el archivo. Todo por flujo: ni la base entera
 * pasa por la memoria (solo el resultado, ya comprimido) ni la tienda espera mientras tanto.
 * @param {AsyncIterable<string> | Iterable<string>} lines
 */
export async function pack(lines, key, { signal } = {}) {
    const iv = crypto.randomBytes(IV), head = Buffer.concat([MAGIC, Buffer.from(keyPrint(key), 'hex'), iv]);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(head);
    const parts = [];
    await pipeline(Readable.from(lines), zlib.createGzip(), cipher, async (out) => { for await (const part of out) parts.push(part); }, { signal });
    return Buffer.concat([head, cipher.getAuthTag(), ...parts]);
}

/* ── Leer ────────────────────────────────────────────────────────────────── */

function* slices(data) { for (let i = 0; i < data.length; i += SLICE) yield data.subarray(i, i + SLICE); }

function open(file, key) {
    if (!Buffer.isBuffer(file) || file.length < MAGIC.length || !file.subarray(0, MAGIC.length).equals(MAGIC)) {
        throw new BackupError('NOT_A_BACKUP', 'Ese archivo no es un respaldo de KidStore (.ksb).');
    }
    if (file.length <= HEAD) throw damaged();
    if (file.subarray(MAGIC.length, MAGIC.length + PRINT).toString('hex') !== keyPrint(key)) {
        throw new BackupError('WRONG_KEY', 'Este código de recuperación no es el de este archivo: se hizo con otra clave. Busca el código que guardaste por esas fechas.');
    }
    const head = file.subarray(0, HEAD - TAG);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, head.subarray(-IV), { authTagLength: TAG });
    decipher.setAAD(head);
    decipher.setAuthTag(file.subarray(HEAD - TAG, HEAD));
    return decipher;
}

/** Comprueba el archivo entero antes de creerle nada: el tag solo se puede mirar al final. */
async function authenticate(file, key) {
    const decipher = open(file, key);
    for (const part of slices(file.subarray(HEAD))) {
        decipher.update(part);
        await new Promise(setImmediate);
    }
    try { decipher.final(); } catch { throw damaged(); }
}

/** Las líneas del archivo, ya leídas. Se corta solo por \n: readline también parte en U+2028, que puede ir dentro de un mensaje. */
async function* lines(file, key) {
    const gunzip = zlib.createGunzip();
    pipe(Readable.from(slices(file.subarray(HEAD))), open(file, key), gunzip, () => {}); // un error sale por el `for` de abajo
    let rest = [];
    try {
        for await (const chunk of gunzip) {
            let from = 0;
            for (let at; (at = chunk.indexOf(10, from)) !== -1; from = at + 1) {
                rest.push(chunk.subarray(from, at));
                yield JSON.parse(Buffer.concat(rest).toString('utf8'));
                rest = [];
            }
            if (from < chunk.length) rest.push(chunk.subarray(from));
        }
    } catch (err) {
        throw err instanceof BackupError ? err : damaged();
    }
    if (rest.length) throw damaged();
}

/**
 * Lee el archivo de principio a fin y cuenta las filas de cada tabla. Lanza BackupError si no está entero o no cuadra.
 * @returns {Promise<{ at: string, tables: object[], counts: Record<string, number> }>}
 */
export async function inspect(file, key) {
    await authenticate(file, key);
    let head = null, end = null, table = null;
    const counts = {};
    for await (const line of lines(file, key)) {
        if (end) throw damaged();
        if (!head) {
            if (line?.v > VERSION) throw new BackupError('TOO_NEW', 'Este respaldo lo hizo una versión más nueva de la tienda. Usa el script de esa versión.');
            if (line?.v !== VERSION || !Array.isArray(line.tables)) throw damaged();
            head = line;
        } else if (Array.isArray(line)) {
            if (!table || line.length !== table.columns.length) throw damaged();
            counts[table.name] += 1;
        } else if (line?.end) end = line;
        else {
            table = head.tables.find((t) => t.name === line?.t);
            if (!table || table.name in counts) throw damaged();
            counts[table.name] = 0;
        }
    }
    if (!end || !sameCounts(counts, end.counts) || head.tables.some((t) => !(t.name in counts))) throw damaged();
    return { at: head.at, tables: head.tables, counts };
}

export const sameCounts = (a = {}, b = {}) => {
    const names = Object.keys(a);
    return names.length === Object.keys(b).length && names.every((t) => a[t] === b[t]);
};

/** Filas de una tabla, en el orden de sus columnas. Llamar después de inspect(): aquí ya no se comprueba nada. */
export async function* rowsOf(file, key, name) {
    let here = false;
    for await (const line of lines(file, key)) {
        if (Array.isArray(line)) { if (here) yield line; }
        else if (here) return;
        else here = line.t === name;
    }
}
