// src/controllers/auth.controller.js
import pool from '../db.js';
import bcrypt from 'bcrypt';
import { consumeVerifiedEmail, USERNAME_RE } from './verification.controller.js';
import { createUserToken } from '../lib/session.js';
import { sendEmail } from '../services/email.service.js';
import { passwordChangedEmail } from '../emails/templates.js';

const SALT_ROUNDS = 10;
const MIN_PASSWORD = 8; // contraseñas nuevas (la web ya pide 8); el login acepta las antiguas
// Hash de relleno: si el usuario no existe se compara igual (misma demora) para que el tiempo de
// respuesta no delate qué cuentas existen.
const DUMMY_HASH = bcrypt.hashSync('kidstore-no-account', SALT_ROUNDS);

// Fallos de contraseña por cuenta (además del límite por IP): 10 fallos en 15 min frenan esa
// cuenta 15 min aunque el atacante cambie de IP. Un restablecimiento de contraseña lo limpia.
const FAIL_WINDOW = 15 * 60 * 1000;
const MAX_FAILS = 10;
const loginFails = new Map(); // identificador en minúsculas -> { count, resetAt }
const failKey = (id) => String(id || '').trim().toLowerCase();
const isLocked = (id) => {
    const f = loginFails.get(failKey(id));
    return !!f && f.resetAt > Date.now() && f.count >= MAX_FAILS;
};
const noteFail = (id) => {
    const key = failKey(id);
    const now = Date.now();
    let f = loginFails.get(key);
    if (!f || f.resetAt <= now) { f = { count: 0, resetAt: now + FAIL_WINDOW }; loginFails.set(key, f); }
    f.count += 1;
    if (loginFails.size > 10_000) for (const [k, v] of loginFails) if (v.resetAt <= now) loginFails.delete(k);
};
const clearFails = (...ids) => ids.forEach((id) => id && loginFails.delete(failKey(id)));

/** Aviso al correo de la cuenta de que su contraseña cambió (no bloquea la respuesta). */
const notifyPasswordChanged = (user, lang) => {
    if (!user?.email) return;
    const { subject, html } = passwordChangedEmail({ name: USERNAME_RE.test(user.username || '') ? user.username : '', lang });
    sendEmail(user.email, subject, html).catch((e) => console.error('⚠️ Aviso de cambio de contraseña no enviado:', e.message));
};
const langOf = (req) => (String(req.body?.lang || '').toUpperCase() === 'EN' ? 'EN' : 'ES');
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const validEmail = (e) => String(e).length <= 255 && EMAIL_RE.test(String(e));

// Texto opcional del cuerpo: recortado, o null si viene vacío o no viene.
const text = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());
// Recorta al tamaño de la columna (teléfono 30, nombre completo 120) para no provocar un error de BD.
const clip = (v, max) => (typeof v === 'string' ? v.slice(0, max) : v);

// Datos públicos del usuario que se devuelven al front (nunca la contraseña).
const publicUser = (u) => ({
    id: u.id,
    username: u.username,
    email: u.email,
    phone: u.phone ?? null,
    fullName: u.full_name ?? u.fullName ?? null,
    createdAt: u.created_at ?? null,
});

/* ── Registro (después de verificar el correo con código) ── */
export const registerController = async (req, res) => {
    const { username, email, password, phone, fullName, verifyToken } = req.body;

    if (!username || !email || !password) {
        return res.status(400).json({ success: false, error: 'Faltan campos obligatorios.' });
    }
    // Usuario: letras, números y _ (sin "@": así nadie se pone de usuario el correo de otra persona).
    if (!validEmail(email) || !USERNAME_RE.test(String(username).trim())) {
        return res.status(400).json({ success: false, error: 'Usuario o correo no válidos. El usuario lleva de 3 a 32 letras, números o _.' });
    }
    if (String(password).length < MIN_PASSWORD) {
        return res.status(400).json({ success: false, error: `La contraseña debe tener al menos ${MIN_PASSWORD} caracteres.` });
    }

    // El correo tiene que haber superado un código en los últimos 15 min.
    if (!consumeVerifiedEmail(email, verifyToken, 'register')) {
        return res.status(403).json({ success: false, error: 'Debes verificar tu correo con el código antes de crear la cuenta.' });
    }

    try {
        const dup = await pool.query('SELECT 1 FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1', [String(username).trim()]);
        if (dup.rowCount) return res.status(400).json({ success: false, error: 'El usuario o correo ya existe.' });
        const hashedPassword = await bcrypt.hash(password, SALT_ROUNDS);
        const result = await pool.query(
            `INSERT INTO users (username, email, password, phone, full_name, verified)
             VALUES ($1, $2, $3, $4, $5, TRUE)
             RETURNING id, username, email, password, phone, full_name, created_at`,
            [String(username).trim(), String(email).trim(), hashedPassword, clip(text(phone), 30), clip(text(fullName), 120)],
        );
        const user = result.rows[0];
        res.status(201).json({ success: true, user: publicUser(user), token: createUserToken(user) });
    } catch (error) {
        console.error('Error en registro:', error.message);
        if (error.code === '23505') {
            return res.status(400).json({ success: false, error: 'El usuario o correo ya existe.' });
        }
        res.status(500).json({ success: false, error: 'Error interno del servidor.' });
    }
};

