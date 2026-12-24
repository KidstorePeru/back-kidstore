// src/routes/auth.routes.js
import { Router } from 'express';
import {
    registerController,
    loginController,
    changePasswordController,
    updateUserController,
    resetPasswordController,
    checkAvailabilityController,
} from '../controllers/auth.controller.js';
import { requireUser } from '../lib/session.js';
import { rateLimit, TOO_MANY } from '../middlewares/rateLimit.middleware.js';

const router = Router();

// Solo cuentan los fallos: en las redes de celular muchos clientes entran por la misma IP. El freno por cuenta está en
// lib/loginGuard.js.
const loginLimit   = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, message: TOO_MANY, onlyFailures: true });
const resetLimit   = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: TOO_MANY });
const profileLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 60, message: TOO_MANY });
const accountLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, message: TOO_MANY });

router.post('/auth/check-availability', accountLimit, checkAvailabilityController);
router.post('/auth/register',           accountLimit, registerController);
router.post('/auth/login',              loginLimit,   loginController);
// Exigen el código de verificación del correo (ver resetPasswordController).
router.post('/auth/reset-password',     resetLimit,   resetPasswordController);
// Exigen sesión: el usuario sale del token, no del cuerpo de la petición.
router.post('/auth/change-password',    resetLimit,   requireUser, changePasswordController);
router.put('/auth/update-profile',      profileLimit, requireUser, updateUserController);

export default router;
