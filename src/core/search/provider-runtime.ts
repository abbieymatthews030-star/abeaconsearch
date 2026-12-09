/**
 * Per-provider resilience for the keyless source fan-out: short-lived caching,
 * a token bucket so retries cannot hammer a provider, jittered exponential
 * backoff for transient failures, and a circuit breaker so a hard-down source
 * is skipped instead of retried on every query.
 */

import { LatencyWindow, type LatencySnapshot } from '../metrics.js';

export type ProviderFailureKind =
  | 'rate_limited'
  | 'forbidden'
  | 'not_found'
  | 'timeout'
  | 'network'
  | 'server'
  | 'circuit_open'
  | 'budget'
  | 'unknown';

export interface ProviderFailure {
  kind: ProviderFailureKind;
  status?: number;
  retryAfterMs?: number;
  retryable: boolean;
}

export class ProviderError extends Error {
  readonly kind: ProviderFailureKind;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(message: string, failure: ProviderFailure) {
    super(message);
    this.name = 'ProviderError';
    this.kind = failure.kind;
    this.status = failure.status;
    this.retryAfterMs = failure.retryAfterMs;
  }
}

const KIND_LABEL: Record<ProviderFailureKind, string> = {
  rate_limited: 'rate limited',
  forbidden: 'blocked (403)',
  not_found: 'not found (404)',
  timeout: 'timed out',
  network: 'network error',
  server: 'server error',
  circuit_open: 'repeatedly failing — temporarily disabled',
  budget: 'search budget exhausted',
  unknown: 'failed',
};

export function failureLabel(kind: ProviderFailureKind): string {
  return KIND_LABEL[kind];
}

/** Classify an error thrown by a provider call. Never throws. */
export function classifyProviderError(error: unknown): ProviderFailure {
  if (error instanceof ProviderError) {
    return {
      kind: error.kind,
      status: error.status,
      retryAfterMs: error.retryAfterMs,
      retryable:
        error.kind === 'rate_limited' ||
        error.kind === 'timeout' ||
        error.kind === 'network' ||
        error.kind === 'server',
    };
  }
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  const lowered = message.toLowerCase();
  if (/abort|timeout|timed out|etimedout/.test(lowered)) {
    return { kind: 'timeout', retryable: false };
  }
  const statusMatch = /\b(429|403|404|5\d\d)\b/.exec(message);
  const status = statusMatch ? Number(statusMatch[1]) : undefined;
  if (status === 429 || lowered.includes('rate limit') || lowered.includes('too many requests')) {
    return { kind: 'rate_limited', status: 429, retryable: true };
  }
  if (status === 403) return { kind: 'forbidden', status, retryable: false };
  if (status === 404) return { kind: 'not_found', status, retryable: false };
  if (status !== undefined && status >= 500) return { kind: 'server', status, retryable: true };
  if (/enotfound|econnreset|econnrefused|socket|fetch failed|network/.test(lowered)) {
    return { kind: 'network', retryable: true };
  }
  return { kind: 'unknown', retryable: false };
}

export function providerError(message: string, status: number, retryAfterMs?: number): ProviderError {
  const kind: ProviderFailureKind =
    status === 429
      ? 'rate_limited'
      : status === 403
        ? 'forbidden'
        : status === 404
          ? 'not_found'
          : status >= 500
            ? 'server'
            : 'unknown';
  return new ProviderError(message, {
    kind,
    status,
    retryAfterMs,
    retryable: kind === 'rate_limited' || kind === 'server',
  });
}

class TokenBucket {
  private tokens: number;
  private lastRefill = Date.now();

  constructor(
    private readonly capacity: number,
    private readonly refillMs: number,
  ) {
    this.tokens = capacity;
  }

  private refill(now: number): void {
    const gained = Math.floor((now - this.lastRefill) / this.refillMs);
    if (gained <= 0) return;
    this.tokens = Math.min(this.capacity, this.tokens + gained);
    this.lastRefill += gained * this.refillMs;
  }

  async take(signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (signal?.aborted) throw new ProviderError('aborted', { kind: 'budget', retryable: false });
      const now = Date.now();
      this.refill(now);
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      const wait = Math.max(10, this.refillMs - (now - this.lastRefill));
      await sleep(wait, signal);
    }
  }
}

class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;

  constructor(
    private readonly threshold: number,
    private readonly cooldownMs: number,
  ) {}

  isOpen(now = Date.now()): boolean {
    if (this.failures < this.threshold) return false;
    if (now - this.openedAt >= this.cooldownMs) {
      // Half-open: allow one probe through.
      this.failures = this.threshold - 1;
      return false;
    }
    return true;
  }

  recordSuccess(): void {
    this.failures = 0;
  }

  recordFailure(): void {
    this.failures += 1;
    if (this.failures >= this.threshold) this.openedAt = Date.now();
  }

  get openUntil(): number {
    return this.failures >= this.threshold ? this.openedAt + this.cooldownMs : 0;
  }
}

interface CachedValue {
  expires: number;
  value: unknown;
}

const CACHE_TTL_MS = 60_000;
const RETRY_LIMIT = 1;
const breakers = new Map<string, CircuitBreaker>();
const buckets = new Map<string, TokenBucket>();
const cache = new Map<string, CachedValue>();

export interface ProviderHealthSnapshot {
  id: string;
  attempts: number;
  successes: number;
  failures: number;
  rateLimits: number;
  latency: LatencySnapshot;
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastFailureAt?: string;
  lastFailureKind?: ProviderFailureKind;
}

class ProviderHealth {
  attempts = 0;
  successes = 0;
  failures = 0;
  rateLimits = 0;
  readonly latency = new LatencyWindow(100);
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastFailureAt?: string;
  lastFailureKind?: ProviderFailureKind;
}

