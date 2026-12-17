// Tests for the Desk: the real api/desk/[op].js with storage mocked, and whether the page agrees with it.
//
//   node tests/desk/run-tests.mjs
//
// fixtures/ holds small dummy files only. The photos were written by real encoders
// (Pillow, and the one built into Windows for .heic).
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PLATFORM_LIMIT, REPO, sessionCookie, throwawaySecrets } from './helpers.mjs';
import * as mock from './mock-blob.mjs';

const fx = (name) => readFileSync(new URL('./fixtures/' + name, import.meta.url));

let passed = 0;
const failed = [];
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log('  ok   ' + name); }
  else { failed.push(name); console.log('  FAIL ' + name + (detail ? '   -> ' + detail : '')); }
}
function section(t) { console.log('\n# ' + t); }
const seen = [];

// ── Clock control ─────────────────────────────────────────────────────────────
const realNow = Date.now.bind(Date);
let fakeNow = null;
Date.now = () => (fakeNow ?? realNow());

// ── Setup script: refuses bad input, and its output is what the server accepts ─
section('setup script');
const TEST_PW = 'Correct-Horse-Battery-Staple-42';
const SETUP = fileURLToPath(new URL('desk-tools/desk-setup.mjs', REPO)); // kept out of Git on purpose
let SECRETS;
if (existsSync(SETUP)) {
  const runSetup = (input) => execFileSync(process.execPath, [SETUP], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  const refuses = (input) => { try { runSetup(input); return false; } catch (e) { return e.status === 1; } };
  check('refuses a password under 16 characters', refuses('short-pass\nshort-pass\n\n'));
  check('refuses mismatched passwords', refuses(`${TEST_PW}\n${TEST_PW}x\n\n`));
  check('refuses a single repeated character', refuses('aaaaaaaaaaaaaaaaaaaa\naaaaaaaaaaaaaaaaaaaa\n\n'));
  const setupOut = runSetup(`${TEST_PW}\n${TEST_PW}\n\n`);
  const grab = (name) => { const m = new RegExp('^' + name + '\\r?\\n(\\S+)', 'm').exec(setupOut); if (!m) throw new Error('missing ' + name); return m[1]; };
  SECRETS = {
    DESK_PASSWORD_HASH: grab('DESK_PASSWORD_HASH'),
    DESK_SESSION_SECRET: grab('DESK_SESSION_SECRET'),
    DESK_TOTP_SECRET: grab('DESK_TOTP_SECRET'),
  };
  check('hash format is scrypt$32768$8$1$salt$hash', /^scrypt\$32768\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/.test(SECRETS.DESK_PASSWORD_HASH));
  check('session secret is 32 random bytes', Buffer.from(SECRETS.DESK_SESSION_SECRET, 'base64url').length === 32);
  check('TOTP secret is 32 base32 chars (160 bits)', /^[A-Z2-7]{32}$/.test(SECRETS.DESK_TOTP_SECRET));
  check('setup output contains no plaintext password', !setupOut.includes(TEST_PW));
} else {
  console.log('  skip desk-tools/desk-setup.mjs is not on this PC; using generated secrets');
  SECRETS = throwawaySecrets(TEST_PW);
}

// ── Independent TOTP for the tests ───────────────────────────────────────────
function b32decode(s) {
  const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = 0, v = 0; const out = [];
  for (const ch of s) { v = (v << 5) | a.indexOf(ch); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } v &= 0xff; }
  return Buffer.from(out);
}
function code(secret, ms, offset = 0) {
  const step = Math.floor(ms / 30000) + offset;
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', b32decode(secret)).update(msg).digest();
  const o = mac[19] & 15;
  return String((((mac[o] & 127) << 24) | (mac[o + 1] << 16) | (mac[o + 2] << 8) | mac[o + 3]) % 1e6).padStart(6, '0');
}

// ── Handler under test ────────────────────────────────────────────────────────
const { default: handler } = await import(new URL('api/desk/[op].js', REPO).href);
const BASE = 'https://twixdigital.com';
async function call(path, { method = 'GET', body, cookie, origin = BASE, site = 'same-origin', ip = '9.9.9.9', headers = {} } = {}) {
  const h = new Headers({ host: 'twixdigital.com', 'x-real-ip': ip, ...headers });
  if (origin) h.set('origin', origin);
  if (site) h.set('sec-fetch-site', site);
  if (cookie) h.set('cookie', cookie);
  const init = { method, headers: h };
  if (body !== undefined) init.body = body;
  if (body?.length > PLATFORM_LIMIT) throw new Error('Vercel would refuse this request before the Desk saw it: ' + body.length + ' bytes');
  const res = await handler.fetch(new Request(BASE + path, init));
  seen.push({ path, status: res.status, cc: res.headers.get('cache-control'), robots: res.headers.get('x-robots-tag') });
  return res;
}
const login = (password, c, opts = {}) => call('/api/desk/login', {
  method: 'POST', body: JSON.stringify({ password, code: c }), headers: { 'content-type': 'application/json' }, ...opts,
});
const setCookie = (res) => res.headers.getSetCookie().find((x) => x.startsWith('__Host-desk=')) || '';
const pair = (sc) => sc.split(';')[0];
const forge = (data, secret = SECRETS.DESK_SESSION_SECRET) => sessionCookie(data, secret);
const upload = (name, bytes, cookie, extra = {}) => call('/api/desk/upload', {
  method: 'POST', body: bytes, cookie, origin: extra.origin ?? BASE, site: extra.site ?? 'same-origin',
  headers: { 'content-type': 'application/octet-stream', 'x-desk-filename': encodeURIComponent(name), ...(extra.headers || {}) },
});

