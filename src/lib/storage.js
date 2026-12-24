// Archivos privados (comprobantes de pago). Dos modos:
//   · Cloudflare R2 (producción): R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET.
//     El bucket es PRIVADO: los archivos solo se leen desde este servidor (panel de admin).
//   · Disco (solo pruebas en tu computadora): STORAGE_DRIVER=local → carpeta uploads/.
// Sin ninguno de los dos configurado, guardar falla con un error claro (en Railway el disco se
// borra en cada despliegue, por eso allí nunca se usa el modo disco).
import { AwsClient } from 'aws4fetch';
import { mkdir, readdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

const LOCAL_ROOT = resolve(process.env.UPLOADS_DIR || 'uploads');

// En tu computadora, STORAGE_DRIVER=local manda aunque también estén las claves de R2: así las
// pruebas locales nunca escriben en el bucket de producción. En Railway no cambia nada.
const ON_RAILWAY = !!(process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME);
const LOCAL_FIRST = process.env.STORAGE_DRIVER === 'local' && !ON_RAILWAY;

function r2({ read = false } = {}) {
    if (LOCAL_FIRST && !read) return null;
    const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET } = process.env;
    if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET) return null;
    return {
        client: new AwsClient({ accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY, service: 's3', region: 'auto' }),
        base: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${R2_BUCKET}`,
    };
}

export function storageMode() {
    if (r2()) return 'r2';
    if (process.env.STORAGE_DRIVER === 'local') return 'local';
    return null;
}

// Las claves las genera el servidor (nunca el cliente); aun así se validan.
const KEY_RE = /^[a-z0-9][a-z0-9/_.-]{0,200}$/;
function checkKey(key) {
    if (!KEY_RE.test(key) || key.includes('..')) throw new Error(`Clave de archivo no válida: ${key}`);
}
function localPath(key) {
    const p = resolve(LOCAL_ROOT, key);
    if (!p.startsWith(LOCAL_ROOT + sep)) throw new Error('Ruta fuera de uploads/');
    return p;
}
const encodeKey = (key) => key.split('/').map(encodeURIComponent).join('/');

export async function putObject(key, body, contentType) {
    checkKey(key);
    const s3 = r2();
    if (s3) {
        const res = await s3.client.fetch(`${s3.base}/${encodeKey(key)}`, {
            method: 'PUT', body, headers: { 'content-type': contentType },
        });
        if (!res.ok) throw new Error(`R2 PUT ${res.status}: ${(await res.text()).slice(0, 200)}`);
        return;
    }
    if (process.env.STORAGE_DRIVER === 'local') {
        const p = localPath(key);
        await mkdir(dirname(p), { recursive: true });
        await writeFile(p, body);
        return;
    }
    throw new Error('Almacenamiento de archivos no configurado (R2_* o STORAGE_DRIVER=local).');
}

/** Devuelve { body: Buffer } o null si no existe. */
export async function getObject(key) {
    checkKey(key);
    const s3 = r2();
    if (s3) {
        const res = await s3.client.fetch(`${s3.base}/${encodeKey(key)}`);
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`R2 GET ${res.status}`);
        return { body: Buffer.from(await res.arrayBuffer()) };
    }
    if (process.env.STORAGE_DRIVER === 'local') {
        try {
            return { body: await readFile(localPath(key)) };
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;
        }
        // Pruebas locales antiguas guardadas en R2: se pueden ver (solo lectura).
        const old = LOCAL_FIRST && r2({ read: true });
        if (old) {
            const res = await old.client.fetch(`${old.base}/${encodeKey(key)}`);
            if (res.ok) return { body: Buffer.from(await res.arrayBuffer()) };
        }
        return null;
    }
    throw new Error('Almacenamiento de archivos no configurado.');
}

/** Lo que hay guardado en una carpeta («backups»), en orden de nombre: los 1000 primeros. */
export async function listObjects(folder) {
    checkKey(folder);
    const s3 = r2();
    if (s3) {
        const res = await s3.client.fetch(`${s3.base}?list-type=2&prefix=${encodeURIComponent(`${folder}/`)}`);
        if (!res.ok) throw new Error(`R2 LIST ${res.status}`);
        return [...(await res.text()).matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
    }
    if (process.env.STORAGE_DRIVER === 'local') {
        const names = await readdir(localPath(folder)).catch((err) => { if (err.code === 'ENOENT') return []; throw err; });
        return names.sort().map((name) => `${folder}/${name}`);
    }
    throw new Error('Almacenamiento de archivos no configurado.');
}

export async function deleteObject(key) {
    checkKey(key);
    const s3 = r2();
    if (s3) {
        const res = await s3.client.fetch(`${s3.base}/${encodeKey(key)}`, { method: 'DELETE' });
        if (!res.ok && res.status !== 404) throw new Error(`R2 DELETE ${res.status}`);
        return;
    }
    if (process.env.STORAGE_DRIVER === 'local') {
        await unlink(localPath(key)).catch((err) => { if (err.code !== 'ENOENT') throw err; });
    }
}
