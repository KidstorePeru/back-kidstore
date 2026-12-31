// Mensajes automáticos del chat del pedido (dic 2026). Los escribe "KidStore" en cada paso para
// que el cliente siempre sepa qué sigue, sin esperar a que alguien del equipo conteste:
//   received  — al llegar el comprobante (con aviso si estamos fuera de horario)
//   confirmed — pago confirmado: pide el acceso con el botón seguro (pases: agregar a un bot, 48 h;
//               entregas sin acceso —UID, usuario o grupo de Roblox, Gamepass, código o servidor de Discord—: no pide nada;
//               monedas de TikTok: que toque «Estoy listo» para mandarle el QR)
//   access    — el cliente envió el acceso; con varias cuentas en el pedido, dice cuál llegó y cuál falta
//   via_account — Robux que no se pudieron enviar con solo el usuario: pasan a «Vía Cuenta» (botón del panel)
//   club_code / club_access — Club de Fortnite Global: eligió activarlo con un código o con su cuenta
//   delivered — pedido entregado (el acceso ya se borró) e invitación a kidstoreperu.net para la próxima (lib/netInvite.js)
//   rejected  — pago no confirmado: cómo corregirlo
//   new_proof — tras el rechazo, el cliente mandó otra captura: la recibimos (una vez por rechazo)
//   refunded  — le devolvimos el dinero (con la captura del reembolso arriba)
// Para cambiar un texto, edítalo aquí (ES y EN). No mandan correo: el cambio de estado ya lo hace.
// Cortos: casi todos los leen en el celular, y la tarjeta de su pedido ya explica qué toca hacer. Una línea en blanco separa
// las ideas (en el chat es un espacio pequeño); *negrita* y _cursiva_, como en WhatsApp (lib/chatFormat.js).
import pool from '../db.js';
import { FIRST_BOT, LAST_BOT } from './bots.js';
import { accountsOf, addMessage } from './chat.js';
import { PLATFORM_LABELS, loginKind, platformId } from './signIn.js';
import { bold, lit } from './chatFormat.js';
import { CLUB_CODE_PRODUCT, GAMES, accessGames, clubCodeOption, codeLogin, deliveryKind, directMode, directModes, needsAccess, orderGroup, productGroup, usesZone } from './paymentProof.js';
import { clubState } from './club.js';
import { deliveredExtras } from './netInvite.js';
import { giftsGoAlone, isGift, lateGifts, TOLD_SQL } from './giftRules.js';

import { isOpenNow, offHoursInfo } from './hours.js';
import { amountText } from './money.js';
import { qrWasSent } from './tiktokSteps.js';

// Horario de atención en lib/hours.js (Lun–Vie 9:00–23:00, Sáb–Dom 14:00–23:00, hora de Perú).
export { isOpenNow };

const epic = (g) => (g === 'Fortnite' ? 'Fortnite (Epic Games)' : g);
const firstName = (name) => String(name || '').trim().split(/\s+/)[0]?.slice(0, 30) || '';

/** Cómo se llama el ID en ese juego, [español, inglés]. */
const ID_NAMES = { hoktokens: ['ID de jugador', 'Player ID'], ffdiamantes: ['ID de jugador', 'Player ID'], ffbooyah: ['ID de jugador', 'Player ID'],
                   fftarjetas: ['ID de jugador', 'Player ID'], fftarjetas2: ['ID de jugador', 'Player ID'], bsoro: ['ID de jugador', 'Player ID'],
                   mldiamantes: ['ID de usuario', 'User ID'], mlsemanal: ['ID de usuario', 'User ID'], sggemas: ['ID de usuario', 'User ID'] };
const idName = (group, lang) => ID_NAMES[group]?.[lang] ?? (group === 'mixed' ? 'ID' : 'UID');

// Cómo se llama lo que compró, según el grupo del pedido (ver lib/paymentProof.js → orderGroup).
const WHAT = {
    ES: { pavos: 'tus V-Bucks', paquetes: 'tu paquete', club: 'tu Club de Fortnite', pases: 'tu pase', fntienda: 'tu regalo de la tienda',
          wrcores: 'tus Wild Cores', wrpaquetes: 'tu paquete de Wild Rift', mrlattices: 'tus Lattices',
          pgocoins: 'tus Pokémonedas', pgopases: 'tu pase de Pokémon GO', pgoentradas: 'tu entrada de Pokémon GO',
          gicristales: 'tus Cristales de Génesis', gicrononucleos: 'tus Crononúcleos', giwelkin: 'tu Bendición de la Luna Welkin',
          hsresquirlas: 'tus Esquirlas Oníricas', hsrpase: 'tu Pase de Suministros del Expreso',
          zzzfotogramas: 'tus Fotogramas', zzzpase: 'tu Inter-Knot Membership',
          wwlunita: 'tu Lunita', wwpase: 'tu Suscripción Mensual', wwlunitauid: 'tu Lunita', wwpaseuid: 'tu Suscripción Mensual',
          ffdiamantes: 'tus Diamantes de Free Fire', ffbooyah: 'tu Pase Booyah de Free Fire', fftarjetas: 'tu tarjeta de Free Fire', fftarjetas2: 'tus tarjetas de Free Fire', bsoro: 'tu Oro de Blood Strike', mldiamantes: 'tus Diamantes de Mobile Legends',
          mlsemanal: 'tu Pase Semanal de Diamantes', sggemas: 'tus Gemas de Stumble Guys',
          hoktokens: 'tus Tokens', tftcoins: 'tus TFT Coins', lolrp: 'tus RP de League of Legends', brgemas: 'tus Gemas', brpases: 'tu pase', brpases2: 'tus pases', rlcreditos: 'tus Créditos de Rocket League',
          rbxrobux: 'tus Robux', rbxplus: 'tu Roblox Plus', rbxgrupo: 'tus Robux', rbxusuario: 'tus Robux', rbxpass: 'tus Robux',
          dcnitro: 'tu Discord Nitro', dcprueba: 'tu prueba de Discord Nitro', dcmejoras: 'las mejoras (Server Boosts)', ttmonedas: 'tus monedas de TikTok',
          mixed: 'tu pedido' },
    EN: { pavos: 'your V-Bucks', paquetes: 'your bundle', club: 'your Fortnite Crew', pases: 'your pass', fntienda: 'your shop gift',
          wrcores: 'your Wild Cores', wrpaquetes: 'your Wild Rift bundle', mrlattices: 'your Lattices',
          pgocoins: 'your PokéCoins', pgopases: 'your Pokémon GO pass', pgoentradas: 'your Pokémon GO ticket',
          gicristales: 'your Genesis Crystals', gicrononucleos: 'your Chronal Nexus', giwelkin: 'your Blessing of the Welkin Moon',
          hsresquirlas: 'your Oneiric Shards', hsrpase: 'your Express Supply Pass',
          zzzfotogramas: 'your Monochrome', zzzpase: 'your Inter-Knot Membership',
          wwlunita: 'your Lunite', wwpase: 'your Monthly Subscription', wwlunitauid: 'your Lunite', wwpaseuid: 'your Monthly Subscription',
          ffdiamantes: 'your Free Fire Diamonds', ffbooyah: 'your Free Fire Booyah Pass', fftarjetas: 'your Free Fire membership', fftarjetas2: 'your Free Fire memberships', bsoro: 'your Blood Strike Gold', mldiamantes: 'your Mobile Legends Diamonds',
          mlsemanal: 'your Weekly Diamond Pass', sggemas: 'your Stumble Guys Gems',
          hoktokens: 'your Tokens', tftcoins: 'your TFT Coins', lolrp: 'your League of Legends RP', brgemas: 'your Gems', brpases: 'your pass', brpases2: 'your passes', rlcreditos: 'your Rocket League Credits',
          rbxrobux: 'your Robux', rbxplus: 'your Roblox Plus', rbxgrupo: 'your Robux', rbxusuario: 'your Robux', rbxpass: 'your Robux',
          dcnitro: 'your Discord Nitro', dcprueba: 'your Discord Nitro trial', dcmejoras: 'the Server Boosts', ttmonedas: 'your TikTok Coins',
          mixed: 'your order' },
};
const DONE = {
    ES: { pavos: 'Tus V-Bucks ya están en tu cuenta', paquetes: 'Tu paquete ya está en tu cuenta', club: 'Tu Club de Fortnite ya está activo en tu cuenta',
          pases: 'Tu pase ya está en tu cuenta', fntienda: 'Tu regalo de la tienda ya está en tu cuenta', wrcores: 'Tus Wild Cores ya están en tu cuenta',
          wrpaquetes: 'Tu paquete de Wild Rift ya está en tu cuenta', mrlattices: 'Tus Lattices ya están en tu cuenta',
          pgocoins: 'Tus Pokémonedas ya están en tu cuenta', pgopases: 'Tu pase de Pokémon GO ya está en tu cuenta',
          pgoentradas: 'Tu entrada de Pokémon GO ya está activa en tu cuenta',
          gicristales: 'Tus Cristales de Génesis ya están en tu cuenta', gicrononucleos: 'Tus Crononúcleos ya están en tu cuenta', giwelkin: 'Tu Bendición de la Luna Welkin ya está activa en tu cuenta',
          hsresquirlas: 'Tus Esquirlas Oníricas ya están en tu cuenta', hsrpase: 'Tu Pase de Suministros del Expreso ya está activo en tu cuenta',
          zzzfotogramas: 'Tus Fotogramas ya están en tu cuenta', zzzpase: 'Tu Inter-Knot Membership ya está activa en tu cuenta',
          wwlunita: 'Tu Lunita ya está en tu cuenta', wwpase: 'Tu Suscripción Mensual ya está activa en tu cuenta',
          wwlunitauid: 'Tu Lunita ya está en tu cuenta', wwpaseuid: 'Tu Suscripción Mensual ya está activa en tu cuenta',
          ffdiamantes: 'Tus Diamantes ya están en tu cuenta de Free Fire', ffbooyah: 'Tu Pase Booyah ya está en tu cuenta de Free Fire: si no lo ves, revisa el correo del juego',
          fftarjetas: 'Tu tarjeta ya está activa en tu cuenta de Free Fire: entra al juego cada día para recoger tus Diamantes',
          fftarjetas2: 'Tus tarjetas de Free Fire ya están activas: entra al juego cada día para recoger tus Diamantes', bsoro: 'Tu Oro ya está en tu cuenta de Blood Strike',
          mldiamantes: 'Tus Diamantes ya están en tu cuenta de Mobile Legends', mlsemanal: 'Tu Pase Semanal de Diamantes ya está activo en tu cuenta: entra al juego cada día para recibir los Diamantes',
          sggemas: 'Tus Gemas ya están en tu cuenta de Stumble Guys',
          hoktokens: 'Tus Tokens ya están en tu cuenta', tftcoins: 'Tus TFT Coins ya están en tu cuenta',
          lolrp: 'Tus RP ya están en tu cuenta de League of Legends',
          brgemas: 'Tus Gemas ya están en tu cuenta de Brawl Stars', brpases: 'Tu pase ya está activo en tu cuenta de Brawl Stars', brpases2: 'Tus pases ya están activos en tu cuenta de Brawl Stars',
          rlcreditos: 'Tus Créditos ya están en tu cuenta', rbxrobux: 'Tus Robux ya están en tu cuenta',
          rbxplus: 'Tu Roblox Plus ya está activo en tu cuenta', rbxgrupo: 'Te enviamos tus Robux desde el grupo',
          rbxusuario: 'Tus Robux ya están en tu cuenta', rbxpass: 'Ya compramos tu Gamepass. Roblox deja los Robux como pendientes y te los acredita en unos 5 días',
          dcnitro: 'Tu Discord Nitro ya está activo en tu cuenta', dcprueba: 'Arriba en este chat tienes el link para activar tu Discord Nitro de 3 meses',
          dcmejoras: 'Las mejoras ya están aplicadas en tu servidor', ttmonedas: 'Tus monedas ya están en tu cuenta de TikTok',
          mixed: 'Tu pedido ya fue entregado' },
    EN: { pavos: 'Your V-Bucks are in your account', paquetes: 'Your bundle is in your account', club: 'Your Fortnite Crew is active on your account',
          pases: 'Your pass is in your account', fntienda: 'Your shop gift is in your account', wrcores: 'Your Wild Cores are in your account',
          wrpaquetes: 'Your Wild Rift bundle is in your account', mrlattices: 'Your Lattices are in your account',
          pgocoins: 'Your PokéCoins are in your account', pgopases: 'Your Pokémon GO pass is in your account',
          pgoentradas: 'Your Pokémon GO ticket is active on your account',
          gicristales: 'Your Genesis Crystals are in your account', gicrononucleos: 'Your Chronal Nexus is in your account', giwelkin: 'Your Blessing of the Welkin Moon is active on your account',
          hsresquirlas: 'Your Oneiric Shards are in your account', hsrpase: 'Your Express Supply Pass is active on your account',
          zzzfotogramas: 'Your Monochrome is in your account', zzzpase: 'Your Inter-Knot Membership is active on your account',
          wwlunita: 'Your Lunite is in your account', wwpase: 'Your Monthly Subscription is active on your account',
          wwlunitauid: 'Your Lunite is in your account', wwpaseuid: 'Your Monthly Subscription is active on your account',
          ffdiamantes: 'Your Diamonds are in your Free Fire account', ffbooyah: "Your Booyah Pass is on your Free Fire account: if you don't see it, check the in-game mail",
          fftarjetas: 'Your membership is active on your Free Fire account: log in every day to collect your Diamonds',
          fftarjetas2: 'Your Free Fire memberships are active: log in every day to collect your Diamonds', bsoro: 'Your Gold is in your Blood Strike account',
          mldiamantes: 'Your Diamonds are in your Mobile Legends account', mlsemanal: 'Your Weekly Diamond Pass is active on your account: log in every day to get the Diamonds',
          sggemas: 'Your Gems are in your Stumble Guys account',
          hoktokens: 'Your Tokens are in your account', tftcoins: 'Your TFT Coins are in your account',
          lolrp: 'Your RP is in your League of Legends account',
          brgemas: 'Your Gems are in your Brawl Stars account', brpases: 'Your pass is active on your Brawl Stars account', brpases2: 'Your passes are active on your Brawl Stars account',
          rlcreditos: 'Your Credits are in your account', rbxrobux: 'Your Robux are in your account',
          rbxplus: 'Your Roblox Plus is active on your account', rbxgrupo: 'We sent your Robux from the group',
          rbxusuario: 'Your Robux are in your account', rbxpass: 'We bought your Gamepass. Roblox holds the Robux as pending and credits them in about 5 days',
          dcnitro: 'Your Discord Nitro is active on your account', dcprueba: 'Your link to activate your 3-month Discord Nitro is above in this chat',
          dcmejoras: 'The boosts are applied to your server', ttmonedas: 'Your Coins are in your TikTok account',
          mixed: 'Your order was delivered' },
};