// ── Fail closed without configuration ────────────────────────────────────────
section('configuration');
for (const k of Object.keys(SECRETS)) delete process.env[k];
check('no secrets set -> 503 on every route', (await call('/api/desk/session')).status === 503 && (await login(TEST_PW, '000000')).status === 503);
Object.assign(process.env, SECRETS, { DESK_PASSWORD_HASH: 'plaintext-password' });
check('malformed password hash -> 503', (await call('/api/desk/session')).status === 503);
Object.assign(process.env, SECRETS, { DESK_PASSWORD_HASH: SECRETS.DESK_PASSWORD_HASH.replace('$32768$', '$1024$') });
check('weak scrypt cost in hash -> 503', (await call('/api/desk/session')).status === 503);
Object.assign(process.env, SECRETS, { DESK_SESSION_SECRET: 'tooshort' });
check('short session secret -> 503', (await call('/api/desk/session')).status === 503);
Object.assign(process.env, SECRETS);
check('valid secrets -> not 503', (await call('/api/desk/session')).status === 401);

// ── TOTP matches RFC 6238 reference vectors ──────────────────────────────────
section('authenticator codes (RFC 6238 test vectors)');
process.env.DESK_TOTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // "12345678901234567890"
for (const [t, c] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924']]) {
  fakeNow = t * 1000;
  check(`T=${t} code ${c} accepted`, (await login(TEST_PW, c, { ip: '7.7.7.' + (t % 250) })).status === 200);
}
process.env.DESK_TOTP_SECRET = SECRETS.DESK_TOTP_SECRET;

// ── Sign-in ───────────────────────────────────────────────────────────────────
section('sign-in');
const T0 = Math.floor(realNow() / 30000) * 30000 + 5000;
fakeNow = T0;
const S = SECRETS.DESK_TOTP_SECRET;
check('wrong password + right code -> 401', (await login('Wrong-password-entirely-123', code(S, T0), { ip: '1.0.0.1' })).status === 401);
check('right password + wrong code -> 401', (await login(TEST_PW, code(S, T0) === '123456' ? '654321' : '123456', { ip: '1.0.0.1' })).status === 401);
check('code from 2 steps ago -> 401', (await login(TEST_PW, code(S, T0, -2), { ip: '1.0.0.2' })).status === 401);
check('other-site Origin -> 403', (await login(TEST_PW, code(S, T0), { origin: 'https://evil.example' })).status === 403);
check('missing Origin -> 403', (await login(TEST_PW, code(S, T0), { origin: null })).status === 403);
check('Sec-Fetch-Site cross-site -> 403', (await login(TEST_PW, code(S, T0), { site: 'cross-site' })).status === 403);
check('malformed JSON -> 401', (await call('/api/desk/login', { method: 'POST', body: '{not json', headers: { 'content-type': 'application/json' }, ip: '1.0.0.3' })).status === 401);
check('GET /login -> 405 with Allow: POST', await (async () => { const r = await call('/api/desk/login'); return r.status === 405 && r.headers.get('allow') === 'POST'; })());

const ok = await login(TEST_PW, code(S, T0), { ip: '2.0.0.1' });
const sc = setCookie(ok);
check('right password + current code -> 200', ok.status === 200);
check('cookie is __Host-, HttpOnly, Secure, SameSite=Strict, Path=/', /^__Host-desk=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=900$/.test(sc), sc.replace(/=[^;]+;/, '=…;'));
check('same code reused -> 401 (no replay)', (await login(TEST_PW, code(S, T0), { ip: '2.0.0.2' })).status === 401);
check('next-step code (clock drift) -> 200', (await login(TEST_PW, code(S, T0, 1), { ip: '2.0.0.3' })).status === 200);
check('older code after a newer one -> 401', (await login(TEST_PW, code(S, T0, 0), { ip: '2.0.0.4' })).status === 401);

section('rate limit (5 failures per IP per 15 min)');
fakeNow = T0 + 60_000;
for (let i = 1; i <= 5; i++) await login('Wrong-password-entirely-123', '000000', { ip: '3.3.3.3' });
check('6th attempt from same IP -> 429 even with right credentials', (await login(TEST_PW, code(S, fakeNow), { ip: '3.3.3.3' })).status === 429);
check('other IP unaffected -> 200', (await login(TEST_PW, code(S, fakeNow), { ip: '3.3.3.4' })).status === 200);
fakeNow = T0 + 60_000 + 15 * 60_000 + 30_000;
check('after 15 min the IP may try again -> 200', (await login(TEST_PW, code(S, fakeNow), { ip: '3.3.3.3' })).status === 200);

