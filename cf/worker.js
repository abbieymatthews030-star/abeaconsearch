/* eslint-disable no-console */
/* global scheduler */
import { DurableObject } from 'cloudflare:workers';
import { allowRequest, cacheControlFor, isExpensiveApi, pruneBuckets } from './edge.js';

/**
 * Cloudflare Containers front door for Beacon Search.
 *
 * The Worker owns one Durable Object instance. That instance boots the
 * Docker image, waits for Fastify's /api/health endpoint, and forwards every
 * request to the container over its internal HTTP port.
 */

const CONTAINER_PORT = 8080;
const INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000;
const READY_ATTEMPTS = 300;
const READY_INTERVAL_MS = 200;

/**
 * Bump this whenever the container's environment or image needs to replace a
 * container that is already running. The Durable Object compares it with the
 * value stored in its own storage and restarts the container when they differ.
 */
const CONTAINER_REVISION = '2026-12-12.1';

/** Secrets and runtime settings copied from the Worker into the container. */
const PASSTHROUGH = [
  'BEACON_ADMIN_TOKEN',
  'BEACON_LOG_LEVEL',
  'BEACON_SITE_NAME',
  'BEACON_SITE_URL',
  'BRAVE_SEARCH_API_KEY',
  'TAVILY_API_KEY',
  'SEARXNG_URL',
  'ANTHROPIC_API_KEY',
  'ANSWER_ANTHROPIC_MODEL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'ANSWER_OPENAI_MODEL',
  'ANSWER_PREFERRED_LLM',
  'DVLA_VES_API_KEY',
  'MOT_CLIENT_ID',
  'MOT_CLIENT_SECRET',
  'MOT_API_KEY',
  'BEACON_IMAGE_SEARCH',
  'BEACON_IMAGE_SEARCH_TIMEOUT_MS',
  'BEACON_LOOKUPS_ENABLED',
  'MOJEEK_API_KEY',
];

