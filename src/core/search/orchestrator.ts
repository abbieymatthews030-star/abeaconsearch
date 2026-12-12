import { describeWebProviders } from '../answer/providers/web-search.js';
import {
  DEFAULT_DEEP_SEARCH_BUDGET_MS,
  DEFAULT_SEARCH_BUDGET_MS,
  type AnswerConfig,
} from '../config.js';
import { highlight } from '../text.js';
import { roundMs } from '../timing.js';
import type { BeaconDocument, SearchQuery, SearchResponse } from '../types.js';
import type { AnnotatedWebResult, WebBackend } from './fanout.js';
import { fanOutWebSearch } from './fanout.js';
import {
  inferFileType,
  inferRegion,
  normalizeLanguage,
  passesResultFilters,
} from './filters.js';
import {
  buildQueryRewrites,
  buildSearchActions,
  detectIntent,
  stripQuotes,
  wantsDeepWebSources,
  wantsLongtailSources,
} from './intent.js';
import { canonicalUrl, domainOf, scoreMatch, significantTokens, titleKey } from './relevance.js';
import { diversifyByDomain, rerankHits } from './rerank.js';
import type { SourceType } from './source-type.js';
import type {
  DisplayHit,
  InvestigationOptions,
  SearchDiagnostic,
  SearchEnvelope,
  SearchMode,
  SearchOutcome,
  SynthesisState,
} from './types.js';

export interface Searchable {
  search(query: SearchQuery, options?: { combineWith?: 'AND' | 'OR' }): SearchResponse;
  get(id: string): BeaconDocument | undefined;
}

export type WebMode = 'auto' | 'off' | 'force';

export interface RunSearchOptions {
  query: string;
  search: SearchQuery;
  engine: Searchable;
  config: AnswerConfig;
  /**
   * `auto` and `force` fan out to live web sources on every supported query.
   * `off` is the explicit opt-out.
   */
  web?: WebMode;
  /** Optional query expansions for focused evidence discovery. */
  investigation?: InvestigationOptions;
  /** `deep` also queries long-tail archives / forums / indie indexes. */
  mode?: SearchMode;
  /** Optional filter: only keep hits with this source type. */
  sourceType?: SourceType;
  /** Test override. When set, these backends are used instead of the configured providers. */
  backends?: WebBackend[];
  signal?: AbortSignal;
}

interface Ranked {
  hit: DisplayHit;
  plainTitle: string;
  domain?: string;
  summaryReady: boolean;
  publishedAt?: string;
}

const WEB_INTENTS = new Set([
  'person',
  'company',
  'domain',
  'ip',
  'email',
  'username',
  'phone',
  'location',
  'network',
  'question',
  'navigation',
  'research',
  'image',
  'factual',
  'general',
]);

const WEB_MIN_LIMIT = 8;
const SNIPPET_MAX_CHARS = 320;

function backendTier(backend: WebBackend): 'fast' | 'deep' | 'longtail' {
  return backend.tier ?? 'fast';
}

function mergeFanResults(
  ...fans: Array<{
    results: AnnotatedWebResult[];
    attempts: SearchDiagnostic[];
    queriesTried: string[];
  }>
): { results: AnnotatedWebResult[]; attempts: SearchDiagnostic[]; queriesTried: string[] } {
  const results: AnnotatedWebResult[] = [];
  const attempts: SearchDiagnostic[] = [];
  const queriesTried: string[] = [];
  for (const fan of fans) {
    results.push(...fan.results);
    attempts.push(...fan.attempts);
    for (const tried of fan.queriesTried) {
      if (!queriesTried.some((existing) => existing.toLowerCase() === tried.toLowerCase())) {
        queriesTried.push(tried);
      }
    }
  }
  return { results, attempts, queriesTried };
}

function webModeOf(options: RunSearchOptions): WebMode {
  return options.web ?? 'auto';
}

/** Tag filters are AND, matching the local engine. Source matches the chip label (`provider`). */
function passesFilters(item: Ranked, search: SearchQuery, sourceType?: SourceType): boolean {
  if (search.source && item.hit.provider !== search.source) return false;
  if (search.tags.length > 0 && !search.tags.every((tag) => item.hit.tags.includes(tag))) {
    return false;
  }
  return passesResultFilters(item.hit, {
    dateFrom: search.dateFrom,
    dateTo: search.dateTo,
    language: search.language,
    region: search.region,
    fileType: search.fileType,
    sourceType: sourceType ?? search.sourceType,
    recency: search.recency,
  });
}