// ── Sessions ──────────────────────────────────────────────────────────────────
section('sessions');
const now = Math.floor(realNow() / 1000);
fakeNow = now * 1000;
const fresh = forge({ v: 1, iat: now - 100, lat: now - 100 });
const s1 = await call('/api/desk/session', { cookie: fresh });
check('valid session -> 200', s1.status === 200);
const refreshed = setCookie(s1);
const lat = JSON.parse(Buffer.from(refreshed.split('=')[1].split('.')[0], 'base64url').toString()).lat;
check('each request slides the idle timer forward', lat === now);
check('no cookie -> 401 and cookie cleared', await (async () => { const r = await call('/api/desk/session'); return r.status === 401 && setCookie(r).includes('Max-Age=0'); })());
check('tampered signature -> 401', (await call('/api/desk/session', { cookie: fresh.slice(0, -2) + (fresh.endsWith('AA') ? 'BB' : 'AA') })).status === 401);
check('tampered payload -> 401', (await call('/api/desk/session', { cookie: fresh.replace(/=([^.]+)\./, (m, p) => '=' + Buffer.from(JSON.stringify({ v: 1, iat: now, lat: now })).toString('base64url') + '.') })).status === 401);
check('signed with a different secret -> 401', (await call('/api/desk/session', { cookie: forge({ v: 1, iat: now, lat: now }, Buffer.alloc(32, 7).toString('base64url')) })).status === 401);
check('idle exactly 15 min -> 200', (await call('/api/desk/session', { cookie: forge({ v: 1, iat: now - 900, lat: now - 900 }) })).status === 200);
check('idle 15 min + 1 s -> 401', (await call('/api/desk/session', { cookie: forge({ v: 1, iat: now - 901, lat: now - 901 }) })).status === 401);
check('active but older than 8 h -> 401', (await call('/api/desk/session', { cookie: forge({ v: 1, iat: now - 8 * 3600 - 1, lat: now - 10 }) })).status === 401);
check('future-dated token -> 401', (await call('/api/desk/session', { cookie: forge({ v: 1, iat: now + 3600, lat: now + 3600 }) })).status === 401);
const nearCap = await call('/api/desk/session', { cookie: forge({ v: 1, iat: now - (8 * 3600 - 100), lat: now - 5 }) });
check('cookie lifetime never passes the 8 h cap (Max-Age=100)', setCookie(nearCap).endsWith('Max-Age=100'), setCookie(nearCap).split(';').pop());

// ── Upload ────────────────────────────────────────────────────────────────────
section('upload');
const C = forge({ v: 1, iat: now, lat: now });
const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const arabicTxt = Buffer.from('قالب موافقة التأمين — نص تجريبي\nDummy template line\n', 'utf8');
const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('قالب تجريبي', 'utf16le')]);

check('no session -> 401', (await upload('a.pdf', pdf, null)).status === 401);
check('other-site Origin -> 403', (await upload('a.pdf', pdf, C, { origin: 'https://evil.example' })).status === 403);
const xr = await upload('قالب موافقة تأمين.xlsx', fx('valid.xlsx'), C);
check('real .xlsx with Arabic name -> 201', xr.status === 201);
check('.docx -> 201', (await upload('Approval letter.docx', fx('valid.docx'), C)).status === 201);
check('.pdf -> 201', (await upload('form.pdf', pdf, C)).status === 201);
check('UTF-8 Arabic .txt -> 201', (await upload('نص.txt', arabicTxt, C)).status === 201);
check('UTF-16 .txt with BOM -> 201', (await upload('utf16.txt', utf16, C)).status === 201);
const rejects = async (label, name, bytes, status, msg) => {
  const r = await upload(name, bytes, C);
  const body = await r.json().catch(() => ({}));
  check(label + ' -> ' + status, r.status === status && (!msg || (body.error || '').includes(msg)), r.status + ' ' + (body.error || ''));
};
await rejects('.xlsx containing macros', 'macro.xlsx', fx('macro.xlsx'), 415, 'macros');
await rejects('PDF bytes named .xlsx', 'fake.xlsx', pdf, 415);
await rejects('.docx bytes named .xlsx', 'swapped.xlsx', fx('valid.docx'), 415);
await rejects('zip without Office parts named .docx', 'plain.docx', fx('plain.zip'), 415);
await rejects('Windows program (MZ) named .pdf', 'setup.pdf', Buffer.from('MZ\x90\x00\x03\x00binary'), 415);
await rejects('.txt with NUL bytes', 'bin.txt', Buffer.from([0x41, 0x00, 0x42]), 415);
await rejects('.txt not valid UTF-8', 'latin.txt', Buffer.from([0xc3, 0x28, 0x41]), 415, 'UTF-8');
for (const n of ['slides.pptx', 'macro.docm', 'page.html', 'tool.exe', 'noextension']) await rejects('disallowed name ' + n, n, pdf, 415);

