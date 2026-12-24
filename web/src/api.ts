// Response types are the backend's own definitions, shared via the `@core`
// path alias (see vite.config.ts / tsconfig.json). These are type-only imports,
// erased at build time — the web bundle never pulls in backend code.
import type {
  BeaconDocument,
  IndexStats,
  SearchHit,
  SearchResponse,
  SuggestResponse,
} from '@core/types';
import type { CountryInfo } from '@core/plate/countries/types';
import type { PlateCheck } from '@core/plate/types';
import type {
  AnswerCandidate,
  AnswerClaim,
  AnswerConfidence,
  AnswerResponse,
  AnswerSource,
  DeniedCategory,
  EntityMatchType,
  TrustTier,
} from '@core/answer/types';
import type {
  CalculationPrimary,
  DomainPrimary,
  IpPrimary,
  NetworkPrimary,
  PlatePrimary,
  PrimaryResult,
  QueryKind,
  UniversalQueryResponse,
} from '@core/query-router';
import type {
  InvestigationOptions,
  SearchAction,
  SearchDiagnostic,
  SearchIntent,
  SearchOutcome,
  SynthesisState,
} from '@core/search/types';
import type { DomainLookup } from '@core/lookups/domain';
import type { IpLookup } from '@core/lookups/ip';
import type { ProviderStatus } from '@core/providers';
import type {
  ImageHit,
  ImageProviderStatus,
  ImageSearchResponse,
} from '@core/images/search';

export type {
  AnswerCandidate,
  AnswerClaim,
  AnswerConfidence,
  AnswerResponse,
  AnswerSource,
  BeaconDocument,
  CalculationPrimary,
  DeniedCategory,
  DomainLookup,
  DomainPrimary,
  EntityMatchType,
  IndexStats,
  InvestigationOptions,
  IpLookup,
  IpPrimary,
  NetworkPrimary,
  ImageHit,
  ImageProviderStatus,
  ImageSearchResponse,
  PlateCheck,
  PlatePrimary,
  PrimaryResult,
  ProviderStatus,
  QueryKind,
  SearchAction,
  SearchDiagnostic,
  SearchHit,
  SearchIntent,
  SearchOutcome,
  SearchResponse,
  SuggestResponse,
  SynthesisState,
  TrustTier,
  UniversalQueryResponse,
};

/** A setting as returned by GET /api/settings — metadata plus its current live value. */
export interface SettingsEntry {
  id: string;
  label: string;
  description: string;
  type: 'toggle' | 'number' | 'text';
  section: 'sources' | 'ai' | 'advanced';
  advanced: boolean;
  requiresRestart: boolean;
  min?: number;
  max?: number;
  value: boolean | number | string;
  isDefault: boolean;
}

export interface DiagnosticsResponse {
  status: 'ok' | 'degraded';
  uptimeSeconds: number;
  checkedAt: string;
  documents: number;
  tags: number;
  sources: number;
  lastPersistedAt: string | null;
  lastPersistError?: string | null;
  providers: ProviderStatus[];
}

export type SearchSort = 'relevance' | 'newest' | 'oldest' | 'title';

export type PlateCountryInfo = CountryInfo;

export interface HealthResponse {
  status: 'ok' | 'degraded';
  documents: number;
  indexEmpty?: boolean;
  uptimeSeconds: number;
  lastPersistedAt?: string | null;
  lastPersistError?: string | null;
  plateChecks: {
    vehicleData: boolean;
    motHistory: boolean;
    defaultCountry?: string;
    countries?: PlateCountryInfo[];
  };
  answer: { enabled: boolean; autoAnswer: boolean; webSearch: string | null; llm: string[] };
  lookups: { enabled: boolean };
  images?: { enabled: boolean };
  tor?: { enabled: boolean; socksUrl?: string };
  site?: { name: string; url: string };
}

export interface TorStatusResponse {
  enabled: boolean;
  socksUrl?: string;
  reachable: boolean;
  /** Reachable *and* the onion index answers — the only state where search works. */
  searchable: boolean;
  status: 'ok' | 'unreachable' | 'search-failed';
  isTor?: boolean;
  exitIp?: string;
  error?: string;
  checkedAt: string;
}

export interface DocumentsResponse {
  total: number;
  limit: number;
  offset: number;
  documents: BeaconDocument[];
}

const BASE = import.meta.env.VITE_API_BASE ?? '';
const ADMIN_TOKEN_KEY = 'beacon:admin-token';