function compareRanked(sort: SearchQuery['sort'], a: Ranked, b: Ranked): number {
  if (sort === 'title') {
    return a.plainTitle.localeCompare(b.plainTitle) || b.hit.score - a.hit.score;
  }
  if (sort === 'newest' || sort === 'oldest') {
    const av = a.publishedAt ?? a.hit.updatedAt ?? '';
    const bv = b.publishedAt ?? b.hit.updatedAt ?? '';
    if (av !== bv) {
      if (!av) return 1;
      if (!bv) return -1;
      return sort === 'newest' ? bv.localeCompare(av) : av.localeCompare(bv);
    }
  }
  return b.hit.score - a.hit.score;
}

function emptyLocalResponse(search: SearchQuery, tookMs = 0): SearchResponse {
  return {
    query: search.q.trim(),
    total: 0,
    limit: search.limit,
    offset: search.offset,
    tookMs,
    hits: [],
    facets: { tags: {}, sources: {} },
  };
}

function dedupe(items: Ranked[]): Ranked[] {
  const byUrl = new Map<string, Ranked>();
  const byTitle = new Map<string, Ranked>();
  const out: Ranked[] = [];
  for (const item of items) {
    const urlKey = item.hit.url ? canonicalUrl(item.hit.url) : '';
    const titled = titleKey(item.plainTitle);
    const titleKeyId = item.domain ? `${item.domain}|${titled}` : '';
    const existing =
      (urlKey && byUrl.get(urlKey)) || (titleKeyId && byTitle.get(titleKeyId)) || undefined;
    if (existing) {
      if (item.hit.score > existing.hit.score) {
        existing.hit = item.hit;
        existing.plainTitle = item.plainTitle;
        existing.domain = item.domain;
        existing.summaryReady = item.summaryReady;
      }
      if (
        item.publishedAt &&
        (!existing.publishedAt || item.publishedAt.localeCompare(existing.publishedAt) > 0)
      ) {
        existing.publishedAt = item.publishedAt;
      }
      continue;
    }
    out.push(item);
    if (urlKey) byUrl.set(urlKey, item);
    if (titleKeyId) byTitle.set(titleKeyId, item);
  }
  return out;
}

const FAILURE_STATUSES = new Set<SearchDiagnostic['status']>([
  'error',
  'failed',
  'rate_limited',
  'disabled',
  'partial',
]);

function outcomeFor(results: number, diagnostics: SearchDiagnostic[]): SearchOutcome {
  const providers = diagnostics.filter((item) => item.id !== 'local_index');
  const configured = providers.filter((item) => item.status !== 'not_configured');
  const failed = providers.filter((item) => FAILURE_STATUSES.has(item.status));
  const incomplete = providers.filter(
    (item) => item.status === 'skipped' && /budget|exhaust|abort|unfinish/i.test(item.detail),
  );
  if (results > 0) return failed.length > 0 || incomplete.length > 0 ? 'partial' : 'results';
  if (configured.length === 0) return 'unconfigured';
  if (
    failed.length + incomplete.length > 0 &&
    failed.length + incomplete.length === configured.length
  ) {
    return 'error';
  }
  if (failed.length > 0 || incomplete.length > 0) return 'partial';
  return 'empty';
}

function synthesisFor(query: string, results: Ranked[]): SynthesisState {
  if (!query.trim() || results.length === 0) return 'not_applicable';
  return results.some((item) => item.summaryReady || item.hit.origin === 'web')
    ? 'possible'
    : 'insufficient';
}

const SCHOLARLY_SKIP =
  'scholarly sources run for research questions, deep mode, or when the fast tier is empty';
const LONGTAIL_SKIP = 'long-tail sources not needed for this query (deep search mode available via API)';
/** Don't start a second wave when the shared budget is already gone. */
const MIN_FOLLOW_UP_BUDGET_MS = 500;

function idleBackend(backend: WebBackend, skipDetail: string): SearchDiagnostic {
  if (!backend.provider) {
    return {
      id: backend.id,
      label: backend.label,
      status: 'not_configured',
      detail: `not configured — set ${backend.missingEnv.join(' or ')}`,
      missingEnv: backend.missingEnv,
      resultCount: 0,
    };
  }
  return {
    id: backend.id,
    label: backend.label,
    status: 'skipped',
    detail: skipDetail,
    missingEnv: [],
    resultCount: 0,
  };
}

