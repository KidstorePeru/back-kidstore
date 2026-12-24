// Correos del Libro de Reclamaciones: copia de la hoja al registrarla y respuesta de KidStore.
import { renderEmail, esc, currencySymbol } from './shell.js';
import { H1, EYEBROW, LEAD, MUTED } from './templates.js';
import { BOOK_CODE } from '../lib/complaints.js';
import { breakLinks } from '../lib/links.js';
import { mailName } from '../lib/mailText.js';
import { amountText } from '../lib/money.js';

const T = {
    ES: {
        kind: { reclamo: 'Reclamo', queja: 'Queja' },
        copySubject: (k, c) => `Copia de tu ${k} N.º ${c} — Libro de Reclamaciones`,
        copyPre: (c) => `Registramos tu hoja de reclamación N.º ${c}. Te responderemos en un máximo de 15 días hábiles.`,
        eyebrow: 'Libro de Reclamaciones',
        copyH1: 'Registramos tu hoja de reclamación',
        hello: (n) => (n ? `Hola, ${esc(n)}:` : 'Hola:'),
        typed: 'Texto escrito por la persona que registró la hoja. No es un mensaje de KidStore.',
        copyLead: (letter) => `Esta es la copia de tu hoja; guárdala. Te responderemos por escrito en un plazo máximo de <strong style="color:#171b2a;">15 días hábiles</strong>, ${letter ? 'por carta a tu domicilio y también a este correo' : 'a este mismo correo'}.`,
        replySubject: (k, c) => `Respuesta a tu ${k} N.º ${c} — KidStore`,
        replyPre: (c) => `Esta es nuestra respuesta a tu hoja de reclamación N.º ${c}.`,
        replyH1: (k) => `Respuesta a tu ${k}`,
        replyLead: (c, d) => `Esta es nuestra respuesta a la hoja de reclamación <strong style="color:#171b2a;">N.º ${c}</strong>, que registraste el ${d}.`,
        replyAfter: 'Si quieres comentarnos algo sobre esta respuesta, responde a este correo.',
        sheet: 'Hoja de reclamación', date: 'Fecha', book: 'Código del libro',
        s0: 'Proveedor', s1: '1. Identificación del consumidor', s2: '2. Identificación del bien contratado',
        s3: '3. Detalle y pedido del consumidor', s4: '4. Observaciones y acciones adoptadas por el proveedor',
        name: 'Nombre', ruc: 'RUC', address: 'Domicilio', web: 'Web', doc: 'Documento', phone: 'Teléfono', email: 'Correo',
        guardian: 'Padre, madre o representante', item: { producto: 'Producto', servicio: 'Servicio' }, order: 'N.º de pedido', amount: 'Monto',
        type: 'Tipo', detail: 'Detalle', request: 'Pedido', via: 'Respuesta por', viaV: { email: 'Correo electrónico', letter: 'Carta a su domicilio' },
        notes: [
            'La presentación de un reclamo o queja no impide acudir a otras vías de solución de controversias ni es requisito previo para presentar una denuncia ante el Indecopi.',
            'El proveedor debe dar respuesta al reclamo o queja en un plazo no mayor a quince (15) días hábiles, el cual es improrrogable.',
        ],
    },
    EN: {
        kind: { reclamo: 'complaint', queja: 'grievance' },
        copySubject: (k, c) => `Copy of your ${k} No. ${c} — Complaints Book`,
        copyPre: (c) => `We registered your complaint sheet No. ${c}. We'll reply within 15 working days at most.`,
        eyebrow: 'Complaints Book (Libro de Reclamaciones)',
        copyH1: 'We registered your complaint sheet',
        hello: (n) => (n ? `Hi ${esc(n)},` : 'Hi,'),
        typed: 'Text written by the person who filed the sheet. It is not a message from KidStore.',
        copyLead: (letter) => `This is the copy of your sheet; please keep it. We'll reply in writing within <strong style="color:#171b2a;">15 working days</strong> at most, ${letter ? 'by letter to your address and also to this email' : 'to this same email'}.`,
        replySubject: (k, c) => `Reply to your ${k} No. ${c} — KidStore`,
        replyPre: (c) => `This is our reply to your complaint sheet No. ${c}.`,
        replyH1: (k) => `Reply to your ${k}`,
        replyLead: (c, d) => `This is our reply to complaint sheet <strong style="color:#171b2a;">No. ${c}</strong>, which you filed on ${d}.`,
        replyAfter: 'If you want to tell us anything about this reply, just answer this email.',
        sheet: 'Complaint sheet', date: 'Date', book: 'Book code',
        s0: 'Supplier', s1: '1. Consumer details', s2: '2. Product or service',
        s3: '3. Details and request', s4: "4. Supplier's remarks and actions taken",
        name: 'Name', ruc: 'RUC (tax ID)', address: 'Address', web: 'Website', doc: 'ID document', phone: 'Phone', email: 'Email',
        guardian: 'Parent or representative', item: { producto: 'Product', servicio: 'Service' }, order: 'Order no.', amount: 'Amount',
        type: 'Type', detail: 'Details', request: 'Request', via: 'Reply by', viaV: { email: 'Email', letter: 'Letter to their address' },
        notes: [
            "Filing a complaint or grievance doesn't prevent you from using other ways to settle the dispute, nor is it a prerequisite for reporting to Indecopi.",
            'The supplier must reply to the complaint or grievance within fifteen (15) working days at most, and this term cannot be extended.',
        ],
    },
};

