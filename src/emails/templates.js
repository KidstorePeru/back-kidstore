// Plantillas de correo de KidStore (estilo "claro y limpio").
// Cada función devuelve { subject, html }.

import { renderEmail, esc, currencySymbol, BRAND } from './shell.js';
import { FIRST_BOT, LAST_BOT } from '../lib/bots.js';
import { codeLogin, nameWithRegion, usesZone } from '../lib/paymentProof.js';
import { chatHtml } from '../lib/chatFormat.js';
import { breakLinks, teamText } from '../lib/links.js';
import { clientFields, mailName, shortValue } from '../lib/mailText.js';
import { payMethodName } from '../lib/payMethods.js';
import { publicName } from '../lib/productNames.js';
import { amountText } from '../lib/money.js';
import { tiktokCoins } from '../lib/tiktok.js';

/* ─────────────────────────────────────────────────────────────
   Bloques reutilizables
   ───────────────────────────────────────────────────────────── */

const H1 = (text) =>
    `<h1 style="margin:0 0 14px; font-size:22px; line-height:1.35; font-weight:700; color:#171b2a; letter-spacing:-0.01em;">${text}</h1>`;

const EYEBROW = (text) =>
    `<p style="margin:0 0 10px; font-size:12px; font-weight:700; letter-spacing:0.13em; text-transform:uppercase; color:#6846c5;">${text}</p>`;

const LEAD = (html) =>
    `<p style="margin:0 0 8px; font-size:15px; line-height:1.7; color:#5e6578;">${html}</p>`;

const MUTED = (html) =>
    `<p style="margin:0; font-size:13px; line-height:1.65; color:#666c80;">${html}</p>`;

const button = (href, label, kind = 'primary') => {
    const bg = kind === 'whatsapp' ? '#16a34a' : kind === 'ok' ? '#047857' : '#6846c5';
    return `<table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin:0 auto;">
      <tr><td align="center" style="border-radius:10px; background-color:${bg}; mso-padding-alt:13px 30px;">
        <a href="${href}" style="display:inline-block; padding:13px 30px; border-radius:10px; font-size:15px; font-weight:700; color:#ffffff; text-decoration:none; letter-spacing:0.01em;">${label}</a>
      </td></tr>
    </table>`;
};

/* ─────────────────────────────────────────────────────────────
   1. Código de verificación  (registro / reset / cambio de correo)
   ───────────────────────────────────────────────────────────── */

const VERIF = {
    ES: {
        greeting: (n) => (n ? `Hola, ${esc(n)}:` : 'Hola:'),
        codeLabel: 'Tu código de verificación',
        expires: 'El código caduca en 10 minutos y solo puede usarse una vez.',
        register: {
            subject: (c) => `${c} es tu código de verificación de KidStore`,
            pre: 'Tu código para crear la cuenta. Caduca en 10 minutos.',
            eyebrow: 'Verificación de correo',
            h1: 'Confirma tu correo electrónico',
            lead: (email) => `Estás a un paso de crear tu cuenta en KidStore. Ingresa este código para confirmar que <strong style="color:#171b2a;">${esc(email)}</strong> es tu correo.`,
            security: 'Si no intentaste registrarte en KidStore, puedes ignorar este mensaje.',
        },
        reset: {
            subject: () => 'Restablece tu contraseña de KidStore',
            pre: 'Tu código para restablecer la contraseña. Caduca en 10 minutos.',
            eyebrow: 'Seguridad de la cuenta',
            h1: 'Restablece tu contraseña',
            lead: () => 'Recibimos una solicitud para cambiar la contraseña de tu cuenta de KidStore. Ingresa este código para continuar.',
            security: 'Si no solicitaste este cambio, ignora este mensaje: tu contraseña no se modificará.',
        },
        'email-change': {
            subject: () => 'Confirma tu nuevo correo en KidStore',
            pre: 'Tu código para confirmar el nuevo correo. Caduca en 10 minutos.',
            eyebrow: 'Cambio de correo',
            h1: 'Confirma tu nuevo correo',
            lead: (email) => `Para usar <strong style="color:#171b2a;">${esc(email)}</strong> como el correo de tu cuenta de KidStore, ingresa este código.`,
            security: 'Si no pediste este cambio, ignora este mensaje y revisa la seguridad de tu cuenta.',
        },
    },
    EN: {
        greeting: (n) => (n ? `Hi ${esc(n)},` : 'Hi,'),
        codeLabel: 'Your verification code',
        expires: 'This code expires in 10 minutes and can only be used once.',
        register: {
            subject: (c) => `${c} is your KidStore verification code`,
            pre: 'Your code to create your account. Expires in 10 minutes.',
            eyebrow: 'Email verification',
            h1: 'Confirm your email address',
            lead: (email) => `You're one step away from creating your KidStore account. Enter this code to confirm that <strong style="color:#171b2a;">${esc(email)}</strong> is your email.`,
            security: "If you didn't try to sign up for KidStore, you can ignore this message.",
        },
        reset: {
            subject: () => 'Reset your KidStore password',
            pre: 'Your code to reset your password. Expires in 10 minutes.',
            eyebrow: 'Account security',
            h1: 'Reset your password',
            lead: () => 'We received a request to change the password for your KidStore account. Enter this code to continue.',
            security: "If you didn't request this change, ignore this message — your password won't be modified.",
        },
        'email-change': {
            subject: () => 'Confirm your new email on KidStore',
            pre: 'Your code to confirm your new email. Expires in 10 minutes.',
            eyebrow: 'Email change',
            h1: 'Confirm your new email',
            lead: (email) => `To use <strong style="color:#171b2a;">${esc(email)}</strong> as the email for your KidStore account, enter this code.`,
            security: "If you didn't request this change, ignore this message and review your account security.",
        },
    },
};

export function verificationEmail({ code, name, email, lang = 'ES', purpose = 'register' }) {
    const L = VERIF[lang] || VERIF.ES;
    const p = L[purpose] || L.register;
    const safeCode = esc(String(code));

    const content = `
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
      <tr><td style="padding:38px 36px 0;">
        ${EYEBROW(p.eyebrow)}
        ${H1(p.h1)}
        ${LEAD(L.greeting(mailName(name)))}
        ${LEAD(p.lead(email))}
      </td></tr>
      <tr><td style="padding:22px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#f6f7fb; border:1px dashed #c4c9d8; border-radius:12px;">
          <tr><td align="center" style="padding:24px 16px;">
            <div style="font-size:11px; font-weight:700; letter-spacing:0.16em; text-transform:uppercase; color:#666c80; margin-bottom:10px;">${L.codeLabel}</div>
            <div style="font-family:'SFMono-Regular',Consolas,Menlo,monospace; font-size:36px; font-weight:700; letter-spacing:0.32em; color:#171b2a;">${safeCode}</div>
          </td></tr>
        </table>
        <p style="margin:12px 0 0; font-size:13px; line-height:1.6; color:#666c80;">${L.expires}</p>
      </td></tr>
      <tr><td style="padding:22px 36px 40px;">
        ${MUTED(p.security)}
      </td></tr>
    </table>`;

    return {
        subject: p.subject(safeCode),
        html: renderEmail({ preheader: p.pre, content, lang }),
    };
}

/* ─────────────────────────────────────────────────────────────
   2. Confirmación de pedido — CLIENTE  (bilingüe)
   ───────────────────────────────────────────────────────────── */

const FORM_LABELS = {
    ES: {
        epicUser: 'Usuario de Epic Games', gameAccount: 'Cuenta / correo del juego',
        gameName: 'Nombre en el juego', platform: 'Plataforma', riotId: 'Riot ID',
        uid: 'UID', server: 'Servidor', trainerCode: 'Código de entrenador', discordTag: 'Discord', link: 'Enlace', user: 'Cuenta',
    },
    EN: {
        epicUser: 'Epic Games username', gameAccount: 'Game account / email',
        gameName: 'In-game name', platform: 'Platform', riotId: 'Riot ID',
        uid: 'UID', server: 'Server', trainerCode: 'Trainer code', discordTag: 'Discord', link: 'Link', user: 'Account',
    },
};

/** `items`: con ellos se sabe si ese «servidor» es en realidad el Zone ID de Mobile Legends. */
const formLabel = (lang, k, v, items = []) =>
    (k === 'gameName' && items.some((i) => tiktokCoins(i.id)) ? (lang === 'EN' ? 'TikTok username' : 'Usuario de TikTok') : null) ||
    (k === 'server' && items.some((i) => usesZone(i.id) && i.details?.server === v) ? 'Zone ID' : null) ||
    (FORM_LABELS[lang] || FORM_LABELS.ES)[k] ||
    k.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());

