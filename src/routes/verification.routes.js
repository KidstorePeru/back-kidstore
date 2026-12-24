// src/routes/verification.routes.js
import { Router } from 'express';
import { sendVerificationController, verifyCodeController } from '../controllers/verification.controller.js';
import { validateVerificationRequest } from '../middlewares/verificationValidator.middleware.js';
import { rateLimit, TOO_MANY } from '../middlewares/rateLimit.middleware.js';

const router = Router();

// Envía el código OTP al correo
router.post(
    '/send-verification',
    rateLimit({ windowMs: 15 * 60 * 1000, max: 8, message: TOO_MANY }),
    validateVerificationRequest,
    sendVerificationController,
);

// Verifica el código OTP (además, cada código admite pocos intentos)
router.post('/verify-code', rateLimit({ windowMs: 15 * 60 * 1000, max: 30, message: TOO_MANY }), verifyCodeController);

export default router;