section('upload: Excel family (.xls, .xlsm, .csv)');
const accepts = async (label, name, bytes) => {
  const r = await upload(name, bytes, C);
  const body = await r.json().catch(() => ({}));
  check(label + ' -> 201', r.status === 201, r.status + ' ' + (body.error || ''));
};
await accepts('genuine Excel 97-2003 .xls (Arabic name)', 'قالب تأمين قديم.xls', fx('real.xls'));
await accepts('Excel-2003 XML export named .xls', 'portal-export.xls', fx('spreadsheetml.xls'));
await accepts('HTML-table export named .xls', 'web-export.xls', fx('html-export.xls'));
await accepts('.xlsm without macros', 'plain.xlsm', fx('plain.xlsm'));
await accepts('.xlsm with macros', 'with-macros.xlsm', fx('macro.xlsm'));
await accepts('Excel "CSV (Comma delimited)" in Arabic Windows-1256', 'excel-ansi.csv', fx('excel-ansi-arabic.csv'));
await accepts('Excel "CSV UTF-8" with BOM', 'excel-utf8.csv', fx('excel-utf8-bom.csv'));
await rejects('Word-style OLE file named .xls', 'not-a-workbook.xls', fx('word-as.xls'), 415, '.xls');
await rejects('plain tab-separated text named .xls', 'tabbed.xls', fx('tabbed-text.xls'), 415, '.xls');
await rejects('PDF bytes named .xls', 'fake.xls', pdf, 415, '.xls');
await rejects('genuine .xls bytes named .xlsx', 'renamed.xlsx', fx('real.xls'), 415, '.xlsx');
await rejects('.xlsx bytes without a workbook named .xlsm', 'empty.xlsm', fx('valid.docx'), 415, '.xlsm');
await rejects('Windows program named .csv', 'setup.csv', fx('binary-as.csv'), 415);
await rejects('.xlsx with macros points to .xlsm', 'hidden-macros.xlsx', fx('macro.xlsx'), 415, '.xlsm');
await rejects('empty file', 'empty.pdf', Buffer.alloc(0), 400);
await rejects('4,000,001-byte body', 'big.txt', Buffer.alloc(4_000_001, 0x61), 413);
const declared = await upload('small.txt', Buffer.from('hi'), C, { headers: { 'content-length': '9999999' } });
check('declared size over 4 MB -> 413 before reading', declared.status === 413, String(declared.status));
const spoof = await upload('report\u202Efdp.pdf', pdf, C);
const spoofName = (await spoof.json()).file?.name || '';
check('bidi-override character stripped from name', spoof.status === 201 && !spoofName.includes('\u202E'), JSON.stringify(spoofName));
const trav = await upload('../../etc/passwd.txt', Buffer.from('x'), C);
const travBody = await trav.json();
check('path characters neutralised in name', trav.status === 201 && !travBody.file.name.includes('/') && travBody.file.f.startsWith('desk/'), travBody.file?.name);
const longName = 'ق'.repeat(300) + '.pdf';
const lr = await upload(longName, pdf, C);
const lrName = (await lr.json()).file?.name || '';
check('long name capped at 120 chars, extension kept', lr.status === 201 && Array.from(lrName).length === 120 && lrName.endsWith('.pdf'));
const puts = mock.calls.filter((c) => c.fn === 'put');
check('every stored file used access: "private"', puts.length > 0 && puts.every((c) => c.options.access === 'private'));
check('every pathname is ASCII and under desk/', [...mock.store.keys()].every((p) => /^desk\/[\x21-\x7e]+$/.test(p)));

// ── List ──────────────────────────────────────────────────────────────────────
section('list');
mock.store.set('other/secret.pdf', { bytes: pdf, contentType: 'application/pdf', uploadedAt: new Date(), access: 'private' });
mock.store.set('desk/notvalid.pdf', { bytes: pdf, contentType: 'application/pdf', uploadedAt: new Date(), access: 'private' });
check('no session -> 401', (await call('/api/desk/files')).status === 401);
const lres = await call('/api/desk/files', { cookie: C });
const files = (await lres.json()).files || [];
const storedCount = mock.calls.filter((c) => c.fn === 'put').length;
check(`lists every accepted upload (${storedCount})`, lres.status === 200 && files.length === storedCount && storedCount === 15, 'count ' + files.length);
check('Arabic file name comes back intact', files.some((f) => f.name === 'قالب موافقة تأمين.xlsx'));
check('blobs outside the Desk format are not listed', !files.some((f) => f.f === 'other/secret.pdf' || f.f === 'desk/notvalid.pdf'));
check('newest first', files.every((f, i) => i === 0 || new Date(files[i - 1].uploadedAt) >= new Date(f.uploadedAt)));

