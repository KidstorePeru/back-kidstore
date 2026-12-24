// Las imágenes que suben los clientes salen siempre como imagen: aunque dentro traigan otra cosa (HTML, un programa), el
// navegador ni la ejecuta ni la interpreta.
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

export function sendImageFile(res, body, type, cache) {
    const ext = EXT[type];
    res.set({
        'Content-Type': ext ? type : 'application/octet-stream',
        'Content-Disposition': ext ? `inline; filename="kidstore.${ext}"` : 'attachment',
        'Cache-Control': cache,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    res.status(200).send(body);
}