const when = (d, EN) => new Date(d).toLocaleString(EN ? 'en-US' : 'es-PE', { timeZone: 'America/Lima', dateStyle: 'long', timeStyle: 'short' });
const day = (d, EN) => new Date(d).toLocaleDateString(EN ? 'en-US' : 'es-PE', { timeZone: 'America/Lima', dateStyle: 'long' });
const nl = (s) => esc(s).replace(/\n/g, '<br>');

const rows = (list) => list.filter(([, v]) => v).map(([k, v]) => `
          <tr>
            <td valign="top" width="118" style="padding:5px 0; font-size:13px; line-height:1.5; color:#666c80;">${esc(k)}</td>
            <td valign="top" style="padding:5px 0 5px 14px; font-size:13px; line-height:1.6; color:#171b2a; word-break:break-word;">${nl(v)}</td>
          </tr>`).join('');
const block = (title, list, hint = '') => `
        <tr><td style="padding:14px 20px; border-top:1px solid #e6e9f1;">
          <p style="margin:0 0 6px; font-size:12px; font-weight:700; color:#6846c5;">${esc(title)}</p>${hint ? `
          <p style="margin:-2px 0 6px; font-size:12px; line-height:1.5; font-style:italic; color:#666c80;">${esc(hint)}</p>` : ''}
          <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">${rows(list)}</table>
        </td></tr>`;

