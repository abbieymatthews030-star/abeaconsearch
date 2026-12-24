import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../core/config.js';
import { createLogger } from '../core/logger.js';
import { PersistentEngine } from '../core/store.js';
import { resetProviderRuntime, runResilient } from '../core/search/provider-runtime.js';
import { buildApp } from './app.js';

const ADMIN_TOKEN = 'test-admin-token';

describe('HTTP API', () => {
  let app: FastifyInstance;
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'beacon-test-'));
    const config = loadConfig({
      dataDir: dir,
      indexFile: path.join(dir, 'index.json'),
      webDir: path.join(dir, 'nonexistent-web'),
      logLevel: 'silent',
      persistDebounceMs: 0,
    });
    const logger = createLogger(config);
    const engine = new PersistentEngine({ indexFile: config.indexFile, debounceMs: 0, logger });
    await engine.load();
    process.env.BEACON_ADMIN_TOKEN = ADMIN_TOKEN;
    app = await buildApp({ config, engine, logger });
    await app.ready();
    // Every request in this suite is made as the admin unless a test says otherwise.
    const rawInject = app.inject.bind(app);
    app.inject = ((opts: InjectOptions | string) =>
      typeof opts === 'object' && opts !== null
        ? rawInject({
            ...opts,
            headers: { authorization: `Bearer ${ADMIN_TOKEN}`, ...opts.headers },
          })
        : rawInject(opts)) as typeof app.inject;
  });

  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
    delete process.env.BEACON_ADMIN_TOKEN;
    await rm(dir, { recursive: true, force: true });
  });

  it('validates image filters and parses false without truthiness coercion', async () => {
    const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      Response.json(String(url).includes('commons') ? {} : {results: [{
        creator: 'Ada', license: 'by', width: 300, mature: true, thumbnail: 'https://api.openverse.org/a',
      }]}));
    const base = '/api/images?q=x&';
    for (const invalid of ['minHeight=0', 'minWidth=4&maxWidth=3', 'safeSearch=no', 'usageRights=x', 'license=x']) {
      expect((await app.inject(base + invalid)).statusCode).toBe(400);
    }
    expect(mock).not.toHaveBeenCalled();
    const url = base + 'safeSearch=false&usageRights=commercial&creator=ada&license=by&minWidth=300';
    expect((await app.inject(url)).json().hits).toHaveLength(1);
    expect((await app.inject(url + '&offset=1')).json()).toMatchObject({
      offset: 1, total: 1, totalRelation: 'exact', hits: [],
    });
    expect((await app.inject(url + '&minHeight=1')).json().hits).toHaveLength(0);
    expect(mock.mock.calls.some(([url]) => String(url).includes('mature=true'))).toBe(true);
  });

  it('requires the admin token for writes and deployment diagnostics, but not public reads', async () => {
    const anon = { authorization: '' };
    const noToken = await app.inject({
      method: 'POST',
      url: '/api/crawl',
      headers: anon,
      payload: { url: 'https://example.com' },
    });
    expect(noToken.statusCode).toBe(401);
    const wrong = await app.inject({
      method: 'DELETE',
      url: '/api/documents/x',
      headers: { authorization: 'Bearer nope' },
    });
    expect(wrong.statusCode).toBe(401);
    const publicRead = await app.inject({ method: 'GET', url: '/api/health', headers: anon });
    expect(publicRead.statusCode).toBe(200);
    const locked = await app.inject({ method: 'GET', url: '/api/settings', headers: anon });
    expect(locked.statusCode).toBe(401);
    const lockedProviders = await app.inject({
      method: 'GET',
      url: '/api/providers',
      headers: anon,
    });
    expect(lockedProviders.statusCode).toBe(401);
    const alt = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: { authorization: '', 'x-admin-token': ADMIN_TOKEN },
      payload: { crawlMaxPages: 7 },
    });
    expect(alt.statusCode).toBe(200);
  });

  it('denies proxying images from hosts outside the allowlist', async () => {
    const evil = await app.inject({
      method: 'GET',
      url: `/api/images/proxy?url=${encodeURIComponent('https://evil.example/a.jpg')}`,
    });
    expect(evil.statusCode).toBe(400);
    expect(evil.json()).toEqual(expect.objectContaining({ error: 'image_host_not_allowed' }));

    const plain = await app.inject({
      method: 'GET',
      url: `/api/images/proxy?url=${encodeURIComponent('http://thumb.wikimedia.org/a.jpg')}`,
    });
    expect(plain.statusCode).toBe(400);

    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.json().images).toEqual({ enabled: true });
  });

  it('proxies allowlisted thumbnails with an Accept header both providers serve', async () => {
    const target = 'https://api.openverse.org/v1/images/abc/thumb/';
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const upstream = new Response(png, {
      status: 200,
      headers: { 'content-type': 'image/png', 'content-length': String(png.byteLength) },
    });
    Object.defineProperty(upstream, 'url', { value: target });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(upstream);

    const res = await app.inject({
      method: 'GET',
      url: `/api/images/proxy?url=${encodeURIComponent(target)}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['cache-control']).toBe('public, max-age=86400, immutable');
    const accept = fetchSpy.mock.calls[0]?.[1]?.headers as Record<string, string> | undefined;
    // Openverse returns 406 to a bare `image/*`; the wildcard keeps it happy.
    expect(accept?.accept).toContain('*/*');
  });

  it('hides image search when the instance disables it', async () => {
    const config = loadConfig({
      dataDir: dir,
      indexFile: path.join(dir, 'images-off.json'),
      webDir: path.join(dir, 'nonexistent-web'),
      logLevel: 'silent',
      persistDebounceMs: 0,
      images: { enabled: false },
    });
    const disabled = await buildApp({ config, logger: createLogger(config) });
    try {
      const search = await disabled.inject({ method: 'GET', url: '/api/images?q=beacon' });
      expect(search.statusCode).toBe(503);
      expect(search.json().error).toBe('image_search_disabled');
      const proxy = await disabled.inject({
        method: 'GET',
        url: `/api/images/proxy?url=${encodeURIComponent('https://thumb.wikimedia.org/a.jpg')}`,
      });
      expect(proxy.statusCode).toBe(503);
    } finally {
      await disabled.close();
    }
  });

  it('serves deployment diagnostics anonymously only when explicitly opted in', async () => {
    const config = loadConfig({
      dataDir: dir,
      indexFile: path.join(dir, 'public.json'),
      webDir: path.join(dir, 'nonexistent-web'),
      logLevel: 'silent',
      persistDebounceMs: 0,
      publicDiagnostics: true,
    });
    const engine = new PersistentEngine({ indexFile: config.indexFile, debounceMs: 0 });
    await engine.load();
    const publicApp = await buildApp({ config, engine });
    await publicApp.ready();
    try {
      const providers = await publicApp.inject({ method: 'GET', url: '/api/providers' });
      expect(providers.statusCode).toBe(200);
      const diagnostics = await publicApp.inject({ method: 'GET', url: '/api/diagnostics' });
      expect(diagnostics.statusCode).toBe(200);
    } finally {
      await publicApp.close();
    }
  });

  it('refuses all admin writes when no token is configured', async () => {
    delete process.env.BEACON_ADMIN_TOKEN;
    const config = loadConfig({
      dataDir: dir,
      indexFile: path.join(dir, 'locked.json'),
      webDir: path.join(dir, 'nonexistent-web'),
      logLevel: 'silent',
      persistDebounceMs: 0,
    });
    const locked = await buildApp({ config, logger: createLogger(config) });
    try {
      const res = await locked.inject({
        method: 'POST',
        url: '/api/documents',
        payload: { title: 't', body: 'b' },
      });
      expect(res.statusCode).toBe(403);
    } finally {
      await locked.close();
    }
  });

  it('sets security headers and a CSP that keeps the bundle same-origin', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(res.headers['strict-transport-security']).toBeUndefined();
    const csp = String(res.headers['content-security-policy']);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain('fonts.googleapis.com');
  });

  it('uses HTTPS and the nearest address behind the trusted proxy', async () => {
    vi.stubEnv('BEACON_TRUST_PROXY', 'true');
    const config = loadConfig({ dataDir: dir, logLevel: 'silent' });
    const proxied = await buildApp({ config }).finally(() => vi.unstubAllEnvs());
    try {
      const res = await proxied.inject({
        url: '/api/query?q=What%20is%20my%20IP%20address&web=off',
        headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '192.0.2.2, 203.0.113.7' },
      });
      expect(res.headers['strict-transport-security']).toContain('max-age=');
      expect(res.json().primary.clientIp).toBe('203.0.113.7');
    } finally {
      await proxied.close();
    }
  });

  it('never reflects arbitrary or opaque origins through CORS', async () => {
    const evil = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { origin: 'https://evil.example' },
    });
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
    const opaque = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { origin: 'null' },
    });
    expect(opaque.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('reports health identically on /health and /api/health', async () => {
    const api = await app.inject({ method: 'GET', url: '/api/health' });
    const bare = await app.inject({ method: 'GET', url: '/health' });
    expect(api.statusCode).toBe(200);
    expect(api.json()).toMatchObject({
      status: 'ok',
      documents: 0,
      plateChecks: expect.any(Object),
      answer: { enabled: true, webSearch: null, llm: [] },
      tor: { enabled: true },
      site: { name: 'Beacon Search', url: '' },
    });
    expect(Object.keys(bare.json()).sort()).toEqual(Object.keys(api.json()).sort());
  });

  it('refuses clearnet hosts on the Tor browse proxy', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/tor/browse?url=' + encodeURIComponent('https://example.com/'),
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatch(/onion/i);
    expect(res.headers['content-security-policy']).toContain('sandbox');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('returns Tor-mode search diagnostics when SOCKS is unreachable', async () => {
    // Point at a closed local port so this stays fast even if a real Tor is running.
    const isolatedDir = await mkdtemp(path.join(tmpdir(), 'beacon-tor-'));
    const config = loadConfig({
      dataDir: isolatedDir,
      indexFile: path.join(isolatedDir, 'index.json'),
      webDir: path.join(isolatedDir, 'nonexistent-web'),
      logLevel: 'silent',
      persistDebounceMs: 0,
      tor: { socksUrl: 'socks5h://127.0.0.1:1', timeoutMs: 800 },
    });
    const logger = createLogger(config);
    const engine = new PersistentEngine({ indexFile: config.indexFile, debounceMs: 0, logger });
    await engine.load();
    const torApp = await buildApp({ config, engine, logger });
    await torApp.ready();
    try {
      const res = await torApp.inject({
        method: 'GET',
        url: '/api/query?q=privacy&tor=true&limit=5',
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.kind).toBe('general');
      // Static directory entries still resolve the page; Ahmia failure is
      // reported honestly as a partial result rather than an empty success.
      expect(body.results.length).toBeGreaterThan(0);
      expect(body.outcome).toBe('partial');
      expect(
        body.diagnostics.some(
          (d: { id: string; status: string }) => d.id === 'tor' && d.status === 'partial',
        ),
      ).toBe(true);
    } finally {
      await torApp.close();
      await rm(isolatedDir, { recursive: true, force: true });
    }
  });

  it('keeps the local index out of universal search results', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/documents',
      payload: {
        id: 'minisearch-ranking-explained',
        title: 'MiniSearch Ranking Explained',
        body: 'MiniSearch ranks documents using term frequency and field boosting, with title matches weighted higher than body matches.',
        tags: ['search', 'ranking'],
      },
    });

    const res = await app.inject({ method: 'GET', url: '/api/query?q=abbiey%20matthews' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.intent).toBe('person');
    expect(body.local.hits).toEqual([]);
    expect(
      body.results.some((hit: { id: string }) => hit.id === 'minisearch-ranking-explained'),
    ).toBe(false);
    expect(body.outcome).toBe('unconfigured');
    const missing = body.diagnostics
      .flatMap((item: { missingEnv: string[] }) => item.missingEnv)
      .join(' ');
    expect(missing).toContain('BRAVE_SEARCH_API_KEY');
    expect(missing).toContain('TAVILY_API_KEY');
    expect(missing).toContain('SEARXNG_URL');
    expect(missing).toContain('MOJEEK_API_KEY');
  });

  it('accepts investigative search controls on the universal query endpoint', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/query?q=research&web=off&preferPrimarySources=true&seekCounterEvidence=true&searchArchives=true',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      query: 'research',
      outcome: 'empty',
    });
  });

  it('searches all source tiers by default while allowing normal mode opt-out', async () => {
    const standard = await app.inject({
      method: 'GET',
      url: '/api/query?q=exoplanet&web=off',
    });
    expect(standard.statusCode).toBe(200);
    expect(standard.json().mode).toBe('deep');

    const normal = await app.inject({
      method: 'GET',
      url: '/api/query?q=exoplanet&web=off&mode=normal',
    });
    expect(normal.statusCode).toBe(200);
    expect(normal.json().mode).toBe('normal');
  });

  it('supports deep mode and its legacy alias on the universal query endpoint', async () => {
    for (const params of ['mode=deep', 'deep=1']) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/query?q=research&web=off&sourceType=forum&${params}`,
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        query: 'research',
        mode: 'deep',
        sourceTypeFacets: {},
      });
    }
  });

  it('validates search filter values', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/query?q=report&web=off&dateFrom=12-01-2026&region=Great-Britain',
    });
    expect(res.statusCode).toBe(400);
    expect(
      res.json().issues.some((issue: { path: string[] }) => issue.path.includes('dateFrom')),
    ).toBe(true);
  });

  it('weaves an answer from the local index and cites its sources', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/documents',
      payload: {
        title: 'Fastify',
        body: 'Fastify is a fast and low-overhead web framework for Node.js. It focuses on developer experience and schema-based validation.',
        tags: [],
        url: 'https://fastify.dev/',
      },
    });

    const bad = await app.inject({ method: 'GET', url: '/api/answer?q=a' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().issues?.length).toBeGreaterThan(0);
    expect(String(bad.json().issues[0].message).length).toBeGreaterThan(0);

    const res = await app.inject({ method: 'GET', url: '/api/answer?q=what%20is%20fastify' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.synthesizer).toBe('extractive');
    expect(body.answer.length).toBeGreaterThan(0);
    expect(body.sources[0].url).toBe('https://fastify.dev/');
    expect(['high', 'medium', 'low', 'none']).toContain(body.confidence);
    expect(body.warnings.join(' ')).toContain('web search is not configured');

    const webOnly = await app.inject({
      method: 'GET',
      url: '/api/answer?q=what%20is%20fastify&webOnly=true',
    });
    expect(webOnly.statusCode).toBe(200);
    expect(webOnly.json().sources).toEqual([]);
  });

  it('returns 404 for /api/answer when answer synthesis is disabled', async () => {
    const config = loadConfig({
      dataDir: dir,
      indexFile: path.join(dir, 'index2.json'),
      webDir: path.join(dir, 'nonexistent-web'),
      logLevel: 'silent',
      persistDebounceMs: 0,
      answer: { enabled: false },
    });
    const engine = new PersistentEngine({ indexFile: config.indexFile, debounceMs: 0 });
    await engine.load();
    const disabled = await buildApp({ config, engine });
    await disabled.ready();
    try {
      const res = await disabled.inject({ method: 'GET', url: '/api/answer?q=anything here' });
      expect(res.statusCode).toBe(404);
      const health = await disabled.inject({ method: 'GET', url: '/api/health' });
      expect(health.json().answer).toEqual({
        enabled: false,
        autoAnswer: false,
        webSearch: null,
        llm: [],
      });
    } finally {
      await disabled.close();
    }
  });

  it('returns error:"not_found" for both unknown routes and missing resources', async () => {
    const route = await app.inject({ method: 'GET', url: '/api/nope' });
    const doc = await app.inject({ method: 'GET', url: '/api/documents/missing-id' });
    expect(route.statusCode).toBe(404);
    expect(doc.statusCode).toBe(404);
    expect(route.json().error).toBe('not_found');
    expect(doc.json().error).toBe('not_found');
  });

  it('creates, fetches, searches and deletes a document', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/api/documents',
      payload: {
        title: 'Fastify guide',
        body: 'Learn how to build APIs with Fastify.',
        tags: ['web'],
      },
    });
    expect(create.statusCode).toBe(201);
    const id = create.json().id as string;

    const get = await app.inject({ method: 'GET', url: `/api/documents/${id}` });
    expect(get.statusCode).toBe(200);
    expect(get.json().title).toBe('Fastify guide');

    const search = await app.inject({ method: 'GET', url: '/api/search?q=fastify' });
    expect(search.statusCode).toBe(200);
    expect(search.json().total).toBe(1);
    expect(search.json().hits[0].snippet).toContain('<mark>');

    const del = await app.inject({ method: 'DELETE', url: `/api/documents/${id}` });
    expect(del.statusCode).toBe(204);

    const missing = await app.inject({ method: 'GET', url: `/api/documents/${id}` });
    expect(missing.statusCode).toBe(404);
  });

  it('returns spelling corrections through local search and autocomplete', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/documents',
      payload: {
        id: 'crawler-guide',
        title: 'Crawler guide',
        body: 'A guide to crawling websites.',
        tags: ['docs'],
      },
    });
    expect(created.statusCode).toBe(201);

    const search = await app.inject({
      method: 'GET',
      url: '/api/search?q=crawlr&fuzzy=false',
    });
    expect(search.statusCode).toBe(200);
    expect(search.json().suggestion).toBe('crawler');

    const suggestions = await app.inject({
      method: 'GET',
      url: '/api/suggest?q=crawlr',
    });
    expect(suggestions.statusCode).toBe(200);
    expect(suggestions.json().suggestions).toContain('crawler');
  });

  it('rejects invalid input with 400 and issue details', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/documents',
      payload: { body: 'no title' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_error');
    expect(Array.isArray(res.json().issues)).toBe(true);
  });

  it('bulk indexes documents', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/documents/bulk',
      payload: {
        documents: [
          { title: 'Alpha', body: 'first', tags: ['x'] },
          { title: 'Beta', body: 'second', tags: ['x'] },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().indexed).toBe(2);

    const stats = await app.inject({ method: 'GET', url: '/api/stats' });
    expect(stats.json().documents).toBe(2);
  });

  it('persists the index across engine restarts', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/documents',
      payload: { title: 'Persisted', body: 'still here', tags: [] },
    });
    await app.close();

    const config = loadConfig({
      dataDir: dir,
      indexFile: path.join(dir, 'index.json'),
      webDir: path.join(dir, 'nonexistent-web'),
      logLevel: 'silent',
      persistDebounceMs: 0,
    });
    const engine = new PersistentEngine({ indexFile: config.indexFile, debounceMs: 0 });
    await engine.load();
    expect(engine.size).toBe(1);
    app = await buildApp({ config, engine });
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/search?q=persisted' });
    expect(res.json().total).toBe(1);
  });

  it('serves the API placeholder page when no web build exists', async () => {
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('Beacon Search API is running');
    expect(res.body).toContain('noindex');
    expect(res.headers['x-robots-tag']).toContain('noindex');
  });

  it('honours ?fuzzy=false in the query string (not a truthy string)', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/documents',
      payload: { title: 'Performance tuning', body: 'about performance', tags: [] },
    });
    // "perfrmance" only matches "performance" via fuzzy search.
    const fuzzy = await app.inject({ method: 'GET', url: '/api/search?q=perfrmance' });
    expect(fuzzy.json().total).toBe(1);
    const exact = await app.inject({ method: 'GET', url: '/api/search?q=perfrmance&fuzzy=false' });
    expect(exact.json().total).toBe(0);
  });

  it('runs offline plate checks and honours ?vehicle=false / ?mot=false', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/plate/LA51ABC?vehicle=false&mot=false',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.valid).toBe(true);
    expect(body.format).toBe('current');
    expect(body.country).toEqual({ code: 'GB', name: 'United Kingdom' });
    expect(body.region.office).toBe('Wimbledon');
    expect(body.summary.status).toBe('ok');
    const vehicleCheck = body.checks.find((c: { id: string }) => c.id === 'dvla-record');
    expect(vehicleCheck.status).toBe('skipped');
  });

  it('lists plate countries and checks a non-UK plate', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/plate/countries' });
    expect(list.statusCode).toBe(200);
    expect(list.json().defaultCountry).toBe('GB');
    expect(list.json().countries.some((c: { code: string }) => c.code === 'FR')).toBe(true);

    const fr = await app.inject({
      method: 'POST',
      url: '/api/plate/check',
      payload: { plate: 'AB-123-CD', country: 'FR', vehicle: false, mot: false },
    });
    expect(fr.statusCode).toBe(200);
    expect(fr.json()).toMatchObject({
      valid: true,
      format: 'fr-siv',
      country: { code: 'FR', name: 'France' },
    });

    const badCountry = await app.inject({
      method: 'POST',
      url: '/api/plate/check',
      payload: { plate: 'AB12CDE', country: 'ZZ' },
    });
    expect(badCountry.statusCode).toBe(400);
  });

  it('routes country-prefixed plate queries through the selected decoder', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/query?q=plate%20FR%20AB-123-CD&web=off',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      kind: 'plate',
      primary: {
        kind: 'plate',
        data: {
          valid: true,
          format: 'fr-siv',
          country: { code: 'FR', name: 'France' },
        },
      },
    });
  });

  it('limits direct clients across changes of forwarding headers', async () => {
    const config = loadConfig({
      dataDir: dir,
      logLevel: 'silent',
      rateLimit: { max: 1, windowMs: 60000 },
    });
    const limited = await buildApp({ config });
    try {
      const get = (ip: string) =>
        limited.inject({ url: '/api/stats', headers: { 'x-forwarded-for': ip } });
      expect((await get('192.0.2.1')).statusCode).toBe(200);
      const denied = await get('192.0.2.2');
      expect(denied.statusCode).toBe(429);
      expect(denied.headers['retry-after']).toBeDefined();
      expect(denied.headers['cache-control']).toBe('no-store');
    } finally {
      await limited.close();
    }
  });

  it('answers caller-network intent with request context and explicit limits', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/query?q=What%20is%20my%20IP%20address&web=off',
      remoteAddress: '203.0.113.7',
      headers: { 'x-forwarded-for': '198.51.100.4' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      intent: 'network',
      kind: 'network',
      primary: {
        kind: 'network',
        connected: true,
        clientIp: '203.0.113.7',
      },
    });
    expect(res.json().primary.notes.join(' ')).toMatch(/cannot determine.*Wi-Fi/i);
  });

  it('accepts the country on the direct GET plate endpoint', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/plate/241D12345?country=IE&vehicle=false&mot=false',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      valid: true,
      format: 'ie-current',
      country: { code: 'IE', name: 'Ireland' },
    });
  });

  it('rejects a malformed plate as invalid, not "fail"', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/plate/check',
      payload: { plate: 'NOT-A-PLATE', vehicle: false, mot: false },
    });
    expect(res.json().valid).toBe(false);
    expect(res.json().summary.status).toBe('invalid');
  });

  it('lists settings, patches one, and rejects an out-of-range value', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/settings' });
    expect(list.statusCode).toBe(200);
    const before = list.json().settings.find((s: { id: string }) => s.id === 'answerMaxSources');
    expect(before).toMatchObject({ isDefault: true });

    const patch = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { answerMaxSources: 4 },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().applied).toEqual(['answerMaxSources']);
    const after = patch.json().settings.find((s: { id: string }) => s.id === 'answerMaxSources');
    expect(after).toMatchObject({ value: 4, isDefault: false });

    const bad = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { answerMaxSources: 999 },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().errors.answerMaxSources).toMatch(/<= 50/);
  });

  it('resets settings back to their defaults', async () => {
    await app.inject({ method: 'PATCH', url: '/api/settings', payload: { crawlMaxPages: 7 } });
    const reset = await app.inject({
      method: 'POST',
      url: '/api/settings/reset',
      payload: { ids: ['crawlMaxPages'] },
    });
    expect(reset.statusCode).toBe(200);
    expect(reset.json().reset).toEqual(['crawlMaxPages']);
    const entry = reset.json().settings.find((s: { id: string }) => s.id === 'crawlMaxPages');
    expect(entry).toMatchObject({ value: 50, isDefault: true });
  });

  it('lists providers derived from real config, with no fabricated entries', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/providers' });
    expect(res.statusCode).toBe(200);
    const ids = res.json().providers.map((p: { id: string }) => p.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        'local_index',
        'crawler',
        'domain_lookups',
        'dvla_vehicle',
        'dvsa_mot',
        'brave',
        'duckduckgo',
        'wayback_machine',
        'answer_web_search',
        'answer_llm',
      ]),
    );
    const dvla = res.json().providers.find((p: { id: string }) => p.id === 'dvla_vehicle');
    expect(dvla.status).toBe('not_configured');
    expect(dvla.testable).toBe(false);
  });

  it('surfaces fan-out health on the matching provider row', async () => {
    resetProviderRuntime();
    await runResilient('duckduckgo', async () => [], { key: 'health-test' });
    const res = await app.inject({ method: 'GET', url: '/api/providers' });
    const duckduckgo = res.json().providers.find((p: { id: string }) => p.id === 'duckduckgo');
    expect(duckduckgo.health).toMatchObject({
      attempts: 1,
      successes: 1,
      failures: 0,
      rateLimits: 0,
    });
    expect(duckduckgo.health.latency.count).toBe(1);
    expect(typeof duckduckgo.health.lastSuccessAt).toBe('string');
    resetProviderRuntime();
  });

  it('404s testing an unknown provider and 400s a non-testable one', async () => {
    const unknown = await app.inject({ method: 'POST', url: '/api/providers/not-a-thing/test' });
    expect(unknown.statusCode).toBe(404);
    const notTestable = await app.inject({
      method: 'POST',
      url: '/api/providers/local_index/test',
    });
    expect(notTestable.statusCode).toBe(400);
  });

  it('reports diagnostics with real counts and the provider list', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/diagnostics' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(typeof body.uptimeSeconds).toBe('number');
    expect(typeof body.checkedAt).toBe('string');
    expect(Array.isArray(body.providers)).toBe(true);
  });

  it('records query latency and exposes it through Server-Timing and diagnostics', async () => {
    const query = await app.inject({ method: 'GET', url: '/api/query?q=latency+sample' });
    expect(query.statusCode).toBe(200);
    expect(query.headers['server-timing']).toMatch(/^query;dur=\d/);

    const diag = await app.inject({ method: 'GET', url: '/api/diagnostics' });
    const latency = diag.json().latency;
    expect(latency.query.count).toBeGreaterThan(0);
    expect(typeof latency.query.p95).toBe('number');
    expect(typeof latency.answer.count).toBe('number');
  });
});

describe('SPA deep links, metadata and HTML 404s', () => {
  let app: FastifyInstance;
  let dir: string;

  const SHELL = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>Default title</title>
<meta name="description" content="default description" />
<meta name="robots" content="index,follow" />
<link rel="canonical" href="https://example.test/" />
<meta property="og:title" content="default" />
<meta property="og:description" content="default description" />
<meta property="og:url" content="https://example.test/" />
<meta name="twitter:title" content="default" />
<meta name="twitter:description" content="default description" />
<script src="/theme-init.js"></script>
</head><body><div id="root"></div></body></html>`;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'beacon-spa-'));
    await writeFile(path.join(dir, 'index.html'), SHELL, 'utf8');
    const config = loadConfig({
      dataDir: dir,
      indexFile: path.join(dir, 'index.json'),
      webDir: dir,
      site: { url: 'https://example.test' },
      logLevel: 'silent',
      persistDebounceMs: 0,
    });
    const engine = new PersistentEngine({ indexFile: config.indexFile, debounceMs: 0 });
    await engine.load();
    app = await buildApp({ config, engine });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('serves a real /about page with its own title and canonical URL', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/about',
      headers: { accept: 'text/html' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('<title>About Beacon Search</title>');
    expect(res.body).toContain('content="noindex,nofollow,noarchive,nosnippet"');
    expect(res.headers['x-robots-tag']).toContain('noindex');
    expect(res.body).toContain('<link rel="canonical" href="https://example.test/about" />');
  });

  it('keeps /search canonical to the landing page and marks it noindex', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/search',
      headers: { accept: 'text/html' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<title>Search · Beacon Search</title>');
    expect(res.body).toContain('content="noindex,nofollow,noarchive,nosnippet"');
    expect(res.body).toContain('<link rel="canonical" href="https://example.test/" />');
  });

  it('accepts trailing slashes on SPA routes', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/privacy/',
      headers: { accept: 'text/html' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<title>Privacy · Beacon Search</title>');
  });

  it('redirects the legacy /docs alias to /about', async () => {
    const res = await app.inject({ method: 'GET', url: '/docs' });
    expect(res.statusCode).toBe(301);
    expect(res.headers.location).toBe('/about');
  });

  it('returns an HTML 404 for unknown HTML routes and JSON for the API', async () => {
    const html = await app.inject({
      method: 'GET',
      url: '/not-a-page',
      headers: { accept: 'text/html' },
    });
    expect(html.statusCode).toBe(404);
    expect(html.headers['content-type']).toContain('text/html');
    expect(html.body).toContain('Page not found');

    const json = await app.inject({
      method: 'GET',
      url: '/not-a-page',
      headers: { accept: 'application/json' },
    });
    expect(json.statusCode).toBe(404);
    expect(json.json().error).toBe('not_found');

    const api = await app.inject({ method: 'GET', url: '/api/not-a-page' });
    expect(api.statusCode).toBe(404);
    expect(api.json().error).toBe('not_found');
  });
});
