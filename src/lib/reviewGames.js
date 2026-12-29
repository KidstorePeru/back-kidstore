// Juego de cada reseña (dic 2026): cada página de juego muestra solo las reseñas de ese juego
// (una reseña de pavos no sale en Pokémon GO). La clave es el slug de la web: /games/<slug>.
import { gameOf, productGroup } from './paymentProof.js';

export const REVIEW_GAMES = {
    fortnite: 'Fortnite',
    'wild-rift': 'Wild Rift',
    'marvel-rivals': 'Marvel Rivals',
    'pokemon-go': 'Pokémon GO',
    roblox: 'Roblox',
    'genshin-impact': 'Genshin Impact',
    'zenless-zone-zero': 'Zenless Zone Zero',
    'honkai-star-rail': 'Honkai: Star Rail',
    'wuthering-waves': 'Wuthering Waves',
    'honor-of-kings': 'Honor of Kings',
    'free-fire': 'Free Fire',
    'blood-strike': 'Blood Strike',
    'mobile-legends': 'Mobile Legends',
    'stumble-guys': 'Stumble Guys',
    'team-fight-tactics': 'Teamfight Tactics',
    'league-of-legends': 'League of Legends',
    'brawl-stars': 'Brawl Stars',
    discord: 'Discord',
    'rocket-league': 'Rocket League',
    tiktok: 'TikTok',
};

// Clave interna del flujo de comprobante (paymentProof GAMES) → slug de la web.
const KEY_TO_SLUG = {
    wildrift: 'wild-rift', marvelrivals: 'marvel-rivals', pokemongo: 'pokemon-go', genshin: 'genshin-impact',
    hsr: 'honkai-star-rail', zzz: 'zenless-zone-zero', wuwa: 'wuthering-waves', hok: 'honor-of-kings',
    freefire: 'free-fire', bloodstrike: 'blood-strike', mlbb: 'mobile-legends', stumbleguys: 'stumble-guys',
    tft: 'team-fight-tactics', lol: 'league-of-legends', brawl: 'brawl-stars', rocketleague: 'rocket-league', roblox: 'roblox', discord: 'discord',
    tiktok: 'tiktok',
};
// Carpeta de la imagen del producto (/wildrift/…) → slug, para productos fuera del flujo de comprobante.
const DIR_TO_SLUG = { ...Object.fromEntries(Object.keys(REVIEW_GAMES).map((s) => [s, s])), wildrift: 'wild-rift' };

/** Juego de un producto del pedido (slug de la web) o null si no se reconoce. */
export function itemGame(productId, image) {
    const key = gameOf(productId);
    if (key) return KEY_TO_SLUG[key] ?? null;
    if (productGroup(productId)) return 'fortnite'; // pavos, paquetes, pases, club
    const img = String(image || '');
    const dir = img.match(/^\/([a-z0-9-]+)\//i)?.[1]?.toLowerCase();
    if (dir && DIR_TO_SLUG[dir]) return DIR_TO_SLUG[dir];
    if (/^https?:\/\/[^/]*fortnite/i.test(img)) return 'fortnite'; // objetos de la tienda diaria
    return null;
}

/** Juegos de un pedido, sin repetir y en el orden de sus productos. */
export function orderGames(items = []) {
    return [...new Set(items.map((i) => itemGame(i.product_id ?? i.id, i.image)).filter(Boolean))];
}

export const isReviewGame = (slug) => Object.prototype.hasOwnProperty.call(REVIEW_GAMES, slug);
