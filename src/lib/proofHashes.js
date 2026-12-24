// Huella de las capturas guardadas antes de dic 2026, para poder avisar si alguien reutiliza una vieja. Va de fondo, de una
// en una y sin prisa; si se reinicia, sigue donde quedó.
import pool from '../db.js';
import { getObject, storageMode } from './storage.js';
import { proofHash } from './paymentProof.js';

const DAYS = 120;
const pause = (ms) => new Promise((r) => { setTimeout(r, ms).unref(); });

export async function backfillProofHashes({ startMs = 60_000, eachMs = 500 } = {}) {
    try {
        if (!storageMode()) return 0;
        await pause(startMs);
        const r = await pool.query(
            `SELECT id, proof_key FROM orders WHERE proof_key IS NOT NULL AND proof_hash IS NULL
                AND created_at > NOW() - make_interval(days => $1) ORDER BY id DESC`, [DAYS]);
        let done = 0;
        for (const { id, proof_key: key } of r.rows) {
            const file = await getObject(key).catch(() => undefined); // undefined: no se pudo leer ahora, otro día
            // Sin archivo se anota algo que no se repite: así no se vuelve a buscar en cada arranque.
            if (file !== undefined) {
                await pool.query('UPDATE orders SET proof_hash = $2 WHERE id = $1 AND proof_hash IS NULL', [id, file ? proofHash(file.body) : `none-${id}`]);
                if (file) done += 1;
            }
            await pause(eachMs);
        }
        if (done) console.log(`🧾 Huella calculada en ${done} capturas anteriores`);
        return done;
    } catch (err) {
        console.error('⚠️ Huella de capturas anteriores:', err.message);
        return 0;
    }
}
