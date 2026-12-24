// Comprime las respuestas JSON grandes (la lista de pedidos del panel pasa de varios MB a una décima parte). Las chicas y
// las imágenes van como siempre.
import zlib from 'node:zlib';

const MIN_BYTES = 2048;

export function gzipJson(req, res, next) {
    if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return next();
    const plain = res.json.bind(res);
    let sent = false;
    res.json = (data) => {
        if (sent || res.headersSent) return res; // ya hay una respuesta en camino
        const text = JSON.stringify(data);
        if (!text || text.length < MIN_BYTES) return plain(data);
        sent = true;
        const status = res.statusCode;
        zlib.gzip(text, (err, zipped) => {
            if (res.headersSent || res.destroyed) return;
            res.status(status);
            if (err) return plain(data);
            res.vary('Accept-Encoding');
            res.setHeader('Content-Encoding', 'gzip');
            res.type('json').send(zipped);
        });
        return res;
    };
    next();
}
