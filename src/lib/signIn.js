// Con qué inicia sesión el cliente (Epic Games, Xbox, Google…) y qué se escribe para entrar: su correo o un usuario.
// Las mismas reglas en el front: src/lib/signIn.ts.

/** Nombre de cada una: lo que se guarda en el pedido y lee el equipo. */
export const PLATFORM_LABELS = {
    epic: 'Epic Games', xbox: 'Xbox', facebook: 'Facebook',
    google: 'Google', playstation: 'PlayStation', steam: 'Steam',
    apple: 'Apple', lego: 'LEGO', riot: 'Riot', ptc: 'Central de Entrenadores Pokémon',
    kuro: 'Kuro Games', email: 'Correo', gmail: 'Gmail',
    hoyo: 'HoYoverse', twitter: 'X (Twitter)', roblox: 'Roblox',
};
const IDS = new Map(Object.entries(PLATFORM_LABELS).map(([id, label]) => [label, id]));
/** Del nombre guardado en el pedido a su código. */
export const platformId = (label) => (typeof label === 'string' ? IDS.get(label.trim()) : undefined);

const EPIC = ['epic', 'xbox', 'facebook', 'google', 'playstation', 'steam', 'apple', 'lego'];
const HOYO = ['hoyo', 'google', 'apple', 'facebook', 'twitter'];
/** Las que ofrece cada juego. Los que no están entran con una sola cuenta. */
export const SIGN_IN = {
    fortnite: EPIC, rocketleague: EPIC,
    wildrift: ['riot', 'google', 'facebook', 'xbox'],
    tft: ['riot', 'facebook', 'xbox', 'playstation'],
    lol: ['riot', 'google', 'facebook', 'xbox', 'playstation'],
    pokemongo: ['ptc', 'facebook', 'google'],
    wuwa: ['kuro', 'email', 'facebook', 'google'],
    genshin: HOYO, hsr: HOYO, zzz: HOYO,
    roblox: ['roblox', 'google', 'apple'],
};
/** ¿Ese juego ofrece entrar así? */
export const signsInWith = (game, platform) => typeof platform === 'string' && !!SIGN_IN[game]?.includes(platform);

// En HoYoverse, Roblox y X valen el usuario y el correo.
const ANY = new Set(['lego', 'ptc', 'hoyo', 'roblox', 'twitter']);
/**
 * Qué se escribe para entrar:
 *   'email'  solo su correo (Epic Games, Xbox, PlayStation, Google…): con el nombre de usuario no se puede entrar
 *   'phone'  su correo o su celular (Facebook: hay cuentas sin correo)
 *   'user'   un usuario (Riot y Steam). Con un correo se le avisa, pero puede enviarlo: hay cuentas antiguas de Steam así
 *   'any'    cualquiera de los dos
 */
export function loginKind(game, platform) {
    if (game === 'brawl' || game === 'discord') return 'email';
    const id = signsInWith(game, platform) ? platform : null;
    if (id === 'steam' || id === 'riot') return 'user';
    if (id === 'facebook') return 'phone';
    if (id) return ANY.has(id) ? 'any' : 'email';
    return game === 'fortnite' || game === 'rocketleague' ? 'email' : 'any';
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isPhone = (s) => /^\+?[\d\s().-]+$/.test(s) && /^\d{8,15}$/.test(s.replace(/\D/g, ''));
/** ¿Con lo que escribió se puede entrar? */
export const loginOk = (kind, login) => {
    const s = String(login || '').trim();
    return kind === 'email' ? EMAIL.test(s) : kind === 'phone' ? EMAIL.test(s) || isPhone(s) : !!s;
};