// Prueba de Discord Nitro de 3 meses (datos del proveedor, dic 2026): pasos y condiciones que van en
// «Pago confirmado» y en «Entregado». Mismos pasos en el front: src/lib/activationLink.ts (NITRO_STEPS).
const NITRO = {
    ES: {
        steps: '📋 *Cómo activarlo:*\n' +
            '1️⃣ Toca «Activar mi Nitro» (o abre el link) e inicia sesión con tu cuenta de Discord.\n' +
            '2️⃣ Agrega un método de pago activo: Discord te cobra 0.99 US$ y te los reembolsa de inmediato.\n' +
            '3️⃣ ¡Listo! Disfruta 3 meses de Discord Nitro.',
        rules: '⚠️ *Importante:*\n' +
            '• *El link vale 24 horas:* actívalo apenas lo recibas.\n' +
            '• Tu cuenta debe tener *al menos 1 mes* de creada y nunca haber tenido una suscripción activa de Nitro.\n' +
            '• Solo se puede activar *una vez* por dirección IP o método de pago.\n' +
            '• Al terminar los 3 meses, *Discord lo renueva a su precio normal*. Si no quieres seguir, cancela antes en Ajustes de Discord.',
    },
    EN: {
        steps: '📋 *How to activate it:*\n' +
            '1️⃣ Tap "Activate my Nitro" (or open the link) and sign in with your Discord account.\n' +
            '2️⃣ Add an active payment method: Discord charges US$0.99 and refunds it right away.\n' +
            '3️⃣ Done! Enjoy 3 months of Discord Nitro.',
        rules: '⚠️ *Important:*\n' +
            '• *The link is valid for 24 hours:* activate it as soon as you get it.\n' +
            '• Your account must be *at least 1 month* old and must never have had an active Nitro subscription.\n' +
            '• It can only be activated *once* per IP address or payment method.\n' +
            "• When the 3 months end, *Discord renews it at its regular price*. If you don't want to continue, cancel before then in Discord Settings.",
    },
};

// Al entregar, el link ya va arriba en una tarjeta con esos mismos pasos y condiciones (front: CodeCards.tsx → NitroCard):
// repetirlos hace un mensaje enorme. Solo van completos si el link no llegó como tarjeta.
const NITRO_ABOVE = {
    ES: '⏰ *Vale 24 horas:* actívalo apenas puedas, con los pasos que van junto al link. _Si te sale algún error, escríbenos aquí._',
    EN: "⏰ *It's valid for 24 hours:* activate it as soon as you can, with the steps next to the link. _If you get any error, message us here._",
};

// Pedidos que mezclan entregas (varias sin contraseña, o alguna junto a productos con acceso): lo que el cliente tiene
// que saber de cada una, al confirmar el pago y al entregar.
const EXTRA = {
    ES: {
        confirmed: {
            key: `🔗 *Discord Nitro de 3 meses:* te dejamos aquí mismo el link para activarlo.\n\n${NITRO.ES.steps}\n\n${NITRO.ES.rules}`,
            server: '🚀 *Mejoras de Discord:* mantén el enlace de invitación activo (sin caducidad ni límite de usos) y el filtro anti-raid desactivado hasta que te avisemos.',
            pass: '🎟️ *Gamepass de Roblox:* déjalo a la venta y no le cambies el precio hasta que te avisemos. Después de la compra, Roblox te acredita los Robux en unos 5 días.',
            group: '👥 *Robux desde nuestro grupo:* recuerda que debes llevar *al menos 14 días* en el grupo.',
        },
        delivered: {
            key: `🔗 *Discord Nitro de 3 meses:* el link para activarlo está arriba en este chat.\n\n${NITRO.ES.steps}\n\n${NITRO.ES.rules}`,
            keyAbove: `🔗 *Discord Nitro de 3 meses:* el link para activarlo está arriba en este chat.\n${NITRO_ABOVE.ES}`,
            pass: '⏳ *Gamepass de Roblox:* ya lo compramos. Roblox deja esos Robux como pendientes y te los acredita en unos 5 días.',
        },
    },
    EN: {
        confirmed: {
            key: `🔗 *3-month Discord Nitro:* we'll leave the link to activate it right here.\n\n${NITRO.EN.steps}\n\n${NITRO.EN.rules}`,
            server: '🚀 *Discord boosts:* keep the invite link active (no expiry or use limit) and the anti-raid filter off until we tell you.',
            pass: "🎟️ *Roblox Gamepass:* keep it on sale and don't change its price until we tell you. After the purchase, Roblox credits the Robux in about 5 days.",
            group: '👥 *Robux from our group:* remember you must have been in the group for *at least 14 days*.',
        },
        delivered: {
            key: `🔗 *3-month Discord Nitro:* the link to activate it is above in this chat.\n\n${NITRO.EN.steps}\n\n${NITRO.EN.rules}`,
            keyAbove: `🔗 *3-month Discord Nitro:* the link to activate it is above in this chat.\n${NITRO_ABOVE.EN}`,
            pass: '⏳ *Roblox Gamepass:* we bought it. Roblox holds those Robux as pending and credits them in about 5 days.',
        },
    },
};

