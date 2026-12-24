const routes = new Set(['/api/query', '/api/search', '/api/answer', '/api/images']);
const utf8 = new TextEncoder();

export function queryEvent(request, now = Date.now()) {
  if (request.method !== 'GET') return null;
  const url = new URL(request.url);
  const route = url.pathname.replace(/\/+$/, '');
  const q = url.searchParams.get('q');
  if (!routes.has(route) || !q?.trim()) return null;
  return { route, q, at: now };
}

function base64(buffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)));
}

export async function seal(event, publicKey) {
  const recipient = await crypto.subtle.importKey(
    'spki',
    Uint8Array.from(atob(publicKey), (c) => c.charCodeAt(0)),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['wrapKey'],
  );
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    utf8.encode(JSON.stringify(event)),
  );
  const wrapped = await crypto.subtle.wrapKey('raw', key, recipient, 'RSA-OAEP');
  return JSON.stringify({ v: 1, iv: base64(iv), key: base64(wrapped), body: base64(body) });
}

export async function authorized(request, digest) {
  const value = request.headers.get('authorization') ?? '';
  if (!digest || !/^Bearer [a-f0-9]{64}$/.test(value)) return false;
  const hash = await crypto.subtle.digest('SHA-256', utf8.encode(value.slice(7)));
  return base64(hash) === digest;
}
