// src/routes/reviews.routes.js — recepción, reseñas del cliente, moderación y lista pública.
import { Router } from 'express';
import {
    customerReceivedController, customerReviewController, customerProblemController, adminChatStateController,
    adminReviewsController, adminReviewStatusController, adminReviewImageController,
    publicReviewsController, publicReviewImageController,
} from '../controllers/reviews.controller.js';
import { requireAdmin } from '../middlewares/adminAuth.middleware.js';
import { perOrder, rateLimit } from '../middlewares/rateLimit.middleware.js';

const router = Router();
const write = perOrder({ windowMs: 10 * 60 * 1000, max: 20, ipMax: 200, message: 'Demasiados intentos. Espera unos minutos.' });
const read = rateLimit({ windowMs: 10 * 60 * 1000, max: 300, message: 'Demasiadas consultas. Espera unos minutos.' });

router.post('/orders/track/:token/received', write, customerReceivedController);
router.post('/orders/track/:token/review',   write, customerReviewController);
router.post('/orders/track/:token/problem',  write, customerProblemController);
router.patch('/admin/orders/:id/chat',       requireAdmin, adminChatStateController);

router.get('/admin/reviews',               requireAdmin, adminReviewsController);
router.patch('/admin/reviews/:id',         requireAdmin, adminReviewStatusController);
router.get('/admin/reviews/:id/image',     requireAdmin, adminReviewImageController);

router.get('/reviews',           read, publicReviewsController);
router.get('/reviews/:id/image', read, publicReviewImageController);

export default router;