// Productos que reparten Diamantes cada día. Solos, el mensaje de entrega ya lo dice (DONE); con otros productos en el
// pedido se añade esta línea, o el cliente cree que le faltan.
const DAILY = [
    { group: 'fftarjetas', ES: '💎 *Free Fire:* entra al juego *cada día* para recoger los Diamantes de tu tarjeta.', EN: '💎 *Free Fire:* log in *every day* to collect your membership Diamonds.' },
    { group: 'mlsemanal', ES: '💎 *Mobile Legends:* entra al juego *cada día* para recibir los Diamantes de tu pase.', EN: '💎 *Mobile Legends:* log in *every day* to get your pass Diamonds.' },
];

// «A», «A y B», «A, B y C».
const LIST = { ES: new Intl.ListFormat('es'), EN: new Intl.ListFormat('en') };

const HOYO = { ES: 'HoYoverse, Google, Apple, Facebook o X', EN: 'HoYoverse, Google, Apple, Facebook or X' };
// A qué cuenta entramos, quién envía el código de verificación y en qué juego no debe entrar,
// según cómo se entrega (ver lib/paymentProof.js → deliveryKind).
const ACCOUNT = {
    ES: {
        access: 'tu cuenta de Epic Games (la que usas en Fortnite)',
        xbox: 'tu cuenta de Xbox (la vinculada a Epic Games)',
        wildrift: 'tu cuenta de Wild Rift (la que usas para iniciar sesión: Riot, Google, Facebook o Xbox; debe ser de Latinoamérica)',
        pokemongo: 'tu cuenta de Pokémon GO (la que usas para iniciar sesión: Central de Entrenadores Pokémon, Facebook o Google)',
        genshin: `tu cuenta de Genshin Impact (la que usas para iniciar sesión: ${HOYO.ES})`,
        hsr: `tu cuenta de Honkai: Star Rail (la que usas para iniciar sesión: ${HOYO.ES})`,
        zzz: `tu cuenta de Zenless Zone Zero (la que usas para iniciar sesión: ${HOYO.ES})`,
        wuwa: 'tu cuenta de Wuthering Waves (la que usas para iniciar sesión: Kuro, correo, Facebook o Google)',
        tft: 'tu cuenta de Riot Games (la que usas en Teamfight Tactics: Riot, Facebook, Xbox o PlayStation)',
        lol: 'tu cuenta de League of Legends (la que usas para iniciar sesión: Riot, Google, Facebook, Xbox o PlayStation; debe ser de LAN o LAS)',
        brawl: 'tu cuenta de Brawl Stars',
        rocketleague: 'tu cuenta de Epic Games (la que usas en Rocket League)',
        roblox: 'tu cuenta de Roblox',
        discord: 'tu cuenta de Discord',
        multi: (games) => `las cuentas de cada juego de tu pedido (${LIST.ES.format(games)}). Envíanos el acceso de cada una por separado`,
    },
    EN: {
        access: 'your Epic Games account (the one you use in Fortnite)',
        xbox: 'your Xbox account (the one linked to Epic Games)',
        wildrift: 'your Wild Rift account (the one you sign in with: Riot, Google, Facebook or Xbox; it must be from Latin America)',
        pokemongo: 'your Pokémon GO account (the one you sign in with: Pokémon Trainer Club, Facebook or Google)',
        genshin: `your Genshin Impact account (the one you sign in with: ${HOYO.EN})`,
        hsr: `your Honkai: Star Rail account (the one you sign in with: ${HOYO.EN})`,
        zzz: `your Zenless Zone Zero account (the one you sign in with: ${HOYO.EN})`,
        wuwa: 'your Wuthering Waves account (the one you sign in with: Kuro, email, Facebook or Google)',
        tft: 'your Riot Games account (the one you use in Teamfight Tactics: Riot, Facebook, Xbox or PlayStation)',
        lol: 'your League of Legends account (the one you sign in with: Riot, Google, Facebook, Xbox or PlayStation; it must be LAN or LAS)',
        brawl: 'your Brawl Stars account',
        rocketleague: 'your Epic Games account (the one you use in Rocket League)',
        roblox: 'your Roblox account',
        discord: 'your Discord account',
        multi: (games) => `the account of each game in your order (${LIST.EN.format(games)}). Send us the access for each one separately`,
    },
};
const CODE_FROM = {
    ES: { access: 'Epic Games', xbox: 'Xbox o Epic Games', wildrift: 'Riot, Google, Facebook o Xbox',
          pokemongo: 'la Central de Entrenadores Pokémon, Facebook o Google', genshin: HOYO.ES, hsr: HOYO.ES, zzz: HOYO.ES,
          wuwa: 'Kuro Games, Facebook o Google', tft: 'Riot, Facebook, Xbox o PlayStation', lol: 'Riot, Google, Facebook, Xbox o PlayStation', brawl: 'Supercell', rocketleague: 'Epic Games',
          roblox: 'Roblox, Google o Apple', discord: 'Discord', multi: 'alguna de tus cuentas' },
    EN: { access: 'Epic Games', xbox: 'Xbox or Epic Games', wildrift: 'Riot, Google, Facebook or Xbox',
          pokemongo: 'Pokémon Trainer Club, Facebook or Google', genshin: HOYO.EN, hsr: HOYO.EN, zzz: HOYO.EN,
          wuwa: 'Kuro Games, Facebook or Google', tft: 'Riot, Facebook, Xbox or PlayStation', lol: 'Riot, Google, Facebook, Xbox or PlayStation', brawl: 'Supercell', rocketleague: 'Epic Games',
          roblox: 'Roblox, Google or Apple', discord: 'Discord', multi: 'one of your accounts' },
};
const GAME = {
    ES: { access: 'Fortnite', xbox: 'Fortnite', ...GAMES, multi: (games) => games.join(' ni en ') },
    EN: { access: 'Fortnite', xbox: 'Fortnite', ...GAMES, multi: (games) => games.join(' or ') },
};
// En "multi" el texto depende de los juegos del pedido (Fortnite aparece como "Fortnite (Epic Games)").
const pick = (map, kind, games = []) => {
    const v = map[kind] || map.access;
    return typeof v === 'function' ? v(games.length ? games : ['Fortnite']) : v;
};

// La cuenta propia de estos juegos: el código puede llegar de ella o de con lo que dijo que inicia sesión.
const OWN = { access: 'Epic Games', rocketleague: 'Epic Games', genshin: 'HoYoverse', hsr: 'HoYoverse', zzz: 'HoYoverse', roblox: 'Roblox' };
/** Quién puede mandar el código: «Google o Epic Games», «HoYoverse»… */
const codeFrom = (L, kind, via) => (!via || !OWN[kind] ? pick(CODE_FROM[L], kind) : via === OWN[kind] ? via : `${via} ${L === 'EN' ? 'or' : 'o'} ${OWN[kind]}`);

