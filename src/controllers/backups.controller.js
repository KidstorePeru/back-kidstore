// Respaldos de la base de datos en el panel (Seguridad). Ver lib/backup.js.
// GET  /admin/backups           estado, todos los guardados y los últimos fallidos
// POST /admin/backups           hacer uno ahora: contesta en cuanto empieza y sigue de fondo
// GET  /admin/backups/:id/file  el archivo cifrado, tal cual
// GET  /admin/backups/key       código de recuperación (el front pide otra vez la contraseña antes de llamar aquí)
import pool from '../db.js';
import { backupFile, backupState, startBackup } from '../lib/backup.js';
import { keyFromEnv, keyPrint, recoveryCode } from '../lib/backupFile.js';
import { rowId } from '../lib/ids.js';

const audit = (action, detail) => pool.query('INSERT INTO admin_audit (action, detail) VALUES ($1, $2)', [action, JSON.stringify(detail)]).catch(() => {});

export const listBackupsController = async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, ...(await backupState()) });
    } catch (err) {
        console.error('❌ Respaldos: lista:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo leer el estado de los respaldos.' });
    }
};

const NO = {
    OFF: [503, 'Los respaldos no están configurados en el servidor.'],
    BUSY: [409, 'Ya hay un respaldo en marcha. Espera a que termine.'],
    TOO_SOON: [429, 'Se acaba de hacer uno. Espera un par de minutos.'],
};
export const makeBackupController = async (req, res) => {
    try {
        const r = await startBackup();
        if (r.code) {
            const [status, error] = NO[r.code];
            if (r.wait) res.set('Retry-After', String(Math.ceil(r.wait / 1000)));
            return res.status(status).json({ success: false, code: r.code, error });
        }
        audit('backup.run', { id: r.id });
        res.status(202).json({ success: true, id: r.id });
    } catch (err) {
        console.error('❌ Respaldos: hacer uno:', err.message);
        res.status(500).json({ success: false, error: 'No se pudo empezar el respaldo. Inténtalo de nuevo.' });
    }
};

export const backupFileController = async (req, res) => {
    try {
        const id = rowId(req.params.id), file = await backupFile(id);
        if (!file) return res.status(404).json({ success: false, code: 'NOT_FOUND', error: 'Ese respaldo no existe.' });
        if (!file.body) return res.status(410).json({ success: false, code: 'GONE', error: 'Ese archivo ya no está en el almacenamiento.' });
        audit('backup.download', { id, day: file.day });
        res.set({
            'Content-Type': 'application/octet-stream', 'Content-Length': String(file.body.length),
            'Content-Disposition': `attachment; filename="${file.name}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        });
        res.end(file.body);
    } catch (err) {
        console.error('❌ Respaldos: descarga:', err.message);
        if (!res.headersSent) res.status(502).json({ success: false, error: 'No se pudo leer ese archivo. Inténtalo de nuevo.' });
    }
};

export const backupKeyController = (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { key } = keyFromEnv();
    if (!key) return res.status(503).json({ success: false, code: 'OFF', error: NO.OFF[1] });
    // No espera a la base: justo cuando está caída es cuando más falta hace este código.
    // La huella dice qué código se vio: si la clave cambia, el panel sabe que falta guardar el nuevo.
    audit('backup.key', { print: keyPrint(key) });
    res.json({ success: true, code: recoveryCode(key) });
};
