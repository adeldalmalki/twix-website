// In-memory stand-in for @vercel/blob. Strict on purpose: it refuses anything
// that is not a private-store call, and only accepts the body types Vercel documents.
export const store = new Map(); // pathname -> { bytes, contentType, uploadedAt, access }
export const calls = [];
export const faults = { del: false }; // set to true to make del() fail

function toBytes(body) {
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (typeof body === 'string') return Buffer.from(body);
  throw new Error('mock: unsupported body type (must be ArrayBuffer or string): ' + Object.prototype.toString.call(body));
}

export async function put(pathname, body, options = {}) {
  calls.push({ fn: 'put', pathname, options });
  if (options.access !== 'private') throw new Error('mock: put without access: "private"');
  if (store.has(pathname) && !options.allowOverwrite) throw new Error('mock: blob already exists');
  const bytes = toBytes(body);
  const uploadedAt = new Date(Date.now() + store.size); // strictly increasing for sort tests
  store.set(pathname, { bytes, contentType: options.contentType, uploadedAt, access: options.access });
  return { pathname, contentType: options.contentType, url: 'https://store.private.blob.vercel-storage.com/' + pathname };
}

export async function list(options = {}) {
  calls.push({ fn: 'list', options });
  const prefix = options.prefix || '';
  const blobs = [...store.entries()]
    .filter(([p]) => p.startsWith(prefix))
    .map(([p, v]) => ({ pathname: p, size: v.bytes.length, uploadedAt: v.uploadedAt, url: 'https://store.private.blob.vercel-storage.com/' + p }));
  return { blobs, hasMore: false };
}

export async function get(pathname, options = {}) {
  calls.push({ fn: 'get', pathname, options });
  if (options.access !== 'private') throw new Error('mock: get without access: "private"');
  const v = store.get(pathname);
  if (!v) return null;
  return {
    statusCode: 200,
    stream: new Blob([v.bytes]).stream(),
    headers: new Headers(),
    blob: { pathname, contentType: v.contentType, size: v.bytes.length, uploadedAt: v.uploadedAt },
  };
}

// Like the real SDK: accepts a pathname (or array) and does not throw if it is already gone.
export async function del(urlOrPathname, options = {}) {
  calls.push({ fn: 'del', target: urlOrPathname, options });
  if (faults.del) throw new Error('mock: storage unavailable');
  for (const p of [].concat(urlOrPathname)) store.delete(p);
}
