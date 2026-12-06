import { describeWebProviders } from '../answer/providers/web-search.js';
import { DEFAULT_SEARCH_BUDGET_MS, type AnswerConfig } from '../config.js';
import { highlight } from '../text.js';
import { roundMs } from '../timing.js';
import type { BeaconDocument, SearchQuery, SearchResponse } from '../types.js';
import type { AnnotatedWebResult, WebBackend } from './fanout.js';
import { fanOutWebSearch } from './fanout.js';
import { buildSearchActions, detectIntent, stripQuotes } from './intent.js';
import { canonicalUrl, domainOf, scoreMatch, significantTokens, titleKey } from './relevance.js';
import type {
  DisplayHit,
  InvestigationOptions,
  SearchDiagnostic,
  SearchEnvelope,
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
   * `auto` and `force` use live web sources. `off` skips live search.
   */
  web?: WebMode;
  /** Optional query expansions for focused evidence discovery. */
  investigation?: InvestigationOptions;
  /** Test override. When set, these backends are used instead of the configured providers. */
  backends?: WebBackend[];
  signal?: AbortSignal;
}

interface Ranked {
  hit: DisplayHit;
  plainTitle: string;
  domain?: string;
  summaryReady: boolean;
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
  'factual',
  'general',
]);

const WEB_MIN_LIMIT = 8;
const SNIPPET_MAX_CHARS = 320;
function webModeOf(options: RunSearchOptions): WebMode {
  return options.web ?? 'auto';
}

/** Tag filters are AND, matching the local engine. Source matches the chip label (`provider`). */
function passesFilters(item: Ranked, search: SearchQuery): boolean {
  if (search.source && item.hit.provider !== search.source) return false;
  if (search.tags.length > 0 && !search.tags.every((tag) => item.hit.tags.includes(tag))) {
    return false;
  }
  return true;
}

function compareRanked(sort: SearchQuery['sort'], a: Ranked, b: Ranked): number {
  if (sort === 'title') {
    return a.plainTitle.localeCompare(b.plainTitle) || b.hit.score - a.hit.score;
  }
  if (sort === 'newest' || sort === 'oldest') {
    const av = a.hit.updatedAt ?? '';
    const bv = b.hit.updatedAt ?? '';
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

/** Query every configured source concurrently under one shared deadline. */
async function runTieredWebSearch(options: {
  backends: WebBackend[];
  query: string;
  investigation?: InvestigationOptions;
  intent: ReturnType<typeof detectIntent>;
  limit: number;
  signal?: AbortSignal;
  budgetMs: number;
}): Promise<{
  results: AnnotatedWebResult[];
  attempts: SearchDiagnostic[];
  queriesTried: string[];
}> {
  return fanOutWebSearch({
    backends: options.backends,
    query: options.query,
    investigation: options.investigation,
    intent: options.intent,
    limit: options.limit,
    signal: options.signal,
    filter: 'strict',
    budgetMs: options.budgetMs,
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

  if (!query.trim()) {
    const local = emptyLocalResponse({ ...options.search, q: '' });
    return {
      query: '',
      intent,
      outcome: 'empty',
      synthesis: 'not_applicable',
      local,
      results: [],
      total: 0,
      tookMs: roundMs(started),
      attempted: [],
      queriesTried: [],
      diagnostics: [],
      actions: [],
    };
  }
  const local = emptyLocalResponse({ ...options.search, q: query });
  const webMode = webModeOf(options);
  const shouldWeb = webMode !== 'off' && WEB_INTENTS.has(intent);

  const specs = options.backends ?? describeWebProviders(options.config);
  const fan = shouldWeb
    ? await runTieredWebSearch({
        backends: specs,
        query,
        investigation: options.investigation,
        intent,
        limit: Math.max(options.search.limit, WEB_MIN_LIMIT),
        signal: options.signal,
        budgetMs: options.config.searchBudgetMs ?? DEFAULT_SEARCH_BUDGET_MS,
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
      },
      plainTitle: result.title,
      domain,
      summaryReady: false,
    };
  });

  const search = options.search;
  const merged = dedupe(webRanked)
    .filter((item) => passesFilters(item, search))
    .sort((a, b) => compareRanked(search.sort, a, b));
  const page = merged.slice(options.search.offset, options.search.offset + options.search.limit);

  const localDiagnostic: SearchDiagnostic = {
    id: 'local_index',
    label: 'Local index',
    status: 'skipped',
    detail: 'not used for universal web search',
    missingEnv: [],
    resultCount: 0,
  };
  const diagnostics = [localDiagnostic, ...fan.attempts];
  const CONTACTED_STATUSES = new Set<SearchDiagnostic['status']>([
    'ok',
    'partial',
    'failed',
    'error',
    'rate_limited',
    'skipped',
  ]);
  const attempted = fan.attempts
    .filter((item) => CONTACTED_STATUSES.has(item.status))
    .map((item) => item.label);

  return {
    query: query.trim(),
    intent,
    outcome: outcomeFor(merged.length, diagnostics),
    synthesis: synthesisFor(query, merged),
    local,
    results: page.map((item) => item.hit),
    total: merged.length,
    tookMs: roundMs(started),
    attempted,
    queriesTried: fan.queriesTried,
    diagnostics,
    actions: buildSearchActions(query, intent),
  };
}
