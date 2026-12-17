// Private "Desk" file area for twixdigital.com — owner-only upload and download.
//
// Routes (one function, the last path segment picks the operation):
//   POST /api/desk/login     { password, code } -> sets session cookie
//   POST /api/desk/logout                       -> clears session cookie
//   GET  /api/desk/session                      -> 200 if signed in (refreshes idle timer)
//   GET  /api/desk/files                        -> list of stored files
//   POST /api/desk/upload    raw file body, X-Desk-Filename header
//                            (.xls .xlsx .xlsm .csv .docx .pdf .txt, max 4 MB;
//                            photos .jpg .jpeg .png .webp .heic, max 10 MB: above
//                            4 MB they come in parts, see uploadPart())
//   GET  /api/desk/download?f=<pathname>        -> streams the file as an attachment
//   POST /api/desk/delete    { f: <pathname> }  -> removes the file from storage
//
// The page deletes a file itself once the browser confirms it was saved to disk;
// the server cannot know that, so it only offers the delete call.
//
// Sign-in = password (scrypt hash) + 6-digit authenticator code (RFC 6238 TOTP).
// Session = HMAC-signed __Host- cookie: 15 min idle, 8 h absolute maximum.
// Files live in a PRIVATE Vercel Blob store; the only way to read one is through
// this function after the session check. Nothing secret is stored in this file:
// DESK_PASSWORD_HASH, DESK_SESSION_SECRET and DESK_TOTP_SECRET come from the
// environment, and the Blob store authenticates through Vercel OIDC.
// If any secret is missing or malformed, every route answers 503 (fail closed).

import { put, list, get, del } from '@vercel/blob';
import { scrypt as scryptCb, randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);

const COOKIE = '__Host-desk';
const IDLE_SECONDS = 15 * 60;
const MAX_SESSION_SECONDS = 8 * 60 * 60;
const MAX_UPLOAD_BYTES = 4_000_000; // Vercel caps function request bodies at 4.5 MB
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const PREFIX = 'desk/';
const PART_PREFIX = 'desk-parts/'; // not under PREFIX: a part is never listed, served or deletable as a file
const FAIL_DELAY_MS = 1000;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_MAX_FAILS = 5;

// Accepted extensions and the MIME type each file is stored and served with.
// The browser's own reported type is not trusted (Windows reports .csv as
// application/vnd.ms-excel, for example); contentProblem() checks the bytes instead.
const TYPES = {
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
  csv: 'text/csv',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
};
const isPhoto = (ext) => TYPES[ext].startsWith('image/');

// desk/<id>.<base64url original name>.<ext> — ASCII-only pathnames.
const PATH_RE = /^desk\/([0-9a-z]{6,12}-[0-9a-z]{8})\.([A-Za-z0-9_-]{1,700})\.(xls|xlsx|xlsm|csv|docx|pdf|txt|jpg|jpeg|png|webp|heic)$/;
const ID_RE = /^[0-9a-z]{6,12}-[0-9a-z]{8}$/;
const ALLOWED_TEXT = 'Only .xls, .xlsx, .xlsm, .csv, .docx, .pdf, .txt, .jpg, .jpeg, .png, .webp and .heic files are allowed.';
const CFB_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]); // Excel 97-2003 container
const XLS_STREAMS = [Buffer.from('Workbook', 'utf16le'), Buffer.from('Book', 'utf16le')];
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const HEIC_BRANDS = ['heic', 'heix', 'heim', 'heis']; // still images coded with HEVC

const BASE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
};

// Per-instance memory. Defence in depth only — the Vercel WAF rule on
// /api/desk/login is the shared rate limit.
const failures = new Map(); // ip -> { count, first }
let lastTotpStep = -1;      // blocks re-use of an already-used code on this instance

export default {
  async fetch(request) {
    try {
      return await route(request);
    } catch (err) {
      console.error('desk: unhandled error:', err && err.name, err && err.message);
      return json(500, { error: 'Server error.' });
    }
  },
};

