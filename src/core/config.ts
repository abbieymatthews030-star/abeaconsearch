import path from 'node:path';

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  indexFile: string;
  webDir: string;
  logLevel: string;
  logPretty: boolean;
  /** Exact browser origins allowed to call the API cross-origin. Empty = same-origin only. */
  corsOrigin: string[];
  /** Serve /api/settings, /api/providers and /api/diagnostics without the admin token. */
  publicDiagnostics: boolean;
  persistDebounceMs: number;
  crawlUserAgent: string;
  crawlMaxPages: number;
  crawlConcurrency: number;
  crawlTimeoutMs: number;
  crawlDelayMs: number;
  crawlAllowPrivateHosts: boolean;
  maxBodyBytes: number;
  /** Public website identity (custom domain, product name). */
  site: SiteConfig;
  plate: PlateConfig;
  answer: AnswerConfig;
  images: ImageConfig;
  lookups: LookupsConfig;
  rateLimit: RateLimitConfig;
  tor: TorConfig;
}

export interface SiteConfig {
  /** Display name shown in the UI and meta tags. */
  name: string;
  /**
   * Canonical public origin, e.g. `https://search.example.com`.
   * Empty when unset — the UI falls back to the current browser origin.
   */
  url: string;
}

export interface TorConfig {
  /** When false, Tor routes and Tor-mode search are disabled. */
  enabled: boolean;
  /** socks5h URL so Tor resolves .onion names (e.g. socks5h://127.0.0.1:9050). */
  socksUrl: string;
  /** Per-request timeout for Tor SOCKS fetches (ms). */
  timeoutMs: number;
  /** Hard wall-clock budget for a whole Tor search, including retries/fallbacks (ms). */
  searchTimeoutMs: number;
}

export interface RateLimitConfig {
  /** Max requests per IP per window on /api/*. 0 disables rate limiting entirely. */
  max: number;
  windowMs: number;
}

export interface LookupsConfig {
  /** Master switch for the universal box's domain/IP lookups (DNS + RDAP). */
  enabled: boolean;
  /** Per-request timeout for the DNS / RDAP calls (ms). */
  timeoutMs: number;
}

export interface ImageConfig {
  /** Master switch for the Images tab and `GET /api/images`. */
  enabled: boolean;
  /** Per-request timeout for each image provider (ms). */
  timeoutMs: number;
}

export interface AnswerConfig {
  /** Master switch for the answer-weave layer and `GET /api/answer`. */
  enabled: boolean;
  /** Whether the web UI auto-answers question-like queries. */
  autoAnswer: boolean;
  anthropicApiKey?: string;
  anthropicModel: string;
  openaiApiKey?: string;
  openaiBaseUrl: string;
  openaiModel?: string;
  /** Which web-search provider to use, if any. */
  webSearch?: 'brave' | 'tavily' | 'searxng' | 'mojeek';
  braveApiKey?: string;
  tavilyApiKey?: string;
  searxngUrl?: string;
  mojeekApiKey?: string;
  /** Maximum number of sources gathered per answer. */
  maxSources: number;
  /** Per-request timeout for fetching a source page / web search (ms). */
  fetchTimeoutMs: number;
  /**
   * Overall wait for a live web fan-out (ms). Slow backends are skipped when
   * this budget expires so one hung provider cannot block `/api/query`.
   */
  searchBudgetMs: number;
  /** Timeout for the LLM synthesis call (ms). */
  llmTimeoutMs: number;
  /** Extra domains promoted to the `official` trust tier. */
  trustedDomains: string[];
  /** Allow fetching sources on loopback / private hosts (SSRF guard). */
  allowPrivateHosts: boolean;
  /** Try this LLM first when more than one is configured. */
  preferredLlm?: 'anthropic' | 'openai';
  /** Strip common tracking query params (utm_*, fbclid, ...) from web-search result URLs. */
  stripTrackingParams: boolean;
  /**
   * Keyless web search (DuckDuckGo, Wikipedia, OpenAlex, Semantic Scholar,
   * Crossref, arXiv, Europe PMC, Wikidata, Internet Archive, Open Library,
   * DOAJ, Library of Congress, Project Gutenberg, plus deep-mode long-tail
   * sources). On outside tests so a normal query can reach the web without an
   * API key. Set BEACON_KEYLESS_WEB_SEARCH=0 to disable.
   */
  keylessWebSearch: boolean;
  /**
   * Request strict SafeSearch from providers that support it (DuckDuckGo,
   * Brave, SearXNG, Mojeek). On by default; set BEACON_SAFE_SEARCH=0 to send
   * "off" instead. Providers without a SafeSearch parameter ignore it.
   */
  safeSearch: boolean;
  /** Per-provider switches for deep-mode long-tail sources. */
  longtail: LongtailConfig;
  /** Overall wait for deep-mode fan-out (ms). Longer than the everyday budget. */
  deepSearchBudgetMs: number;
}

