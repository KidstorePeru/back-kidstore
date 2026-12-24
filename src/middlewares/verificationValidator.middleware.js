// src/middlewares/verificationValidator.middleware.js
import Joi from 'joi';

const INVALID = 'Debe ser un email válido.', MISSING = 'El email es requerido.';
const ENGLISH = { [INVALID]: 'Enter a valid email.', [MISSING]: 'Enter your email.' };

const verificationSchema = Joi.object({
    email: Joi.string().email().required().messages({
        'string.base': INVALID,
        'string.empty': MISSING,
        'string.email': INVALID,
        'any.required': MISSING,
    }),
    // Solo se usa para saludar en el correo — no es crítico ni identifica a nadie.
    username: Joi.string().min(1).max(50).optional().allow('', null),
    lang: Joi.string().valid('ES', 'EN', 'es', 'en').optional(),
    // Ajusta el texto del correo: registro / recuperación / cambio de correo.
    purpose: Joi.string().valid('register', 'reset', 'email-change').optional(),
});

export const validateVerificationRequest = (req, res, next) => {
    const { error } = verificationSchema.validate(req.body, { allowUnknown: true });
    if (error) {
        const { message, path } = error.details[0], bad = path[0] === 'email';
        const EN = typeof req.body.lang === 'string' && req.body.lang.toUpperCase() === 'EN';
        return res.status(400).json({ success: false, ...(bad ? { code: 'BAD_EMAIL' } : {}), error: bad && EN ? ENGLISH[message] : message });
    }
    next();
};
