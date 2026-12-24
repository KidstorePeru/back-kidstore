// Respaldo diario: cuándo toca, qué se borra, el código de recuperación y el archivo cifrado (dañado, cortado, con otra clave).
// De punta a punta, con una base de verdad: npm run test:respaldo
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.DATABASE_URL ??= 'postgresql://nadie@127.0.0.1:1/nada';
const { autoDue, nextAuto, expired, strays, backupKey, limaDay, CUT } = await import('../src/lib/backup.js');
const F = await import('../src/lib/backupFile.js');
const storage = await import('../src/lib/storage.js');

const at = (lima) => Date.parse(`${lima}:00-05:00`); // hora de Lima
const row = (lima, over = {}) => ({ day: lima.slice(0, 10), started: new Date(at(lima)), finished: new Date(at(lima)), auto: true, status: 'ok', error: null, ...over });
const bad = (lima, over) => row(lima, { status: 'failed', error: 'No se pudo guardar', ...over });

/* ── Horario ─────────────────────────────────────────────────────────────── */

test('desde las 4:00 a. m. de Lima, una vez al día', () => {
    assert.equal(autoDue([], at('2026-12-24T03:59')), false);
    assert.equal(autoDue([], at('2026-12-24T04:00')), true);
    assert.equal(autoDue([], at('2026-12-24T23:50')), true, 'si estuvo apagado, lo hace cuando pueda');
    assert.equal(autoDue([], Date.parse('2026-12-24T08:59:00Z')), false, 'las 4:00 son de Lima, no del servidor');
    assert.equal(autoDue([row('2026-12-23T04:02')], at('2026-12-24T04:00')), true);
    assert.equal(autoDue([row('2026-12-24T04:02')], at('2026-12-24T20:00')), false);
    assert.equal(autoDue([row('2026-12-24T01:00', { auto: false })], at('2026-12-24T04:00')), false, 'uno hecho a mano vale igual');
});

test('si falla, otra vez a la media hora y como mucho 5 veces al día', () => {
    const one = [bad('2026-12-24T04:00')];
    assert.equal(autoDue(one, at('2026-12-24T04:20')), false);
    assert.equal(autoDue(one, at('2026-12-24T04:30')), true);
    const five = ['04:00', '04:30', '05:00', '05:30', '06:00'].map((h) => bad(`2026-12-24T${h}`));
    assert.equal(autoDue(five.slice(1), at('2026-12-24T06:30')), true);
    assert.equal(autoDue(five, at('2026-12-24T12:00')), false);
    assert.equal(autoDue(five, at('2026-12-25T04:00')), true, 'mañana empieza de cero');
    // Los que falló el dueño a mano no gastan los automáticos.
    assert.equal(autoDue([...five.slice(1), bad('2026-12-24T03:00', { auto: false })], at('2026-12-24T06:30')), true);
});

test('lo que cortó un reinicio se repite enseguida, pero también cuenta para el tope (un servidor que se cae no entra en bucle)', () => {
    const cut = bad('2026-12-24T04:00', { error: CUT });
    assert.equal(autoDue([cut], at('2026-12-24T04:01')), false);
    assert.equal(autoDue([cut], at('2026-12-24T04:03')), true);
    assert.equal(autoDue([row('2026-12-24T04:00', { status: 'running', finished: null })], at('2026-12-24T04:03')), true, 'uno a medias no bloquea');
    assert.equal(autoDue(Array(5).fill(cut), at('2026-12-24T09:00')), false);
});

test('el nombre del archivo lleva la hora de Lima y lo acepta el almacenamiento', () => {
    assert.equal(backupKey(Date.parse('2026-12-24T03:05:59Z')), 'backups/db-2026-12-23-2205.ksb');
    assert.equal(limaDay(Date.parse('2026-12-24T04:59:59Z')), '2026-12-23');
    assert.match(backupKey(Date.now()), /^[a-z0-9][a-z0-9/_.-]{0,200}$/);
});

/* ── Limpieza ────────────────────────────────────────────────────────────── */