export class BeaconContainer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.starting = undefined;
    this.monitoring = undefined;
    this.rates = new Map();

    void ctx.blockConcurrencyWhile(async () => {
      const container = ctx.container;
      if (!container) return;

      const applied = await ctx.storage.get('containerRevision');
      if (container.running && applied !== CONTAINER_REVISION) {
        await container.destroy(`container revision changed to ${CONTAINER_REVISION}`);
      }
      await ctx.storage.put('containerRevision', CONTAINER_REVISION);

      if (container.running) {
        await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
        this.observeExit();
      }
    });
  }

  async fetch(request) {
    // A warm Durable Object would otherwise keep serving the previous image
    // until Cloudflare evicts it, so re-check the revision on every request.
    const container = this.ctx.container;
    if (container) {
      const applied = await this.ctx.storage.get('containerRevision');
      if (applied !== CONTAINER_REVISION) {
        if (container.running) {
          await container.destroy(`container revision changed to ${CONTAINER_REVISION}`);
        }
        await this.ctx.storage.put('containerRevision', CONTAINER_REVISION);
      }
    }

    const limited = this.limitSearch(request);
    if (limited) return limited;

    this.starting ??= this.startAndWaitForPort().finally(() => {
      this.starting = undefined;
    });
    await this.starting;

    const incoming = new URL(request.url);
    const target = new URL(incoming);
    target.protocol = 'http:';
    target.host = 'container';

    const forwarded = new Request(target, request);
    forwarded.headers.delete('host');
    forwarded.headers.set('x-forwarded-host', incoming.host);
    forwarded.headers.set('x-forwarded-proto', incoming.protocol.replace(':', ''));
    if (!forwarded.headers.has('x-forwarded-for')) {
      forwarded.headers.set('x-forwarded-for', request.headers.get('cf-connecting-ip') ?? '');
    }

    return this.ctx.container.getTcpPort(CONTAINER_PORT).fetch(forwarded);
  }

  async startAndWaitForPort() {
    const container = this.ctx.container;
    if (!container) {
      throw new Error('Beacon container binding is not configured');
    }

    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: 'basic',
        enableInternet: true,
        env: this.containerEnv(),
      });
    }

    this.observeExit();
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);

    const port = container.getTcpPort(CONTAINER_PORT);
    for (let attempt = 0; attempt < READY_ATTEMPTS; attempt += 1) {
      try {
        const response = await port.fetch('http://container/api/health', {
          signal: AbortSignal.timeout(1500),
        });
        await response.body?.cancel();
        if (response.ok) return;
      } catch {
        // Container is still booting; retry the readiness probe only.
      }
      await scheduler.wait(READY_INTERVAL_MS);
    }

    throw new Error(`Beacon container did not become ready on port ${CONTAINER_PORT}`);
  }

  limitSearch(request) {
    const url = new URL(request.url);
    if (!isExpensiveApi(url.pathname)) return null;
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const now = Date.now();
    pruneBuckets(this.rates, now);
    const decision = allowRequest(this.rates, ip, now);
    if (decision.ok) return null;
    return Response.json(
      {
        error: 'rate_limited',
        message: 'Too many searches from this address. Try again shortly.',
      },
      {
        status: 429,
        headers: {
          'retry-after': String(decision.retryAfter),
          'cache-control': 'no-store',
        },
      },
    );
  }

  containerEnv() {
    const env = {
      PORT: String(CONTAINER_PORT),
      BEACON_PORT: String(CONTAINER_PORT),
      BEACON_HOST: '0.0.0.0',
      BEACON_DATA_DIR: '/tmp/beacon-data',
      BEACON_WEB_DIR: '/app/web/dist',
      BEACON_TOR_ENABLED: 'true',
      BEACON_LOOKUPS_ENABLED: 'true',
      BEACON_ANSWER_ALLOW_PRIVATE: 'false',
      BEACON_CRAWL_ALLOW_PRIVATE: 'false',
    };

    for (const key of PASSTHROUGH) {
      const value = this.env[key];
      if (typeof value === 'string' && value.length > 0) {
        env[key] = value;
      }
    }

    return env;
  }

  observeExit() {
    if (this.monitoring) return;
    this.monitoring = this.ctx.container
      .monitor()
      .then(() => console.log('Beacon container exited successfully'))
      .catch((error) => console.error('Beacon container failed:', error))
      .finally(() => {
        this.monitoring = undefined;
      });
    this.ctx.waitUntil(this.monitoring);
  }
}

function applyCacheHeaders(response, cacheControl, edge) {
  response.headers.set('cache-control', cacheControl);
  response.headers.set('cloudflare-cdn-cache-control', cacheControl);
  response.headers.set('x-beacon-edge', edge);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.hostname === 'www.abeaconsearch.com' || (url.hostname === 'abeaconsearch.com' && url.protocol === 'http:')) {
      url.hostname = 'abeaconsearch.com';
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 308);
    }

    const cacheable = request.method === 'GET' || request.method === 'HEAD';
    const cacheControl = cacheable ? cacheControlFor(url.pathname) : null;
    const cacheKey =
      cacheControl && !request.headers.has('authorization')
        ? new Request(url.toString(), { method: 'GET' })
        : null;
    if (cacheKey) {
      const hit = await caches.default.match(cacheKey);
      if (hit) {
        const cached = request.method === 'HEAD' ? new Response(null, hit) : new Response(hit.body, hit);
        applyCacheHeaders(cached, cacheControl, 'hit');
        return cached;
      }
    }

    const response = await env.BEACON_CONTAINER.getByName('primary').fetch(request);
    if (!cacheKey || request.method !== 'GET' || !response.ok || response.headers.has('set-cookie')) {
      return response;
    }

    const stored = new Response(response.body, response);
    applyCacheHeaders(stored, cacheControl, 'miss');
    ctx.waitUntil(caches.default.put(cacheKey, stored.clone()));
    return stored;
  },
};