/**
 * Fast providers run on every live query. Scholarly providers run in parallel
 * for research-shaped queries and deep mode. Everyday queries that already
 * have fast hits do not wait on them. An empty fast tier gets one follow-up
 * with whatever budget is left. Long-tail providers run only in deep mode.
 */
async function runTieredWebSearch(options: {
  backends: WebBackend[];
  query: string;
  investigation?: InvestigationOptions;
  intent: ReturnType<typeof detectIntent>;
  limit: number;
  signal?: AbortSignal;
  budgetMs: number;
  mode: SearchMode;
}): Promise<{
  results: AnnotatedWebResult[];
  attempts: SearchDiagnostic[];
  queriesTried: string[];
}> {
  const fast = options.backends.filter((backend) => backendTier(backend) === 'fast');
  const deep = options.backends.filter((backend) => backendTier(backend) === 'deep');
  const longtail = options.backends.filter((backend) => backendTier(backend) === 'longtail');
  const deepMode = options.mode === 'deep' || wantsLongtailSources(options.query, options.intent);
  const researchDeep = options.mode === 'deep' || wantsDeepWebSources(options.query, options.intent);
  const fanOptions = {
    query: options.query,
    investigation: options.investigation,
    intent: options.intent,
    limit: options.limit,
    signal: options.signal,
    filter: 'strict' as const,
  };

  const started = performance.now();
  const primary = await fanOutWebSearch({
    ...fanOptions,
    backends: [...fast, ...(researchDeep ? deep : []), ...(deepMode ? longtail : [])],
    budgetMs: options.budgetMs,
  });

  const remaining = Math.max(0, options.budgetMs - (performance.now() - started));
  const followUp =
    (!researchDeep || !deepMode) && primary.results.length === 0 && remaining >= MIN_FOLLOW_UP_BUDGET_MS
      ? await fanOutWebSearch({
          ...fanOptions,
          backends: [...(!researchDeep ? deep : []), ...(!deepMode ? longtail : [])],
          budgetMs: remaining,
        })
      : null;

  const deferred = [
    ...(followUp || researchDeep
      ? []
      : deep.map((backend) =>
          idleBackend(
            backend,
            primary.results.length === 0 ? 'search budget exhausted' : SCHOLARLY_SKIP,
          ),
        )),
    ...(deepMode || followUp ? [] : longtail.map((backend) => idleBackend(backend, LONGTAIL_SKIP))),
  ];

  return mergeFanResults(primary, followUp ?? { results: [], attempts: [], queriesTried: [] }, {
    results: [],
    attempts: deferred,
    queriesTried: [],
  });
}

/**
 * Search configured web providers only. The local document index is kept
 * separate from live search and is never used to manufacture search results.
 */
