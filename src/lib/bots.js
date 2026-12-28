// Bots de Fortnite (cuentas que envían los regalos). Para agregar más basta cambiar este número y BOT_COUNT en el front
// (data/fortniteBots.ts): los textos del chat y de los correos toman de aquí el último.
export const BOTS = 30;
export const FIRST_BOT = 'KIDSTORE0001';
export const LAST_BOT = `KIDSTORE${String(BOTS).padStart(4, '0')}`;