export interface LongtailConfig {
  wayback: boolean;
  commonCrawl: boolean;
  hackerNews: boolean;
  reddit: boolean;
  marginalia: boolean;
  /** Optional Marginalia key; defaults to the shared `public` key. */
  marginaliaApiKey?: string;
}

export interface PlateConfig {
  dvlaVesApiKey?: string;
  dvlaVesBaseUrl?: string;
  motClientId?: string;
  motClientSecret?: string;
  motApiKey?: string;
  motTokenUrl?: string;
  motScope?: string;
  motBaseUrl?: string;
  /** Per-request timeout for the DVLA / DVSA HTTP calls (ms). */
  timeoutMs: number;
  /** Index each plate check into the search engine as a document. */
  indexResults: boolean;
}

/** Default crawler / bot User-Agent. Wikipedia also uses this; DuckDuckGo keeps a browser UA. */
export const DEFAULT_USER_AGENT =
  'BeaconSearchBot/1.0 (+https://github.com/abbieymatthews030-star/abeaconsearch)';

/** Default timeouts shared by lookups / HTTP helpers when callers omit one. */
export const DEFAULT_LOOKUP_TIMEOUT_MS = 8_000;
export const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
export const DEFAULT_PLATE_TIMEOUT_MS = 12_000;
/** Default overall wait for live web search across all providers. */
// 2.5s was shorter than one provider's timeout + retry, so most live searches
// ended "partial" by construction. This budget still caps the fan-out while
// giving the paced, retried keyless sources a realistic chance to answer.
export const DEFAULT_SEARCH_BUDGET_MS = 6_000;
/** Default overall wait when deep mode fans out to long-tail sources. */
export const DEFAULT_DEEP_SEARCH_BUDGET_MS = 6_000;

function readInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    throw new Error(`Environment variable ${name} must be an integer, got "${raw}"`);
  }
  return parsed;
}

function readBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

function readString(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw === undefined || raw.trim() === '' ? fallback : raw.trim();
}

/**
 * Read an optional string, accepting both the `BEACON_`-prefixed name and the
 * bare name (the plate provider vars are commonly set with their DVLA/DVSA
 * spelling, e.g. `DVLA_VES_API_KEY`).
 */
function readOptional(name: string): string | undefined {
  const raw = process.env[`BEACON_${name}`] ?? process.env[name];
  return raw === undefined || raw.trim() === '' ? undefined : raw.trim();
}

export interface ConfigOverrides extends Partial<
  Omit<Config, 'site' | 'plate' | 'answer' | 'images' | 'lookups' | 'rateLimit' | 'tor'>
> {
  site?: Partial<SiteConfig>;
  plate?: Partial<PlateConfig>;
  answer?: Partial<AnswerConfig>;
  images?: Partial<ImageConfig>;
  lookups?: Partial<LookupsConfig>;
  rateLimit?: Partial<RateLimitConfig>;
  tor?: Partial<TorConfig>;
}

const WEB_SEARCH_PROVIDERS = ['brave', 'tavily', 'searxng', 'mojeek'] as const;

function readWebSearchProvider(): AnswerConfig['webSearch'] {
  const raw = readOptional('ANSWER_WEB_SEARCH')?.toLowerCase();
  return (WEB_SEARCH_PROVIDERS as readonly string[]).includes(raw ?? '')
    ? (raw as AnswerConfig['webSearch'])
    : undefined;
}

