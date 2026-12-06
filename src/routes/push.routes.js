// src/routes/push.routes.js — avisos push (panel y página del pedido).
import { Router } from 'express';
import {
    pushKeyController, adminPushStatusController, adminPushSubscribeController, adminPushUnsubscribeController,
    adminPushTestController, customerPushSubscribeController, customerPushUnsubscribeController,
} from '../controllers/push.controller.js';
import { requireAdmin } from '../middlewares/adminAuth.middleware.js';
import { rateLimit } from '../middlewares/rateLimit.middleware.js';

const router = Router();
const read = rateLimit({ windowMs: 10 * 60 * 1000, max: 120, message: 'Demasiadas consultas. Espera unos minutos.' });
const write = rateLimit({ windowMs: 10 * 60 * 1000, max: 20, message: 'Demasiados intentos. Espera unos minutos.' });

router.get('/push/key', read, pushKeyController);

router.get('/admin/push',              requireAdmin, adminPushStatusController);
router.post('/admin/push/subscribe',   requireAdmin, adminPushSubscribeController);
router.post('/admin/push/unsubscribe', requireAdmin, adminPushUnsubscribeController);
router.post('/admin/push/test',        requireAdmin, adminPushTestController);

router.post('/orders/track/:token/push',     write, customerPushSubscribeController);
router.post('/orders/track/:token/push/off', write, customerPushUnsubscribeController);

export default router;
