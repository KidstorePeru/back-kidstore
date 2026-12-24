/** Desde dónde viene, para contar intentos. IPv6: cuenta la red (/64), que es lo que tiene cada casa; el resto cambia solo cada rato. */
export function network(ip) {
    const s = String(ip || '').replace(/^::ffff:/i, '');
    if (!s.includes(':')) return s;
    const [head, tail = ''] = s.split('::');
    const a = head ? head.split(':') : [], b = tail ? tail.split(':') : [];
    const full = s.includes('::') ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b] : a;
    return `${full.slice(0, 4).map((x) => x.toLowerCase().replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