function readList(name: string): string[] {
  const raw = readOptional(name);
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Resolve runtime configuration from environment variables, applying safe
 * defaults so the app runs with zero configuration in any environment.
 */
export function loadConfig(overrides: ConfigOverrides = {}): Config {
  const cwd = process.cwd();
  const dataDir = path.resolve(cwd, readString('BEACON_DATA_DIR', 'data'));
  const nodeEnv = process.env.NODE_ENV ?? 'development';

  const base: Config = {
    host: readString('BEACON_HOST', '0.0.0.0'),
    port: readInt('BEACON_PORT', readInt('PORT', 7700)),
    dataDir,
    indexFile: path.resolve(cwd, readString('BEACON_INDEX_FILE', path.join(dataDir, 'index.json'))),
    webDir: path.resolve(cwd, readString('BEACON_WEB_DIR', 'web/dist')),
    logLevel: readString('BEACON_LOG_LEVEL', nodeEnv === 'test' ? 'silent' : 'info'),
    logPretty: readBool('BEACON_LOG_PRETTY', nodeEnv === 'development'),
    corsOrigin: readString('BEACON_CORS_ORIGIN', '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    publicDiagnostics: readBool('BEACON_PUBLIC_DIAGNOSTICS', false),
    persistDebounceMs: readInt('BEACON_PERSIST_DEBOUNCE_MS', 750),
    crawlUserAgent: readString('BEACON_CRAWL_USER_AGENT', DEFAULT_USER_AGENT),
    crawlMaxPages: readInt('BEACON_CRAWL_MAX_PAGES', 50),
    crawlConcurrency: readInt('BEACON_CRAWL_CONCURRENCY', 4),
    crawlTimeoutMs: readInt('BEACON_CRAWL_TIMEOUT_MS', DEFAULT_HTTP_TIMEOUT_MS),
    crawlDelayMs: readInt('BEACON_CRAWL_DELAY_MS', 150),
    crawlAllowPrivateHosts: readBool('BEACON_CRAWL_ALLOW_PRIVATE', false),
    maxBodyBytes: readInt('BEACON_MAX_BODY_BYTES', 8 * 1024 * 1024),
    site: {
      name: readString('BEACON_SITE_NAME', 'Beacon Search'),
      url: readString('BEACON_SITE_URL', ''),
    },
    plate: {
      dvlaVesApiKey: readOptional('DVLA_VES_API_KEY'),
      dvlaVesBaseUrl: readOptional('DVLA_VES_BASE_URL'),
      motClientId: readOptional('MOT_CLIENT_ID'),
      motClientSecret: readOptional('MOT_CLIENT_SECRET'),
      motApiKey: readOptional('MOT_API_KEY'),
      motTokenUrl: readOptional('MOT_TOKEN_URL'),
      motScope: readOptional('MOT_SCOPE'),
      motBaseUrl: readOptional('MOT_BASE_URL'),
      timeoutMs: readInt('BEACON_PLATE_TIMEOUT_MS', DEFAULT_PLATE_TIMEOUT_MS),
      indexResults: readBool('BEACON_PLATE_INDEX_RESULTS', false),
    },
    answer: {
      enabled: readBool('BEACON_ANSWER_ENABLED', true),
      autoAnswer: readBool('BEACON_ANSWER_AUTO', true),
      anthropicApiKey: readOptional('ANTHROPIC_API_KEY'),
      anthropicModel: readOptional('ANSWER_ANTHROPIC_MODEL') ?? 'claude-opus-5',
      openaiApiKey: readOptional('OPENAI_API_KEY'),
      openaiBaseUrl:
        readOptional('OPENAI_BASE_URL') ??
        readOptional('ANSWER_OPENAI_BASE_URL') ??
        'https://api.openai.com/v1',
      openaiModel: readOptional('ANSWER_OPENAI_MODEL'),
      webSearch: readWebSearchProvider(),
      braveApiKey: readOptional('BRAVE_SEARCH_API_KEY'),
      tavilyApiKey: readOptional('TAVILY_API_KEY'),
      searxngUrl: readOptional('SEARXNG_URL'),
      mojeekApiKey: readOptional('MOJEEK_API_KEY'),
      maxSources: readInt('BEACON_ANSWER_MAX_SOURCES', 8),
      fetchTimeoutMs: readInt('BEACON_ANSWER_FETCH_TIMEOUT_MS', DEFAULT_LOOKUP_TIMEOUT_MS),
      searchBudgetMs: readInt('BEACON_SEARCH_BUDGET_MS', DEFAULT_SEARCH_BUDGET_MS),
      llmTimeoutMs: readInt('BEACON_ANSWER_LLM_TIMEOUT_MS', 30_000),
      trustedDomains: readList('ANSWER_TRUSTED_DOMAINS'),
      allowPrivateHosts: readBool('BEACON_ANSWER_ALLOW_PRIVATE', false),
      preferredLlm: (() => {
        const raw = readOptional('ANSWER_PREFERRED_LLM')?.toLowerCase();
        return raw === 'anthropic' || raw === 'openai' ? raw : undefined;
      })(),
      stripTrackingParams: readBool('BEACON_ANSWER_STRIP_TRACKING_PARAMS', true),
      keylessWebSearch: readBool(
        'BEACON_KEYLESS_WEB_SEARCH',
        (process.env.NODE_ENV ?? 'development') !== 'test',
      ),
      safeSearch: readBool('BEACON_SAFE_SEARCH', true),
      longtail: {
        wayback: readBool('BEACON_LONGTAIL_WAYBACK', true),
        commonCrawl: readBool('BEACON_LONGTAIL_COMMON_CRAWL', true),
        hackerNews: readBool('BEACON_LONGTAIL_HACKER_NEWS', true),
        reddit: readBool('BEACON_LONGTAIL_REDDIT', true),
        marginalia: readBool('BEACON_LONGTAIL_MARGINALIA', true),
        marginaliaApiKey: readOptional('MARGINALIA_API_KEY'),
      },
      deepSearchBudgetMs: readInt('BEACON_DEEP_SEARCH_BUDGET_MS', DEFAULT_DEEP_SEARCH_BUDGET_MS),
    },
    images: {
      enabled: readBool('BEACON_IMAGE_SEARCH', true),
      timeoutMs: readInt('BEACON_IMAGE_SEARCH_TIMEOUT_MS', DEFAULT_LOOKUP_TIMEOUT_MS),
    },
    lookups: {
      enabled: readBool('BEACON_LOOKUPS_ENABLED', true),
      timeoutMs: readInt('BEACON_LOOKUPS_TIMEOUT_MS', DEFAULT_LOOKUP_TIMEOUT_MS),
    },
    rateLimit: {
      max: readInt('BEACON_RATE_LIMIT_MAX', 200),
      windowMs: readInt('BEACON_RATE_LIMIT_WINDOW_MS', 60_000),
    },
    tor: {
      // On by default so a Compose stack with the Tor sidecar "just works";
      // operators can flip BEACON_TOR_ENABLED=false to refuse Tor-mode traffic.
      enabled: readBool('BEACON_TOR_ENABLED', true),
      // Prefer socks5h so Tor resolves .onion names (socks5 would use local DNS).
      socksUrl: (() => {
        const raw = readString('BEACON_TOR_SOCKS', 'socks5h://127.0.0.1:9050');
        return raw.replace(/^socks5:\/\//i, 'socks5h://');
      })(),
      timeoutMs: readInt('BEACON_TOR_TIMEOUT_MS', 45_000),
      // A search must always resolve (results, partial, or an error) well
      // inside the client's request deadline — never stack several 45s fetches.
      searchTimeoutMs: readInt('BEACON_TOR_SEARCH_TIMEOUT_MS', 18_000),
    },
  };

  // Nested configs are merged rather than replaced so callers can override a
  // single nested field without restating the whole sub-config.
  return {
    ...base,
    ...overrides,
    site: { ...base.site, ...overrides.site },
    plate: { ...base.plate, ...overrides.plate },
    answer: {
      ...base.answer,
      ...overrides.answer,
      longtail: { ...base.answer.longtail, ...overrides.answer?.longtail },
    },
    images: { ...base.images, ...overrides.images },
    lookups: { ...base.lookups, ...overrides.lookups },
    rateLimit: { ...base.rateLimit, ...overrides.rateLimit },
    tor: { ...base.tor, ...overrides.tor },
  };
}
