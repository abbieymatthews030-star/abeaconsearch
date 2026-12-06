import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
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
    trustProxy: true,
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
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'strict-origin-when-cross-origin');
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=()');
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
    await app.register(fastifyStatic, { root: config.webDir, wildcard: false });
    app.setNotFoundHandler((request, reply) => {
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
