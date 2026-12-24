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
  totalRelation: 'estimate' | 'exact' | 'lower-bound';
  nextOffset?: number;
  tookMs: number;
  hits: ImageHit[];
  providers: ImageProviderStatus[];
}

export interface ImageFilters {
  license?: string;
  creator?: string;
  usageRights?: 'commercial' | 'modify' | 'commercial-modify' | 'public-domain';
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number;
  maxHeight?: number;
  safeSearch?: boolean;
}

export interface ImageSearchOptions extends ImageFilters {
  limit: number;
  offset?: number;
  timeoutMs?: number;
  defaultSafeSearch?: boolean;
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
  if (typeof value !== 'string' || !value) return undefined;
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

// Match whole license families only. A prefix match on BY would also accept BY-NC.
function licenseFamily(label?: string): string | undefined {
  const name = label?.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!name) return;
  if (/^(public domain|pdm|cc0)( 1\.0)?$/.test(name)) return name.startsWith('cc0') ? 'cc0' : 'pdm';
  return /^(?:cc )?(by(?:-nc)?(?:-sa|-nd)?)(?: (?:1\.0|2\.[05]|3\.0|4\.0))?$/.exec(name)?.[1];
}

function inRange(value?: number, min?: number, max?: number): boolean {
  if (min === undefined && max === undefined) return true;
  return value !== undefined && Number.isSafeInteger(value) && value >= (min ?? 1) && value <= (max ?? Infinity);
}

function matches(hit: ImageHit, filters: ImageFilters): boolean {
  if (!inRange(hit.width, filters.minWidth, filters.maxWidth) ||
      !inRange(hit.height, filters.minHeight, filters.maxHeight)) return false;
  if (filters.creator && (!hit.creator || /^(unknown( author| creator)?|anonymous|n\/a)$/i.test(hit.creator) ||
      !hit.creator.toLowerCase().includes(filters.creator.toLowerCase()))) return false;
  if (!filters.license && !filters.usageRights) return true;
  const family = licenseFamily(hit.license);
  if (!family) return false;
  if (filters.license && family !== filters.license) return false;
  if (!filters.usageRights || family === 'cc0' || family === 'pdm') return true;
  switch (filters.usageRights) {
    case 'public-domain': return false;
    case 'commercial': return !family.includes('-nc');
    case 'modify': return !family.includes('-nd');
    case 'commercial-modify': return !family.includes('-nc') && !family.includes('-nd');
  }
}

