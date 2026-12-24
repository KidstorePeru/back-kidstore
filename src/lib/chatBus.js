// Avisos al instante para el chat de los pedidos y para el panel ("long polling").
// Quien tiene abierto un chat (o el panel) pregunta por novedades y, si no hay, la petición espera
// hasta 25 s: en cuanto alguien escribe, cambia el estado o entra un pedido, se le responde al
// instante.
//
// Cada aviso se emite en esta instancia del servidor y además viaja por PostgreSQL
// (LISTEN/NOTIFY): si hay más de una instancia (p. ej. durante un despliegue, cuando la vieja y la
// nueva conviven unos minutos), los chats y paneles conectados a la otra también se enteran al
// momento. Si PostgreSQL no está disponible, el aviso local sigue funcionando igual.
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';

const bus = new EventEmitter();
bus.setMaxListeners(0);

const CHANNEL = 'ks_order_events';
const INSTANCE = crypto.randomBytes(6).toString('hex');
const ANY = 'orders:any';
const eventName = (orderId) => `order:${orderId}`;

// Marca del último cambio en cualquier pedido (ms). Siempre crece: el panel la usa como cursor
// ("¿hubo algo después de X?") para no perderse un cambio entre dos consultas.
let lastChangeAt = Date.now();
export const lastOrderChange = () => lastChangeAt;

const STARTED = lastChangeAt;
let changes = []; // [marca, id del pedido], los últimos
/** Ids internos de los pedidos que cambiaron después de esa marca, o null si ya no se sabe (hay que pedirlos todos). */
export function changedSince(mark) {
    if (mark < (changes.length >= 500 ? changes[0][0] : STARTED)) return null;
    return [...new Set(changes.filter(([at]) => at > mark).map(([, id]) => String(id)))];
}

function emitLocal(orderId, at) {
    lastChangeAt = Math.max(lastChangeAt + 1, Number(at) || Date.now());
    changes.push([lastChangeAt, orderId]);
    if (changes.length > 500) changes = changes.slice(-500);
    bus.emit(eventName(orderId));
    bus.emit(ANY);
}

/** @type {null | ((payload: { id: number, at: number, from: string }) => void)} */
let publish = null;

/** Despierta a quien espera novedades de ese pedido (y al panel). */
export const notifyOrder = (orderId) => {
    const at = Date.now();
    emitLocal(orderId, at);
    publish?.({ id: Number(orderId), at, from: INSTANCE });
};

/**
 * Se suscribe ANTES de consultar la base de datos: así no se pierde un mensaje que llegue
 * entre la consulta y la espera.
 * @returns {{ wait: (ms: number, res?: import('express').Response) => Promise<boolean>, cancel: () => void, quietly: (fn: () => void) => void }}
 */
function subscribe(name) {
    let resolve = null;
    let timer = null;
    let fired = false;
    const onEvent = () => { fired = true; finish(true); };
    const finish = (value) => {
        bus.off(name, onEvent);
        clearTimeout(timer);
        if (resolve) { const r = resolve; resolve = null; r(value); }
    };
    bus.on(name, onEvent);
    return {
        wait(ms, res) {
            if (fired || closing) { finish(true); return Promise.resolve(true); }
            return new Promise((r) => {
                resolve = r;
                timer = setTimeout(() => finish(false), ms);
                // El navegador cerró la conexión (cambió de página, perdió señal…).
                res?.once('close', () => finish(false));
            });
        },
        cancel: () => finish(false),
        /** Lo que avise `fn` no despierta a esta misma espera (quien marca «visto» ya lo sabe). */
        quietly(fn) { bus.off(name, onEvent); try { fn(); } finally { if (!fired) bus.on(name, onEvent); } },
    };
}

let closing = false;
/** Al apagar el servidor: responde ya a todos los que esperan (su página vuelve a preguntar sola) y nadie más se queda esperando. */
export const releaseWaits = () => { closing = true; for (const name of bus.eventNames()) bus.emit(name); };

/** Novedades de un pedido (su chat). */
export const subscribeOrder = (orderId) => subscribe(eventName(orderId));
/** Novedades de cualquier pedido (el panel). */
export const subscribeAnyOrder = () => subscribe(ANY);

/**
 * Conecta los avisos entre instancias por PostgreSQL. Se llama una vez al arrancar; si la conexión
 * se corta, se reconecta sola.
 * @param {import('pg').Pool} pool
 */
export function startOrderEvents(pool) {
    let client = null;
    let heartbeat = null;
    let retry = null;

    publish = (payload) => {
        pool.query('SELECT pg_notify($1, $2)', [CHANNEL, JSON.stringify(payload)]).catch(() => {});
    };

    const drop = (err) => {
        clearInterval(heartbeat);
        heartbeat = null;
        if (client) {
            const c = client;
            client = null;
            c.removeAllListeners('notification');
            try { c.release(err || true); } catch { /* ya liberado */ }
        }
        if (!retry) retry = setTimeout(() => { retry = null; connect(); }, 5000).unref();
    };

    async function connect() {
        try {
            const c = await pool.connect();
            client = c;
            c.on('notification', (msg) => {
                try {
                    const p = JSON.parse(msg.payload || '{}');
                    if (p.from === INSTANCE || !Number.isInteger(p.id)) return; // el propio ya se avisó
                    emitLocal(p.id, p.at);
                } catch { /* aviso mal formado: se ignora */ }
            });
            // El manejador se queda puesto: un 'error' sin escuchar tumbaría el servidor.
            c.on('error', (err) => {
                if (client !== c) return;
                console.error('⚠️ Avisos entre instancias: conexión perdida:', err.message);
                drop(err);
            });
            await c.query(`LISTEN ${CHANNEL}`);
            // Una conexión callada puede cerrarse sin avisar: se comprueba cada minuto.
            heartbeat = setInterval(() => { c.query('SELECT 1').catch((err) => { if (client === c) drop(err); }); }, 60_000);
            heartbeat.unref();
        } catch (err) {
            console.error('⚠️ Avisos entre instancias no disponibles (se reintenta):', err.message);
            drop(err);
        }
    }
    return connect();
}