async function route(request) {
  const url = new URL(request.url);
  const op = url.pathname.replace(/\/+$/, '').split('/').pop();
  const cfg = loadConfig();
  if (!cfg) return json(503, { error: 'Desk is not configured.' });

  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  const method = request.method;

  switch (op) {
    case 'login':
      return method === 'POST' ? login(request, cfg, now) : notAllowed('POST');
    case 'logout':
      return method === 'POST' ? logout(request) : notAllowed('POST');
    case 'session':
      if (method !== 'GET') return notAllowed('GET');
      return withSession(request, cfg, nowSec, (s, cookies) =>
        json(200, { ok: true, idleSeconds: IDLE_SECONDS, maxSeconds: MAX_SESSION_SECONDS, signedInAt: s.iat }, cookies));
    case 'files':
      if (method !== 'GET') return notAllowed('GET');
      return withSession(request, cfg, nowSec, (_s, cookies) => listFiles(cookies));
    case 'upload':
      if (method !== 'POST') return notAllowed('POST');
      if (!sameOrigin(request)) return json(403, { error: 'Forbidden.' });
      return withSession(request, cfg, nowSec, (_s, cookies) => upload(request, cookies));
    case 'download':
      if (method !== 'GET') return notAllowed('GET');
      if (request.headers.get('sec-fetch-site') === 'cross-site') return json(403, { error: 'Forbidden.' });
      return withSession(request, cfg, nowSec, (_s, cookies) => download(url, cookies));
    case 'delete':
      if (method !== 'POST') return notAllowed('POST');
      if (!sameOrigin(request)) return json(403, { error: 'Forbidden.' });
      return withSession(request, cfg, nowSec, (_s, cookies) => remove(request, cookies));
    default:
      return json(404, { error: 'Not found.' });
  }
}

// ── Configuration (from environment; fail closed) ─────────────────────────────

function loadConfig() {
  const pw = process.env.DESK_PASSWORD_HASH;
  const sess = process.env.DESK_SESSION_SECRET;
  const totp = process.env.DESK_TOTP_SECRET;
  if (!pw || !sess || !totp) return null;

  const parts = pw.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const N = Number(parts[1]), r = Number(parts[2]), p = Number(parts[3]);
  const powerOfTwo = Number.isInteger(N) && N >= 16384 && N <= 1048576 && (N & (N - 1)) === 0;
  if (!powerOfTwo || !Number.isInteger(r) || r < 1 || r > 16 || !Number.isInteger(p) || p < 1 || p > 4) return null;
  const salt = Buffer.from(parts[4], 'base64url');
  const hash = Buffer.from(parts[5], 'base64url');
  const sessKey = Buffer.from(sess, 'base64url');
  const totpKey = base32Decode(totp);
  if (salt.length < 16 || hash.length < 32 || sessKey.length < 32 || !totpKey || totpKey.length < 16) return null;

  return { N, r, p, salt, hash, sessKey, totpKey };
}

// ── Sign-in ───────────────────────────────────────────────────────────────────

async function login(request, cfg, now) {
  if (!sameOrigin(request)) return json(403, { error: 'Forbidden.' });
  const ip = clientIp(request);
  if (isLimited(ip, now)) return json(429, { error: 'Too many attempts. Try again later.' });

  let body = null;
  try { body = await request.json(); } catch { body = null; }
  const password = body && typeof body.password === 'string' ? body.password : '';
  const code = body && typeof body.code === 'string' ? body.code.trim() : '';
  const shapeOk = password.length > 0 && password.length <= 256 && /^\d{6}$/.test(code);

  // Both factors are always evaluated so timing does not reveal which one failed.
  const passwordOk = await verifyPassword(cfg, shapeOk ? password : 'x');
  const step = shapeOk ? matchTotp(cfg.totpKey, code, now) : -1;

  if (shapeOk && passwordOk && step >= 0) {
    lastTotpStep = step;
    failures.delete(ip);
    const nowSec = Math.floor(now / 1000);
    return json(200, { ok: true }, [sessionCookie(cfg, nowSec, nowSec)]);
  }

  noteFailure(ip, now);
  await sleep(FAIL_DELAY_MS);
  return json(401, { error: 'Sign-in failed.' });
}

