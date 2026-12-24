import { isIP } from 'node:net';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { AnswerBusyError, type AnswerService } from '../core/answer/index.js';
import type { Config } from '../core/config.js';
import { DEFAULT_USER_AGENT } from '../core/config.js';
import { crawl } from '../core/crawler.js';
import { isAllowedThumbnailUrl, normalizeThumbnailUrl, searchImages } from '../core/images/search.js';
import { CalculationError, evaluateExpression } from '../core/lookups/calculator.js';
import { lookupDomain } from '../core/lookups/domain.js';
import { lookupIp } from '../core/lookups/ip.js';
import { endpointLatency } from '../core/metrics.js';
import type { PlateChecker } from '../core/plate/checker.js';
import { listCountries, normalizeCountryCode, plateCheckToDocument } from '../core/plate/index.js';
import { ProbeCache, listProviders, testProvider } from '../core/providers.js';
import {
  classifyQuery,
  type ClassifiedQuery,
  type PrimaryResult,
  type UniversalQueryResponse,
} from '../core/query-router.js';
import { runUniversalSearch } from '../core/search/orchestrator.js';
import type { RuntimeSettingsStore } from '../core/runtime-settings.js';
import type { PersistentEngine } from '../core/store.js';
import { roundMs } from '../core/timing.js';
import {
  browseOnion,
  getTorStatus,
  searchTorNetwork,
  torHitsToDisplay,
  type TorStatus,
} from '../core/tor/index.js';
import {
  FALSEY,
  answerQuerySchema,
  booleanParam,
  bulkInputSchema,
  crawlInputSchema,
  documentInputSchema,
  optionalBooleanParam,
  searchQuerySchema,
  suggestQuerySchema,
} from '../core/types.js';

