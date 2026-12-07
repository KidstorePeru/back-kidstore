// Envoltura común de todos los correos de KidStore.
// HTML seguro para clientes de correo: tablas, estilos en línea, sin flex/grid,
// hasta 600px de ancho (en el celular ocupa la pantalla), tema claro. La cabecera usa el imagotipo alojado en la web.

const BRAND = {
    wordmark:     'https://www.kidstoreperu.com/brand/kidstore-imagotipo-correo.png',
    site:         'kidstoreperu.com',
    supportEmail: 'contacto@kidstoreperu.com',
    waNumber:     '51983454837',
    waHuman:      '+51 983 454 837',
};

const FOOTER_T = {
    ES: {
        help:   'Centro de ayuda',
        reason: 'Recibiste este correo por una compra o actividad reciente en KidStore.',
        rights: 'Todos los derechos reservados.',
    },
    EN: {
        help:   'Help center',
        reason: 'You received this email because of a recent purchase or activity on KidStore.',
        rights: 'All rights reserved.',
    },
};

export const esc = (s) => String(s ?? '').replace(/[<>&"]/g, (c) => (
    { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]
));

export const currencySymbol = (c) => (c === 'USD' ? '$' : c === 'EUR' ? '€' : 'S/');

export function renderEmail({ preheader = '', content = '', lang = 'ES' }) {
    const t = FOOTER_T[lang] || FOOTER_T.ES;
    const year = new Date().getFullYear();

    return `<!DOCTYPE html>
<html lang="${lang === 'EN' ? 'en' : 'es'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>KidStore</title>
<style>
  @media only screen and (max-width:620px) {
    .ks-card { width:100% !important; }
    .ks-px { padding-left:20px !important; padding-right:20px !important; }
    .ks-outer { padding:16px 6px !important; }
  }
</style>
</head>
<body style="margin:0; padding:0; background-color:#e6e9f1; -webkit-text-size-adjust:100%;">
<div style="display:none; max-height:0; overflow:hidden; opacity:0; mso-hide:all;">${esc(preheader)}&#8203;&#847;&#847;&#847;&#847;&#847;&#847;&#847;&#847;&#847;&#847;&#847;&#847;&#847;&#847;&#847;&#847;&#847;&#847;&#847;&#847;</div>
<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#e6e9f1;">
  <tr>
    <td class="ks-outer" align="center" style="padding:32px 12px;">
      <table class="ks-card" role="presentation" width="600" border="0" cellpadding="0" cellspacing="0" style="width:100%; max-width:600px; background-color:#ffffff; border:1px solid #d9dde8; border-radius:16px; overflow:hidden; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
        <tr><td style="height:4px; background-color:#7c68d6; font-size:0; line-height:0;">&nbsp;</td></tr>
        <tr>
          <td class="ks-px" style="padding:26px 36px; border-bottom:1px solid #e6e9f1;">
            <img src="${BRAND.wordmark}" width="160" alt="KidStore" style="display:block; border:0; outline:none; text-decoration:none; height:auto;">
          </td>
        </tr>
        <tr><td style="padding:0;">${String(content).replace(/<td style="padding:([0-9]+px) 36px/g, '<td class="ks-px" style="padding:$1 36px')}</td></tr>
        <tr>
          <td class="ks-px" style="padding:24px 36px; background-color:#f6f7fb; border-top:1px solid #e6e9f1;">
            <p style="margin:0 0 8px; font-size:12px; line-height:1.7; color:#868ca0;">
              <a href="mailto:${BRAND.supportEmail}" style="color:#6846c5; text-decoration:none;">${BRAND.supportEmail}</a>
              &nbsp;&nbsp;·&nbsp;&nbsp;
              <a href="https://wa.me/${BRAND.waNumber}" style="color:#6846c5; text-decoration:none;">WhatsApp ${BRAND.waHuman}</a>
            </p>
            <p style="margin:0 0 10px; font-size:12px; line-height:1.6; color:#9aa0b2;">${t.reason}</p>
            <p style="margin:0; font-size:11px; line-height:1.6; color:#b4b9c8;">© ${year} KidStore · ${BRAND.site} · Lima, Perú · ${t.rights}</p>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

export { BRAND };
