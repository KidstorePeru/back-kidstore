// src/controllers/verification.controller.js
import crypto from 'node:crypto';
import pool from '../db.js';
import { sendEmail } from '../services/email.service.js';
import { verificationEmail, noAccountEmail } from '../emails/templates.js';
import { mailCounter } from '../lib/mailGuard.js';

// Códigos pendientes por correo (en minúsculas): { code, expiresAt, sentAt, attempts, username, purpose }.
const pendingVerifications = new Map();
// Verificaciones superadas en los últimos 15 min: email -> { exp, tokenHash, purpose }.
// Quien superó el código recibe un `verifyToken` secreto (un solo uso) y el registro, el cambio
// de correo y el restablecimiento de contraseña lo exigen. Así, saber el correo de alguien no
// basta para aprovechar el código que esa persona acaba de escribir. En memoria: si el backend
// reinicia entre el código y el paso siguiente, el usuario pide otro código.
const verifiedEmails = new Map();
const VERIFIED_TTL = 15 * 60 * 1000;
const CODE_TTL = 10 * 60 * 1000;
const RESEND_WAIT = 60 * 1000;
const MAX_ATTEMPTS = 5;
// Para que nadie llene de códigos el buzón de otra persona: por bandeja, aunque escriban el correo de otras formas.
const takeCode = mailCounter([[6, 60 * 60 * 1000], [20, 24 * 60 * 60 * 1000]]);
const PURPOSES = ['register', 'reset', 'email-change'];
// Mismo formato que exige el registro (letras, números y _). Otro texto no sale en el correo.
export const USERNAME_RE = /^[A-Za-z0-9_]{3,32}$/;

const generateOTP = () => String(crypto.randomInt(100000, 1000000));
const norm = (e) => String(e || '').trim().toLowerCase();
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

const cleanupExpired = () => {
    const now = Date.now();
    for (const [email, data] of pendingVerifications) if (data.expiresAt < now) pendingVerifications.delete(email);
    for (const [email, v] of verifiedEmails) if (v.exp < now) verifiedEmails.delete(email);
};

/**
 * ¿Ese correo superó el código, con ese token y para lo mismo (`purpose`)? No lo gasta: sirve para revisar antes lo que
 * el cliente todavía puede corregir (usuario repetido…) sin obligarlo a pedir otro código.
 */
export const isEmailVerified = (email, token, purpose) => {
    const key = norm(email);
    const v = verifiedEmails.get(key);
    if (!v) return false;
    if (v.exp < Date.now()) { verifiedEmails.delete(key); return false; }
    if (!token || typeof token !== 'string' || v.purpose !== purpose) return false;
    return crypto.timingSafeEqual(sha(token), v.tokenHash);
};

/**
 * Gasta la verificación (un solo uso). Un token equivocado NO la borra (nadie puede estropear la de otro).
 * Devuelve false o una función que la devuelve, por si lo que venía después falla por nuestra culpa.
 */
export const consumeVerifiedEmail = (email, token, purpose) => {
    if (!isEmailVerified(email, token, purpose)) return false;
    const key = norm(email), v = verifiedEmails.get(key);
    verifiedEmails.delete(key);
    return () => { if (!verifiedEmails.has(key)) verifiedEmails.set(key, v); };
};

