// src/app.js
import express from 'express';
import cors    from 'cors';
import dotenv  from 'dotenv';
import pool, { initDB } from './db.js';
import { sweepExpiredAccess } from './lib/chat.js';
import { backfillProofHashes } from './lib/proofHashes.js';
import { releaseWaits, startOrderEvents } from './lib/chatBus.js';
import { sweepChatNotices } from './lib/chatNotice.js';
import { sweepReviewAsks } from './lib/reviewAsk.js';
import { safeBody } from './lib/cleanText.js';
import { flushOrderNews } from './lib/orderNews.js';
import { alertAdmins } from './lib/adminAlert.js';
import { closeConnections, closeGently, isClosing } from './lib/shutdown.js';
import { mailsSettled } from './services/email.service.js';
import { startAutoDelivery } from './lib/autoDelivery.js';
import { startGifts } from './lib/gifts.js';
import { giftHookController } from './controllers/gifts.controller.js';
import { startBackups, stopBackups } from './lib/backup.js';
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
import giftsRoutes        from './routes/gifts.routes.js';
import complaintsRoutes   from './routes/complaints.routes.js';
import backupsRoutes      from './routes/backups.routes.js';
import { requireAdmin }   from './middlewares/adminAuth.middleware.js';
import { gzipJson }       from './middlewares/gzip.middleware.js';

dotenv.config();

export const app = express();

// Railway pone un proxy delante: así req.ip es la IP real del cliente (límite de peticiones).
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
});
app.use(closeConnections);
app.use(gzipJson);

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
// maxAge: el navegador recuerda el permiso (Chrome, 2 horas) y no pregunta antes de cada llamada.
app.use(cors({ origin: (origin, cb) => cb(null, allowedOrigin(origin)), maxAge: 86_400 }));
// Avisos del panel de regalos: la firma se comprueba sobre el cuerpo tal como llega, así que va antes de cualquier lectura.
app.post('/webhooks/regalos', express.raw({ type: () => true, limit: '300kb' }), giftHookController);
// /admin/*: la clave se comprueba ANTES de leer cuerpos grandes (nadie sin clave hace trabajar al servidor).
app.use('/admin', requireAdmin);
// Imágenes del chat y capturas de la entrega o del reembolso (hasta 6 a la vez) desde el panel.
app.use('/admin/orders', express.json({ limit: '25mb', reviver: safeBody }));
// El pedido y los mensajes del chat pueden traer una captura (hasta 4,5 MB): su ruta lee el cuerpo ella misma, después de
// mirar el límite por IP. El resto, 200 kb.
const WITH_IMAGE = /^\/orders(\/track\/[^/]+\/messages)?\/?$/i;
const smallBody = express.json({ limit: '200kb', reviver: safeBody });
app.use((req, res, next) => (req.method === 'POST' && WITH_IMAGE.test(req.path) ? next() : smallBody(req, res, next)));
app.use((req, res, next) => { req.body ??= {}; next(); });

app.get('/health', (req, res) => res.status(200).json({ status: 'up' }));

// /ready: además, la base de datos responde (para el monitor externo). Una sola consulta a la vez, por si lo llaman mucho.
let dbCheck = null;
const dbAnswers = () => (dbCheck ??= Promise.race([
    pool.query('SELECT 1').then(() => true, () => false),
    new Promise((r) => { setTimeout(() => r(false), 3_000).unref(); }),
]).finally(() => { dbCheck = null; }));
app.get('/ready', async (req, res) => {
    const ok = !isClosing() && await dbAnswers();
    res.set('Cache-Control', 'no-store').status(ok ? 200 : 503).json({ status: ok ? 'ready' : 'down' });
});

app.use('/', verificationRoutes);
app.use('/', ordersRoutes);
app.use('/', authRoutes);
app.use('/', adminRoutes);
app.use('/', configRoutes);
app.use('/', seasonRoutes);
app.use('/', reviewsRoutes);
app.use('/', pushRoutes);
app.use('/', autoRoutes);
app.use('/', giftsRoutes);
app.use('/', complaintsRoutes);
app.use('/', backupsRoutes);

// Ruta inexistente: JSON (como el resto de la API) en vez de la página HTML de Express.
app.use((req, res) => res.status(404).json({ success: false, error: 'Ruta no encontrada.' }));

