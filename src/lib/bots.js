// Bots de Fortnite (cuentas que envían los regalos). Para agregar más basta cambiar este número y BOT_COUNT en el front
// (data/fortniteBots.ts): los textos del chat y de los correos toman de aquí el último.
export const BOTS = 30;
/** Con menos de estos agregados se le recomienda agregar más: cada uno solo envía 5 regalos cada 24 horas. (Igual en el front.) */
export const ENOUGH_BOTS = 5;
export const FIRST_BOT = 'KIDSTORE0001';
export const LAST_BOT = `KIDSTORE${String(BOTS).padStart(4, '0')}`;