const SITE = 'https://www.kidstoreperu.com';
const absUrl = (u) => {
    const s = String(u || '').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    return SITE + (s.startsWith('/') ? '' : '/') + s;
};
// Miniatura de producto: las imágenes de la web pesan hasta 3 MB; el optimizador de la web
// (/_next/image) entrega la misma imagen a 96 px (~5 KB, PNG para clientes sin WEBP).
const thumbUrl = (u) => {
    const s = String(u || '').trim();
    if (/^\/[^?#]+\.(png|jpe?g|webp)$/i.test(s)) return `${SITE}/_next/image?url=${encodeURIComponent(s)}&w=96&q=75`;
    return absUrl(s);
};

// Datos de cuenta de un producto (order_items.details): solo se muestran cuando el pedido lleva
// productos para cuentas distintas (form_data solo guarda los datos del primero).
const DETAIL_LABELS = {
    uid: 'UID / ID', gameName: 'Usuario', server: 'Servidor', link: 'Enlace', platform: 'Inicia sesión con', user: 'Cuenta / enlace',
};
// Regalo de la tienda de Fortnite (v2:/…): «Epic Games» es lo normal; solo se dice si el usuario es de PlayStation o Xbox.
export const itemDetailsLine = (details, id) => Object.entries(details || {})
    .filter(([k, v]) => typeof v === 'string' && v.trim() && !(k === 'platform' && v === 'Epic Games' && /^v2:\//.test(id)))
    .map(([k, v]) => `${k === 'server' && usesZone(id) ? 'Zone ID' : k === 'platform' && /^v2:\//.test(id) ? 'Usuario de' : DETAIL_LABELS[k] || k}: ${v}`)
    .join(' · ');
export const differentAccounts = (items = []) =>
    new Set(items.map((i) => JSON.stringify(i.details ?? {}))).size > 1
    && items.filter((i) => i.details && Object.keys(i.details).length).length > 1;

// Fila de producto con miniatura. Cabecera y fila total deben usar colspan="2"
// para la primera columna (imagen + nombre). dataOf: los datos de cuenta que salen bajo cada producto.
const itemRows = (items, sym, dataOf = () => '') => items.map((it, i) => {
    const data = dataOf(it);
    const border = i === 0 ? '' : 'border-top:1px solid #e6e9f1;';
    const img = thumbUrl(it.image);
    const thumb = img
        ? `<img src="${esc(img)}" width="46" height="46" alt="" style="display:block; width:46px; height:46px; border-radius:8px; border:1px solid #e6e9f1; background-color:#f6f7fb; object-fit:contain;">`
        : `<div style="width:46px; height:46px; border-radius:8px; background-color:#f6f7fb; border:1px solid #e6e9f1;">&nbsp;</div>`;
    return `
    <tr>
      <td width="64" valign="middle" style="padding:12px 0 12px 18px; ${border}">${thumb}</td>
      <td valign="middle" style="padding:12px 14px; font-size:14px; line-height:1.4; color:#171b2a; ${border}">${esc(it.name)}<span style="color:#666c80;">&nbsp;·&nbsp;×${Number(it.quantity)}</span>${data ? `<br><span style="font-size:12px; color:#9a4f22;">${esc(data)}</span>` : ''}</td>
      <td valign="middle" align="right" style="padding:12px 18px 12px 0; font-size:14px; font-weight:700; color:#171b2a; white-space:nowrap; ${border}">${sym} ${amountText(it.price * it.quantity)}</td>
    </tr>`;
}).join('');

const formDataBlock = (formData, lang, title, items) => {
    const rows = Object.entries(formData || {})
        .filter(([k, v]) => !['notes', 'name', 'phone', 'email'].includes(k) && v)
        .map(([k, v]) => `
          <tr>
            <td style="padding:7px 0; font-size:13px; color:#666c80; white-space:nowrap;">${esc(formLabel(lang, k, v, items))}</td>
            <td style="padding:7px 0 7px 18px; font-size:13px; font-weight:600; color:#171b2a; word-break:break-word;">${esc(v)}</td>
          </tr>`).join('');
    if (!rows) return '';
    return `
    <tr><td style="padding:18px 36px 0;">
      <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#f6f7fb; border:1px solid #e6e9f1; border-radius:12px;">
        <tr><td style="padding:14px 20px;">
          <p style="margin:0 0 6px; font-size:11px; font-weight:700; letter-spacing:0.1em; text-transform:uppercase; color:#666c80;">${esc(title)}</p>
          <table role="presentation" border="0" cellpadding="0" cellspacing="0">${rows}</table>
        </td></tr>
      </table>
    </td></tr>`;
};

const ORDER = {
    ES: {
        subject: (id) => `Recibimos tu pedido #${id} — KidStore`,
        pre: (id) => `Recibimos tu pedido #${id}. Envía tu comprobante de pago por WhatsApp para procesarlo.`,
        eyebrow: 'Pedido recibido',
        h1: (n) => (n ? `Gracias por tu compra, ${esc(n)}` : 'Gracias por tu compra'),
        lead: (id) => `Registramos tu pedido <strong style="color:#171b2a;">#${id}</strong>. Para completarlo, envíanos tu comprobante de pago por WhatsApp y lo procesamos lo antes posible.`,
        colProduct: 'Producto', colSubtotal: 'Subtotal', total: 'Total',
        payLabel: 'Método de pago',
        deliveryTitle: 'Datos para la entrega',
        cta: 'Enviar comprobante por WhatsApp',
        waText: (id) => `Hola! Acabo de hacer el pedido #${id} en KidStore. Adjunto mi comprobante de pago.`,
        after: 'Te avisaremos por este medio cuando tu pedido esté en proceso y cuando se complete la entrega.',
        trackLink: 'Ver mi pedido',
        usdNote: 'Precios de los productos en soles; el total está convertido a dólares e incluye la comisión del método de pago.',
    },
    EN: {
        subject: (id) => `We received your order #${id} — KidStore`,
        pre: (id) => `We've received your order #${id}. Send your payment proof on WhatsApp to process it.`,
        eyebrow: 'Order received',
        h1: (n) => (n ? `Thanks for your order, ${esc(n)}` : 'Thanks for your order'),
        lead: (id) => `Your order <strong style="color:#171b2a;">#${id}</strong> is registered. To complete it, send us your payment proof on WhatsApp and we'll process it as soon as possible.`,
        colProduct: 'Item', colSubtotal: 'Subtotal', total: 'Total',
        payLabel: 'Payment method',
        deliveryTitle: 'Delivery details',
        cta: 'Send payment proof on WhatsApp',
        waText: (id) => `Hi! I just placed order #${id} on KidStore. Here is my payment proof.`,
        after: "We'll let you know here when your order is being processed and when the delivery is complete.",
        trackLink: 'View my order',
        usdNote: 'Item prices are in soles; the total is converted to USD and includes the payment method fee.',
    },
};

// Pedido que ya llegó con su comprobante de pago: no hay que pedirle que lo envíe.
const ORDER_REVIEW = {
    ES: {
        subject: (id) => `Recibimos tu pedido #${id} — KidStore`,
        pre: (id) => `Recibimos tu pedido #${id} y tu comprobante. Estamos verificando el pago.`,
        eyebrow: 'Comprobante recibido',
        lead: (id) => `Recibimos tu pedido <strong style="color:#171b2a;">#${id}</strong> y la captura de tu pago. Estamos verificándolo; en cuanto lo confirmemos te avisamos en el chat de tu pedido para hacer la entrega.`,
        cta: 'Ver mi pedido y chat',
        after: '<strong style="color:#171b2a;">Guarda este correo:</strong> el botón de arriba es tu acceso al pedido y al chat, sin necesidad de cuenta. Si lo pierdes, pide el enlace de nuevo en <a href="https://www.kidstoreperu.com/mi-pedido" style="color:#6846c5;">kidstoreperu.com/mi-pedido</a> con este mismo correo.',
    },
    EN: {
        subject: (id) => `We received your order #${id} — KidStore`,
        pre: (id) => `We received your order #${id} and your payment proof. We're verifying the payment.`,
        eyebrow: 'Payment proof received',
        lead: (id) => `We received your order <strong style="color:#171b2a;">#${id}</strong> and your payment screenshot. We're verifying it; as soon as it's confirmed we'll let you know in your order chat to deliver it.`,
        cta: 'View my order and chat',
        after: '<strong style="color:#171b2a;">Keep this email:</strong> the button above is your access to the order and chat, no account needed. If you lose it, request the link again at <a href="https://www.kidstoreperu.com/mi-pedido" style="color:#6846c5;">kidstoreperu.com/mi-pedido</a> with this same email.',
    },
};

export function orderClientEmail({ orderId, name, email, items = [], total, currency = 'PEN', paymentMethod, formData = {}, lang = 'ES', review = false, trackUrl = null, offHours = null }) {
    const L = review ? { ...(ORDER[lang] || ORDER.ES), ...(ORDER_REVIEW[lang] || ORDER_REVIEW.ES),
        h1: (ORDER[lang] || ORDER.ES).h1 } : (ORDER[lang] || ORDER.ES);
    const sym = currencySymbol(currency);
    // Nada de lo que escribió quien hizo el pedido sale tal cual: el correo podría ser de otra persona (lib/mailText.js).
    const displayName = name && name !== String(email).split('@')[0] ? mailName(name) : '';
    const waHref = `https://wa.me/${BRAND.waNumber}?text=${encodeURIComponent(L.waText(orderId))}`;
    // Productos para cuentas distintas (LAN y LAS, dos ID…): cada uno con sus datos. Los datos generales son los del primero.
    const perItem = differentAccounts(items);
    const said = new Set(perItem ? items.flatMap((i) => Object.values(i.details ?? {})) : []);
    const fields = clientFields(Object.fromEntries(Object.entries(formData || {}).filter(([, v]) => !said.has(v))));
    const dataOf = (it) => Object.entries(clientFields(it.details ?? {})).map(([k, v]) => `${formLabel(lang, k, v, [it])}: ${v}`).join(' · ');

    const content = `
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
      <tr><td style="padding:38px 36px 0;">
        ${EYEBROW(L.eyebrow)}
        ${H1(L.h1(displayName))}
        ${LEAD(L.lead(orderId))}
      </td></tr>

      ${offHours ? `
      <tr><td style="padding:18px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#eef0ff; border-left:3px solid #6366f1; border-radius:0 8px 8px 0;">
          <tr><td style="padding:12px 18px;">
            <p style="margin:0 0 4px; font-size:13px; font-weight:700; color:#3730a3;">🌙 ${lang === 'EN' ? 'You ordered outside our business hours' : 'Hiciste tu pedido fuera de horario'}</p>
            <p style="margin:0; font-size:13px; color:#5e6578; line-height:1.6;">${lang === 'EN'
                ? `It's in line and we'll handle it ${esc(offHours.when)}, as soon as we open.`
                : `Ya está en la lista y lo atendemos ${esc(offHours.when)}, apenas abramos.`}</p>
            <p style="margin:4px 0 0; font-size:12px; color:#666c80; line-height:1.5;">${lang === 'EN' ? 'Hours' : 'Horario'}: ${esc(offHours.hours)}</p>
            <p style="margin:6px 0 0; font-size:12px; color:#666c80; font-style:italic; line-height:1.5;">${esc(offHours.joke)}</p>
          </td></tr>
        </table>
      </td></tr>` : ''}

      <tr><td style="padding:24px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="border:1px solid #e6e9f1; border-radius:12px; overflow:hidden;">
          <tr style="background-color:#f6f7fb;">
            <td colspan="2" style="padding:11px 20px; font-size:11px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:#6846c5;">${L.colProduct}</td>
            <td align="right" style="padding:11px 20px; font-size:11px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:#6846c5;">${L.colSubtotal}</td>
          </tr>
          ${itemRows(items.map((i) => ({ ...i, name: publicName(i, lang) })), 'S/', perItem ? dataOf : undefined)}
          <tr style="background-color:#f6f7fb;">
            <td colspan="2" style="padding:14px 20px; font-size:13px; font-weight:700; color:#5e6578; border-top:2px solid #d9dde8;">${L.total}</td>
            <td align="right" style="padding:14px 20px; font-size:19px; font-weight:800; color:#047857; white-space:nowrap; border-top:2px solid #d9dde8;">${sym} ${amountText(total)}</td>
          </tr>
        </table>
      </td></tr>

      ${currency === 'USD' ? `<tr><td style="padding:10px 36px 0;">${MUTED(L.usdNote)}</td></tr>` : ''}

      <tr><td style="padding:16px 36px 0; font-size:13px; color:#666c80;">
        ${L.payLabel}: <strong style="color:#6846c5;">${esc(payMethodName(paymentMethod, lang))}</strong>
      </td></tr>

      ${formDataBlock(fields, lang, L.deliveryTitle, items)}

      <tr><td style="padding:28px 36px 8px;">
        ${review && trackUrl ? button(esc(trackUrl), L.cta) : button(waHref, L.cta, 'whatsapp')}
      </td></tr>
      ${!review && trackUrl ? `
      <tr><td align="center" style="padding:6px 36px 0; font-size:14px;">
        <a href="${esc(trackUrl)}" style="color:#6846c5; font-weight:700; text-decoration:none;">${L.trackLink} →</a>
      </td></tr>` : ''}

      <tr><td style="padding:16px 36px 40px;">
        ${MUTED(L.after)}
      </td></tr>
    </table>`;

    return {
        subject: L.subject(orderId),
        html: renderEmail({ preheader: L.pre(orderId), content, lang }),
    };
}

/* ─────────────────────────────────────────────────────────────
   3. Aviso de pedido — ADMIN  (siempre en español)
   ───────────────────────────────────────────────────────────── */

/** Teléfono → número de wa.me, como en el panel (front: components/admin/orderFields.ts): a un celular de Perú se le pone el 51. */
function waPhone(raw) {
    const d = String(raw || '').replace(/\D/g, '');
    if (/^0?9\d{8}$/.test(d)) return `51${d.slice(-9)}`;
    return d.length >= 8 ? d : '';
}

export function orderAdminEmail({ orderId, dbId = null, name, email, phone, items = [], total, currency = 'PEN', paymentMethod, formData = {}, review = false }) {
    const sym = currencySymbol(currency);
    // Lo que escribió el cliente se lee entero, pero sin que el correo lo convierta en un enlace que se toca.
    const typed = (v) => esc(teamText(v));
    const notes = formData?.notes;
    const who = String(name || email).replace(/\s+/g, ' ').slice(0, 60);
    const wa = waPhone(phone);

    const infoRow = (label, value) => `
      <tr>
        <td style="padding:8px 0; font-size:13px; color:#666c80; white-space:nowrap;">${esc(label)}</td>
        <td style="padding:8px 0 8px 18px; font-size:13px; font-weight:600; color:#171b2a; word-break:break-word;">${value}</td>
      </tr>`;

    const formRows = Object.entries(formData || {})
        .filter(([k, v]) => !['notes', 'name', 'phone', 'email'].includes(k) && v)
        // Con su @: sin él, «maria.live» parece una web, se corta con un carácter invisible y ya no se puede copiar.
        .map(([k, v]) => infoRow(formLabel('ES', k, v, items), typed(k === 'gameName' && items.some((i) => tiktokCoins(i.id)) ? `@${v}` : v)))
        .join('');

    const content = `
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
      <tr><td style="padding:34px 36px 0;">
        ${EYEBROW(review ? 'Nuevo pedido · pago por verificar' : 'Nuevo pedido')}
        ${H1(`Pedido #${esc(orderId)} · ${sym} ${amountText(total)}`)}
        ${review ? LEAD('El cliente subió la captura de su pago. Revísala en el panel (Pedidos) y confirma o rechaza el pago.') : ''}
      </td></tr>

      <tr><td style="padding:20px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#f6f7fb; border:1px solid #e6e9f1; border-radius:12px;">
          <tr><td style="padding:16px 20px;">
            <p style="margin:0 0 8px; font-size:11px; font-weight:700; letter-spacing:0.1em; text-transform:uppercase; color:#666c80;">Cliente</p>
            <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
              ${infoRow('Nombre', typed(name || '—'))}
              ${infoRow('Correo', `<a href="mailto:${esc(email)}" style="color:#6846c5; text-decoration:none;">${esc(email)}</a>`)}
              ${phone ? infoRow('Teléfono', wa ? `<a href="https://wa.me/${wa}" style="color:#6846c5; text-decoration:none;">${esc(phone)}</a>` : typed(phone)) : ''}
            </table>
          </td></tr>
        </table>
      </td></tr>

      <tr><td style="padding:16px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="border:1px solid #e6e9f1; border-radius:12px; overflow:hidden;">
          <tr style="background-color:#f6f7fb;">
            <td colspan="2" style="padding:11px 20px; font-size:11px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:#6846c5;">Producto</td>
            <td align="right" style="padding:11px 20px; font-size:11px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:#6846c5;">Subtotal</td>
          </tr>
          ${itemRows(items.map((i) => ({ ...i, name: teamText(nameWithRegion(i)),
              details: i.details && Object.fromEntries(Object.entries(i.details).map(([k, v]) => [k, teamText(v)])) })), 'S/', differentAccounts(items) ? (it) => itemDetailsLine(it.details, it.id) : undefined)}
          <tr style="background-color:#f6f7fb;">
            <td colspan="2" style="padding:14px 20px; font-size:13px; font-weight:700; color:#5e6578; border-top:2px solid #d9dde8;">Total (${esc(currency)})</td>
            <td align="right" style="padding:14px 20px; font-size:19px; font-weight:800; color:#047857; white-space:nowrap; border-top:2px solid #d9dde8;">${sym} ${amountText(total)}</td>
          </tr>
        </table>
      </td></tr>

      <tr><td style="padding:16px 36px 0; font-size:13px; color:#666c80;">
        Método de pago: <strong style="color:#6846c5;">${esc(payMethodName(paymentMethod))}</strong>
      </td></tr>

      ${formRows ? `
      <tr><td style="padding:18px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#f6f7fb; border:1px solid #e6e9f1; border-radius:12px;">
          <tr><td style="padding:14px 20px;">
            <p style="margin:0 0 6px; font-size:11px; font-weight:700; letter-spacing:0.1em; text-transform:uppercase; color:#666c80;">Datos del pedido</p>
            <table role="presentation" border="0" cellpadding="0" cellspacing="0">${formRows}</table>
          </td></tr>
        </table>
      </td></tr>` : ''}

      ${notes ? `
      <tr><td style="padding:14px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#fbf1ea; border-left:3px solid #ce743a; border-radius:0 8px 8px 0;">
          <tr><td style="padding:12px 18px;">
            <p style="margin:0 0 4px; font-size:11px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:#9a4f22;">Notas del cliente</p>
            <p style="margin:0; font-size:13px; color:#5e3a22; line-height:1.6;">${typed(notes).replace(/\n/g, '<br>')}</p>
          </td></tr>
        </table>
      </td></tr>` : ''}

      ${currency === 'USD' ? `<tr><td style="padding:10px 36px 0;">${MUTED('Precios de los productos en soles; el total es lo que pagó en dólares (con comisión).')}</td></tr>` : ''}

      <tr><td style="padding:26px 36px ${wa ? '8px' : '40px'};">
        ${button(dbId && review ? `${SITE}/admin?chat=${encodeURIComponent(dbId)}` : `${SITE}/admin?tab=pedidos`, review ? 'Abrir el chat en el panel' : 'Abrir el panel')}
      </td></tr>
      ${wa ? `
      <tr><td style="padding:4px 36px 40px;">
        ${button(`https://wa.me/${wa}`, 'Escribir al cliente por WhatsApp', 'whatsapp')}
      </td></tr>` : ''}
    </table>`;

    return {
        subject: `${review ? '💳 Pago por verificar · ' : ''}Nuevo pedido #${orderId} · ${teamText(who)} · ${sym} ${amountText(total)}`,
        html: renderEmail({ preheader: `${teamText(who)} — ${items.length} producto(s) — ${sym} ${amountText(total)}`, content, lang: 'ES' }),
    };
}

/** Muchos pedidos seguidos: un solo correo al equipo con todos (lib/orderNews.js). */
export function ordersBurstEmail({ orders }) {
    const shown = orders.slice(0, 40);
    const rows = shown.map((o) => `
          <tr>
            <td style="padding:12px 18px; border-top:1px solid #e6e9f1;">
              <p style="margin:0; font-size:14px; font-weight:700; color:#171b2a;">#${esc(o.orderId)} · ${currencySymbol(o.currency)} ${amountText(o.total)}</p>
              <p style="margin:2px 0 0; font-size:12px; line-height:1.5; color:#666c80;">${esc(teamText(String(o.customerName || o.email).slice(0, 60)))} · ${esc(payMethodName(o.paymentMethod))}${o.review ? ' · con captura' : ''}</p>
              <p style="margin:2px 0 0; font-size:12px; line-height:1.5; color:#5e6578;">${esc(teamText((o.items || []).map(nameWithRegion).join(', ').slice(0, 140)))}</p>
            </td>
            <td align="right" style="padding:12px 18px; border-top:1px solid #e6e9f1;">
              <a href="${SITE}/admin?${o.review ? `chat=${encodeURIComponent(o.dbId)}` : 'tab=pedidos'}" style="display:inline-block; padding:8px 16px; border-radius:8px; background-color:#6846c5; color:#ffffff; font-size:13px; font-weight:700; text-decoration:none;">Abrir</a>
            </td>
          </tr>`).join('');
    const content = `
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
      <tr><td style="padding:34px 36px 0;">
        ${EYEBROW('Pedidos nuevos')}
        ${H1(`Entraron ${orders.length} pedidos más`)}
        ${LEAD('Llegaron muchos pedidos en pocos minutos, así que te los juntamos en un solo correo.')}
      </td></tr>
      <tr><td style="padding:18px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="border:1px solid #e6e9f1; border-radius:12px; border-collapse:separate; overflow:hidden;">
          ${rows}
        </table>
      </td></tr>
      ${orders.length > shown.length ? `<tr><td style="padding:12px 36px 0;">${MUTED(`Y ${orders.length - shown.length} más en el panel.`)}</td></tr>` : ''}
      <tr><td style="padding:24px 36px 40px;">${button(`${SITE}/admin?tab=pedidos`, 'Ver todos en el panel')}</td></tr>
    </table>`;
    return { subject: `🧾 ${orders.length} pedidos nuevos más — KidStore`, html: renderEmail({ preheader: `Llegaron ${orders.length} pedidos en pocos minutos.`, content, lang: 'ES' }) };
}

/* ─────────────────────────────────────────────────────────────
   4. Cambio de estado del pedido — CLIENTE  (bilingüe)
   Se envía cuando el administrador pasa el pedido a "en proceso", "entregado" o "cancelado".
   ───────────────────────────────────────────────────────────── */

const STATUS_T = {
    ES: {
        greeting: (n) => (n ? `Hola, ${esc(n)}:` : 'Hola:'),
        itemsTitle: 'Productos del pedido',
        cta: 'Escribir por WhatsApp',
        waText: (id) => `Hola! Tengo una consulta sobre mi pedido #${id} de KidStore.`,
        processing: {
            subject: (id) => `Tu pedido #${id} está en proceso — KidStore`,
            pre: (id) => `Verificamos tu pago y estamos procesando tu pedido #${id}.`,
            eyebrow: 'Pago confirmado', // el nombre del estado en la web (front: src/lib/orderStatus.ts)
            h1: 'Estamos procesando tu pedido',
            lead: (id, _, off) => `Verificamos tu pago ${off ? `y empezaremos con tu pedido <strong style="color:#171b2a;">#${id}</strong> ${off.when}, apenas abramos` : `y ya estamos trabajando en tu pedido <strong style="color:#171b2a;">#${id}</strong>`}. Te avisaremos por este medio en cuanto esté entregado.`,
        },
        // Pedido con comprobante: el cliente nos envía el acceso desde el chat del pedido.
        processing_proof: {
            subject: (id) => `Pago confirmado — pedido #${id} — KidStore`,
            pre: (id) => `Confirmamos tu pago del pedido #${id}. Envíanos el acceso a tu cuenta desde el chat.`,
            eyebrow: 'Pago confirmado',
            h1: '¡Tu pago está confirmado!',
            lead: (id) => `Confirmamos el pago de tu pedido <strong style="color:#171b2a;">#${id}</strong>. Para hacer la entrega, abre el chat de tu pedido y envíanos el acceso a tu cuenta con el botón seguro. Ten tu correo a mano: puede llegarte un código de verificación.`,
        },
        // Club de Fortnite Global: elige en el chat si lo activa él mismo con un código o si lo activamos nosotros.
        processing_club: {
            subject: (id) => `Pago confirmado — pedido #${id} — KidStore`,
            pre: (id) => `Confirmamos tu pago del pedido #${id}. Elige en el chat cómo activar tu Club de Fortnite.`,
            eyebrow: 'Pago confirmado',
            h1: '¡Tu pago está confirmado!',
            lead: (id) => `Confirmamos el pago de tu pedido <strong style="color:#171b2a;">#${id}</strong>. Abre el chat de tu pedido y elige cómo activar tu Club de Fortnite: <strong style="color:#171b2a;">tú mismo con un código</strong> que te enviamos para canjearlo en kidstoreperu.net (sin darnos tu cuenta), o <strong style="color:#171b2a;">nosotros</strong>, si nos envías el acceso a tu cuenta con el botón seguro.`,
        },
        // Prueba de Discord Nitro (3 meses): le enviamos un link de activación por el chat.
        processing_key: {
            subject: (id) => `Pago confirmado — pedido #${id} — KidStore`,
            pre: (id, off) => `Confirmamos tu pago del pedido #${id}. ${off ? `Te dejamos el link de activación en el chat ${off.when}, apenas abramos.` : 'En breve te dejamos el link de activación en el chat.'}`,
            eyebrow: 'Pago confirmado',
            h1: '¡Tu pago está confirmado!',
            lead: (id, _, off) => `Confirmamos el pago de tu pedido <strong style="color:#171b2a;">#${id}</strong>. ${off ? `Ahora estamos fuera de horario: ${off.when}, apenas abramos,` : 'En breve'} te dejamos en el chat de tu pedido el <strong style="color:#171b2a;">link para activar tu prueba de Discord Nitro de 3 meses</strong>; no necesitamos tu cuenta ni tu contraseña.<br><br>Recuerda: tu cuenta de Discord debe tener <strong style="color:#171b2a;">al menos 1 mes de creada</strong> y <strong style="color:#171b2a;">nunca haber tenido una suscripción activa de Nitro</strong>. Para activarlo necesitas un método de pago activo: Discord te cobra 0.99 US$ y te los reembolsa de inmediato. El link <strong style="color:#171b2a;">vale 24 horas</strong> y solo se puede activar una vez por dirección IP o método de pago. Al terminar los 3 meses, <strong style="color:#171b2a;">Discord renueva el Nitro a su precio normal</strong>: si no quieres seguir, cancela antes en Ajustes de Discord.`,
        },
        // Monedas de TikTok: falta que él esté conectado y apruebe un QR (lib/tiktok.js).
        processing_qr: {
            subject: (id) => `Pago confirmado — pedido #${id} — KidStore`,
            pre: (id, off) => `Confirmamos tu pago del pedido #${id}. ${off ? `Entra a tu pedido ${off.when}` : 'Entra a tu pedido'} con tu celular a mano y toca «Estoy listo».`,
            eyebrow: 'Pago confirmado',
            h1: '¡Tu pago está confirmado!',
            lead: (id, _, off) => `Confirmamos el pago de tu pedido <strong style="color:#171b2a;">#${id}</strong>. Falta un paso tuyo${off ? `, ${off.when}, cuando abramos` : ''}: con tu celular a mano, entra a tu pedido y toca <strong style="color:#171b2a;">«Estoy listo»</strong>.<br><br>Te saldrá un botón para aprobar en TikTok que entremos a tu cuenta (en la computadora, un código QR). Dura menos de 2 minutos. Con eso abrimos una sesión, cargamos tus monedas y la cerramos.<br><br><strong style="color:#171b2a;">Nunca te pedimos tu contraseña.</strong> Si TikTok te manda un código, escríbelo solo en la página de tu pedido, en ningún otro lado.`,
        },
        // Pase (regalo): sin contraseña; el cliente agrega a uno de nuestros bots + 48 h de Epic.
        processing_uid: {
            subject: (id) => `Pago confirmado — pedido #${id} — KidStore`,
            pre: (id, off) => `Confirmamos tu pago del pedido #${id}. ${off ? `Preparamos tu entrega ${off.when}, apenas abramos.` : 'Ya estamos preparando tu entrega.'}`,
            eyebrow: 'Pago confirmado',
            h1: '¡Tu pago está confirmado!',
            lead: (id, _, off) => `Confirmamos el pago de tu pedido <strong style="color:#171b2a;">#${id}</strong>. ${off ? `Ahora estamos fuera de horario: preparamos tu entrega ${off.when}, apenas abramos,` : 'Ya estamos preparando tu entrega'} con los datos que nos diste: no necesitamos tu contraseña ni ningún acceso. Te avisamos en el chat de tu pedido apenas esté lista.`,
        },
        // Regalo de la tienda que sale solo (lib/gifts.js): qué cuenta agregar se lo dicen el chat y la página de su pedido.
        processing_gift_auto: {
            subject: (id) => `Pago confirmado — pedido #${id} — KidStore`,
            pre: (id) => `Confirmamos tu pago del pedido #${id}. Tu regalo sale solo apenas Fortnite lo permita.`,
            eyebrow: 'Pago confirmado',
            h1: '¡Tu pago está confirmado!',
            lead: (id) => `Confirmamos el pago de tu pedido <strong style="color:#171b2a;">#${id}</strong>. Tu pedido llega como regalo dentro de Fortnite y sale solo apenas Fortnite lo permita: exige 48 horas de amistad con nuestra cuenta. En la página de tu pedido ves si ya somos amigos, qué cuenta agregar y cuándo te llega.`,
        },
        processing_gift: {
            subject: (id) => `Pago confirmado — pedido #${id} — KidStore`,
            pre: (id) => `Confirmamos tu pago del pedido #${id}. Si aún no lo hiciste, agrega a varios de nuestros bots en Fortnite.`,
            eyebrow: 'Pago confirmado',
            h1: '¡Tu pago está confirmado!',
            lead: (id, _, off) => `Confirmamos el pago de tu pedido <strong style="color:#171b2a;">#${id}</strong>. Tu pedido se entrega como regalo dentro de Fortnite: si aún no lo hiciste, agrega como amigo a varios de nuestros bots (del ${FIRST_BOT} al ${LAST_BOT}). Epic Games exige 48 h de amistad antes de poder enviar regalos (si nos agregaste hace más de 48 h, ${off ? `te lo enviamos ${off.when}, apenas abramos` : 'te llega hoy'}). Todo te lo contamos en el chat de tu pedido.`,
        },
        delivered: {
            subject: (id) => `Pedido #${id} entregado — KidStore`,
            pre: (id) => `Completamos la entrega de tu pedido #${id}. ¡Gracias por tu compra!`,
            eyebrow: 'Pedido entregado',
            h1: '¡Tu pedido fue entregado!',
            lead: (id) => `Completamos la entrega de tu pedido <strong style="color:#171b2a;">#${id}</strong>. ¡Gracias por comprar en KidStore! Si algo no está como esperabas, escríbenos y lo revisamos.`,
        },
        // Club de Fortnite Global con código: lo activa el cliente. El código no va en el asunto ni en la vista previa.
        delivered_code: {
            subject: (id) => `Tu código del Club de Fortnite está listo — pedido #${id} — KidStore`,
            pre: (id) => `Ábrelo para canjear el código de tu pedido #${id}.`,
            eyebrow: 'Tu código está listo',
            h1: 'Canjea tu Club de Fortnite',
            lead: (id) => `Este es el código de tu pedido <strong style="color:#171b2a;">#${id}</strong>. Toca el botón y sigue los pasos en KidStorePeru.net: no tienes que darnos tu cuenta.`,
        },
        cancelled: {
            subject: (id) => `Pedido #${id} cancelado — KidStore`,
            pre: (id) => `Tu pedido #${id} fue cancelado.`,
            eyebrow: 'Pedido cancelado',
            h1: 'Tu pedido fue cancelado',
            lead: (id) => `Tu pedido <strong style="color:#171b2a;">#${id}</strong> fue cancelado. Si crees que es un error o ya realizaste el pago, escríbenos por WhatsApp y lo revisamos.`,
        },
        rejected: {
            subject: (id) => `No pudimos confirmar el pago del pedido #${id} — KidStore`,
            pre: (id) => `Revisamos el comprobante del pedido #${id} y no pudimos confirmar el pago.`,
            eyebrow: 'Pago no confirmado',
            h1: 'No pudimos confirmar tu pago',
            lead: (id) => `Revisamos el comprobante de tu pedido <strong style="color:#171b2a;">#${id}</strong> y no pudimos confirmar el pago. Si crees que es un error, envíanos otra captura desde el chat de tu pedido y lo revisamos.`,
            noteLabel: 'Motivo',
        },
        refunded: {
            subject: (id) => `Reembolso del pedido #${id} — KidStore`,
            pre: (id) => `Te devolvimos el dinero del pedido #${id}.`,
            eyebrow: 'Reembolso enviado',
            h1: 'Te hicimos el reembolso',
            lead: (id, amount) => `Te devolvimos ${amount ? `<strong style="color:#171b2a;">${esc(amount)}</strong>` : 'el dinero'} de tu pedido <strong style="color:#171b2a;">#${id}</strong>. En el chat de tu pedido te dejamos la captura del reembolso. Según tu banco o app, puede tardar unos minutos en verse en tu cuenta.`,
            noteLabel: 'Motivo',
        },
        trackCta: 'Ver mi pedido',
        trackCtaChat: 'Abrir mi pedido y chat',
        shot: '📸 En el chat de tu pedido te dejamos la captura de la entrega.',
        shots: '📸 En el chat de tu pedido te dejamos las capturas de la entrega.',
        giftAccept: '🎁 Te lo enviamos como regalo: acéptalo cuando te aparezca la notificación en Fortnite.',
        netInvite: {
            gift: (link) => `<strong style="color:#171b2a;">⚡ ¿Vas a pedir otro regalo?</strong> En ${link}, nuestra web automática, creas tu cuenta gratis, recargas KidCoins y, con el saldo cargado, un bot te envía el regalo a cualquier hora. Pagando con Yape, Plin o banco peruano cuesta lo mismo que aquí. Si sigues siendo amigo de uno de nuestros bots, no esperas las 48 h otra vez.`,
            pavos: (link) => `<strong style="color:#171b2a;">⚡ ¿Vas a necesitar más pavos?</strong> En ${link}, nuestra web automática, creas tu cuenta gratis, recargas KidCoins (el saldo de esa web) y, con el saldo cargado, los compras a cualquier hora y llegan directo a tu cuenta de Epic. La conectas con un código, sin darnos tu contraseña. Las cantidades y los precios pueden ser distintos a los de aquí.`,
            packs: (link) => `<strong style="color:#171b2a;">⚡ ¿Quieres otro paquete?</strong> En ${link}, nuestra web automática, creas tu cuenta gratis, recargas KidCoins (el saldo de esa web) y, con el saldo cargado, lo compras a cualquier hora y llega directo a tu cuenta de Epic. La conectas con un código, sin darnos tu contraseña. Cada paquete se puede tener una sola vez por cuenta, y los precios pueden ser distintos a los de aquí.`,
            club: (link) => `<strong style="color:#171b2a;">⚡ ¿Vas a renovar tu Club?</strong> Cuando termine, en ${link}, nuestra web automática, creas tu cuenta gratis, recargas KidCoins (el saldo de esa web) y, con el saldo cargado, lo activas tú mismo a cualquier hora. Conectas tu Epic con un código, sin darnos tu contraseña. <strong style="color:#171b2a;">Espera a que termine el que tienes ahora:</strong> si compras otro antes, pierdes el nuevo y no hay reembolso.`,
        },
        clubCode: '🎟️ Tu código del Club está en el chat de tu pedido. Si todavía no lo canjeaste, ábrelo y toca <strong style="color:#171b2a;">«Canjear mi código»</strong>: ya está pagado y vale hasta que se active. Si ahora tienes un Club activo, espera a que termine antes de canjearlo: solo puede haber uno a la vez por cuenta.',
        codeTitle: 'Tu código del Club de Fortnite', codeCta: 'Canjear mi código',
        codeNote: '🔒 Vale hasta que se active. No lo compartas. Si ahora tienes un Club activo, espera a que termine antes de canjearlo: solo puede haber uno a la vez por cuenta.',
        confirm: '✅ Cuando lo revises, <strong style="color:#171b2a;">entra a tu pedido y confírmanos que ya lo recibiste.</strong>',
        passWait: 'Ya compramos tu Gamepass. <strong style="color:#171b2a;">Roblox deja los Robux como pendientes y te los acredita en unos 5 días.</strong>',
        keyLink: '🔗 Tu link de activación está en el chat de tu pedido, con los pasos para activarlo. <strong style="color:#171b2a;">Vale 24 horas: actívalo hoy mismo.</strong> Ábrelo, inicia sesión con tu cuenta de Discord y agrega un método de pago activo (Discord te cobra 0.99 US$ y te los reembolsa de inmediato).',
        qrClosed: '🔒 Ya cerramos nuestra sesión en tu cuenta de TikTok. Puedes comprobarlo en la app: Perfil → ☰ → Ajustes y privacidad → Seguridad y permisos → Administrar dispositivos.',
        qrCheck: '🔒 Si llegaste a aprobar en TikTok, mira que nuestra sesión ya no esté abierta: Perfil → ☰ → Ajustes y privacidad → Seguridad y permisos → Administrar dispositivos.',
        safeAccess: '🔒 Nunca te pediremos tu contraseña por WhatsApp ni por correo: envíala solo con el botón seguro del chat de tu pedido.',
        safeCode: '🔒 Solo necesitamos el correo de tu Supercell ID, sin contraseña: envíalo con el botón seguro del chat de tu pedido.',
    },
    EN: {
        greeting: (n) => (n ? `Hi ${esc(n)},` : 'Hi,'),
        itemsTitle: 'Items in this order',
        cta: 'Message us on WhatsApp',
        waText: (id) => `Hi! I have a question about my KidStore order #${id}.`,
        processing: {
            subject: (id) => `Your order #${id} is being processed — KidStore`,
            pre: (id) => `We verified your payment and are processing order #${id}.`,
            eyebrow: 'Payment confirmed',
            h1: "We're processing your order",
            lead: (id, _, off) => `We verified your payment and ${off ? `will start on your order <strong style="color:#171b2a;">#${id}</strong> ${off.when}, as soon as we open` : `are working on your order <strong style="color:#171b2a;">#${id}</strong>`}. We'll let you know here as soon as it's delivered.`,
        },
        processing_proof: {
            subject: (id) => `Payment confirmed — order #${id} — KidStore`,
            pre: (id) => `We confirmed your payment for order #${id}. Send us your account access from the chat.`,
            eyebrow: 'Payment confirmed',
            h1: 'Your payment is confirmed!',
            lead: (id) => `We confirmed the payment for your order <strong style="color:#171b2a;">#${id}</strong>. To deliver it, open your order chat and send us your account access with the secure button. Keep your email handy: you may receive a verification code.`,
        },
        processing_club: {
            subject: (id) => `Payment confirmed — order #${id} — KidStore`,
            pre: (id) => `We confirmed your payment for order #${id}. Choose in the chat how to activate your Fortnite Crew.`,
            eyebrow: 'Payment confirmed',
            h1: 'Your payment is confirmed!',
            lead: (id) => `We confirmed the payment for your order <strong style="color:#171b2a;">#${id}</strong>. Open your order chat and choose how to activate your Fortnite Crew: <strong style="color:#171b2a;">yourself with a code</strong> we send you to redeem at kidstoreperu.net (without giving us your account), or <strong style="color:#171b2a;">by us</strong>, if you send us your account access with the secure button.`,
        },
        processing_key: {
            subject: (id) => `Payment confirmed — order #${id} — KidStore`,
            pre: (id, off) => `We confirmed your payment for order #${id}. We'll leave your activation link in the chat ${off ? off.when : 'shortly'}.`,
            eyebrow: 'Payment confirmed',
            h1: 'Your payment is confirmed!',
            lead: (id, _, off) => `We confirmed the payment for your order <strong style="color:#171b2a;">#${id}</strong>. ${off ? `We're closed right now: ${off.when}, as soon as we open, we'll leave` : "We'll shortly leave"} in your order chat the <strong style="color:#171b2a;">link to activate your 3-month Discord Nitro trial</strong>; we don't need your account or your password.<br><br>Remember: your Discord account must be <strong style="color:#171b2a;">at least 1 month old</strong> and must <strong style="color:#171b2a;">never have had an active Nitro subscription</strong>. You need an active payment method to activate it: Discord charges US$0.99 and refunds it right away. The link is <strong style="color:#171b2a;">valid for 24 hours</strong> and can only be activated once per IP address or payment method. When the 3 months end, <strong style="color:#171b2a;">Discord renews Nitro at its regular price</strong>: if you don't want to continue, cancel before then in Discord Settings.`,
        },
        processing_qr: {
            subject: (id) => `Payment confirmed — order #${id} — KidStore`,
            pre: (id, off) => `We confirmed your payment for order #${id}. Open your order ${off ? `${off.when} ` : ''}with your phone at hand and tap “I'm ready”.`,
            eyebrow: 'Payment confirmed',
            h1: 'Your payment is confirmed!',
            lead: (id, _, off) => `We confirmed the payment for your order <strong style="color:#171b2a;">#${id}</strong>. There's one step left for you${off ? `, ${off.when}, once we open` : ''}: with your phone at hand, open your order and tap <strong style="color:#171b2a;">“I'm ready”</strong>.<br><br>You'll get a button to approve our sign-in on TikTok (on a computer, a QR code). It lasts less than 2 minutes. That opens a session: we add your Coins and close it.<br><br><strong style="color:#171b2a;">We never ask for your password.</strong> If TikTok sends you a code, type it only on your order page, nowhere else.`,
        },
        processing_uid: {
            subject: (id) => `Payment confirmed — order #${id} — KidStore`,
            pre: (id, off) => `We confirmed your payment for order #${id}. ${off ? `We'll prepare your delivery ${off.when}, as soon as we open.` : "We're preparing your delivery."}`,
            eyebrow: 'Payment confirmed',
            h1: 'Your payment is confirmed!',
            lead: (id, _, off) => `We confirmed the payment for your order <strong style="color:#171b2a;">#${id}</strong>. ${off ? `We're closed right now: we'll prepare your delivery ${off.when}, as soon as we open,` : "We're preparing your delivery"} with the details you gave us: we don't need your password or any access. We'll let you know in your order chat as soon as it's ready.`,
        },
        processing_gift_auto: {
            subject: (id) => `Payment confirmed — order #${id} — KidStore`,
            pre: (id) => `We confirmed your payment for order #${id}. Your gift goes out on its own as soon as Fortnite allows it.`,
            eyebrow: 'Payment confirmed',
            h1: 'Your payment is confirmed!',
            lead: (id) => `We confirmed the payment for your order <strong style="color:#171b2a;">#${id}</strong>. Your order arrives as an in-game gift in Fortnite and goes out on its own as soon as Fortnite allows it: it requires 48 hours of friendship with our account. Your order page shows whether we're already friends, which account to add and when it arrives.`,
        },
        processing_gift: {
            subject: (id) => `Payment confirmed — order #${id} — KidStore`,
            pre: (id) => `We confirmed your payment for order #${id}. If you haven't yet, add several of our bots in Fortnite.`,
            eyebrow: 'Payment confirmed',
            h1: 'Your payment is confirmed!',
            lead: (id, _, off) => `We confirmed the payment for your order <strong style="color:#171b2a;">#${id}</strong>. Your order is delivered as an in-game gift in Fortnite: if you haven't yet, add several of our bots as friends (${FIRST_BOT} to ${LAST_BOT}). Epic Games requires 48 h of friendship before gifts can be sent (if you added us more than 48 h ago, ${off ? `we'll send it ${off.when}, as soon as we open` : "you'll get it today"}). We'll keep you posted in your order chat.`,
        },
        delivered: {
            subject: (id) => `Order #${id} delivered — KidStore`,
            pre: (id) => `Your order #${id} has been delivered. Thanks for your purchase!`,
            eyebrow: 'Order delivered',
            h1: 'Your order has been delivered!',
            lead: (id) => `We've completed the delivery of your order <strong style="color:#171b2a;">#${id}</strong>. Thanks for shopping at KidStore! If anything isn't right, message us and we'll look into it.`,
        },
        delivered_code: {
            subject: (id) => `Your Fortnite Crew code is ready — order #${id} — KidStore`,
            pre: (id) => `Open it to redeem the code of your order #${id}.`,
            eyebrow: 'Your code is ready',
            h1: 'Redeem your Fortnite Crew',
            lead: (id) => `This is the code for your order <strong style="color:#171b2a;">#${id}</strong>. Tap the button and follow the steps on KidStorePeru.net: you don't have to give us your account.`,
        },
        cancelled: {
            subject: (id) => `Order #${id} cancelled — KidStore`,
            pre: (id) => `Your order #${id} was cancelled.`,
            eyebrow: 'Order cancelled',
            h1: 'Your order was cancelled',
            lead: (id) => `Your order <strong style="color:#171b2a;">#${id}</strong> was cancelled. If you think this is a mistake or you already paid, message us on WhatsApp and we'll look into it.`,
        },
        rejected: {
            subject: (id) => `We couldn't confirm the payment for order #${id} — KidStore`,
            pre: (id) => `We reviewed the payment proof for order #${id} and couldn't confirm the payment.`,
            eyebrow: 'Payment not confirmed',
            h1: "We couldn't confirm your payment",
            lead: (id) => `We reviewed the payment proof for your order <strong style="color:#171b2a;">#${id}</strong> and couldn't confirm the payment. If you think this is a mistake, send us another screenshot from your order chat and we'll look into it.`,
            noteLabel: 'Reason',
        },
        refunded: {
            subject: (id) => `Refund for order #${id} — KidStore`,
            pre: (id) => `We refunded your order #${id}.`,
            eyebrow: 'Refund sent',
            h1: 'We refunded you',
            lead: (id, amount) => `We refunded ${amount ? `<strong style="color:#171b2a;">${esc(amount)}</strong>` : 'your money'} for your order <strong style="color:#171b2a;">#${id}</strong>. We left the refund screenshot in your order chat. Depending on your bank or app, it may take a few minutes to show up in your account.`,
            noteLabel: 'Reason',
        },
        trackCta: 'View my order',
        trackCtaChat: 'Open my order and chat',
        shot: '📸 We left the delivery screenshot in your order chat.',
        shots: '📸 We left the delivery screenshots in your order chat.',
        giftAccept: '🎁 We sent it as a gift: accept it when the notification shows up in Fortnite.',
        netInvite: {
            gift: (link) => `<strong style="color:#171b2a;">⚡ Getting another gift?</strong> On ${link}, our automatic store, you create a free account and top up KidCoins; once your balance is loaded, a bot sends the gift at any hour. Paying with Yape, Plin or a Peruvian bank, it costs the same as here. If you're still friends with one of our bots, you won't have to wait 48 h again.`,
            pavos: (link) => `<strong style="color:#171b2a;">⚡ Need more V-Bucks?</strong> On ${link}, our automatic store, you create a free account and top up KidCoins (that store's balance); once your balance is loaded, you can buy them at any hour and they go straight to your Epic account. You connect it with a code, without giving us your password. Amounts and prices may differ from the ones here.`,
            packs: (link) => `<strong style="color:#171b2a;">⚡ Want another bundle?</strong> On ${link}, our automatic store, you create a free account and top up KidCoins (that store's balance); once your balance is loaded, you can buy it at any hour and it goes straight to your Epic account. You connect it with a code, without giving us your password. Each bundle can only be owned once per account, and prices may differ from the ones here.`,
            club: (link) => `<strong style="color:#171b2a;">⚡ Renewing your Crew?</strong> When it ends, on ${link}, our automatic store, you create a free account and top up KidCoins (that store's balance); once your balance is loaded, you activate it yourself at any hour. You connect your Epic with a code, without giving us your password. <strong style="color:#171b2a;">Wait until your current one ends:</strong> if you buy another before that, you lose the new one and there's no refund.`,
        },
        clubCode: '🎟️ Your Crew code is in your order chat. If you haven\'t redeemed it yet, open it and tap <strong style="color:#171b2a;">“Redeem my code”</strong>: it\'s already paid for and valid until it\'s activated. If you have an active Crew right now, wait until it ends before redeeming it: an account can only have one at a time.',
        codeTitle: 'Your Fortnite Crew code', codeCta: 'Redeem my code',
        codeNote: "🔒 It's valid until it's activated. Don't share it. If you have an active Crew right now, wait until it ends before redeeming it: an account can only have one at a time.",
        confirm: '✅ Once you\'ve checked it, <strong style="color:#171b2a;">open your order and confirm you got it.</strong>',
        passWait: 'We bought your Gamepass. <strong style="color:#171b2a;">Roblox holds the Robux as pending and credits them in about 5 days.</strong>',
        keyLink: '🔗 Your activation link is in your order chat, with the steps to activate it. <strong style="color:#171b2a;">It\'s valid for 24 hours: activate it today.</strong> Open it, sign in with your Discord account and add an active payment method (Discord charges US$0.99 and refunds it right away).',
        qrClosed: '🔒 We already closed our session on your TikTok account. You can check it in the app: Profile → ☰ → Settings and privacy → Security & permissions → Manage devices.',
        qrCheck: "🔒 If you approved our sign-in on TikTok, check that our session is no longer open: Profile → ☰ → Settings and privacy → Security & permissions → Manage devices.",
        safeAccess: "🔒 We'll never ask for your password on WhatsApp or by email — send it only with the secure button in your order chat.",
        safeCode: '🔒 We only need your Supercell ID email, no password: send it with the secure button in your order chat.',
    },
};

// Web automática (kidstoreperu.net): a qué página se le invita según lo que compró (lib/paymentProof.js → netInviteKind).
// Los datos en los que se basan los textos están en el front: src/lib/netInvite.ts.
const NET_PAGE = { gift: ['store', ''], pavos: ['pavos', '-pavos'], packs: ['packs', '-packs'], club: ['club', '-club'] };
const netLink = (kind) => {
    const [page, tag] = NET_PAGE[kind];
    return `<a href="https://www.kidstoreperu.net/${page}?utm_source=kidstoreperu.com&amp;utm_medium=email&amp;utm_campaign=pedido-entregado-correo${tag}" style="color:#6846c5; font-weight:700; text-decoration:underline;">KidStorePeru.net</a>`;
};

export function orderStatusEmail({ reviewed = false, orderId, name, status, items = [], lang = 'ES', note = '', trackUrl = null, proof = false, shot = false, kind = 'access', amount = '', club = false, modes = [], invite = null, clubCode = false, codes = [], onlyClub = false, off = null, giftAuto = false, qrSent = false }) {
    const T = STATUS_T[lang] || STATUS_T.ES;
    const gift = kind === 'gift';
    // reviewed: ya dejó su reseña (se le entregó otra vez): no se le vuelve a pedir, solo que confirme.
    // club: Club de Fortnite Global, el cliente elige en el chat cómo activarlo (código o su cuenta).
    // modes (directModes): entregas sin acceso del pedido. 'key': prueba de Discord Nitro, con un link de activación;
    // 'pass': Robux comprando su Gamepass, que Roblox acredita unos 5 días después; 'qr': monedas de TikTok (van solas en su pedido).
    // off: pago confirmado con la tienda cerrada (lib/hours.js → offHoursInfo): el correo dice cuándo lo atendemos.
    // invite: 'gift' | 'pavos' | 'packs' | 'club'; al entregar, abajo del todo se le invita a kidstoreperu.net.
    // giftAuto: todos los regalos del pedido salen solos (lib/gifts.js).
    // clubCode: se entregó con un código del Club; al entregar se le recuerda canjearlo (lib/netInvite.js → deliveredExtras).
    // qrSent: monedas de TikTok a las que se les llegó a mandar un QR; si el pedido termina sin entregarse, que mire que no quede
    // abierta nuestra sesión.
    // codes: esos códigos ({ code, url }), para canjearlos desde el correo · onlyClub: el pedido no lleva nada más.
    const code = status === 'delivered' && proof && clubCode && codes.length > 0;
    const S = (proof && status === 'processing' && (gift ? (giftAuto ? T.processing_gift_auto : T.processing_gift) : kind === 'uid' ? (modes.length === 1 && T[`processing_${modes[0]}`] || T.processing_uid)
        : club ? T.processing_club : T.processing_proof)) || (code && onlyClub && T.delivered_code) || T[status];
    if (!S) return null; // "pending" u otros: no se avisa
    const waHref = `https://wa.me/${BRAND.waNumber}?text=${encodeURIComponent(T.waText(orderId))}`;
    const list = items
        .map((it) => `<li style="margin:0 0 4px;">${esc(publicName({ id: it.product_id ?? it.id, name: it.name }, lang))}<span style="color:#666c80;">&nbsp;·&nbsp;×${Number(it.quantity) || 1}</span></li>`)
        .join('');

    const content = `
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
      <tr><td style="padding:38px 36px 0;">
        ${EYEBROW(S.eyebrow)}
        ${H1(S.h1)}
        ${LEAD(T.greeting(mailName(name)))}
        ${LEAD(S.lead(orderId, amount, off))}
        ${status === 'delivered' && shot ? LEAD(Number(shot) > 1 ? T.shots : T.shot) : ''}
        ${status === 'delivered' && gift ? LEAD(T.giftAccept) : ''}
        ${status === 'delivered' && proof && modes.includes('key') ? LEAD(T.keyLink) : ''}
        ${status === 'delivered' && modes.includes('pass') ? LEAD(T.passWait) : ''}
        ${status === 'delivered' && modes.includes('qr') ? LEAD(T.qrClosed) : ''}
        ${qrSent && ['cancelled', 'rejected', 'refunded'].includes(status) ? LEAD(T.qrCheck) : ''}
        ${status === 'delivered' && proof && clubCode && !code ? LEAD(T.clubCode) : ''}
        ${proof && status === 'processing' && !gift && kind !== 'uid' ? LEAD(`<strong style="color:#171b2a;">${codeLogin(kind) ? T.safeCode : T.safeAccess}</strong>`) : ''}
      </td></tr>
      ${code ? codes.map((c) => `
      <tr><td style="padding:16px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#f3f0fc; border:1px dashed #6846c5; border-radius:12px;">
          <tr><td align="center" style="padding:18px 10px 20px;">
            <p style="margin:0 0 8px; font-size:13px; font-weight:700; color:#5e6578;">${T.codeTitle}</p>
            <p style="margin:0 0 16px; font-family:Consolas,Menlo,'Courier New',monospace; font-size:19px; font-weight:700; letter-spacing:0.04em; color:#171b2a;">${esc(c.code)}</p>
            ${button(esc(c.url), T.codeCta, 'ok')}
            <p style="margin:12px 0 0; font-size:13px;"><a href="${esc(c.url)}" style="color:#6846c5; font-weight:700; text-decoration:underline;">https://www.kidstoreperu.net/club</a></p>
          </td></tr>
        </table>
      </td></tr>`).join('') + `
      <tr><td style="padding:14px 36px 0;">
        ${LEAD(T.codeNote)}
      </td></tr>` : ''}
      ${status === 'delivered' && proof && trackUrl && reviewed ? `
      <tr><td style="padding:14px 36px 0;">${LEAD(T.confirm)}</td></tr>` : ''}
      ${status === 'delivered' && proof && trackUrl && !reviewed ? starsBox({ trackUrl, name, lang, say: clubCode || modes.includes('key') || modes.includes('pass') ? 'wait' : 'ask' }) : ''}
      ${(status === 'rejected' || status === 'cancelled' || status === 'refunded') && note ? `
      <tr><td style="padding:14px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#fef2f2; border-left:3px solid #dc2626; border-radius:0 8px 8px 0;">
          <tr><td style="padding:12px 18px;">
            <p style="margin:0 0 4px; font-size:11px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:#b91c1c;">${S.noteLabel || (lang === 'EN' ? 'Reason' : 'Motivo')}</p>
            <p style="margin:0; font-size:14px; color:#171b2a; line-height:1.6;">${esc(note)}</p>
          </td></tr>
        </table>
      </td></tr>` : ''}
      ${list ? `
      <tr><td style="padding:18px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#f6f7fb; border:1px solid #e6e9f1; border-radius:12px;">
          <tr><td style="padding:14px 20px;">
            <p style="margin:0 0 8px; font-size:11px; font-weight:700; letter-spacing:0.1em; text-transform:uppercase; color:#666c80;">${T.itemsTitle}</p>
            <ul style="margin:0; padding:0 0 0 18px; font-size:14px; line-height:1.5; color:#171b2a;">${list}</ul>
          </td></tr>
        </table>
      </td></tr>` : ''}
      ${trackUrl ? `
      <tr><td style="padding:26px 36px ${proof ? '40px' : '0'};">
        ${button(esc(trackUrl), proof ? T.trackCtaChat : T.trackCta)}
      </td></tr>` : ''}
      ${proof && trackUrl ? '' : `
      <tr><td style="padding:${trackUrl ? '12px' : '26px'} 36px 40px;">
        ${button(waHref, T.cta, 'whatsapp')}
      </td></tr>`}
      ${status === 'delivered' && NET_PAGE[invite] ? `
      <tr><td style="padding:0px 36px 36px;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="border-top:1px solid #e6e9f1;">
          <tr><td style="padding:18px 0 0;"><p style="margin:0; font-size:13px; line-height:1.65; color:#5e6578;">${T.netInvite[invite](netLink(invite))}</p></td></tr>
        </table>
      </td></tr>` : ''}
    </table>`;

    return {
        subject: S.subject(orderId),
        html: renderEmail({ preheader: S.pre(orderId, off), content, lang }),
    };
}

/* ─────────────────────────────────────────────────────────────
   Reseña: las estrellas del correo de entrega y el recordatorio del día siguiente (lib/reviewAsk.js)
   ───────────────────────────────────────────────────────────── */

const STARS_T = {
    ES: {
        title: (n) => `¿Qué tal te fue${n ? `, ${esc(n)}` : ''}?`,
        ask: 'Revisa tu cuenta y toca las estrellas para dejar tu reseña:',
        wait: 'Cuando ya lo tengas en tu cuenta, toca las estrellas para dejar tu reseña:',
        remind: 'Toca las estrellas para dejar tu reseña:',
        note: 'Se abre tu pedido: ahí la confirmas.',
        names: ['Mala', 'Regular', 'Buena', 'Muy buena', 'Excelente'],
        label: (n, name) => `${n} de 5: ${name}`,
    },
    EN: {
        title: (n) => `How did it go${n ? `, ${esc(n)}` : ''}?`,
        ask: 'Check your account and tap the stars to leave your review:',
        wait: 'Once you have it in your account, tap the stars to leave your review:',
        remind: 'Tap the stars to leave your review:',
        note: 'It opens your order, where you confirm it.',
        names: ['Bad', 'Meh', 'Good', 'Very good', 'Excellent'],
        label: (n, name) => `${n} of 5: ${name}`,
    },
};

/** Cinco estrellas para tocar. Cada una abre su pedido con esa nota ya puesta; abrir el enlace no envía nada (hay
 *  programas de correo que abren solos los enlaces). `say`: 'ask' (recién entregado), 'wait' (aún tiene que activarlo o que
 *  se le acredite) o 'remind' (el recordatorio, que ya lleva su propio título). */
function starsBox({ trackUrl, name = '', lang = 'ES', say = 'ask' }) {
    const T = STARS_T[lang] || STARS_T.ES;
    const star = (label, i) => `<td align="center" width="20%"><a href="${esc(`${trackUrl}&estrellas=${i + 1}`)}" title="${T.label(i + 1, label)}" aria-label="${T.label(i + 1, label)}" style="display:block; padding:6px 0 2px; font-size:36px; line-height:1; color:#d97706; text-decoration:none;">&#9733;</a></td>`;
    return `
      <tr><td style="padding:18px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#fffaf0; border:1px solid #f3dfb5; border-radius:12px;">
          <tr><td align="center" style="padding:18px 14px 16px;">
            ${say === 'remind' ? '' : `<p style="margin:0 0 4px; font-size:17px; font-weight:700; line-height:1.4; color:#171b2a;">${T.title(mailName(name))}</p>`}
            <p style="margin:0 0 8px; font-size:14px; line-height:1.6; color:#5e6578;">${T[say]}</p>
            <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="width:100%; max-width:280px; margin:0 auto;">
              <tr>${T.names.map(star).join('')}</tr>
              <tr><td colspan="2" align="left" style="padding-left:6px; font-size:12px; color:#666c80;">${T.names[0]}</td><td></td><td colspan="2" align="right" style="padding-right:2px; font-size:12px; color:#666c80;">${T.names[4]}</td></tr>
            </table>
            <p style="margin:10px 0 0; font-size:12px; line-height:1.5; color:#666c80;">${T.note}</p>
          </td></tr>
        </table>
      </td></tr>`;
}

const ASK_T = {
    ES: {
        subject: (id) => `¿Qué tal te fue con tu pedido #${id}? — KidStore`,
        pre: 'Deja tu reseña: toma solo unos segundos.',
        eyebrow: 'Tu opinión',
        h1: '¿Qué tal te fue con tu pedido?',
        lead: (id) => `Ya te entregamos tu pedido <strong style="color:#171b2a;">#${id}</strong>. Cuéntanos cómo te fue: tu reseña ayuda a otros jugadores a comprar con confianza.`,
        help: '¿Algo no salió bien? Escríbenos desde tu pedido y lo vemos.',
        once: 'Es el único recordatorio que te enviamos por este pedido.',
    },
    EN: {
        subject: (id) => `How did your order #${id} go? — KidStore`,
        pre: 'Leave your review: it only takes a few seconds.',
        eyebrow: 'Your opinion',
        h1: 'How did your order go?',
        lead: (id) => `We already delivered your order <strong style="color:#171b2a;">#${id}</strong>. Tell us how it went: your review helps other players buy with confidence.`,
        help: "Something didn't go well? Message us from your order and we'll look into it.",
        once: "This is the only reminder we'll send you about this order.",
    },
};

export function reviewAskEmail({ orderId, name = '', items = [], lang = 'ES', trackUrl }) {
    const L = ASK_T[lang] ? lang : 'ES', T = ASK_T[L], S = STATUS_T[L];
    const list = items
        .map((it) => `<li style="margin:0 0 4px;">${esc(publicName({ id: it.product_id ?? it.id, name: it.name }, L))}<span style="color:#666c80;">&nbsp;·&nbsp;×${Number(it.quantity) || 1}</span></li>`)
        .join('');
    const content = `
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
      <tr><td style="padding:38px 36px 0;">
        ${EYEBROW(T.eyebrow)}
        ${H1(T.h1)}
        ${LEAD(S.greeting(mailName(name)))}
        ${LEAD(T.lead(orderId))}
      </td></tr>
      ${starsBox({ trackUrl, lang: L, say: 'remind' })}
      ${list ? `
      <tr><td style="padding:18px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#f6f7fb; border:1px solid #e6e9f1; border-radius:12px;">
          <tr><td style="padding:14px 20px;">
            <p style="margin:0 0 8px; font-size:11px; font-weight:700; letter-spacing:0.1em; text-transform:uppercase; color:#666c80;">${S.itemsTitle}</p>
            <ul style="margin:0; padding:0 0 0 18px; font-size:14px; line-height:1.5; color:#171b2a;">${list}</ul>
          </td></tr>
        </table>
      </td></tr>` : ''}
      <tr><td style="padding:22px 36px 0;">${LEAD(T.help)}</td></tr>
      <tr><td style="padding:14px 36px 0;">
        ${button(esc(trackUrl), S.trackCta)}
      </td></tr>
      <tr><td style="padding:18px 36px 40px; text-align:center;">${MUTED(T.once)}</td></tr>
    </table>`;
    return { subject: T.subject(orderId), html: renderEmail({ preheader: T.pre, content, lang: L }) };
}

/* ─────────────────────────────────────────────────────────────
   Mensaje nuevo en el chat del pedido (el cliente no tenía la página abierta)
   ───────────────────────────────────────────────────────────── */

const CHAT_T = {
    ES: {
        subject: (id) => `Tienes un mensaje sobre tu pedido #${id} — KidStore`,
        pre: (id) => `Te escribimos sobre tu pedido #${id}. Respóndenos desde el chat.`,
        eyebrow: 'Mensaje nuevo',
        h1: 'Te escribimos sobre tu pedido',
        lead: (id) => `Tienes un mensaje nuevo en el chat de tu pedido <strong style="color:#171b2a;">#${id}</strong>:`,
        image: '📷 Te enviamos una imagen.',
        cta: 'Responder en el chat',
        note: 'Para que tu entrega sea rápida, mantén abierta la página del pedido mientras coordinamos.',
    },
    EN: {
        subject: (id) => `You have a message about your order #${id} — KidStore`,
        pre: (id) => `We wrote to you about order #${id}. Reply from the chat.`,
        eyebrow: 'New message',
        h1: 'We wrote to you about your order',
        lead: (id) => `You have a new message in the chat of your order <strong style="color:#171b2a;">#${id}</strong>:`,
        image: '📷 We sent you an image.',
        cta: 'Reply in the chat',
        note: 'For a faster delivery, keep the order page open while we coordinate.',
    },
};

/** `auto`: el mensaje lo escribió el sistema (lib/chatAuto.js). */
export function chatMessageEmail({ orderId, name, text = '', image = false, auto = false, fmt = true, lang = 'ES', trackUrl }) {
    const T = CHAT_T[lang] || CHAT_T.ES;
    const greeting = STATUS_T[lang]?.greeting || STATUS_T.ES.greeting;
    const preview = text ? chatHtml(text, { auto, fmt, max: 400, esc }) : T.image;
    const content = `
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
      <tr><td style="padding:38px 36px 0;">
        ${EYEBROW(T.eyebrow)}
        ${H1(T.h1)}
        ${LEAD(greeting(mailName(name)))}
        ${LEAD(T.lead(orderId))}
      </td></tr>
      <tr><td style="padding:12px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#f3f0fc; border-left:3px solid #6846c5; border-radius:0 8px 8px 0;">
          <tr><td style="padding:14px 18px; font-size:15px; line-height:1.6; color:#171b2a;">${preview}</td></tr>
        </table>
      </td></tr>
      <tr><td style="padding:26px 36px 0;">
        ${button(esc(trackUrl), T.cta)}
      </td></tr>
      <tr><td style="padding:16px 36px 40px; text-align:center;">
        ${MUTED(T.note)}
      </td></tr>
    </table>`;
    return {
        subject: T.subject(orderId),
        html: renderEmail({ preheader: T.pre(orderId), content, lang }),
    };
}

const QR_AGAIN_T = {
    ES: {
        subject: (id) => `Falta un paso en tu pedido #${id} — KidStore`,
        pre: (id) => `Para cargar tus monedas de TikTok del pedido #${id} tienes que aprobar otra vez.`,
        eyebrow: 'Falta un paso',
        h1: 'Aprueba otra vez en TikTok',
        again: (id) => `Para cargar las monedas de tu pedido <strong style="color:#171b2a;">#${id}</strong> tienes que aprobar otra vez en TikTok.`,
        other: (id, user) => `Al aprobar en TikTok para tu pedido <strong style="color:#171b2a;">#${id}</strong> se abrió otra cuenta. En la app, cámbiate a ${user ? `<strong style="color:#171b2a;">@${esc(user)}</strong>` : 'la cuenta que escribiste en tu pedido'}.`,
        steps: 'Con tu celular a mano, entra a tu pedido y toca <strong style="color:#171b2a;">«Estoy listo»</strong>. Ahí te saldrá de nuevo cómo aprobar.',
        wrote: 'También te escribimos en el chat de tu pedido.',
        note: '🔒 Nunca te pedimos tu contraseña. Si TikTok te manda un código, escríbelo solo en la página de tu pedido.',
    },
    EN: {
        subject: (id) => `One step left for your order #${id} — KidStore`,
        pre: (id) => `To add the TikTok Coins of order #${id}, you need to approve again.`,
        eyebrow: 'One step left',
        h1: 'Approve again on TikTok',
        again: (id) => `To add the Coins of your order <strong style="color:#171b2a;">#${id}</strong>, you need to approve again on TikTok.`,
        other: (id, user) => `When you approved on TikTok for your order <strong style="color:#171b2a;">#${id}</strong>, another account was opened. In the app, switch to ${user ? `<strong style="color:#171b2a;">@${esc(user)}</strong>` : 'the account you entered in your order'}.`,
        steps: 'With your phone at hand, open your order and tap <strong style="color:#171b2a;">“I\'m ready”</strong>. It will show you how to approve again.',
        wrote: 'We also wrote to you in your order chat.',
        note: '🔒 We never ask for your password. If TikTok sends you a code, type it only on your order page.',
    },
};

/** Monedas de TikTok: hace falta que apruebe otro QR y no tiene la página abierta (lib/chatNotice.js). `other`: se abrió otra cuenta · `wrote`: tiene además un mensaje nuestro sin leer. */
export function tiktokAgainEmail({ orderId, name, user = '', other = false, wrote = false, lang = 'ES', trackUrl }) {
    const T = QR_AGAIN_T[lang] || QR_AGAIN_T.ES, S = STATUS_T[lang] || STATUS_T.ES;
    const content = `
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
      <tr><td style="padding:38px 36px 0;">
        ${EYEBROW(T.eyebrow)}
        ${H1(T.h1)}
        ${LEAD(S.greeting(mailName(name)))}
        ${LEAD(other ? T.other(orderId, shortValue(user)) : T.again(orderId))}
        ${LEAD(T.steps)}${wrote ? LEAD(T.wrote) : ''}
      </td></tr>
      <tr><td style="padding:26px 36px 0;">
        ${button(esc(trackUrl), S.trackCtaChat)}
      </td></tr>
      <tr><td style="padding:16px 36px 40px; text-align:center;">
        ${MUTED(T.note)}
      </td></tr>
    </table>`;
    return { subject: T.subject(orderId), html: renderEmail({ preheader: T.pre(orderId), content, lang }) };
}

/* ─────────────────────────────────────────────────────────────
   Enlaces de seguimiento reenviados (el cliente sin cuenta perdió el correo del pedido)
   ───────────────────────────────────────────────────────────── */

const LINKS_T = {
    ES: {
        subject: 'Tus pedidos en KidStore',
        pre: 'Aquí tienes los enlaces para ver tus pedidos y el chat.',
        eyebrow: 'Tus pedidos',
        h1: 'Aquí tienes tus pedidos',
        lead: 'Nos pediste los enlaces de tus pedidos. Toca uno para ver en qué paso va y escribirnos por el chat:',
        order: (id) => `Pedido #${id}`,
        open: 'Abrir',
        note: 'Si no fuiste tú, ignora este correo: nadie más puede ver tus pedidos.',
        tip: '¿Quieres verlos siempre sin buscar correos? Crea tu cuenta en KidStore con este mismo correo y aparecerán en «Mis pedidos».',
    },
    EN: {
        subject: 'Your KidStore orders',
        pre: 'Here are the links to see your orders and chat.',
        eyebrow: 'Your orders',
        h1: 'Here are your orders',
        lead: 'You asked for the links to your orders. Tap one to see its progress and message us in the chat:',
        order: (id) => `Order #${id}`,
        open: 'Open',
        note: "If this wasn't you, just ignore this email: nobody else can see your orders.",
        tip: 'Want to see them anytime? Create your KidStore account with this same email and they will show up in "My orders".',
    },
};

/** @param {{ orders: { orderId: number|string, date: string, status: string, url: string }[], lang?: string }} p */
export function trackLinksEmail({ orders, lang = 'ES' }) {
    const T = LINKS_T[lang] || LINKS_T.ES;
    const rows = orders.map((o) => `
          <tr>
            <td style="padding:12px 18px; border-top:1px solid #e6e9f1;">
              <p style="margin:0; font-size:14px; font-weight:700; color:#171b2a;">${esc(T.order(o.orderId))}</p>
              <p style="margin:2px 0 0; font-size:12px; color:#666c80;">${esc(o.date)} · ${esc(o.status)}</p>
            </td>
            <td align="right" style="padding:12px 18px; border-top:1px solid #e6e9f1;">
              <a href="${esc(o.url)}" style="display:inline-block; padding:8px 16px; border-radius:8px; background-color:#6846c5; color:#ffffff; font-size:13px; font-weight:700; text-decoration:none;">${T.open}</a>
            </td>
          </tr>`).join('');
    const content = `
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
      <tr><td style="padding:38px 36px 0;">
        ${EYEBROW(T.eyebrow)}
        ${H1(T.h1)}
        ${LEAD(T.lead)}
      </td></tr>
      <tr><td style="padding:18px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="border:1px solid #e6e9f1; border-radius:12px; border-collapse:separate; overflow:hidden;">
          ${rows}
        </table>
      </td></tr>
      <tr><td style="padding:20px 36px 0;">${MUTED(T.tip)}</td></tr>
      <tr><td style="padding:10px 36px 40px;">${MUTED(T.note)}</td></tr>
    </table>`;
    return { subject: T.subject, html: renderEmail({ preheader: T.pre, content, lang }) };
}

/* ─────────────────────────────────────────────────────────────
   Restablecer contraseña de un correo SIN cuenta
   (misma respuesta en la web; el aviso solo llega al dueño del correo)
   ───────────────────────────────────────────────────────────── */

const NOACC_T = {
    ES: {
        subject: 'No hay una cuenta de KidStore con este correo',
        pre: 'Pediste restablecer la contraseña, pero este correo no tiene cuenta.',
        eyebrow: 'Seguridad de la cuenta',
        h1: 'Este correo no tiene cuenta',
        lead: (e) => `Alguien pidió restablecer la contraseña de <strong style="color:#171b2a;">${esc(e)}</strong> en KidStore, pero no hay ninguna cuenta con este correo.`,
        tip: 'Si compraste sin cuenta, tus pedidos están en «Mi pedido». También puedes crear tu cuenta con este correo y verás ahí tus compras.',
        orders: 'Ver mis pedidos', create: 'Crear mi cuenta',
        note: 'Si no fuiste tú, ignora este correo.',
    },
    EN: {
        subject: "There's no KidStore account with this email",
        pre: "You asked to reset your password, but this email has no account.",
        eyebrow: 'Account security',
        h1: 'This email has no account',
        lead: (e) => `Someone asked to reset the password for <strong style="color:#171b2a;">${esc(e)}</strong> on KidStore, but there's no account with this email.`,
        tip: "If you bought without an account, your orders are in \"My order\". You can also create your account with this email and see your purchases there.",
        orders: 'See my orders', create: 'Create my account',
        note: "If this wasn't you, just ignore this email.",
    },
};

export function noAccountEmail({ email, lang = 'ES' }) {
    const T = NOACC_T[lang] || NOACC_T.ES;
    const content = `
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
      <tr><td style="padding:38px 36px 0;">
        ${EYEBROW(T.eyebrow)}
        ${H1(T.h1)}
        ${LEAD(T.lead(email))}
        ${LEAD(T.tip)}
      </td></tr>
      <tr><td style="padding:22px 36px 0;">${button(`${SITE}/mi-pedido`, T.orders)}</td></tr>
      <tr><td align="center" style="padding:12px 36px 0; font-size:14px;">
        <a href="${SITE}/register" style="color:#6846c5; font-weight:700; text-decoration:none;">${T.create} →</a>
      </td></tr>
      <tr><td style="padding:22px 36px 40px;">${MUTED(T.note)}</td></tr>
    </table>`;
    return { subject: T.subject, html: renderEmail({ preheader: T.pre, content, lang }) };
}

/* ─────────────────────────────────────────────────────────────
   Aviso: la contraseña de la cuenta cambió
   ───────────────────────────────────────────────────────────── */

const PWD_T = {
    ES: {
        subject: 'Tu contraseña de KidStore cambió',
        pre: 'La contraseña de tu cuenta se cambió hace un momento.',
        eyebrow: 'Seguridad de la cuenta',
        h1: 'Tu contraseña cambió',
        greeting: (n) => (n ? `Hola, ${esc(n)}:` : 'Hola:'),
        lead: 'La contraseña de tu cuenta de KidStore se cambió hace un momento. Por seguridad, se cerró la sesión en los demás dispositivos.',
        notMe: '¿No fuiste tú? Restablece tu contraseña ahora con tu correo y escríbenos a contacto@kidstoreperu.com.',
        cta: 'Restablecer contraseña',
    },
    EN: {
        subject: 'Your KidStore password changed',
        pre: 'Your account password was changed a moment ago.',
        eyebrow: 'Account security',
        h1: 'Your password changed',
        greeting: (n) => (n ? `Hi ${esc(n)},` : 'Hi,'),
        lead: 'The password for your KidStore account was changed a moment ago. For your security, other devices were signed out.',
        notMe: "Wasn't you? Reset your password now with your email and write to us at contacto@kidstoreperu.com.",
        cta: 'Reset password',
    },
};

export function passwordChangedEmail({ name = '', lang = 'ES' }) {
    const T = PWD_T[lang] || PWD_T.ES;
    const content = `
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
      <tr><td style="padding:38px 36px 0;">
        ${EYEBROW(T.eyebrow)}
        ${H1(T.h1)}
        ${LEAD(T.greeting(mailName(name)))}
        ${LEAD(T.lead)}
        ${LEAD(T.notMe)}
      </td></tr>
      <tr><td style="padding:22px 36px 40px;">${button(`${SITE}/forgot-password`, T.cta)}</td></tr>
    </table>`;
    return { subject: T.subject, html: renderEmail({ preheader: T.pre, content, lang }) };
}

/* ─────────────────────────────────────────────────────────────
   Aviso al correo ANTERIOR: el correo de la cuenta cambió
   ───────────────────────────────────────────────────────────── */

const MOVED_T = {
    ES: {
        subject: 'Cambió el correo de tu cuenta de KidStore',
        pre: 'Tu cuenta ya no usa este correo.',
        eyebrow: 'Seguridad de la cuenta',
        h1: 'Cambió el correo de tu cuenta',
        greeting: (n) => (n ? `Hola, ${esc(n)}:` : 'Hola:'),
        lead: (to) => `El correo de tu cuenta de KidStore se cambió hace un momento a <strong style="color:#171b2a;">${esc(to)}</strong>. Desde ahora entras con ese correo y los avisos de tu cuenta llegan ahí.`,
        ok: 'Si fuiste tú, no tienes que hacer nada.',
        notMe: '<strong style="color:#171b2a;">¿No fuiste tú?</strong> Escríbenos cuanto antes, respondiendo a este correo o por WhatsApp, y te ayudamos a recuperar tu cuenta.',
        cta: 'Escribir por WhatsApp',
        wa: 'Hola! Me llegó un correo de que cambió el correo de mi cuenta de KidStore y no fui yo.',
    },
    EN: {
        subject: 'Your KidStore account email changed',
        pre: 'Your account no longer uses this email.',
        eyebrow: 'Account security',
        h1: 'Your account email changed',
        greeting: (n) => (n ? `Hi ${esc(n)},` : 'Hi,'),
        lead: (to) => `The email on your KidStore account was just changed to <strong style="color:#171b2a;">${esc(to)}</strong>. From now on you sign in with that email and your account notices go there.`,
        ok: "If this was you, you don't need to do anything.",
        notMe: '<strong style="color:#171b2a;">Wasn\'t you?</strong> Write to us as soon as possible by replying to this email or on WhatsApp, and we\'ll help you get your account back.',
        cta: 'Message us on WhatsApp',
        wa: "Hi! I got an email saying my KidStore account email changed and it wasn't me.",
    },
};

/** El correo nuevo va tapado («an•••@gmail.com»): este aviso puede leerlo quien ya no es dueño de la cuenta. */
export function emailChangedEmail({ name = '', to = '', lang = 'ES' }) {
    const T = MOVED_T[lang] || MOVED_T.ES;
    const [user = '', host = ''] = String(to).split('@');
    const content = `
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
      <tr><td style="padding:38px 36px 0;">
        ${EYEBROW(T.eyebrow)}
        ${H1(T.h1)}
        ${LEAD(T.greeting(mailName(name)))}
        ${LEAD(T.lead(breakLinks(`${user.slice(0, 2)}•••@${host}`)))}
        ${LEAD(T.ok)}
        ${LEAD(T.notMe)}
      </td></tr>
      <tr><td style="padding:22px 36px 40px;">${button(`https://wa.me/${BRAND.waNumber}?text=${encodeURIComponent(T.wa)}`, T.cta, 'whatsapp')}</td></tr>
    </table>`;
    return { subject: T.subject, html: renderEmail({ preheader: T.pre, content, lang }) };
}

/* ─────────────────────────────────────────────────────────────
   Entradas al panel (siempre en español)
   ───────────────────────────────────────────────────────────── */

/** kind: 'login' (alguien entró) | 'blocked' (se bloqueó por contraseñas equivocadas) | 'stolen' (la contraseña era la
 *  correcta y falló el código de 6 cifras) | 'inside' (ya estaba dentro y falló la contraseña al pedir el código de los respaldos). */
export function adminLoginEmail({ kind, ip = '', device = '', at = new Date() }) {
    const T = {
        login: {
            subject: '🔐 Entraron a tu panel desde un equipo nuevo — KidStore', h1: 'Entraron a tu panel desde un equipo nuevo',
            lead: 'Alguien entró con la contraseña del panel desde un equipo que no conocíamos (o que borró sus datos de navegación).',
            todo: 'Si fuiste tú o alguien de tu equipo, no tienes que hacer nada. <strong style="color:#171b2a;">Si no lo reconoces, cambia la contraseña del panel ahora mismo.</strong>',
        },
        blocked: {
            subject: '🚨 Alguien está probando contraseñas en tu panel — KidStore', h1: 'Alguien está probando contraseñas en tu panel',
            lead: 'Hubo varios intentos seguidos con la contraseña equivocada, así que bloqueamos ese equipo un rato. Nadie entró.',
            todo: 'Si fuiste tú, espera unos minutos y vuelve a intentarlo. Si no, no tienes que hacer nada: solo asegúrate de que tu contraseña sea larga y no la uses en otra web.',
        },
        stolen: {
            subject: '🚨 Alguien sabe tu contraseña del panel: cámbiala ya — KidStore', h1: 'Alguien sabe la contraseña de tu panel',
            lead: 'Escribió bien tu correo y tu contraseña, y falló el código de 6 cifras varias veces. <strong style="color:#171b2a;">No entró: solo lo detuvo ese código.</strong>',
            todo: `<strong style="color:#171b2a;">Si no fuiste tú, hazlo ahora:</strong><br>
              1. En Railway, cambia <strong style="color:#171b2a;">ADMIN_PASSWORD</strong> por una contraseña nueva y larga. Se cierran todas las sesiones del panel.<br>
              2. Si usas la contraseña vieja en otro sitio (tu correo, Railway…), cámbiala ahí también.<br>
              3. No le des el código de 6 cifras a nadie, aunque diga ser de KidStore.<br><br>
              Si fuiste tú, pon la hora de tu celular en automático: con la hora mal, el código sale distinto.`,
        },
        inside: {
            subject: '🚨 Alguien dentro de tu panel no sabe la contraseña — KidStore', h1: 'Alguien dentro de tu panel no sabe la contraseña',
            lead: 'Pidió ver el código de recuperación de tus respaldos y falló la contraseña varias veces. <strong style="color:#171b2a;">No vio el código, pero ya está dentro del panel</strong>: puede ver tus pedidos y clientes.',
            todo: `<strong style="color:#171b2a;">Si no fuiste tú, hazlo ahora:</strong><br>
              1. En Railway, cambia <strong style="color:#171b2a;">ADMIN_PASSWORD</strong> por una contraseña nueva y larga. Se cierran todas las sesiones del panel.<br>
              2. Entra otra vez y, en Seguridad, mira los últimos movimientos y quita los equipos que no conozcas.<br><br>
              Si fuiste tú, espera 15 minutos y vuelve a intentarlo.`,
        },
    }[kind];
    const when = new Date(at).toLocaleString('es-PE', { dateStyle: 'full', timeStyle: 'short', timeZone: 'America/Lima' });
    const row = (label, value) => `
          <tr>
            <td style="padding:7px 0; font-size:13px; color:#666c80; white-space:nowrap;">${label}</td>
            <td style="padding:7px 0 7px 18px; font-size:13px; font-weight:600; color:#171b2a;">${esc(breakLinks(value))}</td>
          </tr>`;
    const content = `
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
      <tr><td style="padding:34px 36px 0;">
        ${EYEBROW('Seguridad del panel')}
        ${H1(T.h1)}
        ${LEAD(T.lead)}
      </td></tr>
      <tr><td style="padding:16px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#f6f7fb; border:1px solid #e6e9f1; border-radius:12px;">
          <tr><td style="padding:14px 20px;"><table role="presentation" border="0" cellpadding="0" cellspacing="0">
            ${row('Cuándo', `${when} (hora de Perú)`)}
            ${row('Equipo', device || 'No lo sabemos')}
            ${row('Conexión (IP)', ip || 'No la sabemos')}
          </table></td></tr>
        </table>
      </td></tr>
      <tr><td style="padding:16px 36px 0;">
        ${LEAD(T.todo)}
      </td></tr>
      <tr><td style="padding:14px 36px 40px;">${button(`${SITE}/admin`, 'Abrir el panel')}</td></tr>
    </table>`;
    return {
        subject: T.subject,
        html: renderEmail({ preheader: `${breakLinks(device || 'Equipo desconocido')} · ${ip || 'sin IP'} · ${when}`, content, lang: 'ES' }),
    };
}

/* ─────────────────────────────────────────────────────────────
   Aviso al equipo cuando el push no llegó a nadie (siempre en español)
   ───────────────────────────────────────────────────────────── */

export function adminAlertEmail({ title, body = '', url }) {
    const href = `${SITE}${String(url || '/admin').startsWith('/') ? '' : '/'}${url || 'admin'}`;
    const content = `
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
      <tr><td style="padding:34px 36px 0;">
        ${EYEBROW('Aviso del panel')}
        ${H1(esc(teamText(title)))}
        ${body ? LEAD(esc(teamText(body)).replace(/\n/g, '<br>')) : ''}
      </td></tr>
      <tr><td style="padding:22px 36px 0;">${button(esc(href), 'Abrir en el panel')}</td></tr>
      <tr><td style="padding:16px 36px 40px;">${MUTED('Te llega por correo porque ningún dispositivo del equipo tiene activados los avisos push. Actívalos en el panel (pestaña Inicio) para recibirlos al instante.')}</td></tr>
    </table>`;
    return { subject: `${teamText(title)} — KidStore`, html: renderEmail({ preheader: teamText(body || title), content, lang: 'ES' }) };
}

// Piezas comunes para otras plantillas (emails/complaints.js).
export { H1, EYEBROW, LEAD, MUTED, button };
