// src/routes/admin.routes.js
// Solo los proxies del front (servidor) llaman aquí, con x-admin-key, después de validar la
// cookie de sesión del administrador. El login del panel lo resuelve el front (/api/admin-login).
import { Router } from 'express';
import {
  getAllOrdersController,
  adminUpdateStatusController,
  getRegisteredUsersController,
  getOrderProofController,
  adminOrderEventsController,
  adminHandOverController,
} from '../controllers/admin.controller.js';
import {
  adminMessagesController, adminSendController, adminImageController, adminAccessController, adminTiktokController, adminTiktokOtpController,
} from '../controllers/chat.controller.js';
import { loginAlertController, auditController } from '../controllers/security.controller.js';
import { requireAdmin } from '../middlewares/adminAuth.middleware.js';

const router = Router();

router.get('/admin/orders',          requireAdmin, getAllOrdersController);
// Novedades al instante para el panel (long polling): cualquier cambio en cualquier pedido.
router.get('/admin/orders/events',   requireAdmin, adminOrderEventsController);
router.patch('/admin/orders/status', requireAdmin, adminUpdateStatusController);
// «Ya lo entregué»: lo que se hace a mano en un pedido que también lleva algo que sale solo
router.post('/admin/orders/:id/done', requireAdmin, adminHandOverController);
router.get('/admin/users',           requireAdmin, getRegisteredUsersController);
router.get('/admin/orders/:id/proof', requireAdmin, getOrderProofController);
// Seguridad del panel: aviso al entrar (lo llama /api/admin-login del front) y últimos movimientos.
router.post('/admin/login-alert',    requireAdmin, loginAlertController);
router.get('/admin/audit',           requireAdmin, auditController);
// Chat del pedido
router.get('/admin/orders/:id/messages',                 requireAdmin, adminMessagesController);
router.post('/admin/orders/:id/messages',                requireAdmin, adminSendController);
router.get('/admin/orders/:id/messages/:mid/image',      requireAdmin, adminImageController);
router.get('/admin/orders/:id/messages/:mid/access',     requireAdmin, adminAccessController);
// Monedas de TikTok: mandar el QR, pedirle el código que le mandó TikTok (y verlo), «ya entré» o pedirle que lo repita
router.post('/admin/orders/:id/tiktok',                  requireAdmin, adminTiktokController);
router.get('/admin/orders/:id/tiktok/code',              requireAdmin, adminTiktokOtpController);

export default router;
