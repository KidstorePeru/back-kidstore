// Al publicar una versión nueva, Railway avisa con SIGTERM y luego apaga: se terminan los pedidos y capturas que se están
// enviando, se suelta a quienes esperan en el chat (su página vuelve a preguntar sola) y se cierra en 9 segundos como mucho.
// Para que sirva, Railway debe arrancar con «node src/app.js» (npm no pasa la señal) y dar tiempo:
// RAILWAY_DEPLOYMENT_DRAINING_SECONDS=15.
const wait = (ms) => new Promise((r) => { setTimeout(r, ms).unref(); });

let closing = false;
export const isClosing = () => closing;

/**
 * Las respuestas de este momento cierran su conexión: la próxima petición va al servidor nuevo. Se mira al contestar y no
 * al llegar: quien esperaba novedades desde antes también tiene que soltarla.
 */
export const closeConnections = (req, res, next) => {
    const writeHead = res.writeHead;
    res.writeHead = function (...args) {
        if (closing && !res.headersSent) res.setHeader('Connection', 'close');
        return writeHead.apply(this, args);
    };
    next();
};

/**
 * @param {import('node:http').Server} server
 * @param {{ release?: () => void, flush?: (() => Promise<unknown>)[], end?: () => Promise<unknown>, maxMs?: number }} o
 *   release: despierta a los que esperan · flush: lo que queda por enviar (correos, avisos) · end: cerrar la base de datos.
 */
export async function closeGently(server, { release = () => {}, flush = [], end = async () => {}, maxMs = 9_000 } = {}) {
    if (closing) return false;
    closing = true;
    const until = Date.now() + maxMs;
    const left = (keep = 0) => Math.max(0, until - Date.now() - keep);
    const quiet = (fn) => Promise.resolve().then(fn).catch((err) => console.error('⚠️ Al cerrar:', err?.message || err));
    const closed = new Promise((r) => { server.close(() => r(true)); });
    server.closeIdleConnections?.();
    release();
    // Una petición a medias no deja su conexión libre hasta terminar: se vuelve a mirar cada poco.
    const idle = setInterval(() => server.closeIdleConnections?.(), 250);
    const clean = await Promise.race([closed, wait(left(2_500)).then(() => false)]);
    clearInterval(idle);
    if (!clean) server.closeAllConnections?.();
    for (const fn of flush) await Promise.race([quiet(fn), wait(left(500))]);
    await Promise.race([quiet(end), wait(Math.min(left(), 1_000))]);
    return clean;
}
