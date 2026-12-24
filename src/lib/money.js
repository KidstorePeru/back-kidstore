/** 1379 → "1,379.00" (con coma en los miles, como se escribe en Perú). Solo para mostrar. */
export const amountText = (n) => Number(n || 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
