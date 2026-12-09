import { beforeEach, describe, expect, it } from 'vitest';
import {
  classifyProviderError,
  providerError,
  providerHealthSnapshot,
  providerRuntimeSnapshot,
  resetProviderRuntime,
  runResilient,
} from './provider-runtime.js';

describe('provider runtime', () => {
  beforeEach(() => resetProviderRuntime());

  it('retries a rate-limited call once, then succeeds', async () => {
    let calls = 0;
    const value = await runResilient(
      'test-retry',
      async () => {
        calls += 1;
        if (calls === 1) throw providerError('HTTP 429 for /search', 429, 1);
        return 'ok';
      },
      { key: 'q' },
    );
    expect(value).toBe('ok');
    expect(calls).toBe(2);
    expect(providerHealthSnapshot().find((entry) => entry.id === 'test-retry')).toMatchObject({
      attempts: 2,
      successes: 1,
      failures: 1,
      rateLimits: 1,
    });
    const health = providerHealthSnapshot().find((entry) => entry.id === 'test-retry');
    expect(health?.latency.count).toBe(2);
    expect(health?.lastSuccessAt).toBeTruthy();
    expect(health?.lastFailureKind).toBe('rate_limited');
  });

  it('does not retry a 403 and keeps the forbidden classification', async () => {
    let calls = 0;
    await expect(
      runResilient(
        'test-forbidden',
        async () => {
          calls += 1;
          throw providerError('HTTP 403 for /search', 403);
        },
        { key: 'q' },
      ),
    ).rejects.toMatchObject({ kind: 'forbidden', status: 403 });
    expect(calls).toBe(1);
  });

  it('opens the circuit after repeated failures and skips later calls', async () => {
    let calls = 0;
    const fail = () =>
      runResilient(
        'test-breaker',
        async () => {
          calls += 1;
          throw providerError('HTTP 403', 403);
        },
        { key: 'q' },
      );
    await expect(fail()).rejects.toMatchObject({ kind: 'forbidden' });
    await expect(fail()).rejects.toMatchObject({ kind: 'forbidden' });
    await expect(fail()).rejects.toMatchObject({ kind: 'forbidden' });
    expect(calls).toBe(3);

    await expect(fail()).rejects.toMatchObject({ kind: 'circuit_open' });
    expect(calls).toBe(3);
    expect(providerRuntimeSnapshot().map((entry) => entry.id)).toContain('test-breaker');
  });

  it('serves a repeated query from the short-lived cache', async () => {
    let calls = 0;
    const run = () =>
      runResilient(
        'test-cache',
        async () => {
          calls += 1;
          return calls;
        },
        { key: 'same query' },
      );
    expect(await run()).toBe(1);
    expect(await run()).toBe(1);
    expect(calls).toBe(1);
    expect(await runResilient('test-cache', async () => 2, { key: 'other query' })).toBe(2);
  });

  it('does not cache an empty result set', async () => {
    let calls = 0;
    const run = () =>
      runResilient(
        'test-empty-cache',
        async () => {
          calls += 1;
          return calls === 1 ? [] : ['found'];
        },
        { key: 'empty query' },
      );
    expect(await run()).toEqual([]);
    expect(await run()).toEqual(['found']);
    expect(calls).toBe(2);
  });

  it('rejects immediately when the caller has already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    await expect(
      runResilient(
        'test-abort',
        async () => {
          calls += 1;
          return 'never';
        },
        { key: 'q', signal: controller.signal },
      ),
    ).rejects.toMatchObject({ kind: 'budget' });
    expect(calls).toBe(0);
  });

  it('classifies HTTP statuses and network text without provider metadata', () => {
    expect(classifyProviderError(new Error('request failed: 429 Too Many Requests'))).toMatchObject({
      kind: 'rate_limited',
      retryable: true,
    });
    expect(classifyProviderError(new Error('HTTP 403 for /api'))).toMatchObject({
      kind: 'forbidden',
      retryable: false,
    });
    expect(classifyProviderError(new Error('HTTP 503 unavailable'))).toMatchObject({
      kind: 'server',
      retryable: true,
    });
    expect(classifyProviderError(new Error('getaddrinfo ENOTFOUND api.example'))).toMatchObject({
      kind: 'network',
      retryable: true,
    });
  });
});