const daily = (from, to) => { const out = []; for (let t = at(`${from}T04:02`); t <= at(`${to}T23:00`); t += 86_400_000) out.push(row(new Date(t - 5 * 3_600_000).toISOString().slice(0, 16))); return out; };
const kept = (rows, now) => { const gone = new Set(expired(rows, now)); return rows.filter((r) => !gone.has(r)).map((r) => r.day); };

test('quedan los de 30 días y el primero de cada mes hasta los 6 meses', () => {
    const left = kept(daily('2026-05-10', '2026-12-24'), at('2026-12-24T04:05'));
    const last30 = daily('2026-11-24', '2026-12-24').map((r) => r.day);
    assert.deepEqual(left, ['2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01', '2026-11-01', ...last30]);
});

test('día a día durante un año nunca guarda nada de más de 6 meses y nunca se queda sin el último bueno', () => {
    let rows = [];
    for (let t = at('2026-01-15T04:02'); t < at('2027-03-01T00:00'); t += 86_400_000) {
        rows.push(row(new Date(t - 5 * 3_600_000).toISOString().slice(0, 16)));
        const gone = new Set(expired(rows, t)), today = limaDay(t);
        rows = rows.filter((r) => !gone.has(r));
        assert.equal(rows.at(-1).day, today);
        assert.ok(rows.length <= 38, `${rows.length} el ${today}`);
        assert.ok((Date.parse(today) - Date.parse(rows[0].day)) / 86_400_000 <= 184, `${rows[0].day} sigue el ${today}`);
        const months = new Set(rows.map((r) => r.day.slice(0, 7)));
        if (t > at('2026-09-01T00:00')) assert.ok(months.size >= 6, `${[...months]} el ${today}`);
    }
});

test('un archivo que esta base no conoce se borra a los seis meses: antes no, y nada más de esa carpeta', () => {
    const now = at('2026-12-24T10:00'), key = (d) => `backups/db-${d}-0402.ksb`;
    const keys = [...['2026-01-01', '2026-06-23', '2026-06-24', '2026-12-24'].map(key), 'backups/otra-cosa.zip', 'comprobantes/db-2020-01-01-0402.ksb'];
    assert.deepEqual(strays(keys, [], now), [key('2026-01-01'), key('2026-06-23')]);
    assert.deepEqual(strays(keys, [{ key: key('2026-01-01') }], now), [key('2026-06-23')], 'el que sí conoce lo borra la limpieza normal');
});

test('lo guardado en Cloudflare R2 se pide firmado y se lee de su lista', async (t) => {
    const R2 = { R2_ACCOUNT_ID: 'cuenta', R2_ACCESS_KEY_ID: 'a', R2_SECRET_ACCESS_KEY: 'b', R2_BUCKET: 'deposito', STORAGE_DRIVER: '' }, keep = { ...process.env };
    t.after(() => { for (const k of Object.keys(R2)) if (k in keep) process.env[k] = keep[k]; else delete process.env[k]; });
    Object.assign(process.env, R2);
    let asked, answer = () => new Response('<?xml version="1.0"?><ListBucketResult><Name>deposito</Name><Prefix>backups/</Prefix><IsTruncated>false</IsTruncated><Contents><Key>backups/db-2026-01-01-0402.ksb</Key><Size>9</Size></Contents><Contents><Key>backups/db-2026-01-02-0402.ksb</Key></Contents></ListBucketResult>');
    t.mock.method(globalThis, 'fetch', async (req) => { asked = req; return answer(); });
    assert.deepEqual(await storage.listObjects('backups'), ['backups/db-2026-01-01-0402.ksb', 'backups/db-2026-01-02-0402.ksb']);
    const url = new URL(asked.url);
    assert.deepEqual([asked.method, url.host, url.pathname, url.searchParams.get('list-type'), url.searchParams.get('prefix')], ['GET', 'cuenta.r2.cloudflarestorage.com', '/deposito', '2', 'backups/']);
    assert.match(asked.headers.get('authorization'), /^AWS4-HMAC-SHA256 /);
    answer = () => new Response('<ListBucketResult><KeyCount>0</KeyCount></ListBucketResult>');
    assert.deepEqual(await storage.listObjects('backups'), []);
    answer = () => new Response('no', { status: 403 });
    await assert.rejects(storage.listObjects('backups'), /^Error: R2 LIST 403/);
});

