// A Desk on this PC, for trying an upload by hand before anything is deployed:
//
//   node tests/desk/serve.mjs     then open http://localhost:4789/
//
// It serves the real desk.html/js/css and runs the real api/desk/[op].js, except that:
//   - files are kept in memory: nothing leaves this PC, and they are gone when this stops;
//   - opening http://localhost:4789/ signs you in, with throwaway secrets made at start-up;
//   - it refuses requests over 4.5 MB itself, as Vercel does before the function runs.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { PLATFORM_LIMIT, REPO, sessionCookie, throwawaySecrets } from './helpers.mjs';

const PORT = 4789;
const secrets = throwawaySecrets('not used: opening / signs you in');
Object.assign(process.env, secrets);
const { default: desk } = await import(new URL('api/desk/[op].js', REPO).href);

const STATIC = {
  '/desk.html': 'text/html; charset=utf-8',
  '/desk.js': 'text/javascript; charset=utf-8',
  '/desk.css': 'text/css; charset=utf-8',
  '/favicon.ico': 'image/x-icon',
};

async function handle(req, res) {
  const { pathname, search } = new URL(req.url, `http://localhost:${PORT}`);

  if (pathname === '/') {
    const now = Math.floor(Date.now() / 1000);
    const cookie = sessionCookie({ v: 1, iat: now, lat: now }, secrets.DESK_SESSION_SECRET);
    res.writeHead(302, { Location: '/desk.html', 'Set-Cookie': `${cookie}; Path=/; HttpOnly; Secure; SameSite=Strict` });
    return res.end();
  }

  if (STATIC[pathname]) {
    res.writeHead(200, { 'Content-Type': STATIC[pathname], 'Cache-Control': 'no-store' });
    return res.end(await readFile(new URL('.' + pathname, REPO)));
  }

  if (!pathname.startsWith('/api/desk/')) {
    res.writeHead(404);
    return res.end('not found');
  }

  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const log = (status) => console.log(req.method, pathname, body.length ? `${body.length.toLocaleString('en')} bytes` : '', '->', status);
  if (body.length > PLATFORM_LIMIT) {
    log('413 (over the 4.5 MB Vercel accepts)');
    res.writeHead(413);
    return res.end('FUNCTION_PAYLOAD_TOO_LARGE');
  }

  // The live site is HTTPS, so the function expects an https Origin.
  const headers = new Headers(req.headers);
  if (headers.get('origin') === `http://localhost:${PORT}`) headers.set('origin', `https://localhost:${PORT}`);
  const hasBody = !['GET', 'HEAD'].includes(req.method);
  const answer = await desk.fetch(new Request(`https://localhost:${PORT}${pathname}${search}`, {
    method: req.method, headers, body: hasBody ? body : undefined,
  }));
  log(answer.status);
  res.statusCode = answer.status;
  answer.headers.forEach((value, name) => { if (name !== 'set-cookie') res.setHeader(name, value); });
  res.setHeader('set-cookie', answer.headers.getSetCookie());
  return res.end(Buffer.from(await answer.arrayBuffer()));
}

http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error(err);
    res.statusCode = 500;
    res.end('error');
  });
}).listen(PORT, 'localhost', () => {
  console.log(`Local Desk: open http://localhost:${PORT}/   (Ctrl+C stops it; files are kept in memory only)`);
});
