import * as cheerio from 'cheerio';
import { DEFAULT_USER_AGENT, type AnswerConfig } from '../../config.js';
import { fetchWithTimeout } from '../../http.js';
import { createDeepKeylessProviders } from './deep-web.js';
import { createLongtailProviders } from './longtail-web.js';

export interface WebProviderSpec {
  id: string;
  label: string;
  missingEnv: string[];
  provider: WebSearchProvider | null;
  /**
   * `fast` for everyday search; `deep` for scholarly / archive sources;
   * `longtail` for deep-mode Wayback / Common Crawl / HN / Reddit / Marginalia.
   */
  tier: 'fast' | 'deep' | 'longtail';
}

export interface WebResult {
  title: string;
  url: string;
  snippet?: string;
  /** ISO publication/capture date when the provider supplies one. */
  publishedAt?: string;
  language?: string;
  region?: string;
  fileType?: string;
}

export interface WebSearchProvider {
  readonly name: string;
  readonly configured: boolean;
  search(query: string, limit: number, signal?: AbortSignal): Promise<WebResult[]>;
}

interface ProviderConfig {
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  /** Ask providers that support it to filter adult results. Defaults to on. */
  safeSearch?: boolean;
}

function safeSearchParam(config: ProviderConfig): boolean {
  return config.safeSearch !== false;
}

/** Brave Search API — https://brave.com/search/api/ (free tier available). */
export class BraveSearchProvider implements WebSearchProvider {
  readonly name = 'Brave Search';
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly safeSearch: boolean;

  constructor(apiKey: string | undefined, config: ProviderConfig) {
    this.apiKey = apiKey?.trim() || undefined;
    this.timeoutMs = config.timeoutMs;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.safeSearch = safeSearchParam(config);
  }

  get configured(): boolean {
    return Boolean(this.apiKey);
  }

