// Solo para pruebas: un juego que pide servidor. Hoy ninguno de los que se entregan solos lo pide, pero el motor lo
// soporta (se usa Wuthering Waves porque el simulador ya conoce sus paquetes; en la tienda se entrega a mano).
import { AUTO_GAMES } from '../src/lib/autoProducts.js';

AUTO_GAMES.wuwa = {
    name: 'Wuthering Waves (prueba)', api: 'wuthering', idLabel: 'UID', unit: 'lunites?',
    servers: { america: ['américa', 'america'], europe: ['europa', 'europe'], asia: ['asia'], sea: ['sea'] },
    products: [
        ...[[60], [300, 30], [980, 110]].map(([n, bonus = 0]) => ({ slug: `lunita-${n}-uid`, label: `${n} Lunita`, total: n + bonus })),
        { slug: 'pase-mensual-uid', label: 'Suscripción Mensual', named: /^lunites? subscription$/i },
    ],
};
