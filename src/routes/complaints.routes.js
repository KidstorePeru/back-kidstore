// src/routes/complaints.routes.js — Libro de Reclamaciones (público y panel).
import { Router } from 'express';
import {
    complaintInfoController, createComplaintController, adminComplaintsController, adminReplyComplaintController,
    adminComplaintLetterController, adminResendComplaintController, adminSupplierController,
} from '../controllers/complaints.controller.js';
import { requireAdmin } from '../middlewares/adminAuth.middleware.js';
import { rateLimit } from '../middlewares/rateLimit.middleware.js';

const router = Router();
const read = rateLimit({ windowMs: 10 * 60 * 1000, max: 300, message: 'Demasiadas consultas. Espera unos minutos.' });
// Holgado a propósito: nadie debe quedarse sin registrar su reclamo (cada hoja manda un correo).
const write = rateLimit({ windowMs: 60 * 60 * 1000, max: 15, message: {
    ES: 'Demasiados envíos seguidos. Espera unos minutos o escríbenos a contacto@kidstoreperu.com.',
    EN: 'Too many submissions in a row. Wait a few minutes or email us at contacto@kidstoreperu.com.' } });

router.get('/complaints/info', read, complaintInfoController);
router.post('/complaints', write, createComplaintController);

router.get('/admin/complaints', requireAdmin, adminComplaintsController);
router.put('/admin/complaints/supplier', requireAdmin, adminSupplierController);
router.post('/admin/complaints/:id/reply', requireAdmin, adminReplyComplaintController);
router.post('/admin/complaints/:id/resend', requireAdmin, adminResendComplaintController);
router.post('/admin/complaints/:id/letter', requireAdmin, adminComplaintLetterController);

export default router;
