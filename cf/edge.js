/**
 * Pure edge rules for the Cloudflare Worker. No Worker globals, so the unit
 * tests can run them under Node.
 */

export const HTML_PATHS = new Set([
  '/',
  '/search',
  '/history',
  '/images',
  '/about',
  '/privacy',
  '/settings',
]);

export function htmlCacheUrls(origin = 'https://abeaconsearch.com') {
  return [...HTML_PATHS].map((path) => `${origin}${path}`);
}

const STATIC_FILE = /\.(?:js|mjs|css|svg|png|webp|avif|ico|gif|jpg|jpeg|woff2?|txt|xml|webmanifest|map)$/i;

export const SEARCH_LIMIT = 60;
export const SEARCH_WINDOW_MS = 60_000;

export function normalizePath(pathname) {
  if (!pathname) return '/';
  if (pathname.length > 1 && pathname.endsWith('/')) {
    return pathname.replace(/\/+$/, '') || '/';
  }
  return pathname;
}

/** Cache-Control for a public GET, or null when the response must not be stored. */
export function cacheControlFor(pathname) {
  const path = normalizePath(pathname);
  if (path === '/api' || path.startsWith('/api/') || path === '/health') return null;
  if (path.startsWith('/assets/')) return 'public, max-age=31536000, immutable';
  if (STATIC_FILE.test(path)) return 'public, max-age=3600';
  if (HTML_PATHS.has(path)) return 'public, max-age=60';
  return null;
}

/** Search, answer, and plate calls. Image-proxy bytes are not included. */
export function isExpensiveApi(pathname) {
  const path = normalizePath(pathname);
  return (
    path === '/api/query' ||
    path === '/api/answer' ||
    path === '/api/search' ||
    path === '/api/images' ||
    path.startsWith('/api/plate/')
  );
}

/**
 * Fixed-window counter. `buckets` is a Map of key -> { windowStart, count }.
 * Returns whether this call is allowed and how long a refusal should wait.
 */
export function allowRequest(buckets, key, now, limit = SEARCH_LIMIT, windowMs = SEARCH_WINDOW_MS) {
  const current = buckets.get(key);
  if (!current || now - current.windowStart >= windowMs) {
    buckets.set(key, { windowStart: now, count: 1 });
    return { ok: true, remaining: limit - 1, retryAfter: 0 };
  }
  if (current.count >= limit) {
    const retryAfter = Math.max(1, Math.ceil((windowMs - (now - current.windowStart)) / 1000));
    return { ok: false, remaining: 0, retryAfter };
  }
  current.count += 1;
  return { ok: true, remaining: limit - current.count, retryAfter: 0 };
}

/** Drop expired windows so a long-lived isolate cannot grow the map without bound. */
export function pruneBuckets(buckets, now, windowMs = SEARCH_WINDOW_MS, maxSize = 2000) {
  if (buckets.size <= maxSize) return;
  for (const [key, value] of buckets) {
    if (now - value.windowStart >= windowMs) buckets.delete(key);
  }
}
