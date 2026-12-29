// src/routes/orders.routes.js
import express, { Router } from 'express';
import { saveOrderController, getMyOrdersController, trackOrderController, resendTrackLinksController } from '../controllers/orders.controller.js';
import {
    customerMessagesController, customerSendController, customerAccessController, customerImageController,
    customerClubChoiceController, customerTiktokController, customerTiktokQrController,
} from '../controllers/chat.controller.js';
import { requireUser } from '../lib/session.js';
import { perOrder, rateLimit, TOO_MANY } from '../middlewares/rateLimit.middleware.js';
import { safeBody } from '../lib/cleanText.js';

const router = Router();
const MIN1 = 60 * 1000, MIN10 = 10 * MIN1;
// Cuerpos con una captura (base64, ~3 MB máx.): se leen DESPUÉS de mirar el límite.
const withImage = express.json({ limit: '4.5mb', reviver: safeBody });

// Guardar pedido (lo llama el checkout del front al confirmar la compra; también para
// invitados sin cuenta). El límite es por IP del cliente.
router.post(
    '/orders',
    rateLimit({ windowMs: MIN10, max: 30, message: 'Demasiados pedidos seguidos. Espera unos minutos.' }),
    rateLimit({ windowMs: 24 * 60 * MIN1, max: 200, message: 'Llegaron demasiados pedidos desde tu conexión. Escríbenos por WhatsApp y lo hacemos contigo.' }),
    withImage,
    saveOrderController,
);

// Historial del usuario con sesión (sus pedidos por el correo de su cuenta). El estado lo
// cambia el administrador desde /admin/orders/status.
router.get('/orders/me', requireUser, getMyOrdersController);

// Seguimiento sin cuenta con el código del pedido (página /mi-pedido). La página lo consulta
// cada pocos segundos mientras está abierta: el límite es amplio.
router.get(
    '/orders/track/:token',
    perOrder({ windowMs: MIN10, max: 400, ipMax: 4000, message: 'Demasiadas consultas. Espera unos minutos.' }),
    trackOrderController,
);

// "Perdí el enlace de mi pedido": se reenvían los enlaces al correo del pedido (si existe).
// Límite bajo: cada intento manda un correo.
router.post(
    '/orders/track/resend',
    rateLimit({ windowMs: 15 * 60 * 1000, max: 5, message: { ES: 'Demasiados intentos. Espera unos minutos.', EN: TOO_MANY.EN } }),
    resendTrackLinksController,
);

// Chat del pedido (solo pedidos con comprobante). La lectura espera hasta 25 s si no hay
// mensajes nuevos ("long polling"): ~25 consultas cada 10 min por página abierta.
const chatRead = perOrder({ windowMs: MIN10, max: 600, ipMax: 6000, message: 'Demasiadas consultas. Espera unos minutos.' });
const chatWrite = perOrder({ windowMs: MIN10, max: 60, ipMax: 400, message: 'Estás enviando muchos mensajes. Espera unos minutos.' });
router.get('/orders/track/:token/messages', chatRead, customerMessagesController);
router.post('/orders/track/:token/messages', chatWrite, withImage, customerSendController);
router.get('/orders/track/:token/messages/:mid/image', chatRead, customerImageController);
// Club de Fortnite Global: elige activarlo con un código o con su cuenta.
router.post('/orders/track/:token/club', chatWrite, customerClubChoiceController);
// Monedas de TikTok: «Estoy listo», «Ya aprobé» y el código que le mandó TikTok (cada uno avisa al equipo), y el QR que tiene que aprobar.
router.post(
    '/orders/track/:token/tiktok',
    perOrder({ windowMs: MIN10, max: 30, ipMax: 200, message: 'Demasiados intentos. Espera unos minutos.' }),
    customerTiktokController,
);
router.get(
    '/orders/track/:token/tiktok/qr',
    perOrder({ windowMs: MIN10, max: 60, ipMax: 400, message: 'Demasiadas consultas. Espera unos minutos.' }),
    customerTiktokQrController,
);
router.post(
    '/orders/track/:token/access',
    perOrder({ windowMs: MIN10, max: 10, ipMax: 100, message: 'Demasiados intentos. Espera unos minutos.' }),
    customerAccessController,
);

export default router;
