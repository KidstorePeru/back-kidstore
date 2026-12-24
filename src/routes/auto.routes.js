// Entregas automáticas (ver controllers/auto.controller.js).
import { Router } from 'express';
import {
    playerCheckController, getAutoController, putAutoController, testAutoController, putAutoGameController, retryAutoController, targetAutoController,
    manualAutoController,
} from '../controllers/auto.controller.js';
import { viaAccountController } from '../controllers/chat.controller.js';
import { requireAdmin } from '../middlewares/adminAuth.middleware.js';
import { rateLimit } from '../middlewares/rateLimit.middleware.js';

const router = Router();

router.post('/player-check', rateLimit({ windowMs: 10 * 60 * 1000, max: 40, message: 'Demasiadas comprobaciones. Espera unos minutos.' }), playerCheckController);
router.get('/admin/auto', requireAdmin, getAutoController);
router.put('/admin/auto', requireAdmin, putAutoController);
router.post('/admin/auto/test', requireAdmin, testAutoController);
router.put('/admin/auto/games/:game', requireAdmin, putAutoGameController);
router.post('/admin/auto/orders/:id/retry', requireAdmin, retryAutoController);
router.post('/admin/auto/orders/:id/target', requireAdmin, targetAutoController);
router.post('/admin/auto/orders/:id/manual', requireAdmin, manualAutoController);
router.post('/admin/auto/orders/:id/via-account', requireAdmin, viaAccountController);

export default router;