/* ── Disponibilidad de usuario / correo (antes de enviar el código) ── */
export const checkAvailabilityController = async (req, res) => {
    const { username, email } = req.body;
    if (!username && !email) {
        return res.status(400).json({ success: false, error: 'Falta usuario o correo.' });
    }
    try {
        const result = await pool.query(
            `SELECT LOWER(username) AS username, LOWER(email) AS email FROM users
              WHERE ($1::text IS NOT NULL AND LOWER(username) = LOWER($1))
                 OR ($2::text IS NOT NULL AND LOWER(email) = LOWER($2))`,
            [username || null, email || null],
        );
        // El usuario no distingue mayúsculas al entrar: "Juan" y "juan" serían la misma cuenta.
        const usernameTaken = !!username && result.rows.some((r) => r.username === String(username).toLowerCase());
        const emailTaken    = !!email && result.rows.some((r) => r.email === String(email).toLowerCase());
        res.status(200).json({ success: true, usernameTaken, emailTaken });
    } catch (err) {
        console.error('❌ Error comprobando disponibilidad:', err.message);
        res.status(500).json({ success: false, error: 'Error interno del servidor.' });
    }
};

/* ── Actualización de perfil (requiere sesión) ── */
export const updateUserController = async (req, res) => {
    // El usuario sale del token (req.user). `newEmail` (opcional) cambia el correo y debe
    // venir verificado por código, igual que en el registro.
    const { username, phone, fullName, newEmail, verifyToken } = req.body;

    let emailToSet = null;
    if (newEmail && String(newEmail).toLowerCase() !== String(req.user.email).toLowerCase()) {
        if (!validEmail(newEmail)) {
            return res.status(400).json({ error: 'El nuevo correo no es válido.' });
        }
        if (!consumeVerifiedEmail(newEmail, verifyToken, 'email-change')) {
            return res.status(403).json({ error: 'Verifica el nuevo correo con el código antes de cambiarlo.' });
        }
        emailToSet = String(newEmail).trim();
    }
    // Solo se valida si cambia (hay cuentas antiguas con otro formato que siguen funcionando).
    if (username !== undefined && String(username).trim() !== req.user.username && !USERNAME_RE.test(String(username).trim())) {
        return res.status(400).json({ error: 'El usuario lleva de 3 a 32 letras, números o _ (sin espacios).' });
    }

    try {
        if (username !== undefined && String(username).trim() !== req.user.username) {
            const dup = await pool.query('SELECT 1 FROM users WHERE LOWER(username) = LOWER($1) AND id <> $2 LIMIT 1', [String(username).trim(), req.user.id]);
            if (dup.rowCount) return res.status(400).json({ error: 'Ese usuario o correo ya está en uso.' });
        }
        const result = await pool.query(
            `UPDATE users
                SET username  = COALESCE($1, username),
                    phone     = COALESCE($2, phone),
                    full_name = COALESCE($3, full_name),
                    email     = COALESCE($4, email)
              WHERE id = $5
            RETURNING id, username, email, phone, full_name, created_at`,
            [text(username), phone === undefined ? null : clip(String(phone).trim(), 30), fullName === undefined ? null : clip(String(fullName).trim(), 120), emailToSet, req.user.id],
        );
        if (result.rowCount === 0) {
            return res.status(404).json({ error: 'Usuario no encontrado.' });
        }
        res.json({ message: 'Perfil actualizado correctamente', user: publicUser(result.rows[0]) });
    } catch (error) {
        console.error('Error al actualizar usuario:', error.message);
        if (error.code === '23505') {
            return res.status(400).json({ error: 'Ese usuario o correo ya está en uso.' });
        }
        res.status(500).json({ error: 'Error interno del servidor.' });
    }
};

