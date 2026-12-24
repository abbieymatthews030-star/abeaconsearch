import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { createAnswerService } from '../core/answer/index.js';
import type { Config } from '../core/config.js';
import { createLogger, type Logger } from '../core/logger.js';
import { createPlateChecker } from '../core/plate/index.js';
import { RuntimeSettingsStore } from '../core/runtime-settings.js';
import { PersistentEngine } from '../core/store.js';
import { apiRoutes, healthPayload, registerErrorHandler, type RouteContext } from './routes.js';

export interface BuildAppOptions {
  config: Config;
  engine?: PersistentEngine;
  logger?: Logger;
  settings?: RuntimeSettingsStore;
}

const PLACEHOLDER_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Beacon Search</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive,nosnippet">
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1.5rem;color:#1a1a2e}code{background:#eee;padding:.15em .4em;border-radius:4px}</style>
</head><body>
<h1>🔦 Beacon Search API is running</h1>
<p>The web UI has not been built yet. Run <code>npm run build:web</code> (or the full
<code>npm run build</code>) and restart, or use the JSON API directly:</p>
<ul>
<li><code>GET /api/health</code></li>
<li><code>GET /api/search?q=your+query</code></li>
<li><code>POST /api/documents</code> — <code>{ "title": "...", "body": "..." }</code></li>
<li><code>POST /api/crawl</code> — <code>{ "url": "https://example.com" }</code></li>
</ul>
</body></html>`;

interface SpaPage {
  title: string;
  description: string;
  /** Canonical path; `/search` maps to `/` to avoid a duplicate landing page. */
  canonicalPath: string;
}

const NOINDEX = 'noindex,nofollow,noarchive,nosnippet';

const SPA_PAGES: Record<string, SpaPage> = {
  '/search': {
    title: 'Search · {site}',
    description:
      'Search the live web across 13 keyless sources at once and get cited answers. No account required.',
    canonicalPath: '/',
  },
  '/history': {
    title: 'Search history · {site}',
    description: 'Manage the history saved in this browser. See Privacy for server logging.',
    canonicalPath: '/history',
  },
  '/images': {
    title: 'Images · {site}',
    description:
      'Search openly licensed images from Wikimedia Commons and Openverse. No account or API key required.',
    canonicalPath: '/images',
  },
  '/about': {
    title: 'About {site}',
    description:
      '{site} is an open-source metasearch engine with real-time multi-source results, cited answers, and no ads or account.',
    canonicalPath: '/about',
  },
  '/privacy': {
    title: 'Privacy · {site}',
    description:
      'What {site} stores, which third-party requests a query makes, and what Tor mode does and does not hide.',
    canonicalPath: '/privacy',
  },
  '/settings': {
    title: 'Settings · {site}',
    description: 'Appearance, search, source and privacy settings.',
    canonicalPath: '/settings',
  },
};

const SPA_ALIASES: Record<string, string> = { '/docs': '/about' };

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Fill the built app shell with page-specific title / description / social tags. */
function renderSpaShell(
  shell: string,
  page: SpaPage,
  canonicalUrl: string,
  siteName: string,
): string {
  const title = escapeAttribute(page.title.replace(/\{site\}/g, siteName));
  const description = escapeAttribute(page.description.replace(/\{site\}/g, siteName));
  const canonical = escapeAttribute(canonicalUrl);
  return shell
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${title}</title>`)
    .replace(
      /<meta\s+name="description"[\s\S]*?>/i,
      `<meta name="description" content="${description}" />`,
    )
    .replace(/<meta\s+name="robots"[^>]*>/i, `<meta name="robots" content="${NOINDEX}" />`)
    .replace(/<link\s+rel="canonical"[^>]*>/i, `<link rel="canonical" href="${canonical}" />`)
    .replace(/<meta\s+property="og:title"[^>]*>/i, `<meta property="og:title" content="${title}" />`)
    .replace(
      /<meta\s+property="og:description"[\s\S]*?>/i,
      `<meta property="og:description" content="${description}" />`,
    )
    .replace(/<meta\s+property="og:url"[^>]*>/i, `<meta property="og:url" content="${canonical}" />`)
    .replace(
      /<meta\s+name="twitter:title"[^>]*>/i,
      `<meta name="twitter:title" content="${title}" />`,
    )
    .replace(
      /<meta\s+name="twitter:description"[\s\S]*?>/i,
      `<meta name="twitter:description" content="${description}" />`,
    );
}

function acceptsHtml(accept: string | undefined): boolean {
  return typeof accept === 'string' && accept.includes('text/html');
}