/** La hoja completa (Anexo I del reglamento) en una tabla. `withReply` añade la sección 4. */
function sheetTable(row, t, EN, withReply) {
    const { consumer: c, guardian: g, item, detail, request, replyVia } = row.sheet;
    const s = row.supplier || {};
    // El correo de la copia no está comprobado: lo que escribió el cliente va rotulado y sin enlaces que se puedan tocar.
    const own = (v) => (v ? breakLinks(v) : v);
    const amount = item.amount === null ? '' : `${currencySymbol(item.currency)} ${amountText(item.amount)}`;
    return `
      <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#f6f7fb; border:1px solid #e6e9f1; border-radius:12px;">
        <tr><td style="padding:16px 20px;">
          <p style="margin:0; font-size:15px; font-weight:700; color:#171b2a;">${t.sheet} ${EN ? 'No.' : 'N.º'} ${esc(row.code)}</p>
          <p style="margin:4px 0 0; font-size:12px; line-height:1.6; color:#666c80;">${t.date}: ${when(row.created_at, EN)} · ${t.book}: ${BOOK_CODE}</p>
        </td></tr>
        ${block(t.s0, [[t.name, s.name || 'KidStore'], [t.ruc, s.ruc], [t.address, s.address], [t.web, 'www.kidstoreperu.com']])}
        ${block(t.s1, [[t.name, own(c.name)], [t.doc, `${c.docType} ${c.docNumber}`], [t.address, own(c.address)], [t.phone, c.phone], [t.email, c.email],
            ...(g ? [[t.guardian, [own(g.name), own(g.address), g.phone, g.email].join('\n')]] : [])])}
        ${block(t.s2, [[t.item[item.type], own(item.description) || '—'], [t.order, own(item.orderRef)], [t.amount, amount]], t.typed)}
        ${block(t.s3, [[t.type, t.kind[row.kind]], [t.detail, own(detail)], [t.request, own(request)], [t.via, t.viaV[replyVia]]], t.typed)}
        ${withReply ? block(t.s4, [[t.date, day(row.replied_at, EN)], [EN ? 'Reply' : 'Respuesta', row.reply]]) : ''}
      </table>`;
}

const notes = (t) => t.notes.map((n) => `<p style="margin:0 0 6px; font-size:12px; line-height:1.6; color:#666c80;">* ${n}</p>`).join('');
const pick = (row) => ({ EN: row.lang === 'EN', t: T[row.lang] || T.ES });

/** Copia de la hoja para el cliente, al registrarla. */
export function complaintCopyEmail(row) {
    const { EN, t } = pick(row);
    const kind = t.kind[row.kind].toLowerCase();
    const content = `
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
      <tr><td style="padding:38px 36px 0;">
        ${EYEBROW(t.eyebrow)}
        ${H1(t.copyH1)}
        ${LEAD(t.hello(mailName(row.sheet.consumer.name)))}
        ${LEAD(t.copyLead(row.sheet.replyVia === 'letter'))}
      </td></tr>
      <tr><td style="padding:18px 36px 0;">${sheetTable(row, t, EN, false)}</td></tr>
      <tr><td style="padding:18px 36px 40px;">${notes(t)}</td></tr>
    </table>`;
    return { subject: t.copySubject(kind, row.code), html: renderEmail({ preheader: t.copyPre(row.code), content, lang: row.lang }) };
}

/** Respuesta de KidStore. Lleva también la hoja, para que quede todo junto. */
export function complaintReplyEmail(row) {
    const { EN, t } = pick(row);
    const kind = t.kind[row.kind].toLowerCase();
    const content = `
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
      <tr><td style="padding:38px 36px 0;">
        ${EYEBROW(t.eyebrow)}
        ${H1(t.replyH1(kind))}
        ${LEAD(t.hello(mailName(row.sheet.consumer.name)))}
        ${LEAD(t.replyLead(esc(row.code), day(row.created_at, EN)))}
      </td></tr>
      <tr><td style="padding:16px 36px 0;">
        <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#f3f0fd; border-left:4px solid #6846c5; border-radius:8px;">
          <tr><td style="padding:16px 18px; font-size:15px; line-height:1.7; color:#171b2a; word-break:break-word;">${nl(row.reply)}</td></tr>
        </table>
      </td></tr>
      <tr><td style="padding:16px 36px 0;">${MUTED(t.replyAfter)}</td></tr>
      <tr><td style="padding:22px 36px 0;">${sheetTable(row, t, EN, true)}</td></tr>
      <tr><td style="padding:18px 36px 40px;">${notes(t)}</td></tr>
    </table>`;
    return { subject: t.replySubject(kind, row.code), html: renderEmail({ preheader: t.replyPre(row.code), content, lang: row.lang }) };
}
