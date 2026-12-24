// src/controllers/auth.controller.js
import pool from '../db.js';
import bcrypt from 'bcrypt';
import { consumeVerifiedEmail, isEmailVerified, USERNAME_RE } from './verification.controller.js';
import { createUserToken } from '../lib/session.js';
import { clearTries, clearUser, deviceToken, guardKey, isLocked, rememberLogin, takeTry } from '../lib/loginGuard.js';
import { cleanLine } from '../lib/cleanText.js';
import { sendEmail } from '../services/email.service.js';
import { emailChangedEmail, passwordChangedEmail } from '../emails/templates.js';

const SALT_ROUNDS = 10;
const MIN_PASSWORD = 8; // contraseñas nuevas (la web ya pide 8); el login acepta las antiguas
// Hash de relleno: si el usuario no existe se compara igual (misma demora) para que el tiempo de
// respuesta no delate qué cuentas existen.
const DUMMY_HASH = bcrypt.hashSync('kidstore-no-account', SALT_ROUNDS);

/** Texto del cuerpo de 1 a 255 caracteres. Más largo no lo es ningún usuario, correo ni contraseña real: ni se cifra ni se guarda. */
const MAX_LEN = 255;
const isShort = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_LEN;
const LONG_PASSWORD = `La contraseña puede tener como máximo ${MAX_LEN} caracteres.`;
const LOCKED = {
    ES: 'Demasiados intentos fallidos con esta cuenta. Espera 15 minutos o restablece tu contraseña.',
    EN: 'Too many failed attempts for this account. Wait 15 minutes or reset your password.',
};

/** Aviso al correo de la cuenta de que su contraseña cambió (no bloquea la respuesta). */
const notifyPasswordChanged = (user, lang) => {
    if (!user?.email) return;
    const { subject, html } = passwordChangedEmail({ name: USERNAME_RE.test(user.username || '') ? user.username : '', lang });
    sendEmail(user.email, subject, html).catch((e) => console.error('⚠️ Aviso de cambio de contraseña no enviado:', e.message));
};
/** Aviso al correo ANTERIOR: si no fue el dueño quien lo cambió, es la única forma de que se entere. */
const notifyEmailMoved = (before, to, lang) => {
    if (!before?.email) return;
    const { subject, html } = emailChangedEmail({ name: USERNAME_RE.test(before.username || '') ? before.username : '', to, lang });
    sendEmail(before.email, subject, html).catch((e) => console.error('⚠️ Aviso de cambio de correo no enviado:', e.message));
};
const langOf = (req) => (String(req.body?.lang || '').toUpperCase() === 'EN' ? 'EN' : 'ES');
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const validEmail = (e) => String(e).length <= 255 && EMAIL_RE.test(String(e));