const health = new Map<string, ProviderHealth>();

function healthFor(id: string): ProviderHealth {
  let value = health.get(id);
  if (!value) {
    value = new ProviderHealth();
    health.set(id, value);
  }
  return value;
}

function recordSuccess(id: string, latencyMs: number): void {
  const value = healthFor(id);
  value.attempts += 1;
  value.successes += 1;
  value.lastAttemptAt = new Date().toISOString();
  value.lastSuccessAt = value.lastAttemptAt;
  value.latency.record(latencyMs);
}

function recordFailure(id: string, latencyMs: number, failure: ProviderFailure): void {
  const value = healthFor(id);
  value.attempts += 1;
  value.failures += 1;
  if (failure.kind === 'rate_limited') value.rateLimits += 1;
  value.lastAttemptAt = new Date().toISOString();
  value.lastFailureAt = value.lastAttemptAt;
  value.lastFailureKind = failure.kind;
  value.latency.record(latencyMs);
}

/** Per-provider pacing — scholarly APIs are far stricter than the open web. */
const RATE_LIMITS: Record<string, { capacity: number; refillMs: number }> = {
  semantic_scholar: { capacity: 1, refillMs: 1_500 },
  doaj: { capacity: 1, refillMs: 2_000 },
  library_of_congress: { capacity: 1, refillMs: 1_200 },
  crossref: { capacity: 2, refillMs: 1_000 },
  openalex: { capacity: 3, refillMs: 500 },
  duckduckgo: { capacity: 2, refillMs: 1_000 },
};
const DEFAULT_RATE = { capacity: 4, refillMs: 250 };

function bucketFor(id: string): TokenBucket {
  let bucket = buckets.get(id);
  if (!bucket) {
    const limits = RATE_LIMITS[id] ?? DEFAULT_RATE;
    bucket = new TokenBucket(limits.capacity, limits.refillMs);
    buckets.set(id, bucket);
  }
  return bucket;
}

function breakerFor(id: string): CircuitBreaker {
  let breaker = breakers.get(id);
  if (!breaker) {
    breaker = new CircuitBreaker(3, 45_000);
    breakers.set(id, breaker);
  }
  return breaker;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ProviderError('aborted', { kind: 'budget', retryable: false }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ProviderError('aborted', { kind: 'budget', retryable: false }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Test seam — reset every cache, breaker and bucket. */
export function resetProviderRuntime(): void {
  breakers.clear();
  buckets.clear();
  cache.clear();
  health.clear();
}

export interface ResilientOptions {
  signal?: AbortSignal;
  /** Cache key within the provider (usually query + limit). */
  key: string;
  /** Skip the cache when a caller explicitly wants a fresh result. */
  cache?: boolean;
}

/**
 * Run one provider call with caching, pacing, retry/backoff, and a circuit
 * breaker. Throws a {@link ProviderError} carrying a classified failure so
 * callers can report "rate limited" separately from "blocked".
 */
export async function runResilient<T>(
  providerId: string,
  fn: () => Promise<T>,
  options: ResilientOptions,
): Promise<T> {
  const breaker = breakerFor(providerId);
  if (breaker.isOpen()) {
    throw new ProviderError(`${providerId} is temporarily disabled`, {
      kind: 'circuit_open',
      retryable: false,
    });
  }

  const cacheKey = `${providerId}:${options.key}`;
  if (options.cache !== false) {
    const hit = cache.get(cacheKey);
    if (hit && hit.expires > Date.now()) return hit.value as T;
  }

  await bucketFor(providerId).take(options.signal);

  let attempt = 0;
  for (;;) {
    if (options.signal?.aborted) {
      throw new ProviderError('aborted', { kind: 'budget', retryable: false });
    }
    const attemptStartedAt = performance.now();
    try {
      const value = await fn();
      recordSuccess(providerId, performance.now() - attemptStartedAt);
      breaker.recordSuccess();
      // Do not cache emptiness: a re-run (especially ?web=force) should retry a
      // source that found nothing rather than replay the blank answer for a minute.
      if (!(Array.isArray(value) && value.length === 0)) {
        cache.set(cacheKey, { expires: Date.now() + CACHE_TTL_MS, value });
      }
      return value;
    } catch (error) {
      const failure = classifyProviderError(error);
      recordFailure(providerId, performance.now() - attemptStartedAt, failure);
      if (failure.kind === 'budget') throw error;
      breaker.recordFailure();
      if (failure.retryable && attempt < RETRY_LIMIT && !options.signal?.aborted) {
        const base = failure.retryAfterMs ?? 300 * 2 ** attempt;
        const jitter = Math.random() * base * 0.3;
        attempt += 1;
        await sleep(base + jitter, options.signal);
        continue;
      }
      throw error instanceof ProviderError
        ? error
        : new ProviderError(error instanceof Error ? error.message : String(error), failure);
    }
  }
}

export function providerRuntimeSnapshot(): Array<{ id: string; openUntil: number }> {
  return [...breakers.entries()]
    .filter(([, breaker]) => breaker.openUntil > 0)
    .map(([id, breaker]) => ({ id, openUntil: breaker.openUntil }));
}

export function providerHealthSnapshot(): ProviderHealthSnapshot[] {
  return [...health.entries()].map(([id, value]) => ({
    id,
    attempts: value.attempts,
    successes: value.successes,
    failures: value.failures,
    rateLimits: value.rateLimits,
    latency: value.latency.snapshot(),
    lastAttemptAt: value.lastAttemptAt,
    lastSuccessAt: value.lastSuccessAt,
    lastFailureAt: value.lastFailureAt,
    lastFailureKind: value.lastFailureKind,
  }));
}