test('si hoy no salió bien no se borra nada, tampoco el último bueno por viejo que sea', () => {
    const now = at('2026-12-24T10:00'), old = daily('2025-01-01', '2025-03-01');
    assert.deepEqual(expired(old, now), []);
    assert.deepEqual(expired([...old, bad('2026-12-24T04:00')], now), []);
    assert.deepEqual(expired([...old, row('2026-12-23T04:00')], now), [], 'el de ayer no basta');
    assert.equal(expired([...old, row('2026-12-24T04:00', { auto: false })], now).length, old.length);
    assert.deepEqual(expired([], now), []);
});

test('los intentos fallidos se olvidan a los 30 días; uno en marcha no se toca', () => {
    const now = at('2026-12-24T10:00'), rows = [bad('2026-10-01T04:00'), row('2026-10-01T04:30'), row('2026-10-02T04:00', { status: 'running' }), bad('2026-12-20T04:00'), row('2026-12-24T04:00')];
    assert.deepEqual(expired(rows, now), [rows[0]]);
});

test('cuándo es el próximo: lo que dice el panel tras un fallo es lo que de verdad pasa', () => {
    const next = (rows, now) => new Date(nextAuto(rows, at(now)) - 5 * 3_600_000).toISOString().slice(0, 16);
    assert.equal(next([], '2026-12-24T01:00'), '2026-12-24T04:00');
    assert.equal(next([bad('2026-12-24T04:00')], '2026-12-24T04:05'), '2026-12-24T04:28');
    assert.equal(next([bad('2026-12-24T01:00', { auto: false })], '2026-12-24T01:05'), '2026-12-24T04:00', 'antes de las 4:00 no se intenta');
    assert.equal(next([bad('2026-12-23T04:00')], '2026-12-24T01:00'), '2026-12-24T04:00');
    // Con uno bueno de hoy, o gastados los cinco intentos, hasta mañana nada.
    assert.equal(next([row('2026-12-24T08:25'), bad('2026-12-24T13:14', { auto: false })], '2026-12-24T13:15'), '2026-12-25T04:00');
    assert.equal(next(['04:00', '04:30', '05:00', '05:30', '06:00'].map((h) => bad(`2026-12-24T${h}`)), '2026-12-24T06:05'), '2026-12-25T04:00');
    assert.equal(next([bad('2026-12-24T23:50')], '2026-12-24T23:55'), '2026-12-25T04:00', 'la media hora cae pasada la medianoche');
});

/* ── Clave y código ──────────────────────────────────────────────────────── */

const KEY = F.keyFromEnv({ BACKUP_KEY: 'una clave de prueba bien larga' }).key;

test('la clave sale de BACKUP_KEY o, si no está, de CHAT_VAULT_KEY o ADMIN_SESSION_TOKEN; ninguna otra vale', () => {
    assert.equal(KEY.length, 32);
    assert.deepEqual(F.keyFromEnv({ BACKUP_KEY: ' una clave de prueba bien larga\n', CHAT_VAULT_KEY: 'otra clave distinta 123' }).key, KEY);
    assert.deepEqual(F.keyFromEnv({ CHAT_VAULT_KEY: 'una clave de prueba bien larga' }).key, KEY);
    assert.deepEqual(F.keyFromEnv({ ADMIN_SESSION_TOKEN: 'una clave de prueba bien larga' }).key, KEY);
    assert.notDeepEqual(F.keyFromEnv({ CHAT_VAULT_KEY: 'otra clave distinta 123', ADMIN_SESSION_TOKEN: 'una clave de prueba bien larga' }).key, KEY);
    assert.deepEqual(F.keyFromEnv({ CHAT_VAULT_KEY: 'corta', ADMIN_SESSION_TOKEN: 'una clave de prueba bien larga' }), { key: null, why: 'short' }); // la que pusieron manda: no se cambia por otra sin avisar
    assert.deepEqual(F.keyFromEnv({ ADMIN_SESSION_TOKEN: 'corta' }), { key: null, why: 'missing' });
    assert.deepEqual(F.keyFromEnv({ BACKUP_KEY: 'hola123' }), { key: null, why: 'short' });
    // No es la misma clave que cifra los accesos del chat, aunque salgan de la misma variable.
    assert.notDeepEqual(KEY, Buffer.from(crypto.hkdfSync('sha256', 'una clave de prueba bien larga', 'kidstore-chat', 'account-access-v1', 32)));
});