// Texto del cuerpo, limpio y recortado al tamaño de su columna (teléfono 30, nombre completo 120). Lo que no sea texto ni
// número (una lista, un objeto) cuenta como vacío.
const line = (v, max = MAX_LEN) => (typeof v === 'string' || typeof v === 'number' ? cleanLine(String(v), max) : '');
const text = (v, max) => line(v, max) || null;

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
    if (typeof password !== 'string' || password.length > MAX_LEN) return res.status(400).json({ success: false, error: LONG_PASSWORD });
    // Usuario: letras, números y _ (sin "@": así nadie se pone de usuario el correo de otra persona).
    if (!validEmail(email) || !USERNAME_RE.test(String(username).trim())) {
        return res.status(400).json({ success: false, error: 'Usuario o correo no válidos. El usuario lleva de 3 a 32 letras, números o _.' });
    }
    if (String(password).length < MIN_PASSWORD) {
        return res.status(400).json({ success: false, error: `La contraseña debe tener al menos ${MIN_PASSWORD} caracteres.` });
    }

    // El correo tiene que haber superado un código en los últimos 15 min.
    const unverified = () => res.status(403).json({ success: false, error: 'Debes verificar tu correo con el código antes de crear la cuenta.' });
    if (!isEmailVerified(email, verifyToken, 'register')) return unverified();

    let giveBack = null;
    try {
        // Antes de gastar el código: con el usuario ocupado basta con elegir otro.
        const dup = await pool.query('SELECT 1 FROM users WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($2) LIMIT 1', [String(username).trim(), String(email).trim()]);
        if (dup.rowCount) return res.status(400).json({ success: false, error: 'El usuario o correo ya existe.' });
        const hashedPassword = await bcrypt.hash(password, SALT_ROUNDS);
        giveBack = consumeVerifiedEmail(email, verifyToken, 'register');
        if (!giveBack) return unverified();
        const result = await pool.query(
            `INSERT INTO users (username, email, password, phone, full_name, verified)
             VALUES ($1, $2, $3, $4, $5, TRUE)
             RETURNING id, username, email, password, phone, full_name, created_at`,
            [String(username).trim(), String(email).trim(), hashedPassword, text(phone, 30), text(fullName, 120)],
        );
        const user = result.rows[0];
        rememberLogin(user.id, req.ip);
        res.status(201).json({ success: true, user: publicUser(user), token: createUserToken(user), device: deviceToken(user.id) });
    } catch (error) {
        console.error('Error en registro:', error.message);
        giveBack?.(); // la cuenta no se creó: el código sigue valiendo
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
    if ((username && !isShort(username)) || (email && !isShort(email))) {
        return res.status(400).json({ success: false, error: 'Usuario o correo no válidos.' });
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

/**
 * Pasa al correo nuevo los pedidos de la cuenta, para que «Mis pedidos» no se vacíe y los avisos lleguen al correo que usa.
 * Los que hizo otra persona escribiendo ese correo (guest) no: no son suyos. Un número que el correo nuevo ya tenga se
 * queda donde está (UNIQUE user_email + order_id); se sigue abriendo desde su enlace.
 */
const moveOrders = (client, from, to) => client.query(
    `UPDATE orders o SET user_email = $2::varchar
      WHERE LOWER(o.user_email) = LOWER($1) AND o.guest IS NOT TRUE
        AND NOT EXISTS (SELECT 1 FROM orders x WHERE x.order_id = o.order_id AND x.id <> o.id AND x.user_email = $2::varchar)
        AND NOT EXISTS (SELECT 1 FROM orders x WHERE x.order_id = o.order_id AND x.id < o.id AND LOWER(x.user_email) = LOWER($1) AND x.guest IS NOT TRUE)`,
    [from, to]).then((r) => r.rowCount);

/* ── Actualización de perfil (requiere sesión) ── */
export const updateUserController = async (req, res) => {
    // El usuario sale del token (req.user). `newEmail` (opcional) cambia el correo y debe
    // venir verificado por código, igual que en el registro.
    const { username, phone, fullName, newEmail, verifyToken, currentPassword } = req.body;
    const EN = langOf(req) === 'EN';

    let emailToSet = null;
    if (newEmail && String(newEmail).toLowerCase() !== String(req.user.email).toLowerCase()) {
        if (!validEmail(newEmail)) {
            return res.status(400).json({ error: 'El nuevo correo no es válido.' });
        }
        // El correo es la llave de la cuenta (ahí llegan los códigos): con una sesión abierta en un equipo ajeno no basta.
        // Va antes que el código del correo nuevo, que es de un solo uso.
        if (typeof currentPassword !== 'string' || !currentPassword) {
            // Sin ese dato siquiera: es una página abierta de antes de que lo pidiéramos y no tiene dónde escribirla.
            const old = currentPassword === undefined;
            return res.status(400).json({ code: 'PASSWORD_REQUIRED', error: EN
                ? (old ? 'To change your email we now ask for your current password too. Reload the page and try again.' : 'Enter your current password to change your email.')
                : (old ? 'Para cambiar tu correo ahora pedimos también tu contraseña actual. Recarga la página e inténtalo de nuevo.' : 'Escribe tu contraseña actual para cambiar tu correo.') });
        }
        const tries = `pw:${req.user.id}`;
        if (isLocked(tries)) return res.status(429).json({ code: 'LOCKED', error: LOCKED[EN ? 'EN' : 'ES'] });
        takeTry(tries);
        if (currentPassword.length > MAX_LEN || !await bcrypt.compare(currentPassword, req.user.password)) {
            return res.status(400).json({ code: 'PASSWORD_WRONG', error: EN ? 'That is not your current password.' : 'Esa no es tu contraseña actual.' });
        }
        clearTries(tries);
        emailToSet = String(newEmail).trim();
    }
    const newName = username !== undefined && String(username).trim() !== req.user.username ? String(username).trim() : null;
    // Solo se valida si cambia (hay cuentas antiguas con otro formato que siguen funcionando).
    if (newName !== null && !USERNAME_RE.test(newName)) {
        return res.status(400).json({ error: 'El usuario lleva de 3 a 32 letras, números o _ (sin espacios).' });
    }
    const unverified = () => res.status(403).json({ code: 'VERIFY_EXPIRED', error: EN ? 'Verify the new email with the code before changing it.' : 'Verifica el nuevo correo con el código antes de cambiarlo.' });
    if (emailToSet && !isEmailVerified(emailToSet, verifyToken, 'email-change')) return unverified();

    let client = null, giveBack = null;
    try {
        // Antes de gastar el código: si algo está ocupado, basta con corregirlo.
        if (newName !== null || emailToSet) {
            const dup = await pool.query('SELECT 1 FROM users WHERE (LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($2)) AND id <> $3 LIMIT 1', [newName, emailToSet, req.user.id]);
            if (dup.rowCount) return res.status(400).json({ error: 'Ese usuario o correo ya está en uso.' });
        }
        if (emailToSet) {
            giveBack = consumeVerifiedEmail(emailToSet, verifyToken, 'email-change');
            if (!giveBack) return unverified();
        }
        client = await pool.connect();
        await client.query('BEGIN');
        // El correo de ahora mismo, con la cuenta bloqueada: dos cambios seguidos no dejan pedidos por el camino.
        const before = (await client.query('SELECT username, email FROM users WHERE id = $1 FOR UPDATE', [req.user.id])).rows[0];
        const result = await client.query(
            `UPDATE users
                SET username  = COALESCE($1, username),
                    phone     = COALESCE($2, phone),
                    full_name = COALESCE($3, full_name),
                    email     = COALESCE($4, email)
              WHERE id = $5
            RETURNING id, username, email, phone, full_name, created_at`,
            [text(username), phone === undefined ? null : line(phone, 30), fullName === undefined ? null : line(fullName, 120), emailToSet, req.user.id],
        );
        if (result.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Usuario no encontrado.' });
        }
        if (emailToSet) {
            const orders = await moveOrders(client, before.email, emailToSet);
            // Si no fue el dueño, el equipo necesita saber cuál era su correo para devolverle la cuenta y sus pedidos.
            await client.query('INSERT INTO admin_audit (action, detail) VALUES ($1, $2)',
                ['user_email', JSON.stringify({ userId: req.user.id, username: before.username, from: before.email, to: emailToSet, orders })]);
        }
        await client.query('COMMIT');
        if (emailToSet) notifyEmailMoved(before, emailToSet, EN ? 'EN' : 'ES');
        res.json({ message: 'Perfil actualizado correctamente', user: publicUser(result.rows[0]) });
    } catch (error) {
        await client?.query('ROLLBACK').catch(() => {});
        giveBack?.(); // no se cambió nada: el código sigue valiendo
        console.error('Error al actualizar usuario:', error.message);
        if (error.code === '23505' && error.table === 'users') {
            return res.status(400).json({ error: 'Ese usuario o correo ya está en uso.' });
        }
        res.status(500).json({ error: 'Error interno del servidor.' });
    } finally {
        client?.release();
    }
};

/* ── Login ── */
export const loginController = async (req, res) => {
    const { identifier, password, device } = req.body;
    const EN = langOf(req) === 'EN';
    const wrong = EN ? 'Incorrect username/email or password.' : 'Usuario/correo o contraseña incorrectos.';

    if (!identifier || !password) {
        return res.status(400).json({ success: false, error: 'Usuario/email y contraseña son requeridos.' });
    }
    if (!isShort(identifier) || !isShort(password)) return res.status(400).json({ success: false, error: wrong });
    const id = identifier.trim();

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
        const key = await guardKey({ user, typed: id, ip: req.ip, device });
        if (isLocked(key)) return res.status(429).json({ success: false, code: 'LOCKED', error: LOCKED[EN ? 'EN' : 'ES'] });
        takeTry(key);
        const valid = await bcrypt.compare(password, user ? user.password : DUMMY_HASH);
        if (!user || !valid) return res.status(401).json({ success: false, error: wrong });
        clearTries(key);
        rememberLogin(user.id, req.ip);

        res.status(200).json({ success: true, user: publicUser(user), token: createUserToken(user), device: deviceToken(user.id) });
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
    if (!isShort(newPassword)) return res.status(400).json({ success: false, error: LONG_PASSWORD });
    if (String(newPassword).length < MIN_PASSWORD) {
        return res.status(400).json({ success: false, error: `La nueva contraseña debe tener al menos ${MIN_PASSWORD} caracteres.` });
    }

    const tries = `pw:${req.user.id}`;
    if (isLocked(tries)) return res.status(429).json({ success: false, code: 'LOCKED', error: LOCKED[langOf(req)] });
    takeTry(tries);
    try {
        const valid = isShort(currentPassword) && await bcrypt.compare(currentPassword, req.user.password);
        if (!valid) {
            // 400 (no 401): 401 queda reservado a "sesión no válida".
            return res.status(400).json({ success: false, error: 'La contraseña actual es incorrecta.' });
        }

        const hashedNew = await bcrypt.hash(newPassword, SALT_ROUNDS);
        const result = await pool.query(
            'UPDATE users SET password = $1 WHERE id = $2 RETURNING id, password',
            [hashedNew, req.user.id],
        );
        clearUser(req.user.id);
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
    if (!isShort(newPassword)) return res.status(400).json({ success: false, error: LONG_PASSWORD });
    if (String(newPassword).length < MIN_PASSWORD) {
        return res.status(400).json({ success: false, error: `La nueva contraseña debe tener al menos ${MIN_PASSWORD} caracteres.` });
    }
    // Sin esto cualquiera podría cambiar la contraseña de otra cuenta sabiendo solo su correo.
    const giveBack = consumeVerifiedEmail(email, verifyToken, 'reset');
    if (!giveBack) {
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
            'UPDATE users SET password = $1 WHERE LOWER(email) = LOWER($2) RETURNING id, username, email',
            [hashedNew, String(email).trim()],
        );
        if (result.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'Usuario no encontrado.' });
        }
        const u = result.rows[0];
        clearUser(u.id);
        notifyPasswordChanged(u, langOf(req));
        res.status(200).json({ success: true, message: 'Contraseña actualizada correctamente.' });
    } catch (err) {
        console.error('❌ Error reseteando contraseña:', err.message);
        giveBack(); // la contraseña no se cambió: el código sigue valiendo
        res.status(500).json({ success: false, error: 'Error interno del servidor.' });
    }
};