const countryParam = z
  .string()
  .min(2)
  .max(32)
  .optional()
  .transform((value, ctx) => {
    if (value === undefined || value.trim() === '') return undefined;
    const normalized = normalizeCountryCode(value);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Unknown plate country "${value}". Use an ISO 3166-1 alpha-2 code (e.g. GB, US, DE, AU).`,
      });
      return z.NEVER;
    }
    return normalized;
  });

const plateCheckQuerySchema = z.object({
  vehicle: booleanParam(true),
  mot: booleanParam(true),
  index: optionalBooleanParam,
  referenceDate: z.string().datetime().optional(),
  country: countryParam,
});

const plateCheckBodySchema = plateCheckQuerySchema.extend({
  plate: z.string().min(1).max(24),
});

const idParam = z.object({ id: z.string().min(1) });

export interface RouteContext {
  config: Config;
  engine: PersistentEngine;
  plateChecker: PlateChecker;
  answerService: AnswerService | null;
  settings: RuntimeSettingsStore;
}

/** Canonical `/health` body, used by both `/health` and `/api/health`. */
export function healthPayload(
  ctx: Pick<RouteContext, 'engine' | 'plateChecker' | 'answerService' | 'config'>,
) {
  const answerCaps = ctx.answerService?.capabilities;
  const persistError = ctx.engine.lastPersistError;
  return {
    status: persistError ? ('degraded' as const) : ('ok' as const),
    documents: ctx.engine.size,
    indexEmpty: ctx.engine.size === 0,
    uptimeSeconds: Math.round(process.uptime()),
    lastPersistedAt: ctx.engine.lastPersistedAt,
    // Storage errors can contain filesystem paths; only expose them on
    // instances that opted into public diagnostics.
    lastPersistError: ctx.config.publicDiagnostics ? persistError : null,
    plateChecks: ctx.plateChecker.capabilities,
    answer: answerCaps
      ? {
          ...answerCaps,
          enabled: Boolean(ctx.config.answer.enabled && answerCaps.enabled),
        }
      : { enabled: false as const, autoAnswer: false, webSearch: null, llm: [] as string[] },
    lookups: { enabled: ctx.config.lookups.enabled },
    images: { enabled: ctx.config.images.enabled },
    tor: {
      enabled: ctx.config.tor.enabled,
      ...(ctx.config.publicDiagnostics ? { socksUrl: ctx.config.tor.socksUrl } : {}),
    },
    site: {
      name: ctx.config.site.name,
      url: ctx.config.site.url,
    },
  };
}

function torErrorPage(message: string, url: string): string {
  const safeMsg = message.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const safeUrl = url.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Tor browse error</title>
<style>body{margin:0;font:14px/1.5 ui-monospace,Menlo,monospace;background:#1a0a24;color:#f5f0fa}
main{max-width:36rem;margin:3rem auto;padding:1.5rem;background:#fff;color:#0a0a0a;border:2px solid #000}
a{color:#4b1d6b}</style></head><body><main>
<h1>Could not open onion link</h1>
<p>${safeMsg}</p>
<p><code>${safeUrl}</code></p>
<p><a href="/">← Back to ABEACON</a></p>
</main></body></html>`;
}

async function runTorQuery(
  ctx: RouteContext,
  q: string,
  limit: number,
  offset: number,
  signal?: AbortSignal,
): Promise<UniversalQueryResponse> {
  const started = performance.now();
  const emptyLocal = {
    query: q.trim(),
    total: 0,
    limit,
    offset,
    tookMs: 0,
    hits: [],
    facets: { tags: {}, sources: {} },
  };

  if (!ctx.config.tor.enabled) {
    return {
      query: q.trim(),
      intent: 'general',
      outcome: 'unconfigured',
      synthesis: 'not_applicable',
      mode: 'normal',
      local: emptyLocal,
      results: [],
      total: 0,
      tookMs: Number((performance.now() - started).toFixed(1)),
      attempted: ['Tor'],
      queriesTried: [q.trim()].filter(Boolean),
      diagnostics: [
        {
          id: 'tor',
          label: 'Tor',
          status: 'not_configured',
          detail: 'Tor is disabled (BEACON_TOR_ENABLED=false)',
          missingEnv: ['BEACON_TOR_ENABLED'],
          resultCount: 0,
        },
      ],
      actions: [],
      rewrites: [],
      sourceTypeFacets: {},
      kind: 'general',
      primary: null,
    };
  }

  // No pre-flight probe: it doubles latency and can itself burn the whole
  // deadline. The search below has a hard total budget and always returns.
  const { hits, diagnostics } = await searchTorNetwork(q, {
    socksUrl: ctx.config.tor.socksUrl,
    timeoutMs: ctx.config.tor.searchTimeoutMs,
    signal,
    limit: Math.min(Math.max(limit + offset, limit), 40),
  });
  const display = torHitsToDisplay(hits, q);
  const page = display.slice(offset, offset + limit);
  const ahmiaHits = hits.filter((hit) => hit.provider === 'Ahmia').length;
  const detailParts = [
    `${hits.length} onion result${hits.length === 1 ? '' : 's'} (${ahmiaHits} from Ahmia index)`,
    diagnostics.ahmia ? `Ahmia: ${diagnostics.ahmia}` : 'Ahmia ok',
    `directory ${diagnostics.directory}`,
  ];
  const partial = Boolean(diagnostics.ahmia) && page.length > 0;
  const failed = Boolean(diagnostics.ahmia) && page.length === 0;

  return {
    query: q.trim(),
    intent: 'general',
    outcome: failed ? 'error' : partial ? 'partial' : page.length > 0 ? 'results' : 'empty',
    synthesis: 'not_applicable',
    mode: 'normal',
    local: emptyLocal,
    results: page,
    total: display.length,
    tookMs: Number((performance.now() - started).toFixed(1)),
    attempted: ['Tor', 'Ahmia', 'Tor directory'],
    queriesTried: [q.trim()].filter(Boolean),
    diagnostics: [
      {
        id: 'tor',
        label: 'Tor',
        status: failed ? 'error' : partial ? 'partial' : 'ok',
        detail: detailParts.join(' · '),
        missingEnv: [],
        resultCount: hits.length,
      },
    ],
    actions: [],
    rewrites: [],
    sourceTypeFacets: {},
    kind: 'general',
    primary: null,
  };
}

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

function hasHttpStatus(
  error: unknown,
): error is { statusCode: number; message?: string; validation?: unknown } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    typeof (error as { statusCode: unknown }).statusCode === 'number'
  );
}