function logout(request) {
  if (!sameOrigin(request)) return json(403, { error: 'Forbidden.' });
  return json(200, { ok: true }, [clearCookie()]);
}

async function verifyPassword(cfg, password) {
  const derived = await scrypt(password.normalize('NFC'), cfg.salt, cfg.hash.length, {
    N: cfg.N, r: cfg.r, p: cfg.p, maxmem: 256 * cfg.N * cfg.r * cfg.p,
  });
  return derived.length === cfg.hash.length && timingSafeEqual(derived, cfg.hash);
}

// RFC 6238 TOTP (HMAC-SHA1, 6 digits, 30 s steps), accepting one step of clock drift.
function hotp(key, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', key).update(msg).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(bin % 1_000_000).padStart(6, '0');
}

function matchTotp(key, code, nowMs) {
  const step = Math.floor(nowMs / 1000 / 30);
  let matched = -1;
  for (const s of [step - 1, step, step + 1]) {
    if (safeEqual(hotp(key, s), code) && s > lastTotpStep) matched = s;
  }
  return matched;
}

function base32Decode(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(input).toUpperCase().replace(/[\s=]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) return null;
    value = ((value << 5) | idx) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

// ── Session cookie ────────────────────────────────────────────────────────────

function signToken(cfg, data) {
  const payload = Buffer.from(JSON.stringify(data)).toString('base64url');
  const mac = createHmac('sha256', cfg.sessKey).update(payload).digest('base64url');
  return payload + '.' + mac;
}

function readSession(cfg, request, nowSec) {
  const token = getCookie(request, COOKIE);
  if (!token) return null;
  const dot = token.indexOf('.');
  if (dot < 1) return null;
  const payload = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  const expected = createHmac('sha256', cfg.sessKey).update(payload).digest('base64url');
  if (!safeEqual(mac, expected)) return null;

  let data;
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
  if (!data || data.v !== 1 || !Number.isInteger(data.iat) || !Number.isInteger(data.lat)) return null;
  if (data.iat > nowSec + 60 || data.lat > nowSec + 60 || data.lat < data.iat) return null;
  if (nowSec - data.lat > IDLE_SECONDS) return null;
  if (nowSec - data.iat > MAX_SESSION_SECONDS) return null;
  return data;
}

function sessionCookie(cfg, iat, nowSec) {
  const token = signToken(cfg, { v: 1, iat, lat: nowSec });
  const maxAge = Math.max(0, Math.min(IDLE_SECONDS, MAX_SESSION_SECONDS - (nowSec - iat)));
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

function clearCookie() {
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

async function withSession(request, cfg, nowSec, handler) {
  const session = readSession(cfg, request, nowSec);
  if (!session) return json(401, { error: 'Not signed in.' }, [clearCookie()]);
  return handler(session, [sessionCookie(cfg, session.iat, nowSec)]);
}

function getCookie(request, name) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

// ── Files ─────────────────────────────────────────────────────────────────────

async function listFiles(cookies) {
  const files = [];
  let cursor;
  for (let page = 0; page < 10; page++) {
    const res = await list({ prefix: PREFIX, limit: 1000, cursor });
    for (const b of res.blobs) {
      const parsed = parsePathname(b.pathname);
      if (parsed) files.push({ f: b.pathname, name: parsed.name, ext: parsed.ext, size: b.size, uploadedAt: b.uploadedAt });
    }
    if (!res.hasMore) break;
    cursor = res.cursor;
  }
  files.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));
  return json(200, { files }, cookies);
}

async function upload(request, cookies) {
  const declared = Number(request.headers.get('content-length') || '0');
  if (declared > MAX_UPLOAD_BYTES) return json(413, { error: 'File is larger than 4 MB.' }, cookies);

  let rawName = '';
  try { rawName = decodeURIComponent(request.headers.get('x-desk-filename') || ''); } catch { rawName = ''; }
  const name = cleanName(rawName);
  const ext = extOf(name);
  if (!name || !TYPES[ext]) {
    return json(415, { error: ALLOWED_TEXT }, cookies);
  }

  const body = await request.arrayBuffer();
  const buf = Buffer.from(body);
  if (buf.length === 0) return json(400, { error: 'The file is empty.' }, cookies);
  if (buf.length > MAX_UPLOAD_BYTES) return json(413, { error: 'File is larger than 4 MB.' }, cookies);

  if (request.headers.has('x-desk-part')) return uploadPart(request, name, ext, body, cookies);
  return storeFile(name, ext, body, cookies);
}

// Every upload ends here, whole or joined from parts: check the bytes, then store the file.
async function storeFile(name, ext, body, cookies) {
  const problem = contentProblem(ext, Buffer.from(body));
  if (problem) return json(415, { error: problem }, cookies);

  const pathname = `${PREFIX}${newId()}.${Buffer.from(name, 'utf8').toString('base64url')}.${ext}`;
  await put(pathname, body, { access: 'private', contentType: TYPES[ext], addRandomSuffix: false });
  return json(201, { ok: true, file: { f: pathname, name, ext, size: body.byteLength } }, cookies);
}

// A photo over MAX_UPLOAD_BYTES comes as 2 or 3 requests, each small enough for Vercel:
//   X-Desk-Size    size of the whole photo
//   X-Desk-Part    1, 2, 3 (every part but the last is exactly MAX_UPLOAD_BYTES long)
//   X-Desk-Upload  the id answered to part 1, sent with the parts after it
// Earlier parts wait in the private store; the last one joins them, and the whole photo
// then goes through storeFile() like any other file. Only photos may use this.
async function uploadPart(request, name, ext, body, cookies) {
  if (!isPhoto(ext)) return json(413, { error: 'File is larger than 4 MB.' }, cookies);
  const size = Number(request.headers.get('x-desk-size'));
  const part = Number(request.headers.get('x-desk-part'));
  if (size > MAX_PHOTO_BYTES) return json(413, { error: 'Photo is larger than 10 MB.' }, cookies);

  const parts = Math.ceil(size / MAX_UPLOAD_BYTES);
  const expected = part < parts ? MAX_UPLOAD_BYTES : size - (parts - 1) * MAX_UPLOAD_BYTES;
  const id = part === 1 ? newId() : request.headers.get('x-desk-upload') || '';
  const incomplete = () => json(400, { error: 'The photo did not arrive complete. Try again.' }, cookies);
  if (!Number.isInteger(size) || !Number.isInteger(part) || parts < 2 || part < 1 || part > parts
    || body.byteLength !== expected || !ID_RE.test(id)) return incomplete();

  if (part < parts) {
    // The signature is in the first bytes, so anything that is not a photo is refused before it is stored.
    const problem = part === 1 ? contentProblem(ext, Buffer.from(body)) : null;
    if (problem) return json(415, { error: problem }, cookies);
    // ttlDays: if the upload is abandoned, storage deletes the part by itself.
    await put(partPath(id, part), body, { access: 'private', contentType: 'application/octet-stream', addRandomSuffix: false, ttlDays: 1 });
    return json(202, { ok: true, upload: id }, cookies);
  }

  const paths = [];
  for (let n = 1; n < parts; n++) paths.push(partPath(id, n));
  const earlier = await Promise.all(paths.map(readPart));
  if (earlier.some((p) => !p || p.byteLength !== MAX_UPLOAD_BYTES)) return incomplete();

  const photo = new Uint8Array(size);
  [...earlier, body].forEach((p, i) => photo.set(new Uint8Array(p), i * MAX_UPLOAD_BYTES));
  await del(paths).catch(() => {}); // no longer needed; ttlDays clears them if this fails
  return storeFile(name, ext, photo.buffer, cookies);
}

function partPath(id, n) {
  return `${PART_PREFIX}${id}.${n}`;
}

async function readPart(pathname) {
  const result = await get(pathname, { access: 'private', useCache: false });
  if (!result || result.statusCode !== 200 || !result.stream) return null;
  return new Response(result.stream).arrayBuffer();
}

async function download(url, cookies) {
  const f = url.searchParams.get('f') || '';
  const parsed = parsePathname(f);
  if (!parsed) return json(400, { error: 'Bad file reference.' }, cookies);

  // useCache: false reads from storage itself, so a deleted file can never be
  // served from Vercel's cache (which may keep it for up to a minute).
  const result = await get(f, { access: 'private', useCache: false });
  if (!result || result.statusCode !== 200 || !result.stream) return json(404, { error: 'File not found.' }, cookies);

  const headers = new Headers(BASE_HEADERS);
  headers.set('Content-Type', TYPES[parsed.ext]);
  headers.set('Content-Disposition', contentDisposition(parsed.name));
  if (result.blob && Number.isInteger(result.blob.size)) headers.set('Content-Length', String(result.blob.size));
  for (const c of cookies) headers.append('Set-Cookie', c);
  return new Response(result.stream, { status: 200, headers });
}

async function remove(request, cookies) {
  let body = null;
  try { body = await request.json(); } catch { body = null; }
  const f = body && typeof body.f === 'string' ? body.f : '';
  if (!parsePathname(f)) return json(400, { error: 'Bad file reference.' }, cookies);
  await del(f); // succeeds quietly if the file is already gone
  return json(200, { ok: true }, cookies);
}

// Checks the bytes, not just the name. OOXML files are ZIPs whose entry names
// are stored uncompressed, so the markers below are visible in the raw bytes.
function contentProblem(ext, buf) {
  if (ext === 'pdf') {
    return buf.subarray(0, 1024).includes('%PDF-') ? null : 'This is not a valid PDF file.';
  }
  if (ext === 'xlsx' || ext === 'xlsm' || ext === 'docx') {
    const isZip = buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
    const marker = ext === 'docx' ? 'word/document' : 'xl/workbook';
    if (!isZip || !buf.includes('[Content_Types].xml') || !buf.includes(marker)) return `This is not a valid .${ext} file.`;
    if (ext !== 'xlsm' && buf.includes('vbaProject.bin')) {
      return ext === 'xlsx' ? 'This workbook contains macros. Upload it as .xlsm.' : 'Files containing macros are not allowed.';
    }
    return null;
  }
  if (ext === 'xls') {
    // A real Excel 97-2003 file: the OLE container with a Workbook (or older Book) stream.
    // That rules out other OLE files renamed .xls (Word .doc, installers).
    if (buf.subarray(0, 8).equals(CFB_MAGIC)) {
      return XLS_STREAMS.some((s) => buf.includes(s)) ? null : 'This is not a valid .xls file.';
    }
    // Many systems export "Excel" files that are really Excel-2003 XML or an HTML table
    // named .xls; Excel opens them, so they are accepted too. Nothing else is.
    if (!hasUtf16Bom(buf) && buf.includes(0)) return 'This is not a valid .xls file.';
    const head = decodeText(buf.subarray(0, 262144));
    return /urn:schemas-microsoft-com:office:(spreadsheet|excel)|<table[\s>]/i.test(head) ? null : 'This is not a valid .xls file.';
  }
  if (ext === 'txt' || ext === 'csv') {
    if (hasUtf16Bom(buf)) return null;
    if (buf.includes(0)) return 'This does not look like a plain text file.';
    if (ext === 'csv') return null; // Excel saves CSV in the PC's own code page (e.g. Windows-1256), not UTF-8
    try { new TextDecoder('utf-8', { fatal: true }).decode(buf); return null; } catch { return 'Text files must be saved as UTF-8.'; }
  }
  if (isPhoto(ext)) {
    const actual = photoType(buf);
    if (actual === TYPES[ext]) return null;
    if (!actual) return `This is not a valid .${ext} photo.`;
    const real = actual === 'image/jpeg' ? 'jpg' : actual.slice('image/'.length);
    return `This is really a .${real} photo. Rename it to .${real} and try again.`;
  }
  return 'File type not allowed.';
}

// The MIME type of a photo according to its bytes, whatever the file is called.
function photoType(buf) {
  const ascii = (from, to) => buf.toString('latin1', from, to);
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(PNG_MAGIC) && ascii(12, 16) === 'IHDR') return 'image/png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 15) === 'WEBPVP8') return 'image/webp';
  // HEIC, AVIF, MP4 and MOV all open with an "ftyp" box; the brands listed in it tell them
  // apart: one at byte 8, a version number at byte 12, then more brands to the end of the box.
  if (ascii(4, 8) === 'ftyp') {
    const end = Math.min(buf.readUInt32BE(0), 256);
    for (let i = 8; i + 4 <= end; i += 4) {
      if (i !== 12 && HEIC_BRANDS.includes(ascii(i, i + 4))) return 'image/heic';
    }
  }
  return null;
}