test('código de recuperación: va y vuelve con cualquier clave, y se perdona cómo se escriba', () => {
    for (const key of [KEY, Buffer.alloc(32), Buffer.alloc(32, 255), ...Array.from({ length: 200 }, () => crypto.randomBytes(32))]) {
        const code = F.recoveryCode(key);
        assert.match(code, /^([0-9A-HJKMNP-TV-Z]{4}-){13}[0-9A-HJKMNP-TV-Z]{4}$/);
        assert.deepEqual(F.keyFromCode(code), key);
    }
    const code = F.recoveryCode(Buffer.alloc(32, 8));
    assert.match(code, /0/); assert.match(code, /1/);
    assert.deepEqual(F.keyFromCode(`  ${code.toLowerCase().replaceAll('0', 'o').replaceAll('1', 'l').replaceAll('-', ' ')}\n`), Buffer.alloc(32, 8));
});

test('código mal copiado: cualquier letra cambiada o de menos se nota, y se dice qué pasa', () => {
    const code = F.recoveryCode(KEY).replaceAll('-', '');
    for (let i = 0; i < code.length; i++) {
        const other = code[i] === '7' ? '8' : '7';
        assert.throws(() => F.keyFromCode(code.slice(0, i) + other + code.slice(i + 1)), { code: 'BAD_CODE', message: /letra cambiada/ }, String(i));
    }
    assert.throws(() => F.keyFromCode(code.slice(1)), { code: 'BAD_CODE', message: /hay 55/ });
    assert.throws(() => F.keyFromCode(`U${code.slice(1)}`), { code: 'BAD_CODE', message: /«U»/ });
    for (const v of ['', null, undefined, {}]) assert.throws(() => F.keyFromCode(v), { code: 'BAD_CODE' });
});

/* ── Archivo ─────────────────────────────────────────────────────────────── */

const TABLES = [{ name: 'orders', columns: [{ name: 'id', type: 'integer', seq: '9' }, { name: 'nota', type: 'text' }] }, { name: 'vacía', columns: [{ name: 'x', type: 'text' }] }];
const ROWS = [['1', 'ñandú 👨‍👩‍👧 "comillas" \\ y\nsaltos\r\n'], ['2', null], ['3', 'separador\u2028raro\u2029'], ['4', '']];
const text = (rows = ROWS, counts = { orders: rows.length, vacía: 0 }, end = true) => [
    JSON.stringify(F.header(TABLES, new Date('2026-12-24T09:02:00Z'))), '{"t":"orders"}', ...rows.map((r) => JSON.stringify(r)), '{"t":"vacía"}', ...(end ? [JSON.stringify({ end: true, counts })] : []),
].map((l) => `${l}\n`);
const all = async (it) => { const out = []; for await (const x of it) out.push(x); return out; };

test('lo que se guarda vuelve igual, y el archivo no deja ver nada', async () => {
    const file = await F.pack(text(), KEY);
    assert.equal(file.subarray(0, 4).toString(), 'KSB1');
    assert.equal(file.subarray(4, 12).toString('hex'), F.keyPrint(KEY));
    assert.ok(!file.includes(KEY.subarray(0, 6)) && !file.includes('orders'));
    const { at: when, counts, tables } = await F.inspect(file, KEY);
    assert.deepEqual([when, counts, tables], ['2026-12-24T09:02:00.000Z', { orders: 4, vacía: 0 }, TABLES]);
    assert.deepEqual(await all(F.rowsOf(file, KEY, 'orders')), ROWS);
    assert.deepEqual(await all(F.rowsOf(file, KEY, 'vacía')), []);
    // El mismo contenido nunca da dos archivos iguales.
    assert.notDeepEqual((await F.pack(text(), KEY)).subarray(40), file.subarray(40));
});