export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: unknown, request, reply) => {
    if (error instanceof z.ZodError) {
      reply.status(400).send({
        error: 'validation_error',
        message: 'Request did not match the expected schema.',
        issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
      return;
    }
    const codeFor = (status: number) =>
      status === 404 ? 'not_found' : status === 429 ? 'rate_limited' : 'request_error';
    if (error instanceof AnswerBusyError) {
      reply.status(503).send({ error: 'busy', message: error.message });
      return;
    }
    if (error instanceof HttpError) {
      reply
        .status(error.statusCode)
        .send({ error: codeFor(error.statusCode), message: error.message });
      return;
    }
    if (hasHttpStatus(error) && (error.validation || error.statusCode < 500)) {
      const status = error.statusCode ?? 400;
      reply
        .status(status)
        .send({ error: codeFor(status), message: error.message ?? 'Bad request' });
      return;
    }
    request.log.error({ err: error }, 'unhandled error');
    reply.status(500).send({ error: 'internal_error', message: 'Something went wrong.' });
  });
}

async function resolvePrimary(
  classified: ClassifiedQuery,
  config: Config,
  plateChecker: PlateChecker,
  engine: PersistentEngine,
  clientIp?: string,
): Promise<PrimaryResult | null> {
  switch (classified.kind) {
    case 'domain':
      return config.lookups.enabled
        ? {
            kind: 'domain',
            domain: classified.value,
            enabled: true,
            data: await lookupDomain(classified.value, { timeoutMs: config.lookups.timeoutMs }),
          }
        : { kind: 'domain', domain: classified.value, enabled: false };
    case 'ip':
      return config.lookups.enabled
        ? {
            kind: 'ip',
            ip: classified.value,
            enabled: true,
            data: await lookupIp(classified.value, { timeoutMs: config.lookups.timeoutMs }),
          }
        : { kind: 'ip', ip: classified.value, enabled: false };
    case 'network': {
      const normalized = clientIp
        ?.replace(/^\[|\]$/g, '')
        .replace(/^::ffff:/i, '')
        .split('%')[0];
      return {
        kind: 'network',
        connected: true,
        ...(normalized && isIP(normalized) ? { clientIp: normalized } : {}),
        notes: [
          'This request reached Beacon, so a network connection is active.',
          'A server cannot determine your Wi-Fi SSID, local LAN address, DNS resolver, or device hostname from an HTTP request.',
        ],
      };
    }
    case 'calculation':
      try {
        return {
          kind: 'calculation',
          expression: classified.value,
          result: evaluateExpression(classified.value),
        };
      } catch (err) {
        return {
          kind: 'calculation',
          expression: classified.value,
          error: err instanceof CalculationError ? err.message : 'could not evaluate',
        };
      }
    case 'plate': {
      const data = await plateChecker.check(classified.value, {
        country: classified.country,
        includeVehicleData: true,
        includeMotHistory: true,
      });
      if (config.plate.indexResults) {
        engine.upsert(plateCheckToDocument(data));
        await engine.flush();
      }
      return { kind: 'plate', data };
    }
    default:
      return null;
  }
}

