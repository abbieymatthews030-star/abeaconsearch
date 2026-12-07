import { DEFAULT_USER_AGENT } from '../config.js';

export type ImageProviderId = 'wikimedia' | 'openverse';

export interface ImageHit {
  id: string;
  title: string;
  /** Human page the image belongs to (Commons file page / Openverse landing page). */
  pageUrl: string;
  /** Thumbnail URL; always served through `GET /api/images/proxy` by the UI. */
  thumbnail: string;
  provider: ImageProviderId;
  width?: number;
  height?: number;
  license?: string;
  creator?: string;
}

export interface ImageProviderStatus {
  id: ImageProviderId;
  label: string;
  status: 'ok' | 'error' | 'rate_limited';
  count: number;
  error?: string;
  tookMs: number;
}

export interface ImageSearchResponse {
  query: string;
  limit: number;
  offset: number;
  total: number;
  tookMs: number;
  hits: ImageHit[];
  providers: ImageProviderStatus[];
}

export interface ImageSearchOptions {
  limit: number;
  offset?: number;
  timeoutMs?: number;
  safeSearch?: boolean;
  fetchImpl?: typeof fetch;
  userAgent?: string;
  signal?: AbortSignal;
}

/**
 * Only these hosts may be fetched by `/api/images/proxy`, so a crafted URL
 * cannot turn the proxy into an open SSRF relay. Wikimedia serves thumbnails
 * from both `thumb.` and `upload.`; Openverse serves its own thumbnail route.
 */
const THUMBNAIL_HOSTS = new Set(['thumb.wikimedia.org', 'upload.wikimedia.org', 'api.openverse.org']);

export function isAllowedThumbnailUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && THUMBNAIL_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/** Strip tracking params so the proxy cache keys stay stable. */
export function normalizeThumbnailUrl(raw: string): string | null {
  if (!isAllowedThumbnailUrl(raw)) return null;
  const url = new URL(raw);
  for (const key of [...url.searchParams.keys()]) {
    if (key.toLowerCase().startsWith('utm_')) url.searchParams.delete(key);
  }
  return url.toString();
}

function clampLimit(limit: number, max: number): number {
  return Math.max(1, Math.min(max, Math.floor(limit) || 1));
}

function stripHtml(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const text = value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
  return text || undefined;
}

function truncate(value: string, max = 200): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

interface ProviderResult {
  hits: ImageHit[];
  total: number;
}

async function fetchJson(
  url: URL,
  options: Pick<ImageSearchOptions, 'fetchImpl' | 'timeoutMs' | 'userAgent' | 'signal'>,
): Promise<unknown> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 8_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const response = await fetchImpl(url, {
    headers: {
      accept: 'application/json',
      'user-agent': options.userAgent ?? DEFAULT_USER_AGENT,
    },
    signal,
    redirect: 'follow',
  });
  if (response.status === 429) {
    const error = new Error('rate limited by provider');
    Object.assign(error, { status: 429 });
    throw error;
  }
  if (!response.ok) throw new Error(`provider returned HTTP ${response.status}`);
  return response.json();
}

interface WikimediaPage {
  pageid?: number;
  title?: string;
  imageinfo?: Array<{
    url?: string;
    descriptionurl?: string;
    thumburl?: string;
    width?: number;
    height?: number;
    mime?: string;
    extmetadata?: Record<string, { value?: string }>;
  }>;
}

