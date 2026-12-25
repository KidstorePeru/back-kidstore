// Los mensajes automáticos sin las marcas de negrita y cursiva: las pruebas miran lo que dicen (el formato, en chatFormat.test.mjs).
import { autoText as marked } from '../src/lib/chatAuto.js';
import { plainChat } from '../src/lib/chatFormat.js';

export * from '../src/lib/chatAuto.js';
export const autoText = (...a) => { const t = marked(...a); return t === null ? null : plainChat(t, true); };
/** Lo que se guardó en el chat, tal como se lee. */
export const read = (body) => (typeof body === 'string' ? plainChat(body, true) : body);
