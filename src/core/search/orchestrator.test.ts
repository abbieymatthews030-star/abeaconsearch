import { describe, expect, it } from 'vitest';
import type { WebSearchProvider } from '../answer/providers/web-search.js';
import { loadConfig } from '../config.js';
import { SearchEngine } from '../search-engine.js';
import type { WebBackend } from './fanout.js';
import { spellingVariant } from './intent.js';
import { runUniversalSearch } from './orchestrator.js';
import { isCloseSpelling } from './relevance.js';
import type { SearchQuery } from '../types.js';

function searchQuery(q: string): SearchQuery {
  return {
    q,
    limit: 10,
    offset: 0,
    tags: [],
    fuzzy: true,
    prefix: true,
    sort: 'relevance',
    allowPartialMatch: true,
  };
}

function backend(
  name: string,
  search: WebSearchProvider['search'],
  id = name.toLowerCase(),
  tier: 'fast' | 'deep' | 'longtail' = 'fast',
): WebBackend {
  return {
    id,
    label: name,
    missingEnv: [],
    tier,
    provider: { name, configured: true, search },
  };
}

function miniSearchDoc(engine: SearchEngine): void {
  engine.upsert({
    id: 'minisearch-ranking-explained',
    title: 'MiniSearch Ranking Explained',
    body: 'MiniSearch ranks documents using term frequency and field boosting, with title matches weighted higher than body matches.',
    tags: ['search', 'ranking'],
  });
}

const config = loadConfig({ answer: { keylessWebSearch: false } }).answer;

