// Nombre del producto para los correos y las reseñas. El nombre que llega con el pedido lo manda el navegador: un correo
// con nuestra marca no puede repetir cualquier texto, así que se usa el del catálogo según el código del producto.
// Un producto nuevo que falte aquí sale con el nombre del pedido si parece un nombre normal, o con uno genérico.
import { GAMES, baseProductId, gameOf, isUkraineItem, productGroup } from './paymentProof.js';
import { cleanLine } from './cleanText.js';
import { hasLink } from './links.js';

const PACKS = {
    'pack-inicio-cuervo-tormentoso': ['Pack de inicio de Cuervo tormentoso', 'Storm Wild Raven Starter Pack'],
    'pack-dorado-tactico': ['Pack de Dorado táctico', 'Tactical Gold Pack'],
    'pack-leyendas-glaciales': ['Pack de Leyendas glaciales', 'Frozen Legends Pack'],
    'pack-misiones-conejita-momia': ['Pack de Misiones de Conejita Momia', 'Bunny Mummy Quest Pack'],
    'pack-vibras-tranquilas': ['Pack de Vibras tranquilas', 'Chill Vibez Pack'],
};
const FIXED = {
    ...PACKS,
    'club-turquia': ['Club de Fortnite · Global', 'Fortnite Crew · Global'],
    'club-xbox': ['Club de Fortnite · Vía Xbox', 'Fortnite Crew · Via Xbox'],
    'pase-batalla': ['Pase de Batalla', 'Battle Pass'],
    'pase-og': ['Pase OG', 'OG Pass'],
    'pase-musical': ['Pase Musical', 'Music Pass'],
    'pase-lego': ['Pase de LEGO', 'LEGO Pass'],
    'regalo-estelacornio': ['Regalo de Estelacornio', "Stellacorn's Gift"],
    'bendicion-celestial': ['Bendición Celestial', 'Celestial Blessing'],
    'pase-go-deluxe': ['Pase de GO Deluxe', 'GO Deluxe Pass'],
    'pase-go-deluxe-plus': ['Pase de GO Deluxe + 10 niveles', 'GO Deluxe Pass + 10 levels'],
    'pase-iniciacion': ['Paquete de iniciación', 'Starter Pack'],
    'entrada-area-silvestre-2026': ['Área Silvestre de Pokémon GO 2026', 'Pokémon GO Wild Area 2026'],
    'bendicion-welkin': ['Bendición de la Luna Welkin', 'Welkin Moon Blessing'],
    'pase-expreso': ['Pase de Suministros del Expreso', 'Express Supply Pass'],
    'inter-knot-membership': ['Inter-Knot Membership', 'Inter-Knot Membership'],
    'pase-mensual-cuenta': ['Suscripción Mensual (Vía Cuenta)', 'Monthly Subscription (Via Account)'],
    'pase-mensual-uid': ['Suscripción Mensual (Vía UID)', 'Monthly Subscription (Via UID)'],
    'ff-pase-booyah': ['Pase Booyah', 'Booyah Pass'],
    'ff-tarjeta-semanal': ['Tarjeta Semanal', 'Weekly Membership'],
    'ff-tarjeta-mensual': ['Tarjeta Mensual', 'Monthly Membership'],
    'ml-pase-semanal': ['Pase Semanal de Diamantes', 'Weekly Diamond Pass'],
    'brawl-pass': ['Brawl Pass', 'Brawl Pass'],
    'brawl-pass-plus': ['Brawl Pass Plus', 'Brawl Pass Plus'],
    'brawl-cup-pro-pass': ['Brawl Cup - Pro Pass', 'Brawl Cup - Pro Pass'],
    'sg-1600-gemas': ['1.600 Gemas + 75 Fichas', '1,600 Gems + 75 Tokens'],
    'sg-5000-gemas': ['5.000 Gemas + 275 Fichas', '5,000 Gems + 275 Tokens'],
    'cuenta-500-robux': ['400–500 Robux', '400–500 Robux'],
    'cuenta-1000-robux': ['800–1.000 Robux', '800–1,000 Robux'],
    'cuenta-2000-robux': ['1.700–2.000 Robux', '1,700–2,000 Robux'],
    'cuenta-5000-robux': ['4.500–5.000 Robux', '4,500–5,000 Robux'],
    'roblox-plus': ['Roblox Plus', 'Roblox Plus'],
    'discord-nitro-boost-mensual': ['Discord Nitro Boost Mensual', 'Discord Nitro Boost Monthly'],
    'discord-nitro-boost-1-ano': ['Discord Nitro Boost 1 Año', 'Discord Nitro Boost 1 Year'],
    'discord-nitro-boost-3-meses': ['Discord Nitro - Regalo de suscripción de prueba de 3 meses', 'Discord Nitro - 3-Month Trial Subscription Gift'],
    'discord-mejoras-x14-1-mes': ['Mejoras x14 — 1 Mes', 'Boosts x14 — 1 Month'],
    'discord-mejoras-x14-3-meses': ['Mejoras x14 — 3 Meses', 'Boosts x14 — 3 Months'],
};
/** Grupos cuyo nombre es la cantidad del código: «pavos-2400» → «2.400 V-Bucks». */
const AMOUNTS = {
    pavos: ['V-Bucks', 'V-Bucks'], wrcores: ['Wild Cores', 'Wild Cores'], mrlattices: ['Lattices', 'Lattices'],
    pgocoins: ['Pokémonedas', 'PokéCoins'], gicristales: ['Cristales de Génesis', 'Genesis Crystals'],
    gicrononucleos: ['Crononúcleos', 'Chronal Nexus'], hsresquirlas: ['Esquirlas Oníricas', 'Oneiric Shards'],
    zzzfotogramas: ['Fotogramas', 'Monochrome'], wwlunita: ['Lunita (Vía Cuenta)', 'Lunite (Via Account)'],
    wwlunitauid: ['Lunita (Vía UID)', 'Lunite (Via UID)'], hoktokens: ['Tokens', 'Tokens'],
    ffdiamantes: ['Diamantes', 'Diamonds'], mldiamantes: ['Diamantes', 'Diamonds'], bsoro: ['de Oro', 'Gold'], sggemas: ['Gemas', 'Gems'],
    tftcoins: ['TFT Coins', 'TFT Coins'], lolrp: ['RP', 'RP'], brgemas: ['Gemas', 'Gems'], rlcreditos: ['RL Créditos', 'RL Credits'], rbxusuario: ['Robux', 'Robux'],
    rbxrobux: ['Robux', 'Robux'], rbxgrupo: ['Robux', 'Robux'], rbxpass: ['Robux por Gamepass', 'Robux via Gamepass'],
};
/** Lo único que un nombre puede añadir al del catálogo: los meses del Club o la región. */
const SUFFIX = /^ · ((?:\d{1,2} )?(?:mes|meses|month|months)|región ucrania|ukraine region|global|(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|se[pt]?tiembre|octubre|noviembre|diciembre|january|february|march|april|may|june|july|august|september|october|november|december)(?: \d{4})?)$/i;

