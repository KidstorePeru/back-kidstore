// src/routes/orders.routes.js
import { Router } from 'express';
import { saveOrderController, getMyOrdersController, trackOrderController, resendTrackLinksController } from '../controllers/orders.controller.js';
import {
    customerMessagesController, customerSendController, customerAccessController, customerImageController,
    customerClubChoiceController,
} from '../controllers/chat.controller.js';
import { requireUser } from '../lib/session.js';
import { rateLimit } from '../middlewares/rateLimit.middleware.js';

const router = Router();

// Guardar pedido (lo llama el checkout del front al confirmar la compra; también para
// invitados sin cuenta). El límite es por IP del cliente.
router.post(
    '/orders',
    rateLimit({ windowMs: 10 * 60 * 1000, max: 30, message: 'Demasiados pedidos seguidos. Espera unos minutos.' }),
    saveOrderController,
);

// Historial del usuario con sesión (sus pedidos por el correo de su cuenta). El estado lo
// cambia el administrador desde /admin/orders/status.
router.get('/orders/me', requireUser, getMyOrdersController);

// Seguimiento sin cuenta con el código del pedido (página /mi-pedido). La página lo consulta
// cada pocos segundos mientras está abierta: el límite es amplio.
router.get(
    '/orders/track/:token',
    rateLimit({ windowMs: 10 * 60 * 1000, max: 400, message: 'Demasiadas consultas. Espera unos minutos.' }),
    trackOrderController,
);

// "Perdí el enlace de mi pedido": se reenvían los enlaces al correo del pedido (si existe).
// Límite bajo: cada intento manda un correo.
router.post(
    '/orders/track/resend',
    rateLimit({ windowMs: 15 * 60 * 1000, max: 5, message: 'Demasiados intentos. Espera unos minutos.' }),
    resendTrackLinksController,
);

// Chat del pedido (solo pedidos con comprobante). La lectura espera hasta 25 s si no hay
// mensajes nuevos ("long polling"): ~25 consultas cada 10 min por página abierta.
const chatRead = rateLimit({ windowMs: 10 * 60 * 1000, max: 600, message: 'Demasiadas consultas. Espera unos minutos.' });
const chatWrite = rateLimit({ windowMs: 10 * 60 * 1000, max: 60, message: 'Estás enviando muchos mensajes. Espera unos minutos.' });
router.get('/orders/track/:token/messages', chatRead, customerMessagesController);
router.post('/orders/track/:token/messages', chatWrite, customerSendController);
router.get('/orders/track/:token/messages/:mid/image', chatRead, customerImageController);
// Club de Fortnite Global: elige activarlo con un código o con su cuenta.
router.post('/orders/track/:token/club', chatWrite, customerClubChoiceController);
router.post(
    '/orders/track/:token/access',
    rateLimit({ windowMs: 10 * 60 * 1000, max: 10, message: 'Demasiados intentos. Espera unos minutos.' }),
    customerAccessController,
);

export default router;