function notFoundHtml(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Page not found · Beacon Search</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive,nosnippet">
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:34rem;margin:5rem auto;padding:0 1.5rem;color:#f7f6f2;background:#0c0c0d}a{color:#c9b458}</style>
</head><body>
<h1>Page not found</h1>
<p>That page does not exist on this Beacon instance.</p>
<p><a href="/">Search Beacon</a> · <a href="/about">About</a> · <a href="/privacy">Privacy</a></p>
</body></html>`;
}


/** Construct a fully wired Fastify server. Does not start listening. */
export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const { config } = options;
  const logger = options.logger ?? createLogger(config);
  const engine =
    options.engine ??
    new PersistentEngine({
      indexFile: config.indexFile,
      debounceMs: config.persistDebounceMs,
      logger,
    });

  // Load any persisted settings overrides before anything reads `config` —
  // it mutates `config` (and its nested objects) in place, so every service
  // built below, and the rate-limit plugin registered next, sees the
  // user's saved values rather than the raw environment defaults.
  const settings =
    options.settings ??
    new RuntimeSettingsStore({
      file: path.join(config.dataDir, 'settings.json'),
      config,
      logger,
    });
  await settings.load();

  const quietRequests = config.logLevel !== 'debug' && config.logLevel !== 'trace';
  const app = Fastify({
    loggerInstance: logger as FastifyBaseLogger,
    bodyLimit: config.maxBodyBytes,
    trustProxy: process.env.BEACON_TRUST_PROXY === 'true' ? (_address, hop) => hop === 0 : false,
    logController: new LogController({ disableRequestLogging: quietRequests }),
  });

  app.addHook('onRequest', async (request, reply) => {
    if (request.hostname === 'www.abeaconsearch.com') {
      return reply.code(308).header('Location', 'https://abeaconsearch.com' + request.url).send();
    }
  });
  registerErrorHandler(app);
  // CORS is opt-in per origin. An empty allowlist means same-origin only, so a
  // random site (or an opaque "null" origin) never gets a reflection. Public
  // read endpoints stay usable by curl/server clients; CORS only binds browsers.
  const allowedOrigins = new Set(config.corsOrigin);
  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin) return cb(null, true);
      if (origin === 'null') return cb(null, false);
      cb(null, allowedOrigins.has(origin));
    },
    credentials: false,
    methods: ['GET', 'HEAD', 'OPTIONS'],
  });

  app.addHook('onSend', async (request, reply, payload) => {
    if (reply.statusCode === 429) reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'strict-origin-when-cross-origin');
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    reply.header('x-robots-tag', NOINDEX);
    if (request.protocol === 'https') {
      reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    }
    // Routes that render untrusted HTML (the Tor browse proxy) set their own
    // locked-down policy; never weaken it.
    if (!reply.getHeader('content-security-policy')) {
      reply.header(
        'content-security-policy',
        "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data:; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'",
      );
    }
    return payload;
  });

  // Admin write guard. Mirrors the Caddy rule in deploy/Caddyfile.public so a
  // host without that proxy (Railway, Render, Fly…) is still safe: writes to
  // index/document/crawl/settings/provider routes need BEACON_ADMIN_TOKEN,
  // sent as `Authorization: Bearer <token>` or `X-Admin-Token: <token>`.
  // With no token configured those writes are refused outright (fail closed).
  const adminToken = (process.env.BEACON_ADMIN_TOKEN ?? '').trim();
  const adminTokenBuf = Buffer.from(adminToken);
  const PROTECTED_PREFIXES = [
    '/api/index/',
    '/api/documents',
    '/api/crawl',
    '/api/settings',
    '/api/providers',
  ];
  const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
  // Deployment internals: configuration values, provider inventory and runtime
  // diagnostics. Public only when the operator opts in; otherwise the admin
  // token is required even for reads.
  const DIAGNOSTIC_PATHS = ['/api/settings', '/api/providers', '/api/diagnostics'];
  const diagnosticsPath = (urlPath: string) =>
    DIAGNOSTIC_PATHS.some((p) => urlPath === p || urlPath.startsWith(`${p}/`));

  app.addHook('onRequest', async (request, reply) => {
    const urlPath = request.url.split('?')[0] ?? '';
    const isWrite = !SAFE_METHODS.has(request.method);
    const needsWriteAuth = isWrite && PROTECTED_PREFIXES.some((p) => urlPath.startsWith(p));
    const needsReadAuth = !config.publicDiagnostics && diagnosticsPath(urlPath);
    if (!needsWriteAuth && !needsReadAuth) return;

    const auth = request.headers.authorization;
    const header = request.headers['x-admin-token'];
    const supplied =
      (typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7).trim() : '') ||
      (typeof header === 'string' ? header.trim() : '');
    if (!adminToken) {
      return reply.status(403).send({
        error: 'forbidden',
        message: needsReadAuth
          ? 'Diagnostics are not public on this instance'
          : 'Admin writes are disabled on this server (BEACON_ADMIN_TOKEN is not set)',
      });
    }
    const suppliedBuf = Buffer.from(supplied);
    const ok =
      suppliedBuf.length === adminTokenBuf.length && timingSafeEqual(suppliedBuf, adminTokenBuf);
    if (!ok) {
      return reply
        .status(401)
        .send({ error: 'unauthorized', message: 'A valid admin token is required' });
    }
  });

  if (config.rateLimit.max > 0) {
    await app.register(rateLimit, {
      max: config.rateLimit.max,
      timeWindow: config.rateLimit.windowMs,
      errorResponseBuilder: (_request, context) => ({
        statusCode: 429,
        error: 'rate_limited',
        message: `Rate limit exceeded, retry in ${Math.ceil(context.ttl / 1000)}s`,
        retryAfter: Math.ceil(context.ttl / 1000),
      }),
    });
  }

  const answerService = createAnswerService(config, { engine, logger });
  if (answerService) {
    // Index mutations must not keep serving a cached weave built on old docs.
    const notify = () => answerService.clearCache();
    const originalUpsert = engine.upsert.bind(engine);
    const originalRemove = engine.remove.bind(engine);
    const originalClear = engine.clear.bind(engine);
    const originalReplaceAll = engine.replaceAll.bind(engine);
    engine.upsert = ((input: Parameters<typeof engine.upsert>[0]) => {
      const doc = originalUpsert(input);
      notify();
      return doc;
    }) as typeof engine.upsert;
    engine.remove = ((id: string) => {
      const ok = originalRemove(id);
      if (ok) notify();
      return ok;
    }) as typeof engine.remove;
    engine.clear = (() => {
      originalClear();
      notify();
    }) as typeof engine.clear;
    engine.replaceAll = ((docs: Parameters<typeof engine.replaceAll>[0]) => {
      originalReplaceAll(docs);
      notify();
    }) as typeof engine.replaceAll;
  }

  const ctx: RouteContext = {
    config,
    engine,
    settings,
    plateChecker: createPlateChecker(config),
    answerService,
  };
  await app.register(apiRoutes(ctx), { prefix: '/api' });

  // Back-compat / convenience alias so `/health` works without the prefix.
  app.get('/health', async () => healthPayload(ctx));

  const hasWebBuild = existsSync(path.join(config.webDir, 'index.html'));
  if (hasWebBuild) {
    const shell = readFileSync(path.join(config.webDir, 'index.html'), 'utf8');
    const siteBase = (config.site.url || 'https://abeaconsearch.com').replace(/\/+$/, '');
    await app.register(fastifyStatic, { root: config.webDir, wildcard: false });
    const withTrailingSlash = (p: string) => (p === '/' ? [p] : [p, `${p}/`]);
    for (const route of Object.keys(SPA_ALIASES).flatMap(withTrailingSlash)) {
      app.get(route, async (request, reply) => {
        const urlPath = request.url.split('?')[0] ?? '';
        return reply
          .code(301)
          .header('location', SPA_ALIASES[urlPath.replace(/\/+$/, '')] ?? '/')
          .send();
      });
    }
    // Real paths for the SPA tabs so deep links and crawlers get page-specific
    // titles and social tags instead of the generic landing metadata.
    for (const route of Object.keys(SPA_PAGES).flatMap(withTrailingSlash)) {
      app.get(route, async (request, reply) => {
        const urlPath = (request.url.split('?')[0] ?? '').replace(/\/+$/, '') || '/';
        const page = SPA_PAGES[urlPath];
        if (!page) return reply.callNotFound();
        return reply
          .type('text/html; charset=utf-8')
          .header('cache-control', 'public, max-age=0, must-revalidate')
          .send(
            renderSpaShell(shell, page, `${siteBase}${page.canonicalPath}`, config.site.name),
          );
      });
    }
    app.setNotFoundHandler((request, reply) => {
      const urlPath = request.url.split('?')[0] ?? '';
      if (!urlPath.startsWith('/api/') && acceptsHtml(request.headers.accept)) {
        return reply.code(404).type('text/html; charset=utf-8').send(notFoundHtml());
      }
      return reply
        .status(404)
        .send({ error: 'not_found', message: `Route ${request.url} not found` });
    });
    logger.info({ webDir: config.webDir }, 'serving web UI');
  } else {
    app.get('/', async (_request, reply) => reply.type('text/html').send(PLACEHOLDER_PAGE));
    app.setNotFoundHandler((request, reply) =>
      reply.status(404).send({ error: 'not_found', message: `Route ${request.url} not found` }),
    );
    logger.warn({ webDir: config.webDir }, 'web build not found; serving API + placeholder only');
  }

  app.decorate('engine', engine);
  app.decorate('appConfig', config);
  app.addHook('onClose', async () => {
    await engine.close();
  });

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    engine: PersistentEngine;
    appConfig: Config;
  }
}
