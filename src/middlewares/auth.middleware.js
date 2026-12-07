// Clave interna del front (GET /site-config). Sin INTERNAL_API_KEY configurada se deniega todo.
import crypto from 'node:crypto';

const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();

export const authenticate = (req, res, next) => {
    const expected = process.env.INTERNAL_API_KEY || '';
    const given = String(req.headers['x-api-key'] || '');
    if (expected && crypto.timingSafeEqual(digest(given), digest(expected))) return next();
    res.status(401).json({ error: 'No autorizado. Se requiere API Key válida.' });
};