describe('runUniversalSearch', () => {
  it('returns web results for a person-name query', async () => {
    const engine = new SearchEngine();
    miniSearchDoc(engine);
    const result = await runUniversalSearch({
      query: 'abbiey matthews',
      search: searchQuery('abbiey matthews'),
      engine,
      config,
      backends: [
        backend('DuckDuckGo', async () => [
          {
            title: 'Abbiey Matthews',
            url: 'https://example.com/abbiey-matthews',
            snippet: 'Abbiey Matthews is a software engineer.',
          },
        ]),
      ],
    });

    expect(result.intent).toBe('person');
    expect(result.results.map((hit) => hit.url)).toContain('https://example.com/abbiey-matthews');
    expect(result.results.some((hit) => hit.id === 'minisearch-ranking-explained')).toBe(false);
    expect(result.outcome === 'results' || result.outcome === 'partial').toBe(true);
  });

  it.each([
    ['github login', 'navigation'],
    ['images of alpine lakes', 'image'],
    ['graph neural network papers', 'research'],
  ] as const)('fans out the web for %s intent', async (query, intent) => {
    const result = await runUniversalSearch({
      query,
      search: searchQuery(query),
      engine: new SearchEngine(),
      config,
      backends: [
        backend('DuckDuckGo', async () => [
          {
            title: query,
            url: `https://example.com/${intent}`,
            snippet: query,
          },
        ]),
      ],
    });

    expect(result.intent).toBe(intent);
    expect(result.results).toHaveLength(1);
  });

  it('uses external results when the local index has nothing relevant', async () => {
    const engine = new SearchEngine();
    const result = await runUniversalSearch({
      query: 'abbiey matthews',
      search: searchQuery('abbiey matthews'),
      engine,
      config,
      backends: [
        backend('Wikipedia', async () => [
          {
            title: 'Abbiey Matthews',
            url: 'https://en.wikipedia.org/wiki/Abbiey_Matthews',
            snippet: 'Abbiey Matthews — biography.',
          },
        ]),
      ],
    });

    expect(result.local.total).toBe(0);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.origin).toBe('web');
    expect(result.results[0]?.domain).toBe('en.wikipedia.org');
  });

  it('rejects an irrelevant MiniSearch local result', async () => {
    const engine = new SearchEngine();
    miniSearchDoc(engine);
    const result = await runUniversalSearch({
      query: 'abbiey matthews',
      search: searchQuery('abbiey matthews'),
      engine,
      config,
      backends: [backend('DuckDuckGo', async () => [])],
    });

    expect(result.results.some((hit) => /minisearch/i.test(hit.title))).toBe(false);
    expect(result.local.hits).toHaveLength(0);
    expect(result.outcome).toBe('empty');
  });

  it('never returns indexed documents as universal search results', async () => {
    const engine = new SearchEngine();
    miniSearchDoc(engine);
    const result = await runUniversalSearch({
      query: 'minisearch ranking',
      search: searchQuery('minisearch ranking'),
      engine,
      config,
      backends: [backend('DuckDuckGo', async () => [])],
    });

    expect(result.results).toEqual([]);
    expect(result.local.hits).toEqual([]);
  });

  it('does not use the local index when web search is disabled', async () => {
    const engine = new SearchEngine();
    engine.upsert({
      id: 'abbiey-profile',
      title: 'Abbiey Matthews',
      body: 'Abbiey Matthews profile.',
      tags: ['person'],
    });
    const result = await runUniversalSearch({
      query: 'abb matt',
      search: searchQuery('abb matt'),
      engine,
      config,
      web: 'off',
    });

    expect(result.results).toEqual([]);
    expect(result.local.hits).toEqual([]);
  });

  it('returns the other provider when one provider fails', async () => {
    const engine = new SearchEngine();
    const result = await runUniversalSearch({
      query: 'abbiey matthews',
      search: searchQuery('abbiey matthews'),
      engine,
      config,
      backends: [
        backend(
          'Brave Search',
          async () => {
            throw new Error('HTTP 503');
          },
          'brave',
        ),
        backend('DuckDuckGo', async () => [
          {
            title: 'Abbiey Matthews',
            url: 'https://example.com/abbiey',
            snippet: 'Abbiey Matthews',
          },
        ]),
      ],
    });

    expect(result.results.map((hit) => hit.url)).toEqual(['https://example.com/abbiey']);
    expect(result.diagnostics.some((item) => item.id === 'brave' && item.status === 'failed')).toBe(
      true,
    );
    expect(result.outcome).toBe('partial');
  });

  it('returns error when every configured web provider fails and nothing matches', async () => {
    const engine = new SearchEngine();
    const result = await runUniversalSearch({
      query: 'abbiey matthews',
      search: searchQuery('abbiey matthews'),
      engine,
      config,
      backends: [
        backend(
          'Brave Search',
          async () => {
            throw new Error('HTTP 503');
          },
          'brave',
        ),
        backend(
          'DuckDuckGo',
          async () => {
            throw new Error('HTTP 502');
          },
          'duckduckgo',
        ),
      ],
    });

    expect(result.results).toEqual([]);
    expect(result.outcome).toBe('error');
  });

  it('returns partial when a source times out even though another source completes empty', async () => {
    const engine = new SearchEngine();
    const result = await runUniversalSearch({
      query: 'missing person name',
      search: searchQuery('missing person name'),
      engine,
      config: { ...config, searchBudgetMs: 30 },
      backends: [
        backend('Empty Search', async () => []),
        backend('Slow Search', async (_q, _limit, signal) => {
          await new Promise<void>((resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => {
                const error = new Error('aborted');
                error.name = 'AbortError';
                reject(error);
              },
              { once: true },
            );
          });
          return [];
        }),
      ],
    });

    expect(result.results).toEqual([]);
    expect(result.outcome).toBe('partial');
    expect(
      result.diagnostics.some(
        (item) => item.id === 'slow search' && item.detail.toLowerCase().includes('budget'),
      ),
    ).toBe(true);
  });

  it('names the missing provider settings when nothing is configured', async () => {
    const engine = new SearchEngine();
    const result = await runUniversalSearch({
      query: 'abbiey matthews',
      search: searchQuery('abbiey matthews'),
      engine,
      config,
    });

    expect(result.outcome).toBe('unconfigured');
    expect(result.results).toHaveLength(0);
    const missing = result.diagnostics.flatMap((item) => item.missingEnv).join(' ');
    expect(missing).toContain('BRAVE_SEARCH_API_KEY');
    expect(missing).toContain('TAVILY_API_KEY');
    expect(missing).toContain('SEARXNG_URL');
    expect(missing).toContain('MOJEEK_API_KEY');
    expect(missing).toContain('BEACON_KEYLESS_WEB_SEARCH=1');
  });

  it('returns an empty outcome when providers find nothing relevant', async () => {
    const engine = new SearchEngine();
    miniSearchDoc(engine);
    const result = await runUniversalSearch({
      query: 'abbiey matthews',
      search: searchQuery('abbiey matthews'),
      engine,
      config,
      backends: [
        backend('DuckDuckGo', async () => [
          {
            title: 'MiniSearch Ranking Explained',
            url: 'https://example.com/minisearch',
            snippet: 'Term frequency and field boosting.',
          },
        ]),
      ],
    });

    expect(result.outcome).toBe('empty');
    expect(result.results).toHaveLength(0);
    expect(result.synthesis).toBe('not_applicable');
  });

  it('allows retrieved web pages to supply a cited summary', async () => {
    const engine = new SearchEngine();
    const result = await runUniversalSearch({
      query: 'abbiey matthews',
      search: searchQuery('abbiey matthews'),
      engine,
      config,
      backends: [
        backend('DuckDuckGo', async () => [
          {
            title: 'Abbiey Matthews',
            url: 'https://example.com/abbiey-matthews',
            snippet: 'Abbiey Matthews',
          },
        ]),
      ],
    });

    expect(result.results.length).toBeGreaterThan(0);
    expect(result.synthesis).toBe('possible');
    expect(result.outcome).toBe('results');
  });

  it('tries the exact quoted name before a spelling variant', async () => {
    const engine = new SearchEngine();
    const calls: string[] = [];
    const result = await runUniversalSearch({
      query: 'abbiey matthews',
      search: searchQuery('abbiey matthews'),
      engine,
      config,
      backends: [
        backend('DuckDuckGo', async (q) => {
          calls.push(q);
          if (q === '"abbiey matthews"') {
            return [
              {
                title: 'Abbiey Matthews',
                url: 'https://example.com/exact',
                snippet: 'Abbiey Matthews profile',
              },
            ];
          }
          return [];
        }),
      ],
    });

    expect(calls[0]).toBe('"abbiey matthews"');
    expect(calls).toContain('abbiey matthews');
    expect(calls).toContain('matthews abbiey');
    expect(calls).toContain('abbey matthews');
    expect(result.results[0]?.url).toBe('https://example.com/exact');
    expect(result.queriesTried).toEqual([
      '"abbiey matthews"',
      'abbiey matthews',
      'matthews abbiey',
      'abbey matthews',
    ]);
  });

  it('falls back to a spelling variant when the exact name finds nothing', async () => {
    const engine = new SearchEngine();
    const calls: string[] = [];
    expect(spellingVariant('abbiey matthews')).toBe('abbey matthews');
    const result = await runUniversalSearch({
      query: 'abbiey matthews',
      search: searchQuery('abbiey matthews'),
      engine,
      config,
      backends: [
        backend('DuckDuckGo', async (q) => {
          calls.push(q);
          if (q.toLowerCase() === 'abbey matthews') {
            return [
              {
                title: 'Abbey Matthews',
                url: 'https://example.com/abbey',
                snippet: 'Abbey Matthews',
              },
            ];
          }
          return [];
        }),
      ],
    });

    expect(calls[0]).toBe('"abbiey matthews"');
    expect(calls).toContain('abbiey matthews');
    expect(calls).toContain('abbey matthews');
    expect(result.results.map((hit) => hit.url)).toContain('https://example.com/abbey');
    expect(
      result.actions.some(
        (action) => action.id === 'spelling' && action.query === 'abbey matthews',
      ),
    ).toBe(true);
    expect(result.actions.some((action) => action.id === 'exact')).toBe(true);
    expect(result.actions.some((action) => action.id === 'web')).toBe(true);
    expect(result.actions.some((action) => action.id === 'add')).toBe(true);
  });

  it('does not merge indexed documents into web search results', async () => {
    const engine = new SearchEngine();
    const older = engine.upsert({
      id: 'older-doc',
      title: 'Beacon ranking notes',
      body: 'Beacon ranking notes explain how the local index orders title matches.',
      tags: ['ranking'],
      source: 'handbook',
    });
    const newer = engine.upsert({
      id: 'newer-doc',
      title: 'Beacon ranking update',
      body: 'Beacon ranking update covers the same title matching rules with a later edit.',
      tags: ['ranking'],
      source: 'handbook',
    });
    older.updatedAt = '2020-01-01T00:00:00.000Z';
    newer.updatedAt = '2024-06-01T00:00:00.000Z';

    const search = {
      ...searchQuery('beacon ranking'),
      sort: 'newest' as const,
      tags: ['ranking'],
    };
    const result = await runUniversalSearch({
      query: 'beacon ranking',
      search,
      engine,
      config,
      web: 'force',
      backends: [
        backend('DuckDuckGo', async () => [
          {
            title: 'Beacon ranking elsewhere',
            url: 'https://example.com/beacon-ranking',
            snippet: 'Beacon ranking elsewhere on the web.',
          },
        ]),
      ],
    });

    expect(result.results).toEqual([]);
    expect(result.results.every((hit) => hit.origin === 'web')).toBe(true);

    const oldest = await runUniversalSearch({
      query: 'beacon ranking',
      search: { ...search, sort: 'oldest' },
      engine,
      config,
      web: 'off',
    });
    expect(oldest.results).toEqual([]);
  });

  it('checks the web for a general query that already has local hits', async () => {
    const engine = new SearchEngine();
    miniSearchDoc(engine);
    let calls = 0;
    const automatic = await runUniversalSearch({
      query: 'minisearch ranking',
      search: searchQuery('minisearch ranking'),
      engine,
      config,
      backends: [
        backend('DuckDuckGo', async () => {
          calls += 1;
          return [];
        }),
      ],
    });
    expect(calls).toBeGreaterThan(0);
    expect(automatic.diagnostics.some((item) => item.id === 'duckduckgo')).toBe(true);

    const forced = await runUniversalSearch({
      query: 'minisearch ranking',
      search: searchQuery('minisearch ranking'),
      engine,
      config,
      web: 'force',
      backends: [
        backend('DuckDuckGo', async () => {
          calls += 1;
          return [
            {
              title: 'MiniSearch ranking',
              url: 'https://example.com/minisearch-ranking',
              snippet: 'MiniSearch ranking on the web.',
            },
          ];
        }),
      ],
    });
    expect(calls).toBeGreaterThan(1);
    expect(forced.results.some((hit) => hit.origin === 'web')).toBe(true);

    calls = 0;
    const off = await runUniversalSearch({
      query: 'minisearch ranking',
      search: searchQuery('minisearch ranking'),
      engine,
      config,
      web: 'off',
      backends: [
        backend('DuckDuckGo', async () => {
          calls += 1;
          return [];
        }),
      ],
    });
    expect(calls).toBe(0);
    expect(off.results).toEqual([]);
    expect(
      off.diagnostics.some((item) => item.detail === 'web search disabled for this request'),
    ).toBe(true);
  });

  it('does not wait on scholarly sources for an everyday person lookup that already has hits', async () => {
    const engine = new SearchEngine();
    let deepCalls = 0;
    const result = await runUniversalSearch({
      query: 'abbiey matthews',
      search: searchQuery('abbiey matthews'),
      engine,
      config: { ...config, searchBudgetMs: 2_000 },
      backends: [
        backend('DuckDuckGo', async () => [
          {
            title: 'Abbiey Matthews one',
            url: 'https://example.com/a1',
            snippet: 'Abbiey Matthews profile one.',
          },
          {
            title: 'Abbiey Matthews two',
            url: 'https://example.com/a2',
            snippet: 'Abbiey Matthews profile two.',
          },
          {
            title: 'Abbiey Matthews three',
            url: 'https://example.com/a3',
            snippet: 'Abbiey Matthews profile three.',
          },
        ]),
        backend(
          'OpenAlex',
          async () => {
            deepCalls += 1;
            return [
              {
                title: 'Should not run',
                url: 'https://openalex.org/also-found',
                snippet: 'Abbiey Matthews paper.',
              },
            ];
          },
          'openalex',
          'deep',
        ),
      ],
    });

    expect(deepCalls).toBe(0);
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.diagnostics.find((item) => item.id === 'openalex')?.status).toBe('skipped');
  });

  it('searches deep sources for a research question even when the fast tier has hits', async () => {
    const engine = new SearchEngine();
    let deepCalls = 0;
    const result = await runUniversalSearch({
      query: 'what is CRISPR?',
      search: searchQuery('what is CRISPR?'),
      engine,
      config: { ...config, searchBudgetMs: 2_000 },
      backends: [
        backend('DuckDuckGo', async () => [
          {
            title: 'CRISPR',
            url: 'https://example.com/crispr',
            snippet: 'CRISPR is a gene editing system.',
          },
        ]),
        backend(
          'OpenAlex',
          async () => {
            deepCalls += 1;
            return [
              {
                title: 'CRISPR paper',
                url: 'https://openalex.org/crispr',
                snippet: 'A CRISPR research paper.',
              },
            ];
          },
          'openalex',
          'deep',
        ),
      ],
    });

    expect(deepCalls).toBeGreaterThan(0);
    expect(result.results.some((hit) => hit.url === 'https://openalex.org/crispr')).toBe(true);
  });

  it('asks scholarly sources when the fast tier finds nothing', async () => {
    const engine = new SearchEngine();
    let deepCalls = 0;
    const result = await runUniversalSearch({
      query: 'abbiey matthews',
      search: searchQuery('abbiey matthews'),
      engine,
      config: { ...config, searchBudgetMs: 2_000 },
      backends: [
        backend('DuckDuckGo', async () => [], 'fast-web'),
        backend(
          'OpenAlex',
          async () => {
            deepCalls += 1;
            return [
              {
                title: 'Abbiey Matthews paper',
                url: 'https://openalex.org/W1',
                snippet: 'Abbiey Matthews paper.',
              },
            ];
          },
          'openalex',
          'deep',
        ),
      ],
    });

    expect(deepCalls).toBeGreaterThan(0);
    expect(result.results.some((hit) => hit.url === 'https://openalex.org/W1')).toBe(true);
  });

  it('retries a source after an unusable response and combines unique hits', async () => {
    const engine = new SearchEngine();
    const calls: string[] = [];
    const result = await runUniversalSearch({
      query: 'abbiey matthews',
      search: searchQuery('abbiey matthews'),
      engine,
      config,
      backends: [
        backend('DuckDuckGo', async (q) => {
          calls.push(q);
          if (q === '"abbiey matthews"') {
            return [{ title: '', url: 'javascript:alert(1)' }];
          }
          return [
            {
              title: 'Abbey Matthews',
              url: 'https://example.com/abbey',
              snippet: 'Abbey Matthews profile.',
            },
          ];
        }),
        backend('Wikipedia', async () => [
          {
            title: 'Abbey Matthews',
            url: 'https://example.com/abbey?utm_source=test',
            snippet: 'Abbey Matthews profile.',
          },
        ]),
      ],
    });

    expect(calls.length).toBeGreaterThan(1);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.url).toBe('https://example.com/abbey');
    expect(result.diagnostics.find((item) => item.id === 'duckduckgo')?.detail).toMatch(
      /retried.*unusable/i,
    );
  });

  it('does not treat matthews as a fuzzy match for matches', () => {
    expect(isCloseSpelling('matthews', 'matches')).toBe(false);
    expect(isCloseSpelling('perfrmance', 'performance')).toBe(true);
  });

  it('does not use the local index for short technical queries', async () => {
    const engine = new SearchEngine();
    engine.upsert({
      id: 'ai-systems',
      title: 'AI systems',
      body: 'An overview of artificial intelligence systems.',
      tags: ['research'],
    });

    const result = await runUniversalSearch({
      query: 'AI',
      search: searchQuery('AI'),
      engine,
      config,
      web: 'off',
    });

    expect(result.results).toEqual([]);
    expect(result.local.hits).toEqual([]);
  });

  it('does not prefer a publisher domain over an equally relevant earlier hit', async () => {
    const result = await runUniversalSearch({
      query: 'climate change effects',
      search: searchQuery('climate change effects'),
      engine: new SearchEngine(),
      config,
      backends: [
        backend('Search', async () => [
          {
            title: 'Climate change effects',
            url: 'https://example.net/climate',
            snippet: 'Climate change effects overview.',
          },
          {
            title: 'Climate change effects',
            url: 'https://example.gov/climate',
            snippet: 'Climate change effects overview.',
          },
        ]),
      ],
    });

    expect(result.results.map((hit) => hit.url)).toEqual([
      'https://example.net/climate',
      'https://example.gov/climate',
    ]);
  });

  it('orders repeated domains with other sources in relevance mode', async () => {
    const result = await runUniversalSearch({
      query: 'climate change',
      search: searchQuery('climate change'),
      engine: new SearchEngine(),
      config,
      backends: [
        backend('Search', async () => [
          {
            title: 'Climate change report one',
            url: 'https://example.com/one',
            snippet: 'Climate change report one.',
          },
          {
            title: 'Climate change report two',
            url: 'https://example.com/two',
            snippet: 'Climate change report two.',
          },
          {
            title: 'Climate change report three',
            url: 'https://example.com/three',
            snippet: 'Climate change report three.',
          },
          {
            title: 'Climate change independent report',
            url: 'https://indie.example/report',
            snippet: 'Climate change independent report.',
          },
        ]),
      ],
    });

    expect(result.results.slice(0, 3).map((hit) => hit.domain)).toEqual([
      'example.com',
      'indie.example',
      'example.com',
    ]);
  });

  it('uses provider publication dates to rank time-sensitive results', async () => {
    const veryRecent = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const result = await runUniversalSearch({
      query: 'latest release notes',
      search: searchQuery('latest release notes'),
      engine: new SearchEngine(),
      config,
      backends: [
        backend('Search', async () => [
          {
            title: 'Latest release notes',
            url: 'https://example.com/old',
            snippet: 'Latest release notes archive.',
            publishedAt: '2023-01-01',
          },
          {
            title: 'Latest release notes',
            url: 'https://news.example/new',
            snippet: 'Latest release notes today.',
            publishedAt: veryRecent,
          },
        ]),
      ],
    });

    expect(result.results[0]?.url).toBe('https://news.example/new');
    expect(result.results[0]?.rankReasons).toContain('very recent source');
  });

  it('applies date, locale, file, source-type, and recency filters together', async () => {
    const recent = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const search = {
      ...searchQuery('latest UK pdf report'),
      dateFrom: '2025-01-01',
      dateTo: '2099-01-01',
      language: 'en',
      region: 'GB',
      fileType: 'pdf',
      recency: 'week' as const,
      sourceType: 'official' as const,
    };
    const result = await runUniversalSearch({
      query: search.q,
      search,
      engine: new SearchEngine(),
      config,
      backends: [
        backend('Search', async () => [
          {
            title: 'Latest UK PDF report',
            url: 'https://www.gov.uk/report.pdf',
            snippet: 'Latest UK PDF report from the official source.',
            publishedAt: recent,
            language: 'en',
            region: 'GB',
          },
          {
            title: 'Latest UK PDF report in France',
            url: 'https://www.gov.fr/report.pdf',
            snippet: 'Latest UK PDF report in French.',
            publishedAt: recent,
            language: 'fr',
            region: 'FR',
          },
          {
            title: 'Latest UK HTML report',
            url: 'https://www.gov.uk/report',
            snippet: 'Latest UK HTML report.',
            publishedAt: recent,
            language: 'en',
            region: 'GB',
          },
        ]),
      ],
    });

    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.url).toBe('https://www.gov.uk/report.pdf');
    expect(result.results[0]).toMatchObject({
      language: 'en',
      region: 'GB',
      fileType: 'pdf',
      sourceType: 'official',
    });
  });

  it('runs targeted queries for primary sources, counterevidence, and archives', async () => {
    const queries: string[] = [];
    const result = await runUniversalSearch({
      query: 'What records document the research history?',
      search: searchQuery('What records document the research history?'),
      engine: new SearchEngine(),
      config,
      investigation: {
        preferPrimarySources: true,
        seekCounterEvidence: true,
        searchArchives: true,
      },
      backends: [
        backend('Research', async (query) => {
          queries.push(query);
          return [];
        }),
      ],
    });

    expect(queries).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/primary source.*original document/i),
        expect.stringMatching(/counterevidence.*alternative explanation/i),
        expect.stringMatching(/archive.*historical record.*Internet Archive/i),
      ]),
    );
    expect(result.queriesTried).toEqual(queries);
  });

  it('queries long-tail backends only in deep mode and labels source types', async () => {
    const engine = new SearchEngine();
    let longtailCalls = 0;
    const normal = await runUniversalSearch({
      query: 'indie search engines',
      search: searchQuery('indie search engines'),
      engine,
      config,
      mode: 'normal',
      backends: [
        backend('DuckDuckGo', async () => [
          {
            title: 'Indie search engines overview',
            url: 'https://en.wikipedia.org/wiki/Indie_search',
            snippet: 'Indie search engines overview.',
          },
        ]),
        backend(
          'Marginalia',
          async () => {
            longtailCalls += 1;
            return [
              {
                title: 'Small web notes',
                url: 'https://tilde.club/~ada/search.html',
                snippet: 'Indie search engines on the small web.',
              },
            ];
          },
          'marginalia',
          'longtail',
        ),
      ],
    });
    expect(longtailCalls).toBe(0);
    expect(normal.mode).toBe('normal');
    expect(
      normal.diagnostics.some(
        (item) => item.id === 'marginalia' && /deep search mode/i.test(item.detail),
      ),
    ).toBe(true);

    const deep = await runUniversalSearch({
      query: 'indie search engines',
      search: searchQuery('indie search engines'),
      engine,
      config,
      mode: 'deep',
      backends: [
        backend('DuckDuckGo', async () => [
          {
            title: 'Indie search engines overview',
            url: 'https://en.wikipedia.org/wiki/Indie_search',
            snippet: 'Indie search engines overview.',
          },
        ]),
        backend(
          'Marginalia',
          async () => {
            longtailCalls += 1;
            return [
              {
                title: 'Small web notes',
                url: 'https://tilde.club/~ada/search.html',
                snippet: 'Indie search engines on the small web.',
              },
            ];
          },
          'marginalia',
          'longtail',
        ),
      ],
    });
    expect(longtailCalls).toBe(1);
    expect(deep.mode).toBe('deep');
    expect(deep.results.some((hit) => hit.provider === 'Marginalia')).toBe(true);
    expect(deep.results.every((hit) => hit.sourceType && hit.rankReasons?.length)).toBe(true);
    expect(Object.keys(deep.sourceTypeFacets).length).toBeGreaterThan(0);
  });

  it('returns rewrites and failed-provider diagnostics when every source errors', async () => {
    const engine = new SearchEngine();
    const result = await runUniversalSearch({
      query: 'obscure widget protocol',
      search: searchQuery('obscure widget protocol'),
      engine,
      config,
      mode: 'deep',
      backends: [
        backend('DuckDuckGo', async () => {
          throw new Error('upstream down');
        }),
        backend(
          'Hacker News',
          async () => {
            throw new Error('rate limited');
          },
          'hacker_news',
          'longtail',
        ),
      ],
    });
    expect(result.outcome).toBe('error');
    expect(result.results).toHaveLength(0);
    expect(result.rewrites.length).toBeGreaterThan(0);
    expect(
      result.diagnostics.some((item) => ['error', 'failed', 'rate_limited'].includes(item.status)),
    ).toBe(true);
  });
});