/** Admin token for this tab only; server writes are refused without it. */
export function getAdminToken(): string {
  try {
    return sessionStorage.getItem(ADMIN_TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

export function setAdminToken(token: string): void {
  try {
    if (token) sessionStorage.setItem(ADMIN_TOKEN_KEY, token);
    else sessionStorage.removeItem(ADMIN_TOKEN_KEY);
  } catch {
    /* storage can be blocked; writes will simply stay unauthorized */
  }
}

export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path) || !path.startsWith('/')) return path;
  return `${BASE.replace(/\/+$/, '')}${path}`;
}

function errorMessage(payload: unknown, status: number): string {
  if (!payload || typeof payload !== 'object') return `Request failed with ${status}`;
  const body = payload as {
    message?: unknown;
    issues?: unknown;
    errors?: unknown;
    error?: unknown;
  };
  const code = typeof body.error === 'string' ? body.error : '';
  const base = typeof body.message === 'string' ? body.message : `Request failed with ${status}`;
  const message = code === 'rate_limited' ? `${base} (rate limited)` : base;

  const parts: string[] = [];
  if (Array.isArray(body.issues)) {
    for (const issue of body.issues) {
      if (!issue || typeof issue !== 'object') continue;
      const row = issue as { path?: unknown; message?: unknown };
      const path = typeof row.path === 'string' && row.path ? row.path : '';
      const detail = typeof row.message === 'string' ? row.message : '';
      const part = [path, detail].filter(Boolean).join(': ');
      if (part) parts.push(part);
    }
  }
  if (body.errors && typeof body.errors === 'object' && !Array.isArray(body.errors)) {
    for (const [key, value] of Object.entries(body.errors as Record<string, unknown>)) {
      if (typeof value === 'string' && value) parts.push(`${key}: ${value}`);
    }
  }
  return parts.length > 0 ? `${message} ${parts.join('; ')}` : message;
}

/**
 * Every request gets a client-side deadline. Without one, a stuck upstream
 * (e.g. a Tor SOCKS proxy that accepts connections but never answers) leaves
 * the UI spinning forever with no way to recover.
 */
