// Avisos (webhooks) del panel de regalos: comprobar que de verdad los manda él. Cabecera «KidStore-Signature: t=…,v1=…»;
// v1 = HMAC-SHA256, con el secreto completo (whsec_…), de `t` + «.» + el cuerpo tal como llegó.
import crypto from 'node:crypto';

const FRESH_S = 300; // más viejo que esto se rechaza (alguien podría repetir uno que capturó)

/** Los secretos que valen. Normalmente uno; al cambiar de clave se pueden dejar los dos separados por una coma. */
export const hookSecrets = (env = process.env) => (env.KIDSTORE_WEBHOOK_SECRET || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 5);

export function signGift(body, secret, t = Math.floor(Date.now() / 1000)) {
    return `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.`).update(body).digest('hex')}`;
}

/** @param {Buffer} body cuerpo sin tocar · @returns {'ok'|'bad'|'old'|'nosecret'} */
export function checkGiftSignature(body, header, secrets = hookSecrets(), now = Date.now()) {
    if (!secrets.length) return 'nosecret';
    const parts = {};
    for (const p of String(header || '').slice(0, 1000).split(',')) {
        const at = p.indexOf('=');
        if (at > 0) (parts[p.slice(0, at).trim()] ??= []).push(p.slice(at + 1).trim());
    }
    const t = parts.t?.[0] ?? '';
    if (!/^\d{9,12}$/.test(t) || !Buffer.isBuffer(body)) return 'bad';
    const sent = (parts.v1 ?? []).slice(0, 5).filter((v) => /^[0-9a-f]{64}$/i.test(v)).map((v) => Buffer.from(v, 'hex'));
    const good = secrets.some((s) => {
        const expected = crypto.createHmac('sha256', s).update(`${t}.`).update(body).digest();
        return sent.some((v) => crypto.timingSafeEqual(v, expected));
    });
    if (!good) return 'bad';
    return Math.abs(now / 1000 - Number(t)) <= FRESH_S ? 'ok' : 'old';
}