// ── Download ──────────────────────────────────────────────────────────────────
section('download');
const xlsxEntry = files.find((f) => f.name === 'قالب موافقة تأمين.xlsx');
const dl = await call('/api/desk/download?f=' + encodeURIComponent(xlsxEntry.f), { cookie: C });
const dlBytes = Buffer.from(await dl.arrayBuffer());
const cd = dl.headers.get('content-disposition') || '';
const star = decodeURIComponent((/filename\*=UTF-8''(.+)$/.exec(cd) || [])[1] || '');
check('download -> 200 with identical bytes', dl.status === 200 && dlBytes.equals(fx('valid.xlsx')));
check('served as an attachment, never inline', cd.startsWith('attachment;'));
check('Arabic file name preserved in Content-Disposition', star === 'قالب موافقة تأمين.xlsx', star);
check('correct .xlsx Content-Type', dl.headers.get('content-type') === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
const getFile = async (name) => {
  const e = files.find((f) => f.name === name);
  const r = await call('/api/desk/download?f=' + encodeURIComponent(e.f), { cookie: C });
  return { r, bytes: Buffer.from(await r.arrayBuffer()), cd: decodeURIComponent((/filename\*=UTF-8''(.+)$/.exec(r.headers.get('content-disposition') || '') || [])[1] || '') };
};
const xlsDl = await getFile('قالب تأمين قديم.xls');
check('.xls downloads byte-identical', xlsDl.r.status === 200 && xlsDl.bytes.equals(fx('real.xls')));
check('.xls served as application/vnd.ms-excel', xlsDl.r.headers.get('content-type') === 'application/vnd.ms-excel');
check('.xls Arabic name preserved', xlsDl.cd === 'قالب تأمين قديم.xls', xlsDl.cd);
const xlsmDl = await getFile('with-macros.xlsm');
check('.xlsm served as application/vnd.ms-excel.sheet.macroEnabled.12', xlsmDl.r.headers.get('content-type') === 'application/vnd.ms-excel.sheet.macroEnabled.12' && xlsmDl.bytes.equals(fx('macro.xlsm')));
const csvDl = await getFile('excel-ansi.csv');
check('Windows-1256 .csv comes back with its exact bytes as text/csv', csvDl.r.headers.get('content-type') === 'text/csv' && csvDl.bytes.equals(fx('excel-ansi-arabic.csv')));
check('stored MIME types match the type map', mock.calls.filter((c) => c.fn === 'put').every((c) => {
  const ext = c.pathname.split('.').pop();
  return c.options.contentType === ({ xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12', csv: 'text/csv', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', pdf: 'application/pdf', txt: 'text/plain; charset=utf-8' })[ext];
}));
check('nosniff + no-store on the file', dl.headers.get('x-content-type-options') === 'nosniff' && dl.headers.get('cache-control') === 'no-store');
check('download refreshes the session', setCookie(dl).startsWith('__Host-desk=') && !setCookie(dl).includes('Max-Age=0'));
const txtEntry = files.find((f) => f.name === 'نص.txt');
const dlt = await call('/api/desk/download?f=' + encodeURIComponent(txtEntry.f), { cookie: C });
check('Arabic text file round-trips exactly', Buffer.from(await dlt.arrayBuffer()).equals(arabicTxt));
check('no session -> 401', (await call('/api/desk/download?f=' + encodeURIComponent(xlsxEntry.f))).status === 401);
check('cross-site request -> 403', (await call('/api/desk/download?f=' + encodeURIComponent(xlsxEntry.f), { cookie: C, site: 'cross-site' })).status === 403);
for (const bad of ['other/secret.pdf', 'desk/notvalid.pdf', 'desk/../other/secret.pdf', '', 'desk%2F..%2Fx.pdf']) {
  check(`refuses f=${JSON.stringify(bad)} -> 400`, (await call('/api/desk/download?f=' + encodeURIComponent(bad), { cookie: C })).status === 400);
}
check('well-formed but missing file -> 404', (await call('/api/desk/download?f=' + encodeURIComponent('desk/abcdef-12345678.' + Buffer.from('x.pdf').toString('base64url') + '.pdf'), { cookie: C })).status === 404);

// ── Delete ────────────────────────────────────────────────────────────────────
section('delete');
const delCall = (f, opts = {}) => call('/api/desk/delete', {
  method: 'POST', body: JSON.stringify({ f }), headers: { 'content-type': 'application/json' }, cookie: C, ...opts,
});
const victim = files.find((f) => f.name === 'form.pdf');
check('no session -> 401', (await delCall(victim.f, { cookie: null })).status === 401);
check('other-site Origin -> 403', (await delCall(victim.f, { origin: 'https://evil.example' })).status === 403);
check('Sec-Fetch-Site cross-site -> 403', (await delCall(victim.f, { site: 'cross-site' })).status === 403);
check('GET /delete -> 405', (await call('/api/desk/delete', { cookie: C })).status === 405);
check('malformed JSON -> 400', (await call('/api/desk/delete', { method: 'POST', body: '{x', headers: { 'content-type': 'application/json' }, cookie: C })).status === 400);
for (const bad of ['other/secret.pdf', 'desk/notvalid.pdf', 'desk/../other/secret.pdf', '']) {
  check(`refuses to delete f=${JSON.stringify(bad)} -> 400`, (await delCall(bad)).status === 400);
}
check('blobs outside the Desk untouched by refused deletes', mock.store.has('other/secret.pdf') && mock.store.has('desk/notvalid.pdf'));
check('victim still present before the real delete', mock.store.has(victim.f));
const before = mock.store.size;
const d1 = await delCall(victim.f);
check('delete -> 200 and exactly that file removed from storage', d1.status === 200 && !mock.store.has(victim.f) && mock.store.size === before - 1);
check('deleted file no longer listed', !((await (await call('/api/desk/files', { cookie: C })).json()).files.some((f) => f.f === victim.f)));
check('deleted file can no longer be downloaded -> 404', (await call('/api/desk/download?f=' + encodeURIComponent(victim.f), { cookie: C })).status === 404);
check('deleting it again is harmless -> 200', (await delCall(victim.f)).status === 200);
check('delete refreshes the session', setCookie(d1).startsWith('__Host-desk=') && !setCookie(d1).includes('Max-Age=0'));
const gets = mock.calls.filter((c) => c.fn === 'get');
check('every download read storage directly (useCache: false)', gets.length > 0 && gets.every((c) => c.options.useCache === false && c.options.access === 'private'));

// ── Photos ────────────────────────────────────────────────────────────────────
const jpg = fx('photo.jpg');
const png = fx('photo.png');
const heic = fx('photo.heic');
const inStorage = () => [...mock.store.keys()].join('\n');
const writes = () => mock.calls.filter((c) => c.fn === 'put').length; // unchanged = nothing was stored, even briefly
const partsLeft = () => [...mock.store.keys()].filter((p) => p.startsWith('desk-parts/'));
const fetchFile = (f) => call('/api/desk/download?f=' + encodeURIComponent(f), { cookie: C });

section('photos: accepted types');
for (const [name, bytes, mime] of [
  ['نموذج فارغ.jpg', jpg, 'image/jpeg'],
  ['blank form.jpeg', jpg, 'image/jpeg'],
  ['blank form.png', png, 'image/png'],
  ['blank form.webp', fx('photo.webp'), 'image/webp'],
  ['IMG_0001.HEIC', heic, 'image/heic'],
]) {
  const r = await upload(name, bytes, C);
  const { file, error } = await r.json();
  check(`${name} -> 201, stored as ${mime}`, r.status === 201 && file.name === name && mock.store.get(file.f).contentType === mime, error);
  const back = await fetchFile(file?.f || '');
  check(`${name} comes back byte-identical, as an attachment of that type`, back.status === 200
    && Buffer.from(await back.arrayBuffer()).equals(bytes)
    && back.headers.get('content-type') === mime
    && back.headers.get('content-disposition').startsWith('attachment;'), String(back.status));
}
// The same formats as other phones and programs write them.
const startsWithExif = Buffer.concat([jpg.subarray(0, 2), Buffer.from('ffe10008457869660000', 'hex'), jpg.subarray(4 + jpg.readUInt16BE(4))]);
const genericBrandFirst = Buffer.from(heic);
genericBrandFirst.write('mif1', 8, 'latin1'); // "heic" is then only in the list that follows
const tenBit = Buffer.from(heic);
tenBit.write('heix', 8, 'latin1');
tenBit.write('heix', 20, 'latin1');
await accepts('JPEG that starts with Exif data (phones)', 'phone.jpg', startsWithExif);
await accepts('lossless WebP', 'lossless.webp', fx('photo-lossless.webp'));
await accepts('extended WebP', 'extended.webp', fx('photo-extended.webp'));
await accepts('HEIC with a generic main brand', 'generic.heic', genericBrandFirst);
await accepts('10-bit HEIC', 'hdr.heic', tenBit);

section('photos: refused unless the bytes match the extension');
const beforeRefusals = writes();
await rejects('PNG named .jpg', 'photo.jpg', png, 415, 'really a .png');
await rejects('JPEG named .png', 'photo.png', jpg, 415, 'really a .jpg');
await rejects('JPEG named .heic', 'IMG_0002.heic', jpg, 415, 'really a .jpg');
await rejects('WebP named .jpeg', 'photo.jpeg', fx('photo.webp'), 415, 'really a .webp');
await rejects('HEIC named .jpg', 'IMG_0003.jpg', heic, 415, 'really a .heic');
await rejects('AVIF named .heic', 'photo.heic', fx('photo.avif'), 415, 'not a valid .heic');
await rejects('MP4 video named .heic', 'clip.heic', Buffer.from('000000186674797069736f6d0000020069736f6d6d703432', 'hex'), 415, 'not a valid .heic');
await rejects('PDF named .jpg', 'scan.jpg', pdf, 415, 'not a valid .jpg');
await rejects('Excel file named .png', 'sheet.png', fx('valid.xlsx'), 415, 'not a valid .png');
await rejects('Windows program named .webp', 'setup.webp', Buffer.from('MZ\x90\x00\x03\x00binary', 'latin1'), 415, 'not a valid .webp');
await rejects('web page named .jpeg', 'page.jpeg', Buffer.from('<script>alert(1)</script>'), 415, 'not a valid .jpeg');
await rejects('2-byte file named .jpg', 'tiny.jpg', Buffer.from([0xff, 0xd8]), 415);
await rejects('HEIC cut off inside its header', 'cut.heic', heic.subarray(0, 8), 415);
await rejects('empty .jpg', 'empty.jpg', Buffer.alloc(0), 400);
for (const ext of ['pdf', 'docx', 'xlsx', 'xls', 'csv', 'txt']) await rejects(`JPEG named .${ext}`, `photo.${ext}`, jpg, 415);
for (const n of ['a.gif', 'a.bmp', 'a.svg', 'a.tif', 'a.heif', 'a.avif', 'a.jfif', 'a.jpg.exe']) await rejects(`disallowed name ${n}`, n, jpg, 415, 'are allowed');
check('none of these stored anything', writes() === beforeRefusals);

section('photos: up to 10 MB, in parts above 4 MB');
const PART = 4_000_000;
const TEN_MB = 10 * 1024 * 1024;
// A real photo padded to an exact size; decoders ignore what follows the end of the picture.
const padded = (base, size) => Buffer.concat([base, randomBytes(size - base.length)]);
// Sends a file in parts, the way desk.js sends a large photo.
async function inParts(name, bytes) {
  const headers = { 'x-desk-size': String(bytes.length) };
  let status, body;
  for (let start = 0, part = 1; start < bytes.length; start += PART, part++) {
    const r = await upload(name, bytes.subarray(start, start + PART), C, { headers: { ...headers, 'x-desk-part': String(part) } });
    status = r.status;
    body = await r.json();
    if (status !== 202) break;
    headers['x-desk-upload'] = body.upload;
  }
  return { status, ...body };
}
check('4,000,000 bytes: one request -> 201', (await upload('one request.jpg', padded(jpg, PART), C)).status === 201);
for (const [label, name, bytes] of [
  ['4,000,001 bytes: 2 parts', 'just over.jpg', padded(jpg, PART + 1)],
  ['8,000,000 bytes: 2 full parts', 'two full parts.png', padded(png, 2 * PART)],
  ['10 MB exactly: 3 parts', 'largest.heic', padded(heic, TEN_MB)],
]) {
  const r = await inParts(name, bytes);
  const back = r.status === 201 ? Buffer.from(await (await fetchFile(r.file.f)).arrayBuffer()) : Buffer.alloc(0);
  check(`${label} -> 201, byte-identical, no parts left in storage`, r.status === 201 && r.file.size === bytes.length && back.equals(bytes) && partsLeft().length === 0, `${r.status} ${r.error || ''}`);
}
const partPuts = mock.calls.filter((c) => c.fn === 'put' && c.pathname.startsWith('desk-parts/'));
const filePuts = mock.calls.filter((c) => c.fn === 'put' && c.pathname.startsWith('desk/'));
check('every part is stored privately and expires by itself', partPuts.length === 4 && partPuts.every((c) => c.options.access === 'private' && c.options.ttlDays === 1), String(partPuts.length));
check('a finished file is private and never expires', filePuts.every((c) => c.options.access === 'private' && c.options.ttlDays === undefined));

const beforeParts = writes();
const tooBig = await inParts('too big.jpg', padded(jpg, TEN_MB + 1));
check('10 MB + 1 byte -> 413', tooBig.status === 413 && tooBig.error.includes('10 MB'), `${tooBig.status} ${tooBig.error}`);
for (const [name, start] of [['big.pdf', pdf], ['big.docx', fx('valid.docx')], ['big.xlsx', fx('valid.xlsx')], ['big.xlsm', fx('plain.xlsm')], ['big.xls', fx('real.xls')]]) {
  const r = await inParts(name, padded(start, PART + 1));
  check(`${name} keeps its 4 MB limit: parts -> 413`, r.status === 413 && r.error.includes('4 MB'), `${r.status} ${r.error}`);
}
for (const name of ['big.csv', 'big.txt']) {
  const r = await inParts(name, Buffer.alloc(PART + 1, 'a'));
  check(`${name} keeps its 4 MB limit: parts -> 413`, r.status === 413 && r.error.includes('4 MB'), `${r.status} ${r.error}`);
}
const notPhoto = await inParts('not a photo.jpg', padded(pdf, PART + 1));
check('large PDF named .jpg is refused at its first part -> 415', notPhoto.status === 415 && writes() === beforeParts, `${notPhoto.status} ${notPhoto.error}`);
check('none of these stored anything', writes() === beforeParts);

section('photos: parts that do not add up');
const two = padded(jpg, PART + 10);
const sendPart = (part, bytes, headers = {}, { name = 'p.jpg', cookie = C, ...opts } = {}) =>
  upload(name, bytes, cookie, { ...opts, headers: { 'x-desk-size': String(two.length), 'x-desk-part': String(part), ...headers } });
const first = two.subarray(0, PART);
const last = two.subarray(PART);
check('no session -> 401', (await sendPart(1, first, {}, { cookie: null })).status === 401);
check('other-site Origin -> 403', (await sendPart(1, first, {}, { origin: 'https://evil.example' })).status === 403);
for (const [label, ...args] of [
  ['part 0', 0, first],
  ['part 3 of 2', 3, last, { 'x-desk-upload': 'abcdef-12345678' }],
  ['part "x"', 'x', first],
  ['no total size', 1, first, { 'x-desk-size': '' }],
  ['a total size that needs no parts', 1, jpg, { 'x-desk-size': String(jpg.length) }],
  ['a first part that is too short', 1, first.subarray(0, 1000)],
  ['a last part of the wrong length', 2, last.subarray(1), { 'x-desk-upload': 'abcdef-12345678' }],
  ['a last part without its upload id', 2, last],
  ['a last part with an unknown upload id', 2, last, { 'x-desk-upload': 'abcdef-12345678' }],
  ['an upload id with path characters', 2, last, { 'x-desk-upload': '../desk/abcdef-12345678' }],
]) {
  const r = await sendPart(...args);
  check(`${label} -> 400`, r.status === 400, String(r.status));
}
check('none of these stored anything', writes() === beforeParts);
check('an upload id with path characters never reaches storage', !mock.calls.some((c) => c.pathname?.includes('..')));

const beforeGaps = inStorage();
const three = padded(heic, TEN_MB);
const open = await (await sendPart(1, three.subarray(0, PART), { 'x-desk-size': String(TEN_MB) }, { name: 'gap.heic' })).json();
const [waiting] = partsLeft();
check('a waiting part is not in the file list', !!waiting && !(await (await call('/api/desk/files', { cookie: C })).json()).files.some((f) => f.f === waiting || f.name === 'gap.heic'));
check('a waiting part cannot be downloaded or deleted as a file -> 400', (await fetchFile(waiting)).status === 400 && (await delCall(waiting)).status === 400 && mock.store.has(waiting));
const gap = await sendPart(3, three.subarray(2 * PART), { 'x-desk-size': String(TEN_MB), 'x-desk-upload': open.upload }, { name: 'gap.heic' });
check('last part sent while part 2 is missing -> 400, no file stored', gap.status === 400 && ![...mock.store.keys()].some((p) => p.includes(Buffer.from('gap.heic').toString('base64url'))));
mock.store.delete(waiting);

const swapped = await (await sendPart(1, padded(png, PART), {}, { name: 'a.png' })).json();
const joined = await sendPart(2, last, { 'x-desk-upload': swapped.upload }, { name: 'a.jpg' });
check('the joined photo is checked again: .png parts finished as .jpg -> 415', joined.status === 415 && (await joined.json()).error.includes('really a .png'));
check('and nothing is left behind', inStorage() === beforeGaps);

mock.faults.del = true;
const kept = await inParts('kept.jpg', two);
mock.faults.del = false;
check('a photo is still stored if clearing its parts fails -> 201', kept.status === 201 && mock.store.get(kept.file.f).bytes.equals(two));

// ── Page ──────────────────────────────────────────────────────────────────────
section('the page and the server agree');
const page = readFileSync(new URL('desk.html', REPO), 'utf8');
const script = readFileSync(new URL('desk.js', REPO), 'utf8');
const server = readFileSync(new URL('api/desk/[op].js', REPO), 'utf8');
const same = (a, b) => [...a].sort().join() === [...b].sort().join();
const words = (text, re) => [...text.matchAll(re)].map((m) => m[1]);
const refusal = (await (await upload('a.exe', jpg, C)).json()).error;
const serverTypes = words(refusal, /\.([a-z]+)/g);
const accept = /<input id="file"[^>]* accept="([^"]+)"/.exec(page)[1].split(',');
const pageTypes = words(script, /const (?:ALLOWED|PHOTOS) = \[([^\]]+)\]/g).flatMap((list) => words(list, /'(\w+)'/g));
const storedMimes = new Set(mock.calls.filter((c) => c.fn === 'put' && c.pathname.startsWith('desk/')).map((c) => c.options.contentType.split(';')[0]));
check('12 types, the same in the file picker, desk.js and the server', serverTypes.length === 12 && same(serverTypes, pageTypes) && same(serverTypes, accept.filter((a) => a[0] === '.').map((a) => a.slice(1))), [serverTypes, pageTypes, accept].join(' | '));
check('the file picker lists the MIME type of every one of them', same(storedMimes, accept.filter((a) => a[0] !== '.')), [...storedMimes].join());
for (const limit of ['4_000_000;', '10 * 1024 * 1024;']) check(`both use the limit ${limit.slice(0, -1)}`, script.includes(limit) && server.includes(limit));

// ── Sign out, routing, headers ───────────────────────────────────────────────
section('sign out, routing, headers');
check('sign out from another site -> 403', (await call('/api/desk/logout', { method: 'POST', body: '{}', origin: 'https://evil.example' })).status === 403);
const lo = await call('/api/desk/logout', { method: 'POST', body: '{}', cookie: C });
check('sign out -> 200 and cookie cleared', lo.status === 200 && setCookie(lo) === '__Host-desk=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0');
check('unknown route -> 404', (await call('/api/desk/admin', { cookie: C })).status === 404);
check('POST /files -> 405', (await call('/api/desk/files', { method: 'POST', body: '{}', cookie: C })).status === 405);
check('every response: Cache-Control no-store', seen.every((s) => s.cc === 'no-store'), JSON.stringify(seen.filter((s) => s.cc !== 'no-store').slice(0, 3)));
check('every response: X-Robots-Tag noindex', seen.every((s) => s.robots === 'noindex, nofollow'));

console.log(`\n${passed} passed, ${failed.length} failed` + (failed.length ? ':\n  - ' + failed.join('\n  - ') : ''));
process.exitCode = failed.length ? 1 : 0; // process.exit() here hung about 1 run in 100 on Windows