  async search(query: string, limit: number, signal?: AbortSignal): Promise<WebResult[]> {
    if (!this.apiKey) return [];
    const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${Math.min(limit, 20)}&safesearch=${this.safeSearch ? 'strict' : 'off'}`;
    const response = await fetchWithTimeout(url, {
      headers: { accept: 'application/json', 'x-subscription-token': this.apiKey },
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
      parentSignal: signal,
    });
    if (!response.ok) throw new Error(`Brave Search returned HTTP ${response.status}`);
    const body = (await response.json()) as {
      web?: {
        results?: Array<{
          title?: string;
          url?: string;
          description?: string;
          language?: string;
        }>;
      };
    };
    return (body.web?.results ?? [])
      .filter(
        (r): r is {
          title?: string;
          url: string;
          description?: string;
          language?: string;
        } => Boolean(r.url),
      )
      .map((r) => ({
        title: stripTags(r.title ?? r.url),
        url: r.url,
        snippet: r.description ? stripTags(r.description) : undefined,
        ...(r.language ? { language: r.language } : {}),
      }));
  }
}

/** Tavily Search API — https://tavily.com/ (search built for LLMs). */
export class TavilySearchProvider implements WebSearchProvider {
  readonly name = 'Tavily';
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(apiKey: string | undefined, config: ProviderConfig) {
    this.apiKey = apiKey?.trim() || undefined;
    this.timeoutMs = config.timeoutMs;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  get configured(): boolean {
    return Boolean(this.apiKey);
  }

  async search(query: string, limit: number, signal?: AbortSignal): Promise<WebResult[]> {
    if (!this.apiKey) return [];
    const response = await fetchWithTimeout('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        api_key: this.apiKey,
        query,
        max_results: Math.min(limit, 20),
        search_depth: 'basic',
      }),
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
      parentSignal: signal,
    });
    if (!response.ok) throw new Error(`Tavily returned HTTP ${response.status}`);
    const body = (await response.json()) as {
      results?: Array<{
        title?: string;
        url?: string;
        content?: string;
        published_date?: string;
      }>;
    };
    return (body.results ?? [])
      .filter(
        (
          r,
        ): r is {
          title?: string;
          url: string;
          content?: string;
          published_date?: string;
        } => Boolean(r.url),
      )
      .map((r) => ({
        title: stripTags(r.title ?? r.url),
        url: r.url,
        snippet: r.content ? stripTags(r.content) : undefined,
        ...(r.published_date ? { publishedAt: r.published_date } : {}),
      }));
  }
}

/** A self-hosted SearXNG instance with the JSON output format enabled. */
export class SearxngProvider implements WebSearchProvider {
  readonly name = 'SearXNG';
  private readonly baseUrl?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly safeSearch: boolean;

  constructor(baseUrl: string | undefined, config: ProviderConfig) {
    this.baseUrl = baseUrl?.trim().replace(/\/+$/, '') || undefined;
    this.timeoutMs = config.timeoutMs;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.safeSearch = safeSearchParam(config);
  }

  get configured(): boolean {
    return Boolean(this.baseUrl);
  }

  async search(query: string, limit: number, signal?: AbortSignal): Promise<WebResult[]> {
    if (!this.baseUrl) return [];
    const url = `${this.baseUrl}/search?format=json&q=${encodeURIComponent(query)}&safesearch=${this.safeSearch ? 2 : 0}`;
    const response = await fetchWithTimeout(url, {
      headers: { accept: 'application/json' },
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
      parentSignal: signal,
    });
    if (!response.ok) throw new Error(`SearXNG returned HTTP ${response.status}`);
    const body = (await response.json()) as {
      results?: Array<{
        title?: string;
        url?: string;
        content?: string;
        publishedDate?: string;
        language?: string;
      }>;
    };
    return (body.results ?? [])
      .filter(
        (
          r,
        ): r is {
          title?: string;
          url: string;
          content?: string;
          publishedDate?: string;
          language?: string;
        } => Boolean(r.url),
      )
      .slice(0, limit)
      .map((r) => ({
        title: stripTags(r.title ?? r.url),
        url: r.url,
        snippet: r.content ? stripTags(r.content) : undefined,
        ...(r.publishedDate ? { publishedAt: r.publishedDate } : {}),
        ...(r.language ? { language: r.language } : {}),
      }));
  }
}

/** Mojeek Search API — an independent web index. */
export class MojeekSearchProvider implements WebSearchProvider {
  readonly name = 'Mojeek';
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly safeSearch: boolean;

  constructor(apiKey: string | undefined, config: ProviderConfig) {
    this.apiKey = apiKey?.trim() || undefined;
    this.timeoutMs = config.timeoutMs;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.safeSearch = safeSearchParam(config);
  }

  get configured(): boolean {
    return Boolean(this.apiKey);
  }

  async search(query: string, limit: number, signal?: AbortSignal): Promise<WebResult[]> {
    if (!this.apiKey) return [];
    const url = new URL('https://api.mojeek.com/search');
    url.searchParams.set('q', query);
    url.searchParams.set('api_key', this.apiKey);
    url.searchParams.set('t', String(Math.min(Math.max(limit, 1), 20)));
    url.searchParams.set('fmt', 'json');
    url.searchParams.set('dlen', '320');
    url.searchParams.set('safe', this.safeSearch ? '1' : '0');
    const response = await fetchWithTimeout(url.toString(), {
      headers: { accept: 'application/json', 'user-agent': DEFAULT_USER_AGENT },
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
      parentSignal: signal,
    });
    if (!response.ok) throw new Error(`Mojeek returned HTTP ${response.status}`);
    const body = (await response.json()) as {
      response?: {
        status?: string;
        results?: Array<{ title?: string; url?: string; desc?: string }>;
      };
    };
    const status = body.response?.status;
    if (status && !/^ok$/i.test(status)) throw new Error(`Mojeek returned ${status}`);
    return (body.response?.results ?? [])
      .filter((hit): hit is { title?: string; url: string; desc?: string } => Boolean(hit.url))
      .slice(0, limit)
      .map((hit) => ({
        title: stripTags(hit.title ?? hit.url),
        url: hit.url,
        snippet: hit.desc ? stripTags(hit.desc) : undefined,
      }));
  }
}

/** DuckDuckGo HTML search blocks non-browser UAs; keep this override local to DDG. */
const DUCKDUCKGO_BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

function stripTags(value: string): string {
  // Search APIs commonly return HTML snippets (and encoded apostrophes/quotes).
  // Cheerio turns both into plain readable text before the UI highlights it.
  const $ = cheerio.load(value);
  return $.text().replace(/\s+/g, ' ').trim();
}

function unwrapDuckDuckGoUrl(href: string): string | null {
  const absolute = href.startsWith('//') ? `https:${href}` : href;
  let parsed: URL;
  try {
    parsed = new URL(absolute, 'https://duckduckgo.com');
  } catch {
    return null;
  }
  const wrapped = parsed.searchParams.get('uddg');
  if (wrapped) {
    try {
      return decodeURIComponent(wrapped);
    } catch {
      return wrapped;
    }
  }
  if (parsed.hostname === 'duckduckgo.com' || parsed.hostname.endsWith('.duckduckgo.com'))
    return null;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed.toString();
}

/**
 * Keyless web search. HTML results first, then the instant-answer JSON API
 * when the HTML endpoint is blocked or empty.
 */
export class DuckDuckGoProvider implements WebSearchProvider {
  readonly name = 'DuckDuckGo';
  readonly configured = true;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly safeSearch: boolean;

  constructor(config: ProviderConfig) {
    this.timeoutMs = config.timeoutMs;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.safeSearch = safeSearchParam(config);
  }

  async search(query: string, limit: number, signal?: AbortSignal): Promise<WebResult[]> {
    // Race HTML + JSON so a slow HTML scrape does not double the wait when
    // the instant-answer API already has usable links.
    let htmlError: unknown;
    let jsonError: unknown;
    const htmlPromise = this.searchHtml(query, limit, signal).catch((error) => {
      htmlError = error;
      return [] as WebResult[];
    });
    const jsonPromise = this.searchJson(query, limit, signal).catch((error) => {
      jsonError = error;
      return [] as WebResult[];
    });

    const first = await Promise.race([
      htmlPromise.then((hits) => ({ source: 'html' as const, hits })),
      jsonPromise.then((hits) => ({ source: 'json' as const, hits })),
    ]);
    if (first.hits.length > 0) return first.hits;

    const htmlHits = await htmlPromise;
    if (htmlHits.length > 0) return htmlHits;
    const jsonHits = await jsonPromise;
    if (jsonHits.length > 0) return jsonHits;
    if (htmlError && jsonError) throw htmlError;
    if (htmlError) throw htmlError;
    if (jsonError) throw jsonError;
    return [];
  }

  private async searchHtml(
    query: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<WebResult[]> {
    const response = await fetchWithTimeout('https://html.duckduckgo.com/html/', {
      method: 'POST',
      headers: {
        accept: 'text/html',
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': DUCKDUCKGO_BROWSER_UA,
      },
      body: `q=${encodeURIComponent(query)}&kl=wt-wt&kp=${this.safeSearch ? 1 : -1}`,
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
      parentSignal: signal,
    });
    if (!response.ok) throw new Error(`DuckDuckGo returned HTTP ${response.status}`);
    const html = await response.text();
    const $ = cheerio.load(html);
    const hits: WebResult[] = [];
    $('.result, .web-result').each((_, el) => {
      if (hits.length >= limit) return;
      const link = $(el).find('a.result__a').first();
      const href = link.attr('href');
      if (!href) return;
      const url = unwrapDuckDuckGoUrl(href);
      if (!url) return;
      const title = link.text().replace(/\s+/g, ' ').trim() || url;
      const snippet = $(el).find('.result__snippet').first().text().replace(/\s+/g, ' ').trim();
      hits.push({ title, url, snippet: snippet || undefined });
    });
    return hits;
  }

  private async searchJson(
    query: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<WebResult[]> {
    const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&no_redirect=1&skip_disambig=0`;
    const response = await fetchWithTimeout(url, {
      headers: { accept: 'application/json', 'user-agent': DUCKDUCKGO_BROWSER_UA },
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
      parentSignal: signal,
    });
    if (!response.ok) throw new Error(`DuckDuckGo returned HTTP ${response.status}`);
    const body = (await response.json()) as {
      Heading?: string;
      AbstractText?: string;
      AbstractURL?: string;
      RelatedTopics?: Array<{
        Text?: string;
        FirstURL?: string;
        Topics?: Array<{ Text?: string; FirstURL?: string }>;
      }>;
    };
    const hits: WebResult[] = [];
    if (body.AbstractURL) {
      hits.push({
        title: body.Heading || body.AbstractURL,
        url: body.AbstractURL,
        snippet: body.AbstractText,
      });
    }
    const pushTopic = (topic: { Text?: string; FirstURL?: string }) => {
      if (!topic.FirstURL || !topic.Text || hits.length >= limit) return;
      const [title, ...rest] = topic.Text.split(' - ');
      hits.push({
        title: title || topic.Text,
        url: topic.FirstURL,
        snippet: rest.join(' - ') || undefined,
      });
    };
    for (const topic of body.RelatedTopics ?? []) {
      pushTopic(topic);
      for (const nested of topic.Topics ?? []) pushTopic(nested);
    }
    return hits.slice(0, limit);
  }
}