export const sendVerificationController = async (req, res) => {
    const email = String(req.body.email).trim();
    const key = norm(email);
    const lang = String(req.body.lang || '').toUpperCase() === 'EN' ? 'EN' : 'ES';
    const purpose = PURPOSES.includes(req.body.purpose) ? req.body.purpose : 'register';
    const T = lang === 'EN'
        ? { wait: 'Please wait 60 seconds before requesting a new code.', many: 'Too many codes for this email. Try again later or message us on WhatsApp.', failed: 'Could not send the email. Please try again.', sent: (e) => `Code sent to ${e}` }
        : { wait: 'Debes esperar 60 segundos antes de solicitar un nuevo código.', many: 'Demasiados códigos para este correo. Inténtalo más tarde o escríbenos por WhatsApp.', failed: 'No se pudo enviar el correo. Intenta de nuevo.', sent: (e) => `Código enviado a ${e}` };
    cleanupExpired();

    const existing = pendingVerifications.get(key);
    const wait = existing ? existing.sentAt + RESEND_WAIT - Date.now() : 0;
    if (wait > 0) {
        const retryAfter = Math.ceil(wait / 1000);
        res.setHeader('Retry-After', retryAfter);
        return res.status(429).json({ success: false, code: 'WAIT', retryAfter, error: T.wait });
    }

    // Saludo: en el registro, el usuario elegido (si tiene formato válido); al restablecer, el de
    // la cuenta. Nunca texto libre de quien pide el código (no se puede escribir dentro de un
    // correo oficial de KidStore).
    let name = '';
    if (purpose === 'register' && USERNAME_RE.test(String(req.body.username || ''))) name = String(req.body.username);

    let mail;
    if (purpose === 'reset') {
        let account = null;
        try {
            const r = await pool.query('SELECT username FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [email]);
            account = r.rows[0] || null;
        } catch (err) {
            console.error('❌ Error buscando la cuenta para restablecer:', err.message);
            return res.status(500).json({ success: false, error: T.failed });
        }
        if (!account) {
            // Sin cuenta con ese correo: se avisa al propio correo (la respuesta es la misma, así
            // nadie averigua qué correos tienen cuenta).
            mail = noAccountEmail({ email, lang });
        } else {
            name = USERNAME_RE.test(account.username) ? account.username : '';
        }
    }

    if (!takeCode(email)) return res.status(429).json({ success: false, error: T.many });

    const now = Date.now();
    const code = generateOTP();
    // Sin cuenta también queda un código, que nadie recibe y nunca vale (`fake`): al probar códigos, la respuesta es la
    // misma que con una cuenta de verdad.
    pendingVerifications.set(key, { code, fake: !!mail, expiresAt: now + CODE_TTL, sentAt: now, attempts: 0, username: name, purpose });
    mail ??= verificationEmail({ code, name, email, lang, purpose });

    try {
        await sendEmail(email, mail.subject, mail.html);
        res.status(200).json({ success: true, message: T.sent(email) });
    } catch (error) {
        console.error('❌ Error enviando el código de verificación:', error?.message || error);
        pendingVerifications.delete(key);
        res.status(500).json({ success: false, error: T.failed });
    }
};

export const verifyCodeController = (req, res) => {
    const { email, code } = req.body;
    const EN = String(req.body.lang || '').toUpperCase() === 'EN';
    const T = EN
        ? { req: 'Email and code are required.', none: 'There is no pending code for this email. Request a new one.', expired: 'The code has expired. Request a new one.', many: 'Too many failed attempts. Request a new code.', wrong: 'Incorrect code. Try again.', ok: 'Verified.' }
        : { req: 'Email y código son requeridos.', none: 'No hay un código pendiente para este correo. Solicita uno nuevo.', expired: 'El código ha expirado. Solicita uno nuevo.', many: 'Demasiados intentos fallidos. Solicita un código nuevo.', wrong: 'Código incorrecto. Inténtalo de nuevo.', ok: 'Verificación exitosa.' };
    if (!email || !code) return res.status(400).json({ success: false, error: T.req });

    const key = norm(email);
    const record = pendingVerifications.get(key);
    if (!record || !record.code) return res.status(404).json({ success: false, error: T.none });
    if (Date.now() > record.expiresAt) {
        pendingVerifications.delete(key);
        return res.status(410).json({ success: false, error: T.expired });
    }
    const given = Buffer.from(String(code).trim());
    const want = Buffer.from(record.code);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want) || record.fake) {
        // Pocos intentos por código: un código de 6 cifras no se puede adivinar probando.
        record.attempts += 1;
        if (record.attempts >= MAX_ATTEMPTS) {
            pendingVerifications.delete(key);
            return res.status(429).json({ success: false, error: T.many });
        }
        return res.status(400).json({ success: false, error: T.wrong });
    }

    pendingVerifications.delete(key);
    const verifyToken = crypto.randomBytes(32).toString('base64url');
    verifiedEmails.set(key, { exp: Date.now() + VERIFIED_TTL, tokenHash: sha(verifyToken), purpose: record.purpose || 'register' });
    res.status(200).json({ success: true, message: T.ok, username: record.username, verifyToken });
};