async function searchWikimedia(
  query: string,
  options: ImageSearchOptions,
): Promise<ProviderResult> {
  const limit = clampLimit(options.limit, 50);
  const url = new URL('https://commons.wikimedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('format', 'json');
  url.searchParams.set('formatversion', '2');
  url.searchParams.set('generator', 'search');
  url.searchParams.set('gsrsearch', query);
  url.searchParams.set('gsrnamespace', '6');
  url.searchParams.set('gsrlimit', String(limit));
  if (options.offset) url.searchParams.set('gsroffset', String(options.offset));
  url.searchParams.set('gsrinfo', 'totalhits');
  url.searchParams.set('prop', 'imageinfo');
  url.searchParams.set('iiprop', 'url|size|mime|extmetadata');
  url.searchParams.set('iiurlwidth', '640');

  const data = (await fetchJson(url, options)) as {
    query?: {
      searchinfo?: { totalhits?: number };
      pages?: WikimediaPage[] | Record<string, WikimediaPage>;
    };
  };
  const rawPages = data.query?.pages;
  const pages: WikimediaPage[] = Array.isArray(rawPages)
    ? rawPages
    : rawPages
      ? Object.values(rawPages)
      : [];

  const hits: ImageHit[] = [];
  for (const page of pages) {
    const info = page.imageinfo?.[0];
    if (!info) continue;
    if (info.mime && !info.mime.toLowerCase().startsWith('image/')) continue;
    const rawThumb = info.thumburl ?? info.url;
    if (!rawThumb) continue;
    const thumbnail = normalizeThumbnailUrl(rawThumb);
    if (!thumbnail) continue;
    const title = truncate((page.title ?? 'Untitled').replace(/^File:/i, ''));
    const meta = info.extmetadata ?? {};
    const license = meta.LicenseShortName?.value;
    const creator = stripHtml(meta.Artist?.value);
    hits.push({
      id: page.pageid ? `wikimedia:${page.pageid}` : `wikimedia:${title}`,
      title,
      pageUrl: info.descriptionurl ?? info.url ?? `https://commons.wikimedia.org/wiki/${encodeURIComponent(page.title ?? '')}`,
      thumbnail,
      provider: 'wikimedia',
      ...(info.width ? { width: info.width } : {}),
      ...(info.height ? { height: info.height } : {}),
      ...(license ? { license: truncate(license, 60) } : {}),
      ...(creator ? { creator: truncate(creator, 80) } : {}),
    });
  }
  return { hits, total: data.query?.searchinfo?.totalhits ?? hits.length };
}

interface OpenverseResult {
  id?: string;
  title?: string;
  url?: string;
  thumbnail?: string;
  foreign_landing_url?: string;
  width?: number;
  height?: number;
  creator?: string;
  license?: string;
  license_version?: string;
  mature?: boolean;
}

function openverseLicense(result: OpenverseResult): string | undefined {
  const license = result.license?.toLowerCase();
  if (!license) return undefined;
  if (license === 'cc0') return 'CC0';
  if (license === 'pdm') return 'Public domain';
  return `CC ${license.toUpperCase()}${result.license_version ? ` ${result.license_version}` : ''}`;
}

async function searchOpenverse(
  query: string,
  options: ImageSearchOptions,
): Promise<ProviderResult> {
  // Anonymous Openverse requests are capped at 20 results per page.
  const pageSize = clampLimit(options.limit, 20);
  const url = new URL('https://api.openverse.org/v1/images/');
  url.searchParams.set('q', query);
  url.searchParams.set('page_size', String(pageSize));
  if (options.offset) {
    url.searchParams.set('page', String(Math.floor(options.offset / pageSize) + 1));
  }

  const data = (await fetchJson(url, options)) as {
    result_count?: number;
    results?: OpenverseResult[];
  };

  const hits: ImageHit[] = [];
  for (const result of data.results ?? []) {
    if (options.safeSearch !== false && result.mature) continue;
    if (!result.thumbnail) continue;
    const thumbnail = normalizeThumbnailUrl(result.thumbnail);
    if (!thumbnail) continue;
    const title = truncate(result.title?.trim() || 'Untitled');
    const license = openverseLicense(result);
    hits.push({
      id: result.id ? `openverse:${result.id}` : `openverse:${title}`,
      title,
      pageUrl: result.foreign_landing_url ?? result.url ?? thumbnail,
      thumbnail,
      provider: 'openverse',
      ...(result.width ? { width: result.width } : {}),
      ...(result.height ? { height: result.height } : {}),
      ...(license ? { license } : {}),
      ...(result.creator ? { creator: truncate(result.creator, 80) } : {}),
    });
  }
  return { hits, total: data.result_count ?? hits.length };
}

function statusFor(
  id: ImageProviderId,
  label: string,
  result: PromiseSettledResult<ProviderResult>,
  started: number,
): ImageProviderStatus {
  const tookMs = Math.round(performance.now() - started);
  if (result.status === 'fulfilled') {
    return { id, label, status: 'ok', count: result.value.hits.length, tookMs };
  }
  const error = result.reason instanceof Error ? result.reason.message : String(result.reason);
  const rateLimited = (result.reason as { status?: number } | undefined)?.status === 429;
  return {
    id,
    label,
    status: rateLimited ? 'rate_limited' : 'error',
    count: 0,
    error: truncate(error, 160),
    tookMs,
  };
}

/** Interleave by rank so one source cannot fill the whole grid. */
function mergeHits(primary: ImageHit[], secondary: ImageHit[], limit: number): ImageHit[] {
  const seen = new Set<string>();
  const merged: ImageHit[] = [];
  const max = Math.max(primary.length, secondary.length);
  for (let i = 0; i < max && merged.length < limit; i += 1) {
    for (const hit of [primary[i], secondary[i]]) {
      if (!hit || merged.length >= limit) continue;
      const key = `${hit.pageUrl}|${hit.thumbnail}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(hit);
    }
  }
  return merged;
}

/**
 * Fan out a query to the keyless image sources and merge the results. No API
 * keys and no user identity are involved; only the query string is sent.
 */
export async function searchImages(
  rawQuery: string,
  options: ImageSearchOptions,
): Promise<ImageSearchResponse> {
  const query = rawQuery.trim();
  const started = performance.now();
  const limit = clampLimit(options.limit, 60);
  const offset = Math.max(0, options.offset ?? 0);
  const opts = { ...options, limit, offset, safeSearch: options.safeSearch ?? true };

  const wikimediaStarted = performance.now();
  const openverseStarted = performance.now();
  const [wikimedia, openverse] = await Promise.allSettled([
    searchWikimedia(query, opts),
    searchOpenverse(query, opts),
  ]);
  const providers: ImageProviderStatus[] = [
    statusFor('wikimedia', 'Wikimedia Commons', wikimedia, wikimediaStarted),
    statusFor('openverse', 'Openverse', openverse, openverseStarted),
  ];
  const wikimediaHits = wikimedia.status === 'fulfilled' ? wikimedia.value.hits : [];
  const openverseHits = openverse.status === 'fulfilled' ? openverse.value.hits : [];
  const hits = mergeHits(wikimediaHits, openverseHits, limit);
  const total =
    (wikimedia.status === 'fulfilled' ? wikimedia.value.total : 0) +
    (openverse.status === 'fulfilled' ? openverse.value.total : 0);

  return {
    query,
    limit,
    offset,
    total: total || hits.length,
    tookMs: Math.round(performance.now() - started),
    hits,
    providers,
  };
}