/** Keyless Wikipedia search. Useful for people, places, and factual queries. */
export class WikipediaProvider implements WebSearchProvider {
  readonly name = 'Wikipedia';
  readonly configured = true;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: ProviderConfig) {
    this.timeoutMs = config.timeoutMs;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async search(query: string, limit: number, signal?: AbortSignal): Promise<WebResult[]> {
    const url =
      'https://en.wikipedia.org/w/api.php?action=query&list=search&utf8=1&format=json' +
      `&srlimit=${Math.min(limit, 20)}&srprop=snippet&srsearch=${encodeURIComponent(query)}`;
    const response = await fetchWithTimeout(url, {
      headers: {
        accept: 'application/json',
        'user-agent': DEFAULT_USER_AGENT,
      },
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
      parentSignal: signal,
    });
    if (!response.ok) throw new Error(`Wikipedia returned HTTP ${response.status}`);
    const body = (await response.json()) as {
      query?: { search?: Array<{ title?: string; snippet?: string }> };
    };
    return (body.query?.search ?? [])
      .filter((hit): hit is { title: string; snippet?: string } => Boolean(hit.title))
      .slice(0, limit)
      .map((hit) => ({
        title: hit.title,
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(hit.title.replace(/ /g, '_'))}`,
        snippet: hit.snippet ? stripTags(hit.snippet) : undefined,
        language: 'en',
      }));
  }
}

/**
 * Every web backend Beacon can use. Keyed providers are active when their
 * credential is set, whether or not `BEACON_ANSWER_WEB_SEARCH` names them.
 * Keyless backends (DuckDuckGo, Wikipedia, and deep scholarly/archive sources)
 * are on unless keyless search is disabled.
 */
export function describeWebProviders(
  config: AnswerConfig,
  fetchImpl?: typeof fetch,
): WebProviderSpec[] {
  const providerConfig: ProviderConfig = {
    timeoutMs: config.fetchTimeoutMs,
    fetchImpl,
    safeSearch: config.safeSearch ?? true,
  };
  const brave = new BraveSearchProvider(config.braveApiKey, providerConfig);
  const tavily = new TavilySearchProvider(config.tavilyApiKey, providerConfig);
  const searxng = new SearxngProvider(config.searxngUrl, providerConfig);
  const mojeek = new MojeekSearchProvider(config.mojeekApiKey, providerConfig);
  const keyless = config.keylessWebSearch !== false;
  const duckduckgo = new DuckDuckGoProvider(providerConfig);
  const wikipedia = new WikipediaProvider(providerConfig);
  const deep = createDeepKeylessProviders(providerConfig);
  const longtail = createLongtailProviders(
    {
      timeoutMs: config.fetchTimeoutMs,
      fetchImpl,
      marginaliaApiKey: config.longtail.marginaliaApiKey,
    },
    config.longtail,
  );
  const keylessMissing = ['BEACON_KEYLESS_WEB_SEARCH=1'];
  return [
    {
      id: 'brave',
      label: 'Brave Search',
      missingEnv: ['BRAVE_SEARCH_API_KEY'],
      provider: brave.configured ? brave : null,
      tier: 'fast',
    },
    {
      id: 'tavily',
      label: 'Tavily',
      missingEnv: ['TAVILY_API_KEY'],
      provider: tavily.configured ? tavily : null,
      tier: 'fast',
    },
    {
      id: 'searxng',
      label: 'SearXNG',
      missingEnv: ['SEARXNG_URL'],
      provider: searxng.configured ? searxng : null,
      tier: 'fast',
    },
    {
      id: 'mojeek',
      label: 'Mojeek',
      missingEnv: ['MOJEEK_API_KEY'],
      provider: mojeek.configured ? mojeek : null,
      tier: 'fast',
    },
    {
      id: 'duckduckgo',
      label: 'DuckDuckGo',
      missingEnv: keylessMissing,
      provider: keyless ? duckduckgo : null,
      tier: 'fast',
    },
    {
      id: 'wikipedia',
      label: 'Wikipedia',
      missingEnv: keylessMissing,
      provider: keyless ? wikipedia : null,
      tier: 'fast',
    },
    ...deep.map((provider) => {
      const id = provider.name.toLowerCase().replace(/\s+/g, '_');
      // These two answer 403 to Cloudflare's addresses. Keep them for explicit
      // deep mode instead of letting them fail on every research query.
      const datacenterBlocked = id === 'doaj' || id === 'library_of_congress';
      return {
        id,
        label: provider.name,
        missingEnv: keylessMissing,
        provider: keyless ? provider : null,
        tier: datacenterBlocked ? ('longtail' as const) : ('deep' as const),
      };
    }),
    ...longtail.map((provider) => ({
      id: provider.name.toLowerCase().replace(/\s+/g, '_'),
      label: provider.name,
      missingEnv: keylessMissing,
      provider: keyless ? provider : null,
      tier: 'longtail' as const,
    })),
  ];
}

/** Configured providers only, queried together by the search orchestrator. */
export function createWebSearchProviders(
  config: AnswerConfig,
  fetchImpl?: typeof fetch,
): WebSearchProvider[] {
  return describeWebProviders(config, fetchImpl).flatMap((spec) =>
    spec.provider ? [spec.provider] : [],
  );
}