test('una base grande pasa por partes, con caracteres de varios bytes en cualquier corte', async () => {
    const rows = Array.from({ length: 20_000 }, (_, i) => [String(i), `${'ñ👾'.repeat(i % 60)}${crypto.randomBytes(30).toString('base64')}`]);
    const file = await F.pack(text(rows), KEY);
    assert.ok(file.length > 700_000);
    assert.equal((await F.inspect(file, KEY)).counts.orders, 20_000);
    assert.deepEqual(await all(F.rowsOf(file, KEY, 'orders')), rows);
});

test('archivo dañado, cortado o que no es un respaldo: siempre un aviso claro y nunca datos a medias', async () => {
    const file = await F.pack(text(), KEY);
    // El primer byte de la huella cambiado parece otra clave; cualquier otro, un archivo dañado.
    for (let i = 12; i < file.length; i++) {
        const broken = Buffer.from(file);
        broken[i] ^= 1;
        await assert.rejects(F.inspect(broken, KEY), { code: 'DAMAGED' }, `byte ${i}`);
    }
    for (const n of [5, 20, 40, 41, file.length - 1]) await assert.rejects(F.inspect(file.subarray(0, n), KEY), { code: 'DAMAGED' }, `${n} bytes`);
    await assert.rejects(F.inspect(Buffer.concat([file, Buffer.from('x')]), KEY), { code: 'DAMAGED' });
    for (const other of [Buffer.alloc(0), Buffer.from('PK\x03\x04 un zip cualquiera'), Buffer.from('KSB2'.padEnd(80, 'x'))]) await assert.rejects(F.inspect(other, KEY), { code: 'NOT_A_BACKUP' });
});

test('bien cifrado pero incompleto por dentro también se nota', async () => {
    const check = (lines) => pack(lines).then((f) => F.inspect(f, KEY)), pack = (lines) => F.pack(lines, KEY);
    await assert.rejects(check(text(ROWS, undefined, false)), { code: 'DAMAGED' }, 'sin pie');
    await assert.rejects(check(text(ROWS, { orders: 5, vacía: 0 })), { code: 'DAMAGED' }, 'falta una fila');
    await assert.rejects(check(text(ROWS, { orders: 4 })), { code: 'DAMAGED' }, 'falta una tabla');
    await assert.rejects(check([...text(), '["1","2"]\n']), { code: 'DAMAGED' }, 'algo después del pie');
    await assert.rejects(check(text([['1']])), { code: 'DAMAGED' }, 'una columna de menos');
    await assert.rejects(check([]), { code: 'DAMAGED' });
    await assert.rejects(check(['esto no es json\n']), { code: 'DAMAGED' });
    await assert.rejects(check([`${JSON.stringify({ v: 2, tables: [] })}\n`]), { code: 'TOO_NEW' });
});

test('con el código de otra clave se dice que no es el de este archivo', async () => {
    const file = await F.pack(text(), KEY);
    await assert.rejects(F.inspect(file, crypto.randomBytes(32)), { code: 'WRONG_KEY', message: /no es el de este archivo/ });
});

test('si la lectura de la base falla a la mitad, no sale ningún archivo', async () => {
    async function* lines() { yield* text().slice(0, 3); throw new Error('se cortó la base'); }
    await assert.rejects(F.pack(lines(), KEY), /se cortó la base/);
    const cut = new AbortController();
    async function* slow() { yield text()[0]; cut.abort(); yield text()[1]; }
    await assert.rejects(F.pack(slow(), KEY, { signal: cut.signal }), { name: 'AbortError' });
});
