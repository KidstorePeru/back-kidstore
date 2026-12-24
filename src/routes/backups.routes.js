// src/routes/backups.routes.js
import { Router } from 'express';
import { listBackupsController, makeBackupController, backupFileController, backupKeyController } from '../controllers/backups.controller.js';
import { requireAdmin } from '../middlewares/adminAuth.middleware.js';

const router = Router();

router.get('/admin/backups',          requireAdmin, listBackupsController);
router.post('/admin/backups',         requireAdmin, makeBackupController);
router.get('/admin/backups/key',      requireAdmin, backupKeyController);
router.get('/admin/backups/:id/file', requireAdmin, backupFileController);

export default router;
