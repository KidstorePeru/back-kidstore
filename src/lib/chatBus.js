// Avisos en memoria para el chat de los pedidos ("long polling").
// Quien tiene abierto el chat pregunta por mensajes nuevos y, si no hay, la petición espera
// hasta 25 s: en cuanto alguien escribe (o cambia el estado del pedido) se le responde al
// instante. Basta con una sola instancia del servidor; con varias, el mensaje igual llega
// en la siguiente consulta (como mucho 25 s después).
import { EventEmitter } from 'node:events';

const bus = new EventEmitter();
bus.setMaxListeners(0);

const eventName = (orderId) => `order:${orderId}`;

/** Despierta a quien espera novedades de ese pedido. */
export const notifyOrder = (orderId) => { bus.emit(eventName(orderId)); };

/**
 * Se suscribe ANTES de consultar la base de datos: así no se pierde un mensaje que llegue
 * entre la consulta y la espera.
 * @returns {{ wait: (ms: number, res?: import('express').Response) => Promise<boolean>, cancel: () => void }}
 */
export function subscribeOrder(orderId) {
    const name = eventName(orderId);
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
            if (fired) { finish(true); return Promise.resolve(true); }
            return new Promise((r) => {
                resolve = r;
                timer = setTimeout(() => finish(false), ms);
                // El navegador cerró la conexión (cambió de página, perdió señal…).
                res?.once('close', () => finish(false));
            });
        },
        cancel: () => finish(false),
    };
}
