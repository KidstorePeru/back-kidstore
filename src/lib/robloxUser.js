// Nombre para mostrar y foto de una cuenta de Roblox (API pública de Roblox). Un usuario mal escrito casi siempre es el
// de otra persona y los Robux enviados no se recuperan: con la foto, el cliente ve si esa es su cuenta.
/** @returns {Promise<{ name: string, display: string, avatar: string|null } | null>} null = no se pudo leer (es solo una ayuda) */
export async function robloxProfile(username, timeoutMs = 4_000) {
    try {
        const signal = AbortSignal.timeout(timeoutMs);
        const found = await fetch('https://users.roblox.com/v1/usernames/users', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
            body: JSON.stringify({ usernames: [username], excludeBannedUsers: true }),
        }).then((r) => r.json());
        const u = found?.data?.[0];
        if (!Number.isSafeInteger(u?.id)) return null;
        const pics = await fetch(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${u.id}&size=150x150&format=Png&isCircular=false`, { signal })
            .then((r) => r.json()).catch(() => null);
        const url = String(pics?.data?.[0]?.imageUrl || '');
        return { name: String(u.name || username), display: String(u.displayName || '').trim().slice(0, 40), avatar: /^https:\/\/tr\.rbxcdn\.com\/[\w./-]+$/.test(url) ? url : null };
    } catch {
        return null;
    }
}