/** «tu cuenta de Epic Games (la que usas en Fortnite)»: qué cuenta es, en negrita. */
const account = (s) => s.replace(/^[^(.]+?(?= \(|\.|$)/, bold);
/** La cuenta a la que entramos. Si ya dijo con qué inicia sesión, eso en vez de la lista: «tu cuenta de Genshin Impact con Google». */
const accountOf = (L, kind, games, via) => (via && GAMES[kind] && OWN[kind] && kind !== 'rocketleague'
    ? bold(L === 'EN' ? `your ${GAMES[kind]} account` : `tu cuenta de ${GAMES[kind]}`) + (via === GAMES[kind] ? '' : ` ${L === 'EN' ? 'with' : 'con'} ${via}`)
    : account(pick(ACCOUNT[L], kind, games)));

// Regalos (tienda y pases): se nombra lo que compró. Con 3 o más productos, repetidos o con un nombre larguísimo, se dice
// cuántos son.
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
function giftNames(names, and) {
    const list = names.map(clean).filter(Boolean);
    const ok = list.length === names.length && list.length < 3 && new Set(list).size === list.length && list.every((n) => n.length <= 60);
    return ok ? list.map(lit).join(and) : '';
}
const GIFT = {
    ES: {
        will: (names, group) => giftNames(names, ' y ') || (names.length > 1 ? `lo que elegiste (${names.length} productos)`
            : group === 'pases' ? 'tu pase' : group === 'fntienda' ? 'lo que elegiste de la tienda' : 'tu pedido'),
        sent: (names, group) => giftNames(names, ' y ') || (names.length > 1 ? `tus ${names.length} regalos`
            : group === 'pases' ? 'tu pase' : group === 'fntienda' ? 'tu regalo' : 'tu pedido'),
        // Tras el nombre no va «Acéptalo»: con «Alas de Cristal» o «Guitarra Eléctrica» no concuerda.
        take: (names) => (giftNames(names, '') ? `Acepta ${names.length > 1 ? 'los regalos' : 'el regalo'}` : names.length > 1 ? 'Acéptalos' : 'Acéptalo'),
    },
    EN: {
        will: (names, group) => giftNames(names, ' and ') || (names.length > 1 ? `what you picked (${names.length} items)`
            : group === 'pases' ? 'your pass' : group === 'fntienda' ? 'what you picked from the shop' : 'your order'),
        sent: (names, group) => giftNames(names, ' and ') || (names.length > 1 ? `your ${names.length} gifts`
            : group === 'pases' ? 'your pass' : group === 'fntienda' ? 'your gift' : 'your order'),
        take: (names) => `Accept ${giftNames(names, '') ? (names.length > 1 ? 'the gifts' : 'the gift') : names.length > 1 ? 'them' : 'it'}`,
    },
};

// Cómo enviar el acceso a su cuenta (el formulario del botón ya cuenta quién lo ve y cuánto se guarda).
const SAFE = {
    ES: '👉 Toca el botón verde *«Enviar acceso de forma segura»*: tu contraseña viaja cifrada y se borra al terminar.\n\n⚠️ *Nunca escribas tu contraseña en el chat.*',
    EN: '👉 Tap the green *"Send access securely"* button: your password is encrypted and deleted when we finish.\n\n⚠️ *Never type your password in the chat.*',
};

// En Fortnite y Rocket League se dice qué va a escribir (lib/signIn.js), igual que en el formulario: su correo, porque con el
// nombre de usuario no se puede entrar. `via`: con qué inicia sesión («Steam»), si ya lo dijo.
const WRITE = {
    ES: { email: (v) => `el correo de tu cuenta de ${v}`, phone: (v) => `tu correo o celular de ${v}`, user: (v) => `tu usuario de ${v}`, any: (v) => `tu correo o usuario de ${v}` },
    EN: { email: (v) => `your ${v} account email`, phone: (v) => `your ${v} email or phone number`, user: (v) => `your ${v} username`, any: (v) => `your ${v} email or username` },
};
const safeMail = (L, via) => {
    const what = bold(via ? WRITE[L][loginKind('fortnite', platformId(via))](via) : L === 'EN' ? 'your email' : 'tu correo');
    return L === 'EN'
        ? `👉 Tap the green *"Send access securely"* button${via ? '' : ', choose how you sign in'} and enter ${what} and password. It's encrypted and deleted when we finish.\n\n⚠️ *Never type your password in the chat.*`
        : `👉 Toca el botón verde *«Enviar acceso de forma segura»*${via ? '' : ', elige con qué inicias sesión'} y escribe ${what} y tu contraseña. Viaja cifrada y se borra al terminar.\n\n⚠️ *Nunca escribas tu contraseña en el chat.*`;
};
const safe = (kind, L, via) => (codeLogin(kind) ? SAFE_CODE[L] : kind === 'xbox' ? safeMail(L, 'Xbox') : kind === 'access' || kind === 'rocketleague' ? safeMail(L, via) : SAFE[L]);

// Donde se entra con un código (paymentProof.js → codeLogin): solo se pide el correo.
const SAFE_CODE = {
    ES: '👉 Toca el botón verde *«Enviar acceso de forma segura»* y escribe el correo de tu Supercell ID. No necesitamos ninguna contraseña.\n\n📩 Cuando entremos, te llegará *un código a ese correo*: escríbelo aquí apenas lo recibas.',
    EN: '👉 Tap the green *"Send access securely"* button and enter your Supercell ID email. We don\'t need any password.\n\n📩 When we sign in, *a code will arrive at that email*: type it here as soon as you get it.',
};
// …y junto a otras cuentas que sí la piden.
const CODE_ASIDE = {
    ES: ' De Brawl Stars solo necesitamos el correo de tu Supercell ID, sin contraseña.',
    EN: ' For Brawl Stars we only need your Supercell ID email, no password.',
};

/** Productos de una cuenta: «300 Cristales», «300 Cristales y Bendición Lunar» o «300 Cristales y 2 más». De varias, el
 *  primero de cada una. */
function accountNames(accounts, lang) {
    const names = accounts.length > 1 ? accounts.map((a) => a[0]) : accounts[0] ?? [];
    return LIST[lang].format(accounts.length > 1 || names.length < 3 ? names.map(lit) : [lit(names[0]), `${names.length - 1} ${lang === 'EN' ? 'more' : 'más'}`]);
}

// Un regalo de Fortnite junto a productos de otro juego: a ese no se le pide la cuenta de Fortnite.
const GIFT_ASIDE = {
    ES: `🎁 *Tu regalo de Fortnite va aparte y sin contraseña:* si aún no nos tienes de amigo, agrega a varios de nuestros bots (*${FIRST_BOT} al ${LAST_BOT}*). Epic pide *48 h de amistad*.`,
    EN: `🎁 *Your Fortnite gift goes separately, no password needed:* if you're not friends with us yet, add several of our bots (*${FIRST_BOT} to ${LAST_BOT}*). Epic requires *48 h of friendship*.`,
};

// Lo mismo cuando el regalo sale solo (lib/gifts.js): qué cuenta agregar se lo dice su propio mensaje.
const GIFT_ASIDE_AUTO = {
    ES: '🎁 *Tu regalo de Fortnite va aparte, sale solo y sin contraseña.* Fortnite exige *48 h de amistad* con nuestra cuenta: te avisamos aquí de cada paso.',
    EN: '🎁 *Your Fortnite gift goes separately, on its own and with no password.* Fortnite requires *48 h of friendship* with our account: we\'ll let you know every step here.',
};
// Mientras se verifica el pago ya puede ir agregando la cuenta: en su página ve cuál (front: components/orders/GiftCard.tsx).
const GIFT_MEANWHILE = {
    ES: '\n\n🎁 *Mientras tanto*, mira en esta página si ya eres amigo de nuestra cuenta en Fortnite: sin *48 horas de amistad* no se puede enviar un regalo.',
    EN: "\n\n🎁 *Meanwhile*, check on this page if you're already friends with our Fortnite account: a gift can't be sent without *48 hours of friendship*.",
};

// Al entregar, una línea para que la próxima vez compre en la web automática (a quién y qué página: lib/netInvite.js).
// El enlace va completo y en su propia línea; el chat lo convierte en algo que se toca (front: components/orders/chat/TeamText.tsx).
// Los precios de pavos, paquetes y Club no son los de aquí: no decir que cuestan lo mismo ni menos.
const NET_LINE = {
    ES: {
        gift: '⚡ *¿Quieres otro regalo?* Pídelo en nuestra web automática 👇\nhttps://www.kidstoreperu.net/store\n_Si ya eres amigo de uno de nuestros bots, no esperas las 48 h otra vez._',
        pavos: '⚡ *¿Vas a querer más pavos?* Cómpralos tú mismo en nuestra web automática, sin darnos tu contraseña 👇\nhttps://www.kidstoreperu.net/pavos',
        packs: '⚡ *¿Quieres otro paquete?* Cómpralo tú mismo en nuestra web automática, sin darnos tu contraseña 👇\nhttps://www.kidstoreperu.net/packs',
        club: '⚡ *Cuando termine tu Club*, renuévalo tú mismo en nuestra web automática 👇\nhttps://www.kidstoreperu.net/club\n⚠️ *No compres otro antes:* perderías el nuevo.',
        // Pedido con otros productos además del Club, y el Club fue con un código: en vez de invitar, se le recuerda.
        code: '🎟️ Tu código del Club está arriba en este chat. *Canjéalo aquí* 👇\nhttps://www.kidstoreperu.net/club',
    },
    EN: {
        gift: "⚡ *Want another gift?* Order it on our automatic website 👇\nhttps://www.kidstoreperu.net/store\n_If you're already friends with one of our bots, you won't wait the 48 h again._",
        pavos: '⚡ *Need more V-Bucks later?* Buy them yourself on our automatic website, without giving us your password 👇\nhttps://www.kidstoreperu.net/pavos',
        packs: '⚡ *Want another bundle?* Buy it yourself on our automatic website, without giving us your password 👇\nhttps://www.kidstoreperu.net/packs',
        club: "⚡ *When your Crew ends*, renew it yourself on our automatic website 👇\nhttps://www.kidstoreperu.net/club\n⚠️ *Don't buy another before that:* you'd lose it.",
        code: '🎟️ Your Crew code is above in this chat. *Redeem it here* 👇\nhttps://www.kidstoreperu.net/club',
    },
};
// Monedas de TikTok (lib/tiktok.js): al aprobar se abre una sesión en su cuenta. Se le dice dónde ver que ya no está. Nada de «QR»: en
// el celular solo ve un botón.
const QR_NEXT = {
    ES: '📲 Cuando confirmemos tu pago, vuelve a esta página con tu celular a mano: aprobarás en TikTok que entremos a cargar tus monedas.',
    EN: "📲 Once we confirm your payment, come back to this page with your phone at hand: you'll approve our sign-in on TikTok so we can add your Coins.",
};
const DEVICES = {
    ES: '*Perfil → ☰ → Ajustes y privacidad → Seguridad y permisos → Administrar dispositivos*',
    EN: '*Profile → ☰ → Settings and privacy → Security & permissions → Manage devices*',
};
/** El pedido termina sin entregarse y se le había mandado un QR. */
const QR_CHECK = {
    ES: `\n\n🔒 ¿Llegaste a aprobar en TikTok? Mira que nuestra sesión ya no esté abierta: ${DEVICES.ES}.`,
    EN: `\n\n🔒 Did you approve our sign-in on TikTok? Check that our session is no longer open: ${DEVICES.EN}.`,
};

/** Final del mensaje de entrega: la invitación (si toca) y las gracias. */
const bye = (lang, invite) => (NET_LINE[lang][invite] ? `\n\n${NET_LINE[lang][invite]}` : '') + THANKS[lang];

// Con la tienda cerrada no se dice «ya estamos» ni «hoy mismo»: se dice cuándo (`off`: lib/hours.js → offHoursInfo).
const say = {
    ES: (off, now, later, rest = '') => (off ? `🌙 Ahora estamos fuera de horario: apenas abramos, ${bold(off.when)}, ${later}${rest}.` : `${now}${rest}.`),
    EN: (off, now, later, rest = '') => (off ? `🌙 We're closed right now: as soon as we open, ${bold(off.when)}, ${later}${rest}.` : `${now}${rest}.`),
};

// Frases que se repiten. Negrita y cursiva como en WhatsApp (lib/chatFormat.js): en negrita lo que hay que ver de un vistazo
// (qué pasó, sus datos, plazos y lo que no debe hacer); en cursiva, lo secundario. Un dato del cliente va siempre con lit().
const PAID = { ES: '✅ *¡Pago confirmado!*', EN: '✅ *Payment confirmed!*' };
const HEY = { ES: (name) => bold(`¡Listo${name ? `, ${name}` : ''}!`), EN: (name) => bold(`All set${name ? `, ${name}` : ''}!`) };
const THANKS = { ES: '\n\n¡Gracias por comprar en KidStore! 💜', EN: '\n\nThanks for shopping at KidStore! 💜' };
const SHOTS = {
    ES: (shot, of = '') => (shot ? ` Arriba tienes ${shot > 1 ? 'las capturas' : 'la captura'}${of} 📸` : ''),
    EN: (shot, of = '') => (shot ? ` The ${of}${shot > 1 ? 'screenshots are' : 'screenshot is'} above 📸` : ''),
};

const T = {
    ES: {
        received: ({ name, orderId, off, giftAuto, mode }) =>
            `¡Hola${name ? `, ${name}` : ''}! 👋 *Recibimos tu comprobante* del pedido #${orderId}.\n\n` +
            (giftAuto ? (off ? `🌙 Ahora estamos cerrados: lo revisamos ${bold(off.when)} y te avisamos aquí mismo.` : 'Lo estamos verificando y te avisamos aquí mismo.') + GIFT_MEANWHILE.ES
                : mode === 'qr' ? `${off ? `🌙 Ahora estamos cerrados: lo revisamos ${bold(off.when)}` : 'Lo estamos verificando'} y te avisamos aquí mismo.\n\n${QR_NEXT.ES}`
                : off ? `🌙 Ahora estamos cerrados: lo revisamos ${bold(off.when)} y te avisamos aquí mismo.\n\n_${off.joke}_`
                : 'Lo estamos verificando y te avisamos aquí mismo. _No tienes que hacer nada más por ahora._'),
        confirmed: ({ kind, mode, group, what, items, rest, epicId, uid, link, games, club, off, lanLas, codeToo, giftAuto, via }) => club
            ? `${PAID.ES} Ahora elige cómo quieres activar tu Club de Fortnite:\n\n` +
              '🎟️ *Activarlo tú mismo:* te enviamos un código y lo canjeas en kidstoreperu.net. No necesitas darnos tu cuenta.\n' +
              '🔐 *Que lo activemos nosotros:* nos envías el acceso a tu cuenta de Epic Games con el botón seguro.\n\n' +
              '👉 Toca la opción que prefieras en esta página.'
            : kind === 'uid'
            ? (mode === 'mixed'
              ? `${PAID.ES} ${say.ES(off, 'Ya estamos con tu pedido', 'entregamos tu pedido')}\n\n` +
                'No necesitamos tu contraseña. Te avisamos aquí apenas esté listo.'
              : mode === 'group'
              ? `${PAID.ES} ${say.ES(off, 'Te enviamos', 'te enviamos', ` ${what} desde nuestro grupo de Roblox${epicId ? ` a tu usuario ${bold(`«${epicId}»`)}` : ''}`)}\n\n` +
                'Recuerda que debes llevar *al menos 14 días* en el grupo. No necesitamos tu contraseña: no tienes que hacer nada más. Te avisamos aquí apenas te lleguen.'
              : mode === 'user'
              ? `${PAID.ES} ${say.ES(off, 'Ya estamos con tu pedido: enviaremos', 'enviaremos', ` ${what} a tu usuario de Roblox${epicId ? ` ${bold(`«${epicId}»`)}` : ''}`)}\n\n` +
                'No necesitamos tu contraseña: no tienes que hacer nada más. Te avisamos aquí apenas estén en tu cuenta.'
              : mode === 'pass'
              ? `${PAID.ES} ${say.ES(off, 'Ya estamos comprando', 'compramos', ' tu Gamepass de Roblox')}\n\n` +
                '*Déjalo a la venta y no le cambies el precio* hasta que te avisemos. Después de la compra, Roblox te acredita los Robux en unos 5 días. No necesitamos tu contraseña.'
              : mode === 'key'
              ? `${PAID.ES} ${say.ES(off, 'En breve te dejamos', 'te dejamos', ` aquí mismo el link ${off ? `de ${what}` : `para activar ${what} de 3 meses`}`)}\n\n` +
                `${NITRO.ES.steps}\n\n${NITRO.ES.rules}\n\nNo necesitamos tu cuenta ni tu contraseña.`
              : mode === 'server'
              ? `${PAID.ES} ${say.ES(off, 'Ya estamos aplicando', 'aplicamos', ` ${what} a tu servidor${link ? ` (${link})` : ''}`)}\n\n` +
                '*Mantén el enlace de invitación activo* (sin caducidad ni límite de usos) y *el filtro anti-raid desactivado* hasta que te avisemos. No necesitamos tu contraseña.'
              : mode === 'qr'
              ? `${PAID.ES} ${say.ES(off, 'Cargaremos', 'cargamos', ` ${what}${epicId ? ` en ${bold(`«@${epicId}»`)}` : ''}`)}\n\n` +
                `📲 ${off ? 'A esa hora' : 'Cuando tengas tu celular a mano'}, toca *«Estoy listo»* en esta página: te saldrá cómo aprobar en TikTok que entremos a tu cuenta.\n\n` +
                '⚠️ *Nunca te pedimos tu contraseña.* Si TikTok te manda un código, escríbelo solo en la casilla de esta página.'
              : `${PAID.ES} ${say.ES(off, 'Ya estamos cargando', 'cargamos', ` ${what} a tu ${idName(group, 0)}${uid ? ` ${bold(`«${uid}»`)}` : ''}`)}\n\n` +
                'No necesitamos tu contraseña ni ningún acceso: no tienes que hacer nada más. Te avisamos aquí apenas esté listo.')
            : kind === 'gift' && giftAuto
            ? `${PAID.ES} Enviaremos ${GIFT.ES.will(items, group)} como regalo ${epicId ? `a tu usuario ${bold(`«${epicId}»`)}` : 'dentro de Fortnite'}.\n\n` +
              `${items.length > 1 ? 'Salen solos' : 'Sale solo'} apenas Fortnite lo permita: exige *48 horas de amistad* con nuestra cuenta. Ten activado «Recibir regalos» en Fortnite.\n\n_Te avisamos aquí de cada paso._` +
              (rest ? '\n\n_Lo demás de tu pedido va aparte._' : '')
            : kind === 'gift'
            ? `🎁 Te enviaremos ${GIFT.ES.will(items, group)} como regalo ${epicId ? `a tu Epic ID ${bold(`«${epicId}»`)}` : 'dentro de Fortnite'}.\n\n` +
              `👉 ¿Aún no nos tienes de amigo? Agrega a varios de nuestros bots: *${FIRST_BOT} al ${LAST_BOT}*.\n\n` +
              `Epic pide *48 h de amistad*. Si ya pasaron, ${off ? `${items.length > 1 ? 'te los' : 'te lo'} enviamos ${bold(off.when)}, apenas abramos` : 'te llega hoy mismo'}: ten activado «Recibir regalos» en Fortnite.` +
              (rest ? '\n\n_Lo demás de tu pedido va aparte: te avisamos aquí._' : '')
            : `Para cargar ${what} necesitamos entrar a ${accountOf('ES', kind, games.map(epic), via)}.${lanLas ? ' En League of Legends son *dos cuentas*, una de LAN y otra de LAS: envíanos el acceso de cada una.' : ''}${codeToo ? CODE_ASIDE.ES : ''}\n\n${safe(kind, 'ES', via)}`,
        // Todavía no hay código: ni parece que ya esté aquí ni se da el enlace para canjearlo (llega con él, en su botón).
        club_code: ({ off }) =>
            '🎟️ *¡Perfecto!* Estamos preparando tu código del Club de Fortnite.\n\n' +
            (off ? `🌙 Ahora estamos fuera de horario: te lo enviamos ${bold(off.when)}, apenas abramos. Te llegará *por este chat*`
                : 'Te llegará *por este chat* en unos minutos') + ', con un botón para canjearlo. También te avisaremos por correo.\n\n_Si cambias de opinión, puedes elegir la otra opción en esta página._',
        club_access: ({ via }) =>
            `🔐 *¡Perfecto!* Para activar tu Club de Fortnite necesitamos entrar a ${account(ACCOUNT.ES.access)}.\n\n${safeMail('ES', via)}`,
        via_account: ({ some, already }) =>
            (some ? '🔁 Una parte de tus Robux ya llegó a tu cuenta, pero *no pudimos enviar el resto* a tu usuario. Lo que falta lo cargamos'
                : '🔁 *No pudimos enviar los Robux a tu usuario.* Los cargamos') + ` entrando a ${ACCOUNT.ES.roblox}, *al mismo precio*.\n\n` +
            (already ? 'Si ya nos enviaste el acceso a esa cuenta, no tienes que hacer nada más. Si aún no:\n\n' : '') +
            `${SAFE.ES}\n\n` +
            (some ? '¿Prefieres que te devolvamos el dinero de lo que falta?' : '¿Prefieres que te devolvamos el dinero?') + ' Escríbenos aquí mismo.',
        access: ({ kind, games, off, via, access: a }) => {
            const its = a?.got.length ? `el acceso de ${accountNames(a.got, 'ES')}` : '';
            const lack = !a?.left ? '' : a.open.length ? ` ${a.left > 1 ? 'Faltan los' : 'Falta el'} de ${bold(accountNames(a.open, 'ES'))}` : a.left > 1 ? ` *Faltan ${a.left} más*` : ' *Falta el de otra cuenta*';
            // Del segundo en adelante, corto: lo del código y no iniciar sesión ya se dijo.
            if (a && !a.first) return `🔒 ${a.news ? (its ? `Recibimos también ${its}` : 'Recibimos otro acceso') : `Recibimos de nuevo ${its || 'tu acceso'}`}.` +
                (lack ? `${lack}.` : a.news ? ` ${off ? say.ES(off, '', 'empezamos con tu pedido') : 'Ya tenemos todo: ¡empezamos con tu pedido!'}` : '');
            if (codeLogin(kind)) return `🔒 *Recibimos tu correo* de forma segura. ${off ? say.ES(off, '', 'empezamos con tu pedido') : '¡Ya estamos con tu pedido!'}\n\n` +
                `📩 Cuando entremos, Supercell te enviará *un código a ese correo*: escríbelo aquí apenas te llegue (si recibes varios, el último).\n\n⚠️ Hasta que te avisemos, *no inicies sesión* en ${GAMES[kind]}.`;
            return `🔒 *Recibimos ${lack && its ? its : 'tu acceso'}* de forma segura.` +
                (lack ? `${lack}: ${a.left > 1 ? 'envíalos' : 'envíalo'} con el botón verde «Enviar acceso de forma segura».` : ` ${off ? say.ES(off, '', 'empezamos con tu pedido') : '¡Ya estamos con tu pedido!'}`) + '\n\n' +
                `📩 Si ${codeFrom('ES', kind, via)} te envía *un código de verificación* a tu correo o celular, escríbelo aquí.\n\n` +
                `⚠️ Mientras tanto, *no inicies sesión* en ${pick(GAME.ES, kind, games)} ni cambies tu contraseña hasta que te avisemos.`;
        },
        delivered: ({ name, kind, mode, group, items, rest, shot, clubCode, codeNow, invite, linkAbove }) => clubCode && codeNow
            // El código acaba de salir: está justo encima, con su botón.
            ? `🎉 ${HEY.ES(name)} Toca *«Canjear mi código»* aquí arriba y sigue los pasos.\n\n` +
              '_¿Tienes un Club activo? Espera a que termine antes de canjearlo: tu código vale hasta que lo actives._' + THANKS.ES
            : clubCode
            ? `🎉 ${HEY.ES(name)} Tu código del Club de Fortnite está arriba en este chat${shot ? `, y también ${shot > 1 ? 'las capturas' : 'la captura'} 📸` : '.'}\n\n` +
              '🎟️ *Canjéalo aquí* 👇\nhttps://www.kidstoreperu.net/club\n_Vale hasta que se active; no lo compartas._' + THANKS.ES
            : kind === 'uid' && mode === 'key'
            // Prueba de Discord Nitro: el link está arriba.
            ? `🎉 ${HEY.ES(name)} ${DONE.ES[group] || DONE.ES.mixed}${shot ? ` y ${shot > 1 ? 'las capturas' : 'la captura'} 📸` : '.'}\n\n${linkAbove ? NITRO_ABOVE.ES : `${NITRO.ES.steps}\n\n${NITRO.ES.rules}`}` + THANKS.ES
            : kind === 'gift'
            ? `🎁 ${HEY.ES(name)} Ya te enviamos ${bold(GIFT.ES.sent(items, group))}. ${GIFT.ES.take(items)} en Fortnite` +
              (shot ? `; arriba tienes ${shot > 1 ? 'las capturas' : 'la captura'} 📸` : '.') +
              (rest ? '\n\n✅ Lo demás de tu pedido también está entregado.' : '') + bye('ES', invite)
            : `🎉 ${HEY.ES(name)} ${DONE.ES[group] || DONE.ES.mixed}.${SHOTS.ES(shot)}` +
              (kind === 'uid' && mode === 'qr' ? `\n\n🔒 Ya cerramos nuestra sesión en tu cuenta. Puedes comprobarlo en TikTok: ${DEVICES.ES}.${THANKS.ES}`
                  : kind === 'uid' ? THANKS.ES
                  : `\n\n🔒 Ya borramos el acceso que nos enviaste.${codeLogin(kind) ? '' : ' _Si quieres, puedes cambiar tu contraseña._'}${bye('ES', invite)}`),
        rejected: ({ qrSent }) =>
            'Si crees que es un error, envíanos aquí otra captura del pago donde se vean *el monto, la fecha y el n.º de operación*, y lo revisamos. 🙏' + (qrSent ? QR_CHECK.ES : ''),
        new_proof: ({ off }) =>
            '📸 *Recibimos tu nueva captura.* ' + (off ? `Ahora estamos cerrados: la revisamos ${bold(off.when)} y te avisamos aquí mismo.` : 'La revisamos y te avisamos aquí mismo.')
            + ' _No tienes que enviarla otra vez._',
        refunded: ({ name, amount, shot, qrSent }) =>
            `💸 ${bold(`${name ? `${name}, te` : 'Te'} devolvimos ${amount || 'tu dinero'}.`)}${SHOTS.ES(shot, ' del reembolso')}\n\n` +
            'Según tu banco o app, puede tardar unos minutos en verse en tu cuenta. _Si tienes alguna duda, escríbenos aquí mismo._' +
            (qrSent ? QR_CHECK.ES : ''),
    },
    EN: {
        received: ({ name, orderId, off, giftAuto, mode }) =>
            `Hi${name ? ` ${name}` : ''}! 👋 *We received the payment proof* for order #${orderId}.\n\n` +
            (giftAuto ? (off ? `🌙 We're closed right now: we'll check it ${bold(off.when)} and let you know right here.` : "We're checking it and we'll let you know right here.") + GIFT_MEANWHILE.EN
                : mode === 'qr' ? `${off ? `🌙 We're closed right now: we'll check it ${bold(off.when)}` : "We're checking it"} and we'll let you know right here.\n\n${QR_NEXT.EN}`
                : off ? `🌙 We're closed right now: we'll check it ${bold(off.when)} and let you know right here.\n\n_${off.joke}_`
                : "We're checking it and will let you know right here. _You don't need to do anything else for now._"),
        confirmed: ({ kind, mode, group, what, items, rest, epicId, uid, link, games, club, off, lanLas, codeToo, giftAuto, via }) => club
            ? `${PAID.EN} Now choose how you want to activate your Fortnite Crew:\n\n` +
              "🎟️ *Activate it yourself:* we send you a code and you redeem it at kidstoreperu.net. You don't need to give us your account.\n" +
              '🔐 *Let us activate it:* send us your Epic Games account access with the secure button.\n\n' +
              '👉 Tap the option you prefer on this page.'
            : kind === 'uid'
            ? (mode === 'mixed'
              ? `${PAID.EN} ${say.EN(off, "We're working on your order", "we'll deliver your order")}\n\n` +
                "We don't need your password. We'll let you know here as soon as it's ready."
              : mode === 'group'
              ? `${PAID.EN} ${say.EN(off, "We'll send", "we'll send", ` ${what} from our Roblox group${epicId ? ` to your username ${bold(`"${epicId}"`)}` : ''}`)}\n\n` +
                "Remember you must have been in the group for *at least 14 days*. We don't need your password: you don't have to do anything else. We'll let you know here as soon as they arrive."
              : mode === 'user'
              ? `${PAID.EN} ${say.EN(off, "We're on your order: we'll send", "we'll send", ` ${what} to your Roblox username${epicId ? ` ${bold(`"${epicId}"`)}` : ''}`)}\n\n` +
                "We don't need your password: you don't have to do anything else. We'll let you know here as soon as they're in your account."
              : mode === 'pass'
              ? `${PAID.EN} ${say.EN(off, "We're buying", "we'll buy", ' your Roblox Gamepass')}\n\n` +
                "*Keep it on sale and don't change its price* until we tell you. After the purchase, Roblox credits the Robux in about 5 days. We don't need your password."
              : mode === 'key'
              ? `${PAID.EN} ${say.EN(off, "We'll leave", "we'll leave", ` the link ${off ? `for ${what} right here` : `to activate ${what} (3 months) right here shortly`}`)}\n\n` +
                `${NITRO.EN.steps}\n\n${NITRO.EN.rules}\n\nWe don't need your account or your password.`
              : mode === 'server'
              ? `${PAID.EN} ${say.EN(off, "We're applying", "we'll apply", ` ${what} to your server${link ? ` (${link})` : ''}`)}\n\n` +
                "*Keep the invite link active* (no expiry or use limit) and *the anti-raid filter off* until we tell you. We don't need your password."
              : mode === 'qr'
              ? `${PAID.EN} ${say.EN(off, "We'll add", "we'll add", ` ${what}${epicId ? ` to ${bold(`"@${epicId}"`)}` : ''}`)}\n\n` +
                `📲 ${off ? 'At that time' : 'When you have your phone at hand'}, tap *"I'm ready"* on this page: we'll show you how to approve our sign-in on TikTok.\n\n` +
                '⚠️ *We never ask for your password.* If TikTok sends you a code, type it only in the box on this page.'
              : `${PAID.EN} ${say.EN(off, "We're loading", "we'll load", ` ${what} to your ${idName(group, 1)}${uid ? ` ${bold(`"${uid}"`)}` : ''}`)}\n\n` +
                "We don't need your password or any access: you don't have to do anything else. We'll let you know here as soon as it's done.")
            : kind === 'gift' && giftAuto
            ? `${PAID.EN} We'll send ${GIFT.EN.will(items, group)} as a gift ${epicId ? `to your username ${bold(`"${epicId}"`)}` : 'in Fortnite'}.\n\n` +
              `${items.length > 1 ? 'They go out on their own' : 'It goes out on its own'} as soon as Fortnite allows it: it requires *48 hours of friendship* with our account. Keep "Receive gifts" turned on in Fortnite.\n\n_We'll let you know every step here._` +
              (rest ? '\n\n_The rest of your order goes separately._' : '')
            : kind === 'gift'
            ? `🎁 We'll send ${GIFT.EN.will(items, group)} as a gift ${epicId ? `to your Epic ID ${bold(`"${epicId}"`)}` : 'in Fortnite'}.\n\n` +
              `👉 Not friends with us yet? Add several of our bots: *${FIRST_BOT} to ${LAST_BOT}*.\n\n` +
              `Epic requires *48 h of friendship*. If they have passed, ${off ? `we'll send ${items.length > 1 ? 'them' : 'it'} ${bold(off.when)}, as soon as we open` : "you'll get it today"}: keep "Receive gifts" turned on in Fortnite.` +
              (rest ? "\n\n_The rest of your order goes separately: we'll let you know here._" : '')
            : `To load ${what} we need to log in to ${accountOf('EN', kind, games.map(epic), via)}.${lanLas ? ' For League of Legends there are *two accounts*, one on LAN and one on LAS: send us the access for each one.' : ''}${codeToo ? CODE_ASIDE.EN : ''}\n\n${safe(kind, 'EN', via)}`,
        club_code: ({ off }) =>
            "🎟️ *Great!* We're getting your Fortnite Crew code ready.\n\n" +
            (off ? `🌙 We're closed right now: we'll send it ${bold(off.when)}, as soon as we open. It will arrive *in this chat*`
                : 'It will arrive *in this chat* in a few minutes') + ", with a button to redeem it. We'll also let you know by email.\n\n_If you change your mind, you can pick the other option on this page._",
        club_access: ({ via }) =>
            `🔐 *Great!* To activate your Fortnite Crew we need to log in to ${account(ACCOUNT.EN.access)}.\n\n${safeMail('EN', via)}`,
        via_account: ({ some, already }) =>
            (some ? "🔁 Some of your Robux already reached your account, but *we couldn't send the rest* to your username. We'll load what's missing"
                : "🔁 *We couldn't send the Robux to your username.* We'll load them") + ` by logging in to ${ACCOUNT.EN.roblox}, *at the same price*.\n\n` +
            (already ? "If you already sent us the access to that account, you don't need to do anything else. If not yet:\n\n" : '') +
            `${SAFE.EN}\n\n` +
            (some ? 'Would you rather get your money back for what\'s missing?' : 'Would you rather get your money back?') + ' Message us right here.',
        access: ({ kind, games, off, via, access: a }) => {
            const its = a?.got.length ? `the access for ${accountNames(a.got, 'EN')}` : '';
            const lack = !a?.left ? '' : a.open.length ? ` We still need the ${a.left > 1 ? 'ones' : 'one'} for ${bold(accountNames(a.open, 'EN'))}` : a.left > 1 ? ` *We still need ${a.left} more*` : ' *We still need the one for another account*';
            if (a && !a.first) return `🔒 We ${a.news ? (its ? `also received ${its}` : 'received another access') : `received ${its || 'your access'} again`}.` +
                (lack ? `${lack}.` : a.news ? ` ${off ? say.EN(off, '', "we'll start on your order") : "We have everything now: we're on it!"}` : '');
            if (codeLogin(kind)) return `🔒 *We received your email* securely. ${off ? say.EN(off, '', "we'll start on your order") : "We're on it!"}\n\n` +
                `📩 When we sign in, Supercell will send *a code to that email*: type it here as soon as you get it (if you get several, the last one).\n\n⚠️ Please *don't log in* to ${GAMES[kind]} until we tell you.`;
            return `🔒 *We received ${lack && its ? its : 'your access'}* securely.` +
                (lack ? `${lack}: send ${a.left > 1 ? 'them' : 'it'} with the green "Send access securely" button.` : ` ${off ? say.EN(off, '', "we'll start on your order") : "We're on it!"}`) + '\n\n' +
                `📩 If ${codeFrom('EN', kind, via)} sends *a verification code* to your email or phone, type it here.\n\n` +
                `⚠️ Meanwhile, please *don't log in* to ${pick(GAME.EN, kind, games)} or change your password until we tell you.`;
        },
        delivered: ({ name, kind, mode, group, items, rest, shot, clubCode, codeNow, invite, linkAbove }) => clubCode && codeNow
            ? `🎉 ${HEY.EN(name)} Tap *“Redeem my code”* above and follow the steps.\n\n` +
              "_Do you have an active Crew? Wait until it ends before redeeming: your code is valid until you activate it._" + THANKS.EN
            : clubCode
            ? `🎉 ${HEY.EN(name)} Your Fortnite Crew code is above in this chat${shot ? `, along with the ${shot > 1 ? 'screenshots' : 'screenshot'} 📸` : '.'}\n\n` +
              "🎟️ *Redeem it here* 👇\nhttps://www.kidstoreperu.net/club\n_It's valid until it's activated; don't share it._" + THANKS.EN
            : kind === 'uid' && mode === 'key'
            ? `🎉 ${HEY.EN(name)} ${DONE.EN[group] || DONE.EN.mixed}${shot ? `, along with the ${shot > 1 ? 'screenshots' : 'screenshot'} 📸` : '.'}\n\n${linkAbove ? NITRO_ABOVE.EN : `${NITRO.EN.steps}\n\n${NITRO.EN.rules}`}` + THANKS.EN
            : kind === 'gift'
            ? `🎁 ${HEY.EN(name)} We sent you ${bold(GIFT.EN.sent(items, group))}. ${GIFT.EN.take(items)} in Fortnite` +
              (shot ? `; the ${shot > 1 ? 'screenshots are' : 'screenshot is'} above 📸` : '.') +
              (rest ? '\n\n✅ The rest of your order was delivered too.' : '') + bye('EN', invite)
            : `🎉 ${HEY.EN(name)} ${DONE.EN[group] || DONE.EN.mixed}.${SHOTS.EN(shot)}` +
              (kind === 'uid' && mode === 'qr' ? `\n\n🔒 We already closed our session on your account. You can check it on TikTok: ${DEVICES.EN}.${THANKS.EN}`
                  : kind === 'uid' ? THANKS.EN
                  : `\n\n🔒 We deleted the access you sent us.${codeLogin(kind) ? '' : ' _You can change your password if you like._'}${bye('EN', invite)}`),
        rejected: ({ qrSent }) =>
            "If you think this is a mistake, send us another screenshot of the payment here showing *the amount, date and transaction number*, and we'll check it. 🙏" + (qrSent ? QR_CHECK.EN : ''),
        new_proof: ({ off }) =>
            '📸 *We received your new screenshot.* ' + (off ? `We're closed right now: we'll check it ${bold(off.when)} and let you know right here.` : "We'll check it and let you know right here.")
            + " _You don't need to send it again._",
        refunded: ({ name, amount, shot, qrSent }) =>
            `💸 ${bold(`${name ? `${name}, we` : 'We'} refunded you ${amount || 'your money'}.`)}${SHOTS.EN(shot, 'refund ')}\n\n` +
            'Depending on your bank or app, it may take a few minutes to show up in your account. _If you have any questions, message us right here._' +
            (qrSent ? QR_CHECK.EN : ''),
    },
};

/**
 * Texto de un mensaje automático (exportado para las pruebas).
 * @param {{ lang?: string, name?: string, orderId?: string|number, kind?: string, mode?: 'uid'|'user'|'pass'|'group'|'key'|'server'|'qr'|'mixed'|null, modes?: string[],
 *           group?: string, items?: string[], rest?: boolean, epicId?: string, uid?: string, link?: string, games?: string[], off?: { when: string, joke: string, hours: string } | null, shot?: boolean|number,
 *           clubCode?: boolean, invite?: 'gift'|'pavos'|'packs'|'club'|'code'|null, access?: { got: string[][], open: string[][], left: number, first: boolean, news: boolean } | null }} o
 * access: qué acceso llegó y qué falta (lib/chat.js → addAccess); null = el pedido pide una sola cuenta.
 * items: nombres de los regalos, uno por unidad; rest: el pedido lleva además otros productos (solo cuando kind es 'gift'). invite: ver lib/netInvite.js (solo en 'delivered').
 * linkAbove: el link de Discord Nitro ya se envió como tarjeta, con sus pasos (solo en 'delivered').
 * qrSent: monedas de TikTok a las que se les llegó a mandar un QR (en 'rejected' y 'refunded').
 * modes: todas las entregas sin acceso del pedido (directModes); si van mezcladas, cada una añade lo suyo (EXTRA).
 * kind: 'access' | 'xbox' | 'gift' | 'multi' | 'uid' | clave de un juego ('wildrift', 'genshin'…), ver deliveryKind.
 */
export function autoText(key, { lang = 'ES', name = '', orderId = '', kind = 'access', mode = null, modes = [], group = 'pavos', items = [], rest = false, epicId = '', uid = '', link = '', games = [], off = null, shot = false, amount = '', club = false, clubCode = false, invite = null, some = false, already = false, access = null, lanLas = false, codeToo = false, linkAbove = false, giftAuto = false, via = '', codeNow = false, qrSent = false } = {}) {
    const L = T[lang] ? lang : 'ES';
    const tpl = T[L][key];
    if (!tpl) return null;
    const what = WHAT[L][group] || WHAT[L].mixed;
    // El acceso solo se confirma si de verdad lo pedimos (no en regalos ni recargas por UID).
    if (key === 'access' && !needsAccess(kind)) return null;
    const text = tpl({ name: lit(firstName(name)), orderId, kind, mode: mode || 'uid', group, what, items, rest, games,
        epicId: lit(String(epicId || '').trim().slice(0, 40)), uid: lit(String(uid || '').trim().slice(0, 40)),
        link: lit(String(link || '').trim().slice(0, 120)), off, shot: Number(shot) || 0, amount, club: !!club, clubCode: !!clubCode, invite, some, already, access, lanLas, codeToo, linkAbove, giftAuto, via, codeNow, qrSent });
    // Una sola forma de entrega: el texto ya habla de ella. Mezclado: cada una añade lo que el cliente debe saber.
    const extra = kind === 'uid' && modes.length < 2 ? [] : modes.map((m) => EXTRA[L][key]?.[m === 'key' && linkAbove ? 'keyAbove' : m] ?? EXTRA[L][key]?.[m]).filter(Boolean);
    return extra.reduce((t, e) => withLine(t, e, L), text);
}

/** Añade algo a un mensaje; al entregar, antes de dar las gracias. */
function withLine(text, line, lang) {
    const end = THANKS[lang], thanks = text.endsWith(end);
    return `${thanks ? text.slice(0, -end.length) : text}\n\n${line}${thanks ? end : ''}`;
}

/** Mobile Legends guarda su Zone ID en `server`: así se llama en los avisos. */
const ZONE = 'Zone ID';
const DETAIL_LABELS = {
    ES: { uid: 'ID', gameName: 'Usuario', server: 'Servidor', link: 'Enlace', platform: 'Inicia sesión con' },
    EN: { uid: 'ID', gameName: 'Username', server: 'Server', link: 'Link', platform: 'Signs in with' },
};
/** "• 800 Tokens → ID 123 · Servidor América" por cada producto con datos distintos. */
export function perItemLines(items = [], lang = 'ES') {
    const L = DETAIL_LABELS[lang] || DETAIL_LABELS.ES;
    const seen = new Set();
    const out = [];
    for (const it of items) {
        const d = it?.details || {};
        // Regalo de Fortnite: nadie inicia sesión. La plataforma dice de dónde es ese usuario, si no es de Epic.
        const parts = isGift(it.id) ? [d.gameName && `${L.gameName} ${String(d.gameName).slice(0, 120)}${d.platform && d.platform !== 'Epic Games' ? ` (${String(d.platform).slice(0, 40)})` : ''}`].filter(Boolean) : Object.keys(L).filter((k) => d[k]).map((k) => `${k === 'server' && usesZone(it.id) ? ZONE : L[k]} ${String(d[k]).slice(0, 120)}`);
        if (!parts.length) continue;
        const line = `• ${String(it.name || '').slice(0, 80)} → ${parts.join(' · ')}`;
        seen.add(parts.join('|'));
        out.push(line);
    }
    // Si todos los productos llevan los mismos datos, no hace falta la lista.
    return seen.size > 1 ? out : [];
}

// Mensajes que prometen algo que hace una persona: con la tienda cerrada dicen cuándo.
const BY_HAND = ['received', 'confirmed', 'access', 'club_code', 'new_proof'];

/**
 * Agrega un mensaje automático al chat del pedido. Usa `db` para ir dentro de una transacción.
 * @param {number} orderId id interno del pedido
 * @param {keyof typeof T.ES} key
 * @param {{ shot?: boolean|number, amount?: number|null, currency?: string, alone?: boolean, access?: object | null }} [o]
 *   alone: todo el pedido se entrega solo (autoDelivery.js → deliversAlone), también de madrugada: no se habla del horario.
 */
export async function addAutoMessage(orderId, key, db = pool, { shot = false, amount = null, currency = 'PEN', alone = false, access = null, codeNow = false } = {}) {
    const r = await db.query(
        `SELECT o.order_id, o.lang, o.form_data->>'name' AS name, COALESCE(o.form_data->>'gameName', o.form_data->>'epicUser') AS epic_id, o.form_data->>'uid' AS uid, o.form_data->>'link' AS link,
                COALESCE(array_agg(oi.product_id) FILTER (WHERE oi.product_id IS NOT NULL), '{}') AS products,
                COALESCE(json_agg(json_build_object('id', oi.product_id, 'name', oi.name, 'details', oi.details) ORDER BY oi.id)
                         FILTER (WHERE oi.details IS NOT NULL), '[]') AS details,
                COALESCE(json_agg(json_build_object('id', oi.product_id, 'name', oi.name, 'qty', oi.quantity, 'server', oi.details->>'server', 'platform', oi.details->>'platform', 'done', oi.done_at IS NOT NULL, 'told', ${TOLD_SQL}) ORDER BY oi.id) FILTER (WHERE oi.id IS NOT NULL), '[]') AS names
           FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id
                -- En curso, lo que el equipo ya entregó a mano no se vuelve a pedir ni a nombrar (salvo que ya esté todo).
                AND (o.status <> 'processing' OR oi.done_at IS NULL OR NOT EXISTS (SELECT 1 FROM order_items p WHERE p.order_id = o.id AND p.done_at IS NULL))
          WHERE o.id = $1
          GROUP BY o.id`,
        [orderId],
    );
    const o = r.rows[0];
    if (!o) return null;
    const lang = o.lang === 'EN' ? 'EN' : 'ES';
    // Productos para cuentas distintas en el mismo pedido: el aviso de pago confirmado no cita un solo
    // dato (sería el del primero), sino la lista de cada producto con el suyo.
    const lines = perItemLines(o.details, lang);
    const many = lines.length > 1;
    // Club de Fortnite Global: al confirmar el pago elige cómo activarlo.
    const club = clubCodeOption(o.products);
    // Al entregar: si el Club fue con un código, le recuerda canjearlo (no habla de su cuenta); y la invitación a la web
    // automática, con el mismo criterio que el correo.
    const extras = key === 'delivered' ? await deliveredExtras(orderId, o.products, db) : null;
    const linkAbove = key === 'delivered' && directModes(o.products).includes('key')
        && !!(await db.query(`SELECT EXISTS (SELECT 1 FROM order_messages WHERE order_id = $1 AND meta->>'activationLink' IS NOT NULL) AS sent`, [orderId])).rows[0]?.sent;
    // Regalos: solo se nombran los que se envían como regalo; Robux, Lattices, Diamantes… del mismo pedido van aparte.
    // Con un regalo de Fortnite y otro juego solo se pide la cuenta del otro.
    let accounts = accountsOf(o.names);
    const all = deliveryKind(o.products);
    // El Club que ya fue con un código no pasa por su cuenta: puede entrar a Fortnite para canjearlo.
    if (accounts.length > 1 && (key === 'delivered' ? extras.clubCode : key === 'access' && (await clubState(orderId, o.products, db))?.byCode)) {
        accounts = accounts.filter((a) => a.ids.some((id) => id !== CLUB_CODE_PRODUCT));
    }
    // Lo que el equipo entregó a mano ya se le contó al marcarlo: este aviso es del regalo que acaba de salir.
    const late = key === 'delivered' ? lateGifts(o.names) : [];
    const kind = late.length ? 'gift' : all === 'multi' && accounts.length === 1 ? deliveryKind(accounts[0].ids) : all;
    const gifts = late.length ? late : kind === 'gift' ? o.names.filter((n) => !directModes([n.id]).length) : [];
    const only = orderGroup(gifts.length ? gifts.map((n) => n.id) : o.products);
    const group = ['fftarjetas', 'brpases'].includes(only) && o.names.length > 1 ? `${only}2` : only; // dos tarjetas o dos pases a la vez
    // Los regalos de la tienda que salen solos: ni «agrega a uno de nuestros bots» ni horario de atención.
    const giftAuto = (key === 'received' || key === 'confirmed') && o.products.some(isGift) && await giftsGoAlone(orderId, db);
    let text = autoText(key, {
        giftAuto,
        via: accounts.length === 1 && accounts[0].via ? PLATFORM_LABELS[accounts[0].via] : '',
        lang: o.lang === 'EN' ? 'EN' : 'ES',
        name: o.name,
        orderId: o.order_id,
        kind,
        mode: directMode(o.products),
        modes: directModes(o.products).filter((m) => m !== 'key' || !late.length), // el link del Nitro (vale 24 h) se le mandó al marcarlo
        games: accessGames(accounts.flatMap((a) => a.ids)),
        lanLas: accounts.filter((a) => a.game === 'lol').length > 1,
        codeToo: accounts.length > 1 && accounts.some((a) => codeLogin(a.game)),
        group,
        rest: gifts.length > 0 && gifts.length < o.names.length,
        items: gifts.flatMap((n) => Array(Math.min(Math.max(Number(n.qty) || 1, 1), 50)).fill(n.name)),
        epicId: many ? '' : o.epic_id,
        uid: many ? '' : o.uid,
        link: many ? '' : o.link,
        off: BY_HAND.includes(key) && !alone ? offHoursInfo(lang) : null,
        shot,
        amount: amount != null ? `${currency === 'USD' ? '$' : 'S/'} ${amountText(amount)}` : '',
        club,
        clubCode: (club || (codeNow && !late.length)) && !!extras?.clubCode,
        invite: extras?.clubCode ? 'code' : extras?.invite ?? null,
        access,
        linkAbove,
        codeNow,
        qrSent: (key === 'rejected' || key === 'refunded') && directModes(o.products).includes('qr') && await qrWasSent(orderId, db),
    });
    if (!text) return null;
    // Un regalo junto a algo que pide su cuenta: el mensaje solo habla de la cuenta, así que el regalo se explica aparte.
    if (key === 'confirmed' && kind !== 'gift' && o.products.some((id) => deliveryKind([id]) === 'gift')) text += `\n\n${(giftAuto ? GIFT_ASIDE_AUTO : GIFT_ASIDE)[lang]}`;
    if (key === 'delivered') for (const d of DAILY) if (only !== d.group && o.products.some((id) => productGroup(id) === d.group)) text = withLine(text, d[lang], lang);
    if (many && key === 'confirmed') {
        text += `\n\n${lang === 'EN' ? '*Details for each product:*' : '*Datos de cada producto:*'}\n${lines.map(lit).join('\n')}`;
    }
    return addMessage(orderId, { sender: 'admin', kind: 'text', body: text, meta: { auto: key } }, db);
}