/* ── Login ── */
export const loginController = async (req, res) => {
    const { identifier, password } = req.body;

    if (!identifier || !password) {
        return res.status(400).json({ success: false, error: 'Usuario/email y contraseña son requeridos.' });
    }

    const id = String(identifier).trim();
    const EN = langOf(req) === 'EN';
    if (isLocked(id)) {
        return res.status(429).json({ success: false, error: EN
            ? 'Too many failed attempts for this account. Wait 15 minutes or reset your password.'
            : 'Demasiados intentos fallidos con esta cuenta. Espera 15 minutos o restablece tu contraseña.' });
    }

    try {
        // Con "@" es un correo (sin distinguir mayúsculas). Si no, es el usuario: primero el exacto
        // y, si no existe, el mismo sin distinguir mayúsculas (el celular pone la primera en
        // mayúscula), solo si no hay dos que coincidan.
        let user = null;
        if (id.includes('@')) {
            const r = await pool.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [id]);
            user = r.rows[0] || null;
        } else {
            const r = await pool.query(
                'SELECT * FROM users WHERE LOWER(username) = LOWER($1) ORDER BY (username = $1) DESC LIMIT 2', [id]);
            if (r.rows[0]?.username === id || r.rows.length === 1) user = r.rows[0];
        }
        const valid = await bcrypt.compare(String(password), user ? user.password : DUMMY_HASH);
        if (!user || !valid) {
            noteFail(id);
            if (user) noteFail(user.email);
            return res.status(401).json({ success: false, error: EN ? 'Incorrect username/email or password.' : 'Usuario/correo o contraseña incorrectos.' });
        }
        if (isLocked(user.email)) {
            return res.status(429).json({ success: false, error: EN
                ? 'Too many failed attempts for this account. Wait 15 minutes or reset your password.'
                : 'Demasiados intentos fallidos con esta cuenta. Espera 15 minutos o restablece tu contraseña.' });
        }
        clearFails(id, user.email, user.username);

        res.status(200).json({ success: true, user: publicUser(user), token: createUserToken(user) });
    } catch (err) {
        console.error('❌ Error en login:', err.message);
        res.status(500).json({ success: false, error: 'Error interno del servidor.' });
    }
};

/* ── Cambiar contraseña (requiere sesión) ── */
export const changePasswordController = async (req, res) => {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
        return res.status(400).json({ success: false, error: 'Todos los campos son requeridos.' });
    }
    if (String(newPassword).length < MIN_PASSWORD) {
        return res.status(400).json({ success: false, error: `La nueva contraseña debe tener al menos ${MIN_PASSWORD} caracteres.` });
    }

    try {
        const valid = await bcrypt.compare(currentPassword, req.user.password);
        if (!valid) {
            // 400 (no 401): 401 queda reservado a "sesión no válida".
            return res.status(400).json({ success: false, error: 'La contraseña actual es incorrecta.' });
        }

        const hashedNew = await bcrypt.hash(newPassword, SALT_ROUNDS);
        const result = await pool.query(
            'UPDATE users SET password = $1 WHERE id = $2 RETURNING id, password',
            [hashedNew, req.user.id],
        );
        notifyPasswordChanged(req.user, langOf(req));
        // El token anterior deja de valer (lleva la huella de la contraseña vieja): se entrega
        // uno nuevo para que este dispositivo siga con la sesión abierta.
        res.status(200).json({
            success: true,
            message: 'Contraseña actualizada correctamente.',
            token: createUserToken(result.rows[0]),
        });
    } catch (err) {
        console.error('❌ Error cambiando contraseña:', err.message);
        res.status(500).json({ success: false, error: 'Error interno del servidor.' });
    }
};

/* ── Restablecer contraseña (tras verificar el código enviado al correo) ── */
export const resetPasswordController = async (req, res) => {
    const { email, newPassword, verifyToken } = req.body;

    if (!email || !newPassword) {
        return res.status(400).json({ success: false, error: 'Email y nueva contraseña son requeridos.' });
    }
    if (String(newPassword).length < MIN_PASSWORD) {
        return res.status(400).json({ success: false, error: `La nueva contraseña debe tener al menos ${MIN_PASSWORD} caracteres.` });
    }
    // Sin esto cualquiera podría cambiar la contraseña de otra cuenta sabiendo solo su correo.
    if (!consumeVerifiedEmail(email, verifyToken, 'reset')) {
        return res.status(403).json({
            success: false,
            code: 'VERIFY_EXPIRED',
            error: langOf(req) === 'EN'
                ? 'Your code expired or is not valid. Request a new one.'
                : 'El código de verificación caducó o no es válido. Vuelve a solicitarlo.',
        });
    }

    try {
        const hashedNew = await bcrypt.hash(newPassword, SALT_ROUNDS);
        const result = await pool.query(
            'UPDATE users SET password = $1 WHERE LOWER(email) = LOWER($2) RETURNING username, email',
            [hashedNew, String(email).trim()],
        );
        if (result.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'Usuario no encontrado.' });
        }
        const u = result.rows[0];
        clearFails(u.email, u.username);
        notifyPasswordChanged(u, langOf(req));
        res.status(200).json({ success: true, message: 'Contraseña actualizada correctamente.' });
    } catch (err) {
        console.error('❌ Error reseteando contraseña:', err.message);
        res.status(500).json({ success: false, error: 'Error interno del servidor.' });
    }
};
