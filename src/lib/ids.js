/** Id de una fila (INTEGER) que llega en la dirección o en el cuerpo. 0 = no es un id: la consulta no encuentra nada, en vez de fallar. */
export function rowId(v) {
    const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,10}$/.test(v) ? Number(v) : 0;
    return Number.isInteger(n) && n > 0 && n <= 2_147_483_647 ? n : 0;
}
