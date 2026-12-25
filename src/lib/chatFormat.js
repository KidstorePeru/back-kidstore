// Negrita y cursiva en los mensajes del chat, escritas como en WhatsApp: *negrita*, _cursiva_ y *_las dos_*. Así se guardan;
// el chat del cliente y el del panel las dibujan (front: src/lib/chatFormat.ts, mismas reglas), el correo usa chatHtml y las
// notificaciones plainChat. Solo valen en los mensajes del equipo: lo que escribe el cliente se muestra tal cual.

// Un enlace y lo que va entre «» se dejan como están. La marca abre tras un espacio, un signo o un emoji, y cierra igual:
// «Ana_1», «2*3» o un enlace con guiones bajos no cambian.
const SPAN = /https?:\/\/[^\s<>"]+|«[^»\n]*»|(^|[\s(["'“‘¡¿\uFE0F\u20E3\p{Extended_Pictographic}\p{Emoji_Modifier}])(?:\*([^\s*](?:[^*\n]*[^\s*])?)\*|_([^\s_](?:[^_\n]*[^\s_])?)_)(?=$|[\s.,;:!?)\]…»"'”’\p{Extended_Pictographic}])/gu;
const BOTH = /^(?:_([^\s_](?:[^_\n]*[^\s_])?)_|\*([^\s*](?:[^*\n]*[^\s*])?)\*)$/;
const HIDE = { '*': '\uE000', _: '\uE001', '\\': '\uE002' };
const SHOW = { '\uE000': '*', '\uE001': '_', '\uE002': '\\' };

/** Trozos del mensaje: [{ t, b?, i? }]. `auto`: es un mensaje automático (los datos del cliente van protegidos con lit). */
export function chatTokens(raw, auto = false) {
    const text = auto ? String(raw ?? '').replace(/\\([\\*_])/g, (_, c) => HIDE[c]) : String(raw ?? '');
    const out = [];
    const add = (t, mark) => { if (t) out.push({ t: auto ? t.replace(/[\uE000-\uE002]/g, (c) => SHOW[c]) : t, ...mark }); };
    let last = 0;
    for (const m of text.matchAll(SPAN)) {
        const inner = m[2] ?? m[3];
        if (!inner) continue;
        add(text.slice(last, m.index) + m[1]);
        const both = BOTH.exec(inner);
        add(both ? both[1] ?? both[2] : inner, both ? { b: true, i: true } : m[2] ? { b: true } : { i: true });
        last = m.index + m[0].length;
    }
    add(text.slice(last));
    return out;
}

/** El mensaje sin marcas (notificaciones y páginas abiertas desde antes de que hubiera formato). */
export const plainChat = (raw, auto = false) => chatTokens(raw, auto).map((x) => x.t).join('');

/** El mensaje para un correo: `esc` es el que escapa el HTML; `max`, cuántas letras se ven; `fmt: false`, uno de antes. */
export function chatHtml(raw, { auto = false, fmt = true, max = Infinity, esc }) {
    let left = max;
    let html = '';
    for (const { t, b, i } of fmt ? chatTokens(raw, auto) : [{ t: String(raw ?? '') }]) {
        if (left <= 0) { if (left === 0) html += '…'; break; }
        const part = esc(t.length > left ? `${t.slice(0, left)}…` : t).replace(/\n/g, '<br>');
        const soft = i ? `<em>${part}</em>` : part;
        html += b ? `<strong>${soft}</strong>` : soft;
        left -= t.length;
    }
    return html;
}

/** Un dato del cliente o el nombre de un producto dentro de un mensaje automático: sale tal cual, aunque lleve * o _. */
export const lit = (v) => String(v ?? '').replace(/\\(?=[\\*_]|$)|\*/g, '\\$&')
    .replace(/(^|[\s(["'“‘¡¿\uFE0F\u20E3\p{Extended_Pictographic}\p{Emoji_Modifier}])_/gu, '$1\\_');

export const bold = (s) => (s ? `*${s}*` : '');