export const apiRoutes = (ctx: RouteContext): FastifyPluginAsync => {
  return async (app) => {
    const { engine, config, plateChecker } = ctx;

    app.get('/health', async () => healthPayload(ctx));

    app.get('/stats', async () => engine.stats(config.indexFile));

    app.get('/search', async (request) => {
      const query = searchQuerySchema.parse(request.query);
      return engine.search(query);
    });

    // --- Images ---------------------------------------------------------------
    // Keyless fan-out to Wikimedia Commons + Openverse. Thumbnails are proxied
    // below so the browser never talks to the image hosts directly.
    const pixels = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional();
    const imageQuerySchema = z.object({
      q: z.string().trim().min(1).max(256),
      limit: z.coerce.number().int().min(1).max(60).default(24),
      offset: z.coerce.number().int().min(0).max(1_000).default(0),
      license: z.enum(['by', 'by-sa', 'by-nd', 'by-nc', 'by-nc-sa', 'by-nc-nd', 'cc0', 'pdm']).optional(),
      creator: z.string().trim().min(1).max(80).optional(),
      usageRights: z.enum(['commercial', 'modify', 'commercial-modify', 'public-domain']).optional(),
      minWidth: pixels,
      maxWidth: pixels,
      minHeight: pixels,
      maxHeight: pixels,
      safeSearch: z.enum(['true', 'false']).transform((value) => value === 'true').optional(),
    }).refine((q) => (q.minWidth ?? 1) <= (q.maxWidth ?? Infinity) &&
      (q.minHeight ?? 1) <= (q.maxHeight ?? Infinity), 'Invalid image dimension range');

    app.get('/images', async (request, reply) => {
      const query = imageQuerySchema.parse(request.query);
      if (!config.images.enabled) {
        return reply.code(503).send({
          error: 'image_search_disabled',
          message: 'Image search is disabled on this instance.',
        });
      }
      const startedAt = performance.now();
      const controller = new AbortController();
      const onClose = () => controller.abort();
      request.raw.on('close', onClose);
      try {
        const result = await searchImages(query.q, {
          ...query,
          timeoutMs: config.images.timeoutMs,
          defaultSafeSearch: config.answer.safeSearch,
          signal: controller.signal,
        });
        const ms = roundMs(startedAt);
        reply.header('server-timing', `images;dur=${ms}`);
        return { ...result, tookMs: ms };
      } finally {
        request.raw.off('close', onClose);
      }
    });

    const IMAGE_PROXY_MAX_BYTES = 8 * 1024 * 1024;
    const imageProxySchema = z.object({ url: z.string().min(1).max(2_048) });

    app.get('/images/proxy', async (request, reply) => {
      const { url: rawUrl } = imageProxySchema.parse(request.query);
      if (!config.images.enabled) {
        return reply.code(503).send({ error: 'image_search_disabled' });
      }
      const target = normalizeThumbnailUrl(rawUrl);
      if (!target) {
        return reply.code(400).send({
          error: 'image_host_not_allowed',
          message: 'Only allowlisted image hosts can be proxied.',
        });
      }
      const controller = new AbortController();
      const onClose = () => controller.abort();
      request.raw.on('close', onClose);
      const timeout = AbortSignal.timeout(config.images.timeoutMs);
      try {
        const upstream = await fetch(target, {
          // Openverse's thumbnail route answers 406 to `Accept: image/*`; send a
          // browser-like list that includes `*/*` so both providers serve bytes.
          headers: {
            accept: 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8,*/*;q=0.5',
            'user-agent': DEFAULT_USER_AGENT,
          },
          redirect: 'follow',
          signal: AbortSignal.any([controller.signal, timeout]),
        });
        if (!upstream.ok) {
          return reply.code(502).send({ error: 'image_upstream_error', status: upstream.status });
        }
        if (!isAllowedThumbnailUrl(upstream.url)) {
          return reply.code(502).send({ error: 'image_redirect_not_allowed' });
        }
        const contentType = (upstream.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
        if (!contentType.startsWith('image/') || contentType === 'image/svg+xml') {
          return reply.code(415).send({ error: 'image_type_not_supported' });
        }
        const declaredLength = Number(upstream.headers.get('content-length'));
        if (Number.isFinite(declaredLength) && declaredLength > IMAGE_PROXY_MAX_BYTES) {
          return reply.code(413).send({ error: 'image_too_large' });
        }
        const body = Buffer.from(await upstream.arrayBuffer());
        if (body.byteLength > IMAGE_PROXY_MAX_BYTES) {
          return reply.code(413).send({ error: 'image_too_large' });
        }
        return reply
          .header('content-type', contentType)
          .header('cache-control', 'public, max-age=86400, immutable')
          .send(body);
      } catch (error) {
        if (controller.signal.aborted || timeout.aborted) {
          return reply.code(504).send({ error: 'image_timeout' });
        }
        return reply.code(502).send({
          error: 'image_upstream_error',
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        request.raw.off('close', onClose);
      }
    });

    const webModeSchema = z
      .union([z.boolean(), z.string()])
      .optional()
      .transform((v): 'auto' | 'off' | 'force' => {
        if (v === undefined) return 'auto';
        // `auto` is live-web-on by default; only an explicit off value opts out.
        // Boolean true / the force aliases select the same always-on behavior.
        if (typeof v === 'boolean') return v ? 'force' : 'off';
        const s = v.trim().toLowerCase();
        if (s === 'force' || s === 'true' || s === 'on' || s === '1') return 'force';
        if (s === 'auto') return 'auto';
        if (FALSEY.has(s)) return 'off';
        return 'auto';
      });

    const searchModeSchema = z
      .union([z.string(), z.boolean()])
      .optional()
      .transform((v): 'normal' | 'deep' => {
        if (v === undefined) return 'deep';
        if (typeof v === 'boolean') return v ? 'deep' : 'normal';
        const s = v.trim().toLowerCase();
        if (s === 'deep' || s === 'true' || s === 'on' || s === '1') return 'deep';
        return 'normal';
      });

    const sourceTypeSchema = z
      .enum(['forum', 'archive', 'official', 'news', 'blog', 'academic'])
      .optional();

    const universalQuerySchema = searchQuerySchema.extend({
      web: webModeSchema,
      tor: booleanParam(false),
      preferPrimarySources: booleanParam(false),
      seekCounterEvidence: booleanParam(false),
      searchArchives: booleanParam(false),
      mode: searchModeSchema,
      /** Alias for `mode=deep` so `?deep=1` also works. */
      deep: booleanParam(false),
      sourceType: sourceTypeSchema,
      /** Soft hint (caller's region) used only to break cross-country plate-format ties. */
      plateHint: z
        .string()
        .trim()
        .max(32)
        .optional()
        .transform((value) => normalizeCountryCode(value) ?? undefined),
    });

    // --- Universal query ------------------------------------------------------
    // One box, many shapes: classify the raw text, search the local index with
    // a relevance gate, and — when that index has nothing useful — ask every
    // configured web provider. Domain / IP / plate / calculation cards still
    // attach alongside the result list. With `tor=true`, clearnet search is
    // skipped and results come only from onion / Tor-directory sources.
    app.get('/query', async (request, reply): Promise<UniversalQueryResponse> => {
      const startedAt = performance.now();
      const finish = (payload: UniversalQueryResponse): UniversalQueryResponse => {
        const ms = roundMs(startedAt);
        endpointLatency.query.record(ms);
        reply.header('server-timing', `query;dur=${ms}`);
        return payload;
      };
      const query = universalQuerySchema.parse(request.query);
      if (query.tor) {
        // Tie the upstream Tor work to the client connection: if the browser
        // navigates away, stop spending time on fetches nobody will read.
        const controller = new AbortController();
        const onClose = () => controller.abort();
        request.raw.on('close', onClose);
        try {
          return finish(
            await runTorQuery(ctx, query.q, query.limit, query.offset, controller.signal),
          );
        } finally {
          request.raw.off('close', onClose);
        }
      }
      const classified = classifyQuery(query.q, { plateHint: query.plateHint });
      const investigation = {
        preferPrimarySources: query.preferPrimarySources,
        seekCounterEvidence: query.seekCounterEvidence,
        searchArchives: query.searchArchives,
      };
      const hasInvestigationOption = Object.values(investigation).some(Boolean);
      const mode = query.mode === 'deep' || query.deep ? 'deep' : 'normal';

      // Plate primary may upsert into the index — keep that after search so
      // this response never races a half-written plate-check document. Other
      // primaries (domain / IP / calc) overlap with the web fan-out.
      const searchPromise = runUniversalSearch({
        query: query.q,
        search: query,
        engine,
        config: config.answer,
        web: query.web,
        investigation: hasInvestigationOption ? investigation : undefined,
        mode,
        sourceType: query.sourceType,
      });
      const note = classified.ambiguous
        ? { ambiguous: true, ...(classified.note ? { queryNote: classified.note } : {}) }
        : {};
      if (classified.kind === 'plate') {
        const envelope = await searchPromise;
        const primary = await resolvePrimary(
          classified,
          config,
          plateChecker,
          engine,
          request.ip,
        );
        return finish({ ...envelope, kind: classified.kind, primary, ...note });
      }
      const [envelope, primary] = await Promise.all([
        searchPromise,
        resolvePrimary(classified, config, plateChecker, engine, request.ip),
      ]);

      return finish({ ...envelope, kind: classified.kind, primary, ...note });
    });

    app.get('/tor/status', async (): Promise<TorStatus> => {
      const checkedAt = new Date().toISOString();
      if (!config.tor.enabled) {
        return {
          enabled: false,
          ...(config.publicDiagnostics ? { socksUrl: config.tor.socksUrl } : {}),
          reachable: false,
          searchable: false,
          status: 'unreachable',
          error: 'Tor mode is disabled on this instance',
          checkedAt,
        };
      }
      const status = await getTorStatus(config.tor.socksUrl, {
        timeoutMs: Math.min(config.tor.timeoutMs, 10_000),
      });
      return {
        enabled: true,
        ...(config.publicDiagnostics ? { socksUrl: config.tor.socksUrl } : {}),
        ...status,
      };
    });

    app.get('/tor/browse', async (request, reply) => {
      if (!config.tor.enabled) {
        throw new HttpError(503, 'Tor is disabled on this Beacon instance');
      }
      reply.header(
        'content-security-policy',
        "sandbox allow-same-origin allow-downloads allow-popups; default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; media-src 'self'; base-uri 'none'; form-action 'none'",
      );
      reply.header('x-content-type-options', 'nosniff');
      const { url } = z.object({ url: z.string().min(1).max(2048) }).parse(request.query);
      const result = await browseOnion(url, {
        socksUrl: config.tor.socksUrl,
        timeoutMs: config.tor.timeoutMs,
      });
      if (result.kind === 'error') {
        reply.status(result.status);
        return reply.type('text/html').send(torErrorPage(result.message, url));
      }
      if (result.kind === 'html') {
        reply.status(result.status);
        return reply.type('text/html; charset=utf-8').send(result.html);
      }
      reply.status(result.status);
      reply.header('content-type', result.contentType);
      if (result.contentDisposition) {
        reply.header('content-disposition', result.contentDisposition);
      }
      return reply.send(result.body);
    });

    app.get('/suggest', async (request) => {
      const { q, limit } = suggestQuerySchema.parse(request.query);
      return { query: q.trim(), suggestions: engine.suggest(q, limit) };
    });

    app.get('/answer', async (request, reply) => {
      if (!ctx.answerService || !config.answer.enabled) {
        throw new HttpError(404, 'answer synthesis is disabled');
      }
      const { q, fresh, urls, webOnly } = answerQuerySchema.parse(request.query);
      const startedAt = performance.now();
      const result = await ctx.answerService.answer(q, { fresh, urls, webOnly });
      const ms = roundMs(startedAt);
      endpointLatency.answer.record(ms);
      reply.header('server-timing', `answer;dur=${ms}`);
      return result;
    });

    // --- Settings ---------------------------------------------------------
    app.get('/settings', async () => ({ settings: ctx.settings.list() }));

    const settingsPatchSchema = z
      .record(z.string(), z.union([z.boolean(), z.number(), z.string()]))
      .refine((v) => Object.keys(v).length > 0, 'at least one setting is required');

    app.patch('/settings', async (request, reply) => {
      const patch = settingsPatchSchema.parse(request.body);
      const { applied, errors } = await ctx.settings.update(patch);
      const errorIds = Object.keys(errors);
      if (errorIds.length > 0) {
        reply.status(400);
        return {
          error: 'validation_error',
          message: `Could not apply settings: ${errorIds.map((id) => `${id}: ${errors[id]}`).join('; ')}`,
          applied,
          errors,
          settings: ctx.settings.list(),
        };
      }
      return { applied, errors, settings: ctx.settings.list() };
    });

    const settingsResetSchema = z.object({ ids: z.array(z.string()).optional() });

    app.post('/settings/reset', async (request) => {
      const { ids } = settingsResetSchema.parse(request.body ?? {});
      const reset = await ctx.settings.reset(ids);
      return { reset, settings: ctx.settings.list() };
    });

    // --- Providers (sources) ------------------------------------------------
    const probeCache = new ProbeCache();
    const providerDeps = { config, engine, plateChecker };

    app.get('/providers', async () => ({ providers: listProviders(providerDeps, probeCache) }));

    app.post('/providers/:id/test', async (request) => {
      const { id } = idParam.parse(request.params);
      const current = listProviders(providerDeps, probeCache).find((p) => p.id === id);
      if (!current) throw new HttpError(404, `Unknown provider "${id}"`);
      if (!current.testable) throw new HttpError(400, `"${id}" has nothing to test`);
      const result = await testProvider(id, providerDeps);
      probeCache.set(id, result);
      return listProviders(providerDeps, probeCache).find((p) => p.id === id);
    });

    // --- Diagnostics ---------------------------------------------------------
    app.get('/diagnostics', async () => {
      const stats = engine.stats(config.indexFile);
      const providers = listProviders(providerDeps, probeCache);
      const providerError = providers.some((p) => p.status === 'error');
      const persistError = engine.lastPersistError;
      const status = persistError || providerError ? ('degraded' as const) : ('ok' as const);
      return {
        status,
        uptimeSeconds: Math.round(process.uptime()),
        checkedAt: new Date().toISOString(),
        documents: stats.documents,
        tags: stats.tags,
        sources: stats.sources,
        lastPersistedAt: stats.lastPersistedAt,
        lastPersistError: persistError,
        providers,
        latency: {
          query: endpointLatency.query.snapshot(),
          answer: endpointLatency.answer.snapshot(),
        },
      };
    });

    app.get('/documents', async (request) => {
      const { limit, offset } = z
        .object({
          limit: z.coerce.number().int().min(1).max(200).default(50),
          offset: z.coerce.number().int().min(0).default(0),
        })
        .parse(request.query);
      const all = engine.list();
      return {
        total: all.length,
        limit,
        offset,
        documents: all.slice(offset, offset + limit),
      };
    });

    app.get('/documents/:id', async (request) => {
      const { id } = idParam.parse(request.params);
      const doc = engine.get(id);
      if (!doc) throw new HttpError(404, `No document with id "${id}"`);
      return doc;
    });

    app.post('/documents', async (request, reply) => {
      const input = documentInputSchema.parse(request.body);
      const created = !input.id || !engine.has(input.id);
      const doc = engine.upsert(input);
      await engine.flush();
      reply.status(created ? 201 : 200);
      return doc;
    });

    app.put('/documents/:id', async (request) => {
      const { id } = idParam.parse(request.params);
      const body = documentInputSchema.omit({ id: true }).parse(request.body);
      const doc = engine.upsert({ ...body, id });
      await engine.flush();
      return doc;
    });

    app.delete('/documents/:id', async (request, reply) => {
      const { id } = idParam.parse(request.params);
      if (!engine.remove(id)) throw new HttpError(404, `No document with id "${id}"`);
      await engine.flush();
      reply.status(204);
      return null;
    });

    app.post('/documents/bulk', async (request, reply) => {
      const { documents } = bulkInputSchema.parse(request.body);
      const stored = documents.map((doc) => engine.upsert(doc));
      await engine.flush();
      reply.status(201);
      return { indexed: stored.length, ids: stored.map((d) => d.id) };
    });

    app.post('/index/clear', async () => {
      engine.clear();
      await engine.flush();
      return { ok: true, documents: engine.size };
    });

    // --- Number plate checker -------------------------------------------------
    const runPlateCheck = async (plate: string, query: z.infer<typeof plateCheckQuerySchema>) => {
      const check = await plateChecker.check(plate, {
        country: query.country,
        includeVehicleData: query.vehicle,
        includeMotHistory: query.mot,
        referenceDate: query.referenceDate,
      });
      if (query.index ?? config.plate.indexResults) {
        engine.upsert(plateCheckToDocument(check));
        await engine.flush();
      }
      return check;
    };

    app.get('/plate/countries', async () => ({
      defaultCountry: plateChecker.capabilities.defaultCountry,
      countries: listCountries(),
    }));

    app.get('/plate/:plate', async (request) => {
      const { plate } = z.object({ plate: z.string().min(1).max(24) }).parse(request.params);
      const query = plateCheckQuerySchema.parse(request.query);
      return runPlateCheck(plate, query);
    });

    app.post('/plate/check', async (request) => {
      const { plate, ...query } = plateCheckBodySchema.parse(request.body ?? {});
      return runPlateCheck(plate, query);
    });

    app.post('/crawl', async (request) => {
      const input = crawlInputSchema.parse(request.body);
      const result = await crawl(
        {
          url: input.url,
          maxPages: input.maxPages ?? config.crawlMaxPages,
          sameOriginOnly: input.sameOriginOnly,
          tags: input.tags,
          userAgent: config.crawlUserAgent,
          timeoutMs: config.crawlTimeoutMs,
          delayMs: config.crawlDelayMs,
          concurrency: config.crawlConcurrency,
          allowPrivateHosts: config.crawlAllowPrivateHosts,
        },
        {
          logger: app.log,
          onPage: (page) => {
            engine.upsert(page);
          },
        },
      );
      await engine.flush();
      return {
        startUrl: result.startUrl,
        pagesCrawled: result.pagesCrawled,
        documentsIndexed: result.pages.length,
        errors: result.errors,
        skipped: result.skipped,
        robotsStatus: result.robotsStatus,
        warnings: result.warnings ?? [],
      };
    });
  };
};
