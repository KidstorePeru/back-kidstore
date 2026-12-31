// ¿Funciona el panel de regalos? (dic 2026) Cada minuto se le pregunta a su GET /health, que no pide clave. Si lleva diez minutos
// fallando se avisa al equipo (estando caído, él no puede), y a los clientes se les dice que su regalo va a tardar.
import pool from '../db.js';
import { alertAdmins } from './adminAlert.js';
import { giftHealth, giftMode } from './giftApi.js';
import { limaWhen } from './giftRules.js';
import { adminTexts } from './push.js';

const EVERY_MS = 60_000, LONG_MS = 10 * 60_000, KEY = 'gifts-health';
/** De lo que puede fallarle, lo que deja a los regalos sin salir (una copia de seguridad atrasada, no). */
const NO_GIFTS = /base de datos|regalos/i;
/** since: desde cuándo falla algo · gifts: desde cuándo no salen regalos (null = salen) · told: de qué se avisó ya. Los regalos se
 *  cuentan aparte: un fallo menor de hace horas no puede tapar que se detengan, ni hacer que un minuto sin respuesta parezca más.
 *  @type {null | { since: number, gifts: number|null, told: ''|'minor'|'gifts', problems: string[] }} */
let bad = null, saved = null;

/** Lleva más de diez minutos sin poder enviar regalos. */
export const giftsStopped = (now = Date.now()) => bad?.gifts != null && now - bad.gifts >= LONG_MS;

/** Se guarda al cambiar: si esta web se reinicia, no avisa otra vez de lo mismo ni pierde el «ya funciona». */
async function keep() {
    const now = JSON.stringify(bad);
    if (now === saved) return;
    saved = now;
    await (bad ? pool.query('INSERT INTO supplier_config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()', [KEY, now])
        : pool.query('DELETE FROM supplier_config WHERE key = $1', [KEY]));
}
/** Lo que se sabía antes de reiniciar. Exportado para las pruebas. */
export async function loadPanelWatch() {
    const v = (await pool.query('SELECT value FROM supplier_config WHERE key = $1', [KEY])).rows[0]?.value;
    bad = Number.isFinite(v?.since) ? { since: v.since, gifts: Number.isFinite(v.gifts) ? v.gifts : null, told: ['minor', 'gifts'].includes(v.told) ? v.told : '', problems: Array.isArray(v.problems) ? v.problems : [] } : null;
    saved = JSON.stringify(bad);
}

/** Una pregunta. Exportado para las pruebas. */
export async function watchPanel(now = Date.now()) {
    const { ok, problems } = await giftHealth(), was = bad, stops = !ok && (!problems.length || problems.some((p) => NO_GIFTS.test(p)));
    bad = ok ? null : { since: was?.since ?? now, gifts: stops ? was?.gifts ?? now : null, told: was?.told ?? '', problems };
    let say = null;
    if (was?.told === 'gifts' && !stops) {
        // Volvieron los regalos (puede quedarle algo menor: se dice en el mismo aviso).
        say = { back: true, gifts: true, since: limaWhen(was.gifts ?? was.since), problems };
        if (bad) bad.told = 'minor';
    } else if (was?.told && ok) say = { back: true, since: limaWhen(was.since), problems: was.problems };
    else if (bad && bad.told !== 'gifts' && giftsStopped(now)) { bad.told = 'gifts'; say = { gifts: true, since: limaWhen(bad.gifts), problems }; }
    else if (bad && !bad.told && !stops && now - bad.since >= LONG_MS) { bad.told = 'minor'; say = { since: limaWhen(bad.since), problems }; }
    await keep().catch((err) => console.error('❌ Panel de regalos (guardar cómo está):', err.message));
    if (say) await alertAdmins(adminTexts.giftPanel(say), { always: true });
}

export function startPanelWatch() {
    if (giftMode() !== 'live') return;
    const look = () => watchPanel().catch((err) => console.error('❌ Panel de regalos (¿funciona?):', err.message));
    loadPanelWatch().catch(() => {}).then(() => setInterval(look, EVERY_MS).unref());
}