const fold = (s) => String(s || '').normalize('NFC').toLowerCase().trim();
const thousands = (n, EN) => String(n).replace(/\B(?=(\d{3})+$)/g, EN ? ',' : '.');

/** Nombre del catálogo [ES, EN] según el código, o null si no lo conocemos (regalos de la tienda, paquetes nuevos…). */
export function catalogNames(productId) {
    const id = baseProductId(productId);
    let pair = FIXED[id];
    if (!pair) {
        const unit = AMOUNTS[productGroup(id)];
        const n = unit && id.match(/\d+/)?.[0];
        const plus = id.match(/^roblox-plus-(\d{1,6})$/)?.[1];
        if (plus) pair = [`Roblox Plus + ${plus} Robux`, `Roblox Plus + ${plus} Robux`];
        else if (n && n.length <= 6) pair = [`${thousands(n, false)} ${unit[0]}`, `${thousands(n, true)} ${unit[1]}`];
    }
    if (!pair) return null;
    return isUkraineItem(productId) ? [`${pair[0]} · Región Ucrania`, `${pair[1]} · Ukraine region`] : pair;
}

/** Palabras de estafa o de «contáctame»: ni un nombre ni un producto las lleva. */
export const SCAM = /\b(ganaste|premio|sorteo|gratis|free (money|v-?bucks|gift)|you.{0,5} won|clic|click here|llam(ar|anos|ame|enos)|escr[ií]b(e|enos|eme|anos)|call (us|now|me)|whats?app|wsp|telegram|contrase(ñ|n)a|password|verific(a|ar|aci[oó]n|e)|verify|banco|bank|dep[oó]sit(a|e)|dep[oó]sito (a|al|en)|transfi(ere|er)|urgente|urgent|reembolso|refund|bloquead[oa]|suspend(id[oa]|ed))\b/i;

/** ¿Parece el nombre de un producto (corto, sin enlaces, teléfonos ni frases)? Los regalos de la tienda llegan con el nombre de Epic. */
export function looksLikeProduct(name) {
    const s = cleanLine(name, 200);
    return s.length > 0 && s.length <= 60 && s.split(' ').length <= 9 && !hasLink(s) && !SCAM.test(s)
        && !/\d(?:[\s.,-]?\d){6,}/.test(s) && !/[<>{}[\]|\\_=^~`"@;]/.test(s) && /\p{L}/u.test(s);
}

/** Nombre seguro para un correo o una reseña pública. */
export function publicName({ id, name } = {}, lang = 'ES') {
    const EN = lang === 'EN';
    const own = cleanLine(name, 255);
    const names = catalogNames(id);
    if (names) {
        // Mismo nombre que el catálogo (en cualquiera de los dos idiomas), con su mes o su región: se respeta tal cual.
        const same = names.some((n) => fold(own) === fold(n) || (fold(own).startsWith(fold(n)) && SUFFIX.test(own.slice(n.length))));
        return same ? own : names[EN ? 1 : 0];
    }
    if (looksLikeProduct(own)) return own;
    const game = GAMES[gameOf(id)] || (productGroup(id) ? 'Fortnite' : '');
    if (productGroup(id) === 'fntienda') return EN ? 'Fortnite shop gift' : 'Regalo de la tienda de Fortnite';
    return game ? (EN ? `${game} product` : `Producto de ${game}`) : (EN ? 'KidStore product' : 'Producto de KidStore');
}
