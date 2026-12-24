// src/routes/push.routes.js — avisos push (panel y página del pedido).
import { Router } from 'express';
import {
    pushKeyController, adminPushStatusController, adminPushSubscribeController, adminPushUnsubscribeController,
    adminPushTestController, adminPushDevicesController, adminPushRemoveDeviceController, customerPushSubscribeController, customerPushUnsubscribeController,
} from '../controllers/push.controller.js';
import { requireAdmin } from '../middlewares/adminAuth.middleware.js';
import { perOrder, rateLimit, TOO_MANY } from '../middlewares/rateLimit.middleware.js';

const router = Router();
const read = rateLimit({ windowMs: 10 * 60 * 1000, max: 600, message: 'Demasiadas consultas. Espera unos minutos.' });
const write = perOrder({ windowMs: 10 * 60 * 1000, max: 20, ipMax: 200, message: { ES: 'Demasiados intentos. Espera unos minutos.', EN: TOO_MANY.EN } });

router.get('/push/key', read, pushKeyController);

router.get('/admin/push',              requireAdmin, adminPushStatusController);
router.post('/admin/push/subscribe',   requireAdmin, adminPushSubscribeController);
router.post('/admin/push/unsubscribe', requireAdmin, adminPushUnsubscribeController);
router.post('/admin/push/test',        requireAdmin, adminPushTestController);
router.get('/admin/push/devices',        requireAdmin, adminPushDevicesController);
router.delete('/admin/push/devices/:id', requireAdmin, adminPushRemoveDeviceController); // :id = 'all' los quita todos

router.post('/orders/track/:token/push',     write, customerPushSubscribeController);
router.post('/orders/track/:token/push/off', write, customerPushUnsubscribeController);

export default router;
