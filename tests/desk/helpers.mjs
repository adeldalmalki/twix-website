// Shared by run-tests.mjs and serve.mjs. Importing this replaces the Blob storage SDK with
// the in-memory mock, so nothing here can reach the real store. It must be imported before
// api/desk/[op].js, which is why both scripts load that file with a dynamic import.
import { registerHooks } from 'node:module';
import { createHmac, randomBytes, scryptSync } from 'node:crypto';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== '@vercel/blob') return next(specifier, context);
    return { url: new URL('./mock-blob.mjs', import.meta.url).href, shortCircuit: true };
  },
});

export const REPO = new URL('../../', import.meta.url);

// Vercel refuses a larger request before the function ever sees it.
export const PLATFORM_LIMIT = 4_500_000;

// Made fresh on every run. The live secrets exist only in Vercel and are never used here.
export function throwawaySecrets(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(password.normalize('NFC'), salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return {
    DESK_PASSWORD_HASH: ['scrypt', 32768, 8, 1, salt.toString('base64url'), hash.toString('base64url')].join('$'),
    DESK_SESSION_SECRET: randomBytes(32).toString('base64url'),
    DESK_TOTP_SECRET: Array.from(randomBytes(32), (b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[b % 32]).join(''),
  };
}

export function sessionCookie(data, secret) {
  const payload = Buffer.from(JSON.stringify(data)).toString('base64url');
  const mac = createHmac('sha256', Buffer.from(secret, 'base64url')).update(payload).digest('base64url');
  return '__Host-desk=' + payload + '.' + mac;
}