export async function runUniversalSearch(options: RunSearchOptions): Promise<SearchEnvelope> {
  const started = performance.now();
  const query = options.query;
  const intent = detectIntent(query);
  const mode: SearchMode = options.mode === 'deep' ? 'deep' : 'normal';

  if (!query.trim()) {
    const local = emptyLocalResponse({ ...options.search, q: '' });
    return {
      query: '',
      intent,
      outcome: 'empty',
      synthesis: 'not_applicable',
      mode,
      local,
      results: [],
      total: 0,
      tookMs: roundMs(started),
      attempted: [],
      queriesTried: [],
      diagnostics: [],
      actions: [],
      rewrites: [],
      sourceTypeFacets: {},
    };
  }
  const local = emptyLocalResponse({ ...options.search, q: query });
  const webMode = webModeOf(options);
  // Keep open-web search on by default; only `web=off` disables the fan-out.
  const shouldWeb =
    webMode !== 'off' && query.trim().length > 0 && WEB_INTENTS.has(intent);

  const specs = options.backends ?? describeWebProviders(options.config);
  const budgetMs =
    (mode === 'deep' || wantsLongtailSources(query, intent) || wantsDeepWebSources(query, intent))
      ? (options.config.deepSearchBudgetMs ?? DEFAULT_DEEP_SEARCH_BUDGET_MS)
      : (options.config.searchBudgetMs ?? DEFAULT_SEARCH_BUDGET_MS);
  const fan = shouldWeb
    ? await runTieredWebSearch({
        backends: specs,
        query,
        investigation: options.investigation,
        intent,
        limit: Math.max(options.search.offset + options.search.limit, WEB_MIN_LIMIT),
        signal: options.signal,
        budgetMs,
        mode,
      })
    : {
        results: [],
        attempts: specs.map((spec) => ({
          id: spec.id,
          label: spec.label,
          status: 'skipped' as const,
          detail:
            webMode === 'off'
              ? 'web search disabled for this request'
              : 'web search not used for this query',
          missingEnv: spec.provider ? [] : spec.missingEnv,
          resultCount: 0,
        })),
        queriesTried: [] as string[],
      };

  const tokens = significantTokens(query);
  const webRanked: Ranked[] = fan.results.map((result) => {
    const domain = domainOf(result.url);
    const snippet = (result.snippet ?? '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const publishedAt = result.publishedAt ?? publishedAtFromSnippet(snippet);
    return {
      hit: {
        id: `web:${canonicalUrl(result.url)}`,
        title: highlight(result.title, tokens),
        url: result.url,
        snippet: highlight(snippet.slice(0, SNIPPET_MAX_CHARS), tokens),
        domain,
        origin: 'web' as const,
        provider: result.provider,
        score: scoreMatch(stripQuotes(query), result.title, snippet),
        tags: [],
        publishedAt,
        language: normalizeLanguage(result.language),
        region: result.region?.toUpperCase() || inferRegion(result.url),
        fileType: result.fileType?.toLowerCase() || inferFileType(result.url),
      },
      plainTitle: result.title,
      domain,
      summaryReady: false,
      publishedAt,
    };
  });

  const search = options.search;
  const deduped = dedupe(webRanked);
  const rankable = deduped.map((item) => ({
    hit: item.hit,
    plainTitle: item.plainTitle,
    domain: item.domain,
    publishedAt: item.publishedAt ?? item.hit.updatedAt,
  }));
  const reranked = rerankHits(rankable, stripQuotes(query), { mode, intent }).map((item) => ({
    hit: item.hit,
    plainTitle: item.plainTitle,
    domain: item.domain,
    summaryReady:
      deduped.find((row) => row.hit.id === item.hit.id)?.summaryReady ?? item.hit.origin === 'web',
    publishedAt: item.publishedAt,
  }));

  const eligible = reranked.filter((item) =>
    passesFilters(item, search, options.sourceType ?? search.sourceType),
  );
  const sorted = eligible.sort((a, b) => compareRanked(search.sort, a, b));
  const merged = search.sort === 'relevance' ? diversifyByDomain(sorted) : sorted;
  const page = merged.slice(options.search.offset, options.search.offset + options.search.limit);

  const sourceTypeFacets: Partial<Record<SourceType, number>> = {};
  for (const item of eligible) {
    const type = item.hit.sourceType;
    if (!type) continue;
    sourceTypeFacets[type] = (sourceTypeFacets[type] ?? 0) + 1;
  }

  const localDiagnostic: SearchDiagnostic = {
    id: 'local_index',
    label: 'Local index',
    status: 'skipped',
    detail: 'not used for universal web search',
    missingEnv: [],
    resultCount: 0,
  };
  const diagnostics = [localDiagnostic, ...fan.attempts];
  const attempted = [
    ...fan.attempts
      .filter((item) =>
        ['ok', 'partial', 'failed', 'error', 'rate_limited', 'skipped'].includes(item.status),
      )
      .map((item) => item.label),
  ];
  const outcome = outcomeFor(merged.length, diagnostics);
  const rewrites =
    outcome === 'empty' || outcome === 'error' || merged.length === 0
      ? buildQueryRewrites(query, intent)
      : [];

  return {
    query: query.trim(),
    intent,
    outcome,
    synthesis: synthesisFor(query, merged),
    mode,
    local,
    results: page.map((item) => item.hit),
    total: merged.length,
    tookMs: roundMs(started),
    attempted,
    queriesTried: fan.queriesTried,
    diagnostics,
    actions: buildSearchActions(query, intent),
    rewrites,
    sourceTypeFacets,
  };
}

/** Pull a capture/publish year out of archive-style snippets when present. */
function publishedAtFromSnippet(snippet: string): string | undefined {
  const match =
    /\b(?:Captured|Crawled)\s+(20\d{2}|\d{4})\b/i.exec(snippet) ||
    /\b(19\d{2}|20\d{2})-\d{2}-\d{2}\b/.exec(snippet);
  return match?.[1] ? `${match[1]}-01-01` : undefined;
}