// JSON mal formado u otros errores no controlados: respuesta JSON en vez de la página de Express.
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.type === 'entity.parse.failed' ? 400 : err.status || 500;
    if (status === 413) return res.status(413).json({ success: false, code: 'TOO_LARGE', error: 'Lo que enviaste es demasiado grande. Prueba con una imagen más liviana.' });
    if (status >= 500) console.error('❌ Error no controlado:', err.message);
    res.status(status).json({ success: false, error: status === 400 ? 'Solicitud no válida.' : 'Error interno del servidor.' });
});

const PORT = process.env.PORT || 3001;
let server = null;

/** Apagado ordenado (ver lib/shutdown.js). true = no quedó nada a medias. */
export const shutdown = (opts) => (server ? closeGently(server, {
    release: () => { releaseWaits(); stopBackups(); },
    flush: [flushOrderNews, mailsSettled],
    end: () => pool.end(),
    ...opts,
}) : Promise.resolve(true));

async function stop(why, code) {
    if (isClosing()) return;
    console.log(`🛑 Apagando el servidor (${why})…`);
    const clean = await shutdown();
    console.log(clean ? '✅ Apagado: no quedó nada a medias.' : '⚠️ Apagado con conexiones a medias (se acabó el tiempo).');
    process.exit(code);
}
process.once('SIGTERM', () => stop('SIGTERM', 0));
process.once('SIGINT', () => stop('SIGINT', 0));

// Un error suelto no tumba la tienda: se anota y se avisa al equipo (como mucho una vez cada 30 min).
let warnedAt = 0;
const report = (what, err) => {
    console.error(`❌ ${what}:`, err?.stack || err);
    if (Date.now() - warnedAt < 30 * 60_000) return;
    warnedAt = Date.now();
    alertAdmins({
        title: '⚠️ Error en el servidor de la tienda',
        body: 'La tienda sigue funcionando, pero algo falló por dentro. Revisa los registros del back en Railway.',
        url: '/admin', tag: 'server-error',
    });
};
process.on('unhandledRejection', (err) => report('Promesa sin atender', err));
// Aquí no se sabe en qué quedó el proceso: se cierra con orden y Railway lo vuelve a arrancar.
process.on('uncaughtException', (err) => { report('Error no capturado', err); stop('error no capturado', 1); });

const every = (ms, what, fn) => {
    const run = () => fn().catch((err) => console.error(`❌ ${what}:`, err.message));
    run();
    setInterval(run, ms).unref();
};

initDB()
    .then(() => {
        server = app.listen(PORT, () => {
            console.log(`🚀 Servidor corriendo en el puerto ${PORT}`);
        });
        // Avisos al instante entre instancias del servidor (chat y panel).
        startOrderEvents(pool);
        // Recargas que se entregan solas (sin la clave del proveedor no hace nada).
        startAutoDelivery();
        // Regalos de la tienda de Fortnite que salen solos (sin la clave del panel de regalos no hace nada).
        startGifts();
        // Libro de Reclamaciones: recuerda las hojas que vencen pronto.
        startComplaintReminders();
        // Respaldo diario de la base de datos, desde las 4:00 a. m. de Lima.
        startBackups();
        // Accesos a cuentas guardados en el chat: se borran solos a las 24 h, y el QR de TikTok en cuanto vence.
        every(60_000, 'Limpieza de accesos del chat', () => sweepExpiredAccess()
            .then((n) => { if (n) console.log(`🔒 ${n} acceso(s) o QR del chat borrados: ya vencieron`); }));
        // Clientes que cerraron la página sin leer nuestro mensaje: les llega el correo.
        every(30_000, 'Avisos de chat pendientes', sweepChatNotices);
        // Entregados ayer y aún sin reseña: un recordatorio, solo de día.
        every(5 * 60_000, 'Recordatorios de reseña', () => sweepReviewAsks()
            .then((n) => { if (n) console.log(`⭐ ${n} recordatorio(s) de reseña enviados`); }));
        // Capturas anteriores a la detección de repetidas.
        backfillProofHashes();
    })
    .catch((err) => {
        console.error('❌ No se pudo conectar a la BD:', err.message);
        process.exit(1);
    });
