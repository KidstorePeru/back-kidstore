// src/app.js
import express from 'express';
import cors    from 'cors';
import dotenv  from 'dotenv';
import pool, { initDB } from './db.js';
import { sweepExpiredAccess } from './lib/chat.js';
import { startOrderEvents } from './lib/chatBus.js';
import { startAutoDelivery } from './lib/autoDelivery.js';
import { startComplaintReminders } from './controllers/complaints.controller.js';

import verificationRoutes from './routes/verification.routes.js';
import ordersRoutes       from './routes/orders.routes.js';
import authRoutes         from './routes/auth.routes.js';
import adminRoutes        from './routes/admin.routes.js';
import configRoutes       from './routes/config.routes.js';
import seasonRoutes       from './routes/season.routes.js';
import reviewsRoutes      from './routes/reviews.routes.js';
import pushRoutes         from './routes/push.routes.js';
import autoRoutes         from './routes/auto.routes.js';
import complaintsRoutes   from './routes/complaints.routes.js';
import { requireAdmin }   from './middlewares/adminAuth.middleware.js';

dotenv.config();

const app = express();

// Railway pone un proxy delante: así req.ip es la IP real del cliente (límite de peticiones).
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
});

// El navegador solo llama al backend desde la web (kidstoreperu.com) o en desarrollo local.
// Los proxies del front (servidor a servidor) no envían Origin y no se ven afectados.
// CORS_ORIGINS (opcional) añade orígenes separados por comas.
// En Railway solo la web real (más CORS_ORIGINS); localhost y la red de casa, solo en tu computadora.
const ON_RAILWAY = !!(process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME);
const extraOrigins = (process.env.CORS_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean);
const allowedOrigin = (origin) =>
    !origin ||
    /^https:\/\/(www\.)?kidstoreperu\.com$/.test(origin) ||
    (!ON_RAILWAY && /^http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+)(:\d+)?$/.test(origin)) ||
    extraOrigins.includes(origin);
app.use(cors({ origin: (origin, cb) => cb(null, allowedOrigin(origin)) }));
// POST /orders puede traer la imagen del comprobante (base64, ~3 MB máx.); el resto, 200 kb.
app.use('/orders', express.json({ limit: '4.5mb' }));
// /admin/*: la clave se comprueba ANTES de leer cuerpos grandes (nadie sin clave hace trabajar al servidor).
app.use('/admin', requireAdmin);
// Imágenes del chat y capturas de la entrega o del reembolso (hasta 6 a la vez) desde el panel.
app.use('/admin/orders', express.json({ limit: '25mb' }));
app.use(express.json({ limit: '200kb' }));

app.get('/health', (req, res) => res.status(200).json({ status: 'up' }));

app.use('/', verificationRoutes);
app.use('/', ordersRoutes);
app.use('/', authRoutes);
app.use('/', adminRoutes);
app.use('/', configRoutes);
app.use('/', seasonRoutes);
app.use('/', reviewsRoutes);
app.use('/', pushRoutes);
app.use('/', autoRoutes);
app.use('/', complaintsRoutes);

// Ruta inexistente: JSON (como el resto de la API) en vez de la página HTML de Express.
app.use((req, res) => res.status(404).json({ success: false, error: 'Ruta no encontrada.' }));

// JSON mal formado u otros errores no controlados: respuesta JSON en vez de la página de Express.
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.type === 'entity.parse.failed' ? 400 : err.status || 500;
    if (status >= 500) console.error('❌ Error no controlado:', err.message);
    res.status(status).json({ success: false, error: status === 400 ? 'Solicitud no válida.' : 'Error interno del servidor.' });
});

const PORT = process.env.PORT || 3001;

initDB()
    .then(() => {
        app.listen(PORT, () => {
            console.log(`🚀 Servidor corriendo en el puerto ${PORT}`);
        });
        // Avisos al instante entre instancias del servidor (chat y panel).
        startOrderEvents(pool);
        // Recargas que se entregan solas (sin la clave del proveedor no hace nada).
        startAutoDelivery();
        // Libro de Reclamaciones: recuerda las hojas que vencen pronto.
        startComplaintReminders();
        // Accesos a cuentas guardados en el chat: se borran solos a las 24 h.
        const sweep = () => sweepExpiredAccess()
            .then((n) => { if (n) console.log(`🔒 ${n} acceso(s) de chat borrados por antigüedad`); })
            .catch((err) => console.error('❌ Limpieza de accesos del chat:', err.message));
        sweep();
        setInterval(sweep, 10 * 60 * 1000).unref();
    })
    .catch((err) => {
        console.error('❌ No se pudo conectar a la BD:', err.message);
        process.exit(1);
    });
