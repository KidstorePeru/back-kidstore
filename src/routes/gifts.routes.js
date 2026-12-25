// Regalos de la tienda de Fortnite (ver controllers/gifts.controller.js). El aviso del panel de regalos (webhook) se registra
// en app.js: necesita el cuerpo sin tocar para comprobar la firma.
import { Router } from 'express';
import {
    customerGiftController, getGiftsController, giftCheckController, orderGiftsController, putGiftsController, stopGiftsController, testGiftsController,
} from '../controllers/gifts.controller.js';
import { requireAdmin } from '../middlewares/adminAuth.middleware.js';
import { perOrder, rateLimit } from '../middlewares/rateLimit.middleware.js';

const router = Router(), MIN10 = 10 * 60 * 1000;

router.post('/gift-check', rateLimit({ windowMs: MIN10, max: 60, message: 'Demasiadas comprobaciones. Espera unos minutos.' }), giftCheckController);
router.post('/orders/track/:token/gift', perOrder({ windowMs: MIN10, max: 60, ipMax: 300, message: 'Demasiadas consultas. Espera unos minutos.' }), customerGiftController);
router.get('/admin/gifts', requireAdmin, getGiftsController);
router.put('/admin/gifts', requireAdmin, putGiftsController);
router.post('/admin/gifts/test', requireAdmin, testGiftsController);
router.get('/admin/gifts/orders/:id', requireAdmin, orderGiftsController);
router.post('/admin/gifts/orders/:id/stop', requireAdmin, stopGiftsController);

export default router;
