// Acceso a la cuenta del cliente (correo/usuario + contraseña; solo el correo si se entra con un código:
// paymentProof.js → codeLogin) enviado con el botón seguro del chat. Se guarda CIFRADO (AES-256-GCM) y solo el panel lo descifra; se borra al terminar el
// pedido (entregado / rechazado / cancelado) o a las 24 h, lo que ocurra antes.
//
// Clave: CHAT_VAULT_KEY si existe; si no, se deriva de ADMIN_SESSION_TOKEN (secreto que solo
// vive en el servidor, nunca en la base de datos). Al cambiarla se pierden los accesos que aún
// no se han borrado (máximo 24 h). Y OJO: sin BACKUP_KEY, de esa misma variable sale también la clave
// de los respaldos (lib/backupFile.js): cambia el código de recuperación y hay que guardar el nuevo.
// Con la misma clave va el enlace del QR de TikTok (lib/tiktokSteps.js), que se borra a los segundos.
import crypto from 'node:crypto';

export const ACCESS_TTL_HOURS = 24;

let cached = null;
function key() {
    if (cached) return cached;
    const raw = process.env.CHAT_VAULT_KEY || process.env.ADMIN_SESSION_TOKEN || '';
    if (!raw) return null;
    cached = Buffer.from(crypto.hkdfSync('sha256', raw, 'kidstore-chat', 'account-access-v1', 32));
    return cached;
}

export const vaultReady = () => key() !== null;

/** @param {Record<string, string>} data { login, password } o { url } */
export function sealAccess(data) {
    const k = key();
    if (!k) throw new Error('Cifrado no configurado.');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', k, iv);
    const enc = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
}

/** Lo que se cifró con sealAccess, o null si no se puede abrir. */
export function openSealed(sealed) {
    const k = key();
    if (!k || !sealed) return null;
    try {
        const buf = Buffer.from(sealed, 'base64');
        const decipher = crypto.createDecipheriv('aes-256-gcm', k, buf.subarray(0, 12));
        decipher.setAuthTag(buf.subarray(12, 28));
        const out = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
        return JSON.parse(out);
    } catch {
        return null;
    }
}

/** `platform`: con qué inicia sesión («Google»), si lo dijo. @returns {{ login: string, password: string, platform?: string } | null} */
export function openAccess(sealed) {
    const data = openSealed(sealed);
    return data && { login: String(data.login || ''), password: String(data.password || ''), ...(data.platform ? { platform: String(data.platform) } : {}) };
}