function hasUtf16Bom(buf) {
  return buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff));
}

function decodeText(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  return new TextDecoder('utf-8').decode(buf); // lenient: only searching for markers
}

function parsePathname(p) {
  const m = PATH_RE.exec(p);
  if (!m) return null;
  const name = cleanName(Buffer.from(m[2], 'base64url').toString('utf8'));
  if (!name || extOf(name) !== m[3]) return null;
  return { name, ext: m[3] };
}

// Strips control characters and bidi overrides (used to disguise extensions),
// replaces path/reserved characters, and caps the length while keeping the extension.
function cleanName(input) {
  let n = String(input).normalize('NFC')
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(n);
  if (chars.length > 120) {
    const ext = extOf(n);
    const keep = 120 - (ext ? ext.length + 1 : 0);
    n = chars.slice(0, keep).join('').trim() + (ext ? '.' + ext : '');
  }
  return n;
}

function extOf(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name);
  return m ? m[1].toLowerCase() : '';
}

function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// ── Request guards, rate limit, helpers ──────────────────────────────────────

function sameOrigin(request) {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return false;
  const origin = request.headers.get('origin');
  if (!origin) return false;
  const hosts = [request.headers.get('host'), request.headers.get('x-forwarded-host')].filter(Boolean);
  return hosts.some((h) => origin === 'https://' + h);
}

function clientIp(request) {
  return request.headers.get('x-real-ip')
    || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || 'unknown';
}

function isLimited(ip, now) {
  const f = failures.get(ip);
  if (!f) return false;
  if (now - f.first > RATE_WINDOW_MS) { failures.delete(ip); return false; }
  return f.count >= RATE_MAX_FAILS;
}

function noteFailure(ip, now) {
  if (failures.size > 5000) failures.clear();
  const f = failures.get(ip);
  if (!f || now - f.first > RATE_WINDOW_MS) failures.set(ip, { count: 1, first: now });
  else f.count += 1;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

function newId() {
  return Date.now().toString(36) + '-' + randomId(8);
}

function randomId(len) {
  return Array.from(randomBytes(len), (b) => (b % 36).toString(36)).join('');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function notAllowed(allow) {
  return json(405, { error: 'Method not allowed.' }, [], { Allow: allow });
}

function json(status, body, cookies = [], extra = {}) {
  const headers = new Headers(BASE_HEADERS);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  for (const c of cookies) headers.append('Set-Cookie', c);
  return new Response(JSON.stringify(body), { status, headers });
}