async function request<T>(
  path: string,
  init?: RequestInit,
  timeoutMs = 15_000,
): Promise<T> {
  const external = init?.signal ?? undefined;
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  external?.addEventListener('abort', onExternalAbort);
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : undefined;
  let response: Response;
  try {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(init?.headers as Record<string, string> | undefined),
    };
    const method = (init?.method ?? 'GET').toUpperCase();
    const adminToken = getAdminToken();
    const gatedRead = /^\/api\/(settings|providers|diagnostics)(\/|$)/.test(path);
    if (
      adminToken &&
      (gatedRead || (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'))
    ) {
      headers.authorization = headers.authorization ?? `Bearer ${adminToken}`;
    }
    response = await fetch(`${BASE}${path}`, {
      ...init,
      signal: controller.signal,
      headers,
    });
  } catch (error) {
    if (timedOut) {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s — try again`);
    }
    if (external?.aborted) throw error;
    throw new Error(
      error instanceof Error
        ? `Network error: ${error.message}`
        : 'Network error talking to the API',
    );
  } finally {
    if (timer) clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
  }
  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      throw new Error(
        `Request failed with ${response.status}${text ? `: ${text.slice(0, 160)}` : ''}`,
      );
    }
  }
  if (!response.ok) {
    throw new Error(errorMessage(payload, response.status));
  }
  return payload as T;
}

export interface SearchParams {
  q: string;
  limit?: number;
  offset?: number;
  tags?: string[];
  source?: string;
  sort?: SearchSort;
  /** AND requires every word; OR matches any. Omit for the default (AND, falling back to OR). */
  combineWith?: 'AND' | 'OR';
  /** Whether a no-exact-match AND query may fall back to a partial (OR) match. Default true. */
  allowPartialMatch?: boolean;
  /** Fuzzy (typo-tolerant) matching. Default true. */
  fuzzy?: boolean;
  /** Prefix matching. Default true. Send false to require whole tokens. */
  prefix?: boolean;
  /** `force` always searches the web; `off` never does. Omit for auto. */
  web?: 'force' | 'off';
  /** Tor mode: onion / Tor-directory results only, opened through Beacon. */
  tor?: boolean;
  /** Focus retrieval on primary sources, counterevidence, or archival material. */
  investigation?: InvestigationOptions;
  /** `deep` fans out to Wayback / Common Crawl / HN / Reddit / Marginalia. */
  mode?: 'normal' | 'deep';
  /** Filter results to one source type. */
  sourceType?: 'forum' | 'archive' | 'official' | 'news' | 'blog' | 'academic';
  /** Caller's region, used only to break cross-country plate-format ties. */
  plateHint?: string;
  dateFrom?: string;
  dateTo?: string;
  language?: string;
  region?: string;
  fileType?: string;
  recency?: 'day' | 'week' | 'month' | 'year';
}

function appendCommonParams(qs: URLSearchParams, params: SearchParams): void {
  if (params.limit) qs.set('limit', String(params.limit));
  if (params.offset) qs.set('offset', String(params.offset));
  if (params.source) qs.set('source', params.source);
  if (params.sort && params.sort !== 'relevance') qs.set('sort', params.sort);
  if (params.combineWith) qs.set('combineWith', params.combineWith);
  if (params.allowPartialMatch === false) qs.set('allowPartialMatch', 'false');
  if (params.fuzzy === false) qs.set('fuzzy', 'false');
  if (params.prefix === false) qs.set('prefix', 'false');
  if (params.web) qs.set('web', params.web);
  if (params.tor) qs.set('tor', 'true');
  if (params.mode && !params.tor) qs.set('mode', params.mode);
  if (params.sourceType) qs.set('sourceType', params.sourceType);
  if (params.dateFrom) qs.set('dateFrom', params.dateFrom);
  if (params.dateTo) qs.set('dateTo', params.dateTo);
  if (params.language) qs.set('language', params.language);
  if (params.region) qs.set('region', params.region);
  if (params.fileType) qs.set('fileType', params.fileType);
  if (params.recency) qs.set('recency', params.recency);
  for (const tag of params.tags ?? []) qs.append('tags', tag);
}

export const api = {
  search(params: SearchParams, signal?: AbortSignal): Promise<SearchResponse> {
    const qs = new URLSearchParams();
    qs.set('q', params.q);
    appendCommonParams(qs, params);
    return request<SearchResponse>(`/api/search?${qs.toString()}`, { signal });
  },
  /**
   * The universal box: classifies `q` and, alongside the usual local search,
   * attaches a structured "primary" result (domain / IP / calculation / plate).
   */
  query(params: SearchParams, signal?: AbortSignal): Promise<UniversalQueryResponse> {
    const qs = new URLSearchParams();
    qs.set('q', params.q);
    appendCommonParams(qs, params);
    if (params.plateHint) qs.set('plateHint', params.plateHint);
    if (params.investigation?.preferPrimarySources) qs.set('preferPrimarySources', 'true');
    if (params.investigation?.seekCounterEvidence) qs.set('seekCounterEvidence', 'true');
    if (params.investigation?.searchArchives) qs.set('searchArchives', 'true');
    // Tor searches can legitimately take a while; everything else should
    // either answer or fail well before this.
    return request<UniversalQueryResponse>(`/api/query?${qs.toString()}`, { signal }, 30_000);
  },
  suggest(q: string, signal?: AbortSignal, limit?: number): Promise<SuggestResponse> {
    const qs = new URLSearchParams({ q });
    if (limit !== undefined) qs.set('limit', String(limit));
    return request<SuggestResponse>(`/api/suggest?${qs.toString()}`, { signal });
  },
  images(q: string, limit: number, signal?: AbortSignal): Promise<ImageSearchResponse> {
    const qs = new URLSearchParams({ q, limit: String(limit) });
    return request<ImageSearchResponse>(`/api/images?${qs.toString()}`, { signal }, 30_000);
  },
  stats(): Promise<IndexStats> {
    return request<IndexStats>('/api/stats');
  },
  documents(
    params: { limit?: number; offset?: number } = {},
    signal?: AbortSignal,
  ): Promise<DocumentsResponse> {
    const qs = new URLSearchParams();
    if (params.limit) qs.set('limit', String(params.limit));
    if (params.offset) qs.set('offset', String(params.offset));
    return request<DocumentsResponse>(`/api/documents?${qs.toString()}`, { signal });
  },
  health(): Promise<HealthResponse> {
    return request<HealthResponse>('/api/health');
  },
  torStatus(signal?: AbortSignal): Promise<TorStatusResponse> {
    return request<TorStatusResponse>('/api/tor/status', { signal });
  },
  answer(
    q: string,
    fresh: boolean,
    signal?: AbortSignal,
    urls?: string[],
    webOnly = false,
  ): Promise<AnswerResponse> {
    const qs = new URLSearchParams({ q });
    if (fresh) qs.set('fresh', 'true');
    for (const url of urls ?? []) qs.append('urls', url);
    if (webOnly) qs.set('webOnly', 'true');
    return request<AnswerResponse>(`/api/answer?${qs.toString()}`, { signal }, 45_000);
  },
  document(id: string): Promise<BeaconDocument> {
    return request<BeaconDocument>(`/api/documents/${encodeURIComponent(id)}`);
  },
  addDocument(doc: {
    id?: string;
    title: string;
    body: string;
    url?: string;
    tags: string[];
    source?: string;
  }): Promise<BeaconDocument> {
    return request<BeaconDocument>('/api/documents', {
      method: 'POST',
      body: JSON.stringify(doc),
    });
  },
  updateDocument(
    id: string,
    doc: { title: string; body: string; url?: string; tags: string[]; source?: string },
  ): Promise<BeaconDocument> {
    return request<BeaconDocument>(`/api/documents/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(doc),
    });
  },
  bulkImport(documents: unknown[]): Promise<{ indexed: number; ids: string[] }> {
    return request('/api/documents/bulk', {
      method: 'POST',
      body: JSON.stringify({ documents }),
    });
  },
  deleteDocument(id: string): Promise<void> {
    return request<void>(`/api/documents/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  crawl(input: {
    url: string;
    maxPages?: number;
    tags?: string[];
    sameOriginOnly?: boolean;
  }): Promise<{
    startUrl: string;
    pagesCrawled: number;
    documentsIndexed: number;
    errors: Array<{ url: string; error: string }>;
    skipped: Array<{ url: string; reason: string }>;
    robotsStatus?: 'ok' | 'missing' | 'error' | 'disabled';
    warnings?: string[];
  }> {
    return request('/api/crawl', { method: 'POST', body: JSON.stringify(input) });
  },
  clearIndex(): Promise<{ ok: boolean; documents: number }> {
    return request('/api/index/clear', { method: 'POST' });
  },
  plateCountries(): Promise<{ defaultCountry: string; countries: PlateCountryInfo[] }> {
    return request('/api/plate/countries');
  },
  checkPlate(params: {
    plate: string;
    country?: string;
    vehicle?: boolean;
    mot?: boolean;
    index?: boolean;
    referenceDate?: string;
  }): Promise<PlateCheck> {
    return request<PlateCheck>('/api/plate/check', {
      method: 'POST',
      body: JSON.stringify(params),
    });
  },
  checkPlateGet(
    plate: string,
    params: {
      country?: string;
      vehicle?: boolean;
      mot?: boolean;
      index?: boolean;
      referenceDate?: string;
    } = {},
    signal?: AbortSignal,
  ): Promise<PlateCheck> {
    const qs = new URLSearchParams();
    if (params.country) qs.set('country', params.country);
    if (params.vehicle !== undefined) qs.set('vehicle', String(params.vehicle));
    if (params.mot !== undefined) qs.set('mot', String(params.mot));
    if (params.index !== undefined) qs.set('index', String(params.index));
    if (params.referenceDate) qs.set('referenceDate', params.referenceDate);
    const query = qs.toString();
    return request<PlateCheck>(
      `/api/plate/${encodeURIComponent(plate)}${query ? `?${query}` : ''}`,
      { signal },
    );
  },
  settings(): Promise<{ settings: SettingsEntry[] }> {
    return request('/api/settings');
  },
  patchSettings(
    patch: Record<string, boolean | number | string>,
  ): Promise<{ applied: string[]; errors: Record<string, string>; settings: SettingsEntry[] }> {
    return request('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) });
  },
  resetSettings(ids?: string[]): Promise<{ reset: string[]; settings: SettingsEntry[] }> {
    return request('/api/settings/reset', { method: 'POST', body: JSON.stringify({ ids }) });
  },
  providers(): Promise<{ providers: ProviderStatus[] }> {
    return request('/api/providers');
  },
  testProvider(id: string): Promise<ProviderStatus> {
    return request(`/api/providers/${encodeURIComponent(id)}/test`, { method: 'POST' });
  },
  diagnostics(): Promise<DiagnosticsResponse> {
    return request('/api/diagnostics');
  },
};