interface ProviderResult {
  hits: ImageHit[];
  total: number;
  next?: number;
  failure?: unknown;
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
    continue?: { gsroffset?: number };
    error?: { code?: string };
    query?: {
      searchinfo?: { totalhits?: number };
      pages?: WikimediaPage[] | Record<string, WikimediaPage>;
    };
  };
  if (data.error) throw new Error(data.error.code ?? 'Commons search failed');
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
    const license = stripHtml(meta.LicenseShortName?.value);
    const creator = stripHtml(meta.Artist?.value);
    hits.push({
      id: page.pageid ? `wikimedia:${page.pageid}` : `wikimedia:${thumbnail}`,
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
  const total = data.query?.searchinfo?.totalhits;
  const end = (options.offset ?? 0) + limit;
  const more = total === undefined ? pages.length >= limit : end < total;
  return {
    hits: hits.filter((hit) => matches(hit, options)),
    total: total ?? hits.length,
    next: data.continue?.gsroffset ?? (more ? end : undefined),
  };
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
  const license = stripHtml(result.license)?.toLowerCase();
  if (!license) return undefined;
  if (license === 'cc0') return 'CC0';
  if (license === 'pdm') return 'Public domain';
  if (!/^by(?:-nc)?(?:-sa|-nd)?$/.test(license)) return license;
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
  url.searchParams.set('mature', String(!(options.safeSearch ?? options.defaultSafeSearch ?? true)));
  url.searchParams.set('page_size', String(pageSize));
  if (options.offset) {
    url.searchParams.set('page', String(Math.floor(options.offset / pageSize) + 1));
  }

  const data = (await fetchJson(url, options)) as {
    page_count?: number;
    result_count?: number;
    results?: OpenverseResult[];
  };

  const hits: ImageHit[] = [];
  for (const result of data.results ?? []) {
    if (options.safeSearch === true && result.mature !== false) continue;
    if ((options.safeSearch ?? options.defaultSafeSearch ?? true) && result.mature) continue;
    if (!result.thumbnail) continue;
    const thumbnail = normalizeThumbnailUrl(result.thumbnail);
    if (!thumbnail) continue;
    const title = truncate(result.title?.trim() || 'Untitled');
    const license = openverseLicense(result);
    const creator = stripHtml(result.creator);
    hits.push({
      id: result.id ? `openverse:${result.id}` : `openverse:${thumbnail}`,
      title,
      pageUrl: result.foreign_landing_url ?? result.url ?? thumbnail,
      thumbnail,
      provider: 'openverse',
      ...(result.width ? { width: result.width } : {}),
      ...(result.height ? { height: result.height } : {}),
      ...(license ? { license } : {}),
      ...(creator ? { creator: truncate(creator, 80) } : {}),
    });
  }
  const end = (options.offset ?? 0) + pageSize;
  const more = data.page_count !== undefined ? end / pageSize < data.page_count
    : data.result_count !== undefined ? end < data.result_count
    : (data.results?.length ?? 0) >= pageSize;
  return {
    hits: hits.filter((hit) => matches(hit, options)),
    total: data.result_count ?? hits.length,
    next: more ? end : undefined,
  };
}

// Replay a fixed window so changing offset or limit cannot reshuffle the merge.
async function scan(
  search: typeof searchOpenverse,
  query: string,
  options: ImageSearchOptions,
  limit: number,
): Promise<ProviderResult> {
  const hits: ImageHit[] = [];
  let offset = 0;
  for (let i = 0; i < 3; i++) {
    try {
      options.signal?.throwIfAborted();
      const page = await search(query, { ...options, limit, offset });
      for (const hit of page.hits) {
        if (!hits.some(old => sameImage(old, hit))) hits.push(hit);
      }
      if (page.next === undefined) return { hits, total: hits.length };
      if (!Number.isSafeInteger(page.next) || page.next <= offset) {
        throw new Error('Invalid provider continuation');
      }
      offset = page.next;
    } catch (error) {
      return { hits, total: hits.length, failure: error ?? new Error('Provider failed') };
    }
  }
  return { hits, total: hits.length, next: offset };
}

function statusFor(
  id: ImageProviderId,
  label: string,
  result: PromiseSettledResult<ProviderResult>,
  started: number,
): ImageProviderStatus {
  const tookMs = Math.round(performance.now() - started);
  const failure = result.status === 'fulfilled' ? result.value.failure : result.reason;
  if (result.status === 'fulfilled' && failure === undefined) {
    return { id, label, status: 'ok', count: result.value.hits.length, tookMs };
  }
  const error = failure instanceof Error ? failure.message : String(failure);
  const rateLimited = (failure as { status?: number } | undefined)?.status === 429;
  return {
    id,
    label,
    status: rateLimited ? 'rate_limited' : 'error',
    count: result.status === 'fulfilled' ? result.value.hits.length : 0,
    error: truncate(error, 160),
    tookMs,
  };
}

function sameImage(a: ImageHit, b: ImageHit): boolean {
  return a.id === b.id || (a.pageUrl === b.pageUrl && a.thumbnail === b.thumbnail);
}

/** Interleave by rank so one source cannot fill the whole grid. */
function mergeHits(primary: ImageHit[], secondary: ImageHit[], limit: number): ImageHit[] {
  const merged: ImageHit[] = [];
  const max = Math.max(primary.length, secondary.length);
  for (let i = 0; i < max && merged.length < limit; i += 1) {
    for (const hit of [primary[i], secondary[i]]) {
      if (!hit || merged.length >= limit) continue;
      if (merged.some(old => sameImage(old, hit))) continue;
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
  const opts = { ...options, limit, offset };
  const filtered = options.safeSearch === true || options.license || options.creator ||
    options.usageRights || options.minWidth || options.maxWidth || options.minHeight || options.maxHeight;

  if (filtered) {
    const deadline = AbortSignal.timeout(options.timeoutMs ?? 8_000);
    opts.signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  }
  const wikimediaStarted = performance.now();
  const openverseStarted = performance.now();
  const [wikimedia, openverse] = await Promise.allSettled([
    // Commons does not provide a reliable per-image maturity rating.
    options.safeSearch === true ? { hits: [], total: 0 } as ProviderResult
      : filtered ? scan(searchWikimedia, query, opts, 50) : searchWikimedia(query, opts),
    filtered ? scan(searchOpenverse, query, opts, 20) : searchOpenverse(query, opts),
  ]);
  const providers: ImageProviderStatus[] = [
    statusFor('wikimedia', 'Wikimedia Commons', wikimedia, wikimediaStarted),
    statusFor('openverse', 'Openverse', openverse, openverseStarted),
  ];
  if (options.safeSearch === true) providers.shift();
  const wikimediaHits = wikimedia.status === 'fulfilled' ? wikimedia.value.hits : [];
  const openverseHits = openverse.status === 'fulfilled' ? openverse.value.hits : [];
  const merged = mergeHits(wikimediaHits, openverseHits, filtered ? Infinity : limit);
  const hits = filtered ? merged.slice(offset, offset + limit) : merged;
  const partial = [wikimedia, openverse].some(
    result => result.status === 'rejected' || result.value.next !== undefined ||
      result.value.failure !== undefined,
  );
  const total =
    (wikimedia.status === 'fulfilled' ? wikimedia.value.total : 0) +
    (openverse.status === 'fulfilled' ? openverse.value.total : 0);

  return {
    query,
    limit,
    offset,
    total: filtered ? merged.length : total || hits.length,
    totalRelation: filtered ? (partial ? 'lower-bound' : 'exact') : 'estimate',
    ...(filtered && offset + limit < merged.length ? { nextOffset: offset + limit } : {}),
    tookMs: Math.round(performance.now() - started),
    hits,
    providers,
  };
}
