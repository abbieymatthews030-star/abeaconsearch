import { beforeEach, describe, expect, it } from 'vitest';
import type { WebSearchProvider } from '../answer/providers/web-search.js';
import { queryVariants } from './intent.js';
import { fanOutWebSearch, type WebBackend } from './fanout.js';
import { providerError, resetProviderRuntime, runResilient } from './provider-runtime.js';

function backend(
  id: string,
  search: WebSearchProvider['search'],
  tier: 'fast' | 'deep' | 'longtail' = 'fast',
): WebBackend {
  return {
    id,
    label: id,
    missingEnv: [],
    tier,
    provider: { name: id, configured: true, search },
  };
}

describe('fanOutWebSearch', () => {
  beforeEach(() => resetProviderRuntime());

  it('returns fast hits without waiting for a slow backend once the budget expires', async () => {
    const started = performance.now();
    const result = await fanOutWebSearch({
      backends: [
        backend('fast', async () => [
          { title: 'Quick Hit', url: 'https://example.com/quick', snippet: 'quick hit page' },
        ]),
        backend('slow', async (_q, _limit, signal) => {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 5_000);
            signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
              },
              { once: true },
            );
          });
          return [{ title: 'Late', url: 'https://example.com/late', snippet: 'late hit' }];
        }),
      ],
      query: 'quick hit',
      intent: 'general',
      limit: 5,
      filter: 'strict',
      budgetMs: 80,
    });

    expect(performance.now() - started).toBeLessThan(1_500);
    expect(result.results.map((hit) => hit.url)).toContain('https://example.com/quick');
    expect(result.results.map((hit) => hit.url)).not.toContain('https://example.com/late');
    const slow = result.attempts.find((item) => item.id === 'slow');
    expect(slow?.status).toBe('skipped');
    expect(slow?.detail).toMatch(/budget/i);
  });

  it('keeps hits that arrived before the budget abort', async () => {
    const result = await fanOutWebSearch({
      backends: [
        backend('ok', async () => [
          { title: 'Ok', url: 'https://example.com/ok', snippet: 'ok result' },
        ]),
      ],
      query: 'ok result',
      intent: 'general',
      limit: 5,
      filter: 'strict',
      budgetMs: 2_000,
    });
    expect(result.results).toHaveLength(1);
    expect(result.attempts[0]?.status).toBe('ok');
  });

  it('retries broader variants after a transient provider failure', async () => {
    const calls: string[] = [];
    const result = await fanOutWebSearch({
      backends: [
        backend('flaky', async (q) => {
          calls.push(q);
          if (q === '"abbiey matthews"') throw new Error('temporary failure');
          if (q === 'abbey matthews') {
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
      query: 'abbiey matthews',
      intent: 'person',
      limit: 5,
      filter: 'strict',
      budgetMs: 2_000,
    });

    expect(calls).toContain('abbey matthews');
    expect(result.results.map((hit) => hit.url)).toEqual(['https://example.com/abbey']);
    expect(result.attempts[0]?.status).toBe('ok');
    expect(result.attempts[0]?.detail).toMatch(/retried 1 failed response/i);
  });

  it('marks an empty result partial when one completed source is healthy and another times out', async () => {
    const result = await fanOutWebSearch({
      backends: [
        backend('empty', async () => []),
        backend('slow', async (_q, _limit, signal) => {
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
      query: 'missing result',
      intent: 'general',
      limit: 5,
      filter: 'strict',
      budgetMs: 30,
    });

    expect(result.results).toEqual([]);
    expect(result.attempts.find((item) => item.id === 'empty')?.status).toBe('ok');
    expect(result.attempts.find((item) => item.id === 'slow')?.status).toBe('skipped');
  });

  it('reports a persistently rate-limited source without failing the query', async () => {
    const result = await fanOutWebSearch({
      backends: [
        backend('throttled', async () => {
          throw providerError('HTTP 429 for /search', 429, 1);
        }),
        backend('healthy', async () => [
          { title: 'Result', url: 'https://example.com/r', snippet: 'result page' },
        ]),
      ],
      query: 'result',
      intent: 'general',
      limit: 5,
      filter: 'strict',
      budgetMs: 2_000,
    });

    expect(result.results.map((hit) => hit.url)).toEqual(['https://example.com/r']);
    const throttled = result.attempts.find((item) => item.id === 'throttled');
    expect(throttled?.status).toBe('rate_limited');
    expect(throttled?.detail).toMatch(/rate limited/i);
    expect(result.attempts.find((item) => item.id === 'healthy')?.status).toBe('ok');
  });

  it('skips a source whose circuit is already open', async () => {
    const fail = () =>
      runResilient(
        'open-circuit',
        async () => {
          throw providerError('HTTP 403', 403);
        },
        { key: 'warm up' },
      );
    await expect(fail()).rejects.toMatchObject({ kind: 'forbidden' });
    await expect(fail()).rejects.toMatchObject({ kind: 'forbidden' });
    await expect(fail()).rejects.toMatchObject({ kind: 'forbidden' });

    const result = await fanOutWebSearch({
      backends: [backend('open-circuit', async () => [])],
      query: 'anything',
      intent: 'general',
      limit: 5,
      filter: 'strict',
      budgetMs: 2_000,
    });
    const diagnostic = result.attempts.find((item) => item.id === 'open-circuit');
    expect(diagnostic?.status).toBe('disabled');
    expect(diagnostic?.detail).toMatch(/disabled/i);
  });

  it('does not try further spellings after a 403 or a 429', async () => {
    let forbiddenCalls = 0;
    let limitedCalls = 0;
    const started = performance.now();
    const result = await fanOutWebSearch({
      backends: [
        backend('blocked', async () => {
          forbiddenCalls += 1;
          throw providerError('HTTP 403 for /search', 403);
        }),
        backend('limited', async () => {
          limitedCalls += 1;
          throw providerError('HTTP 429 for /search', 429, 1);
        }),
      ],
      query: 'abbiey matthews',
      intent: 'person',
      limit: 5,
      filter: 'strict',
      budgetMs: 2_000,
    });

    expect(forbiddenCalls).toBe(1);
    // One attempt plus the single in-provider retry, not one call per spelling.
    expect(limitedCalls).toBeLessThanOrEqual(2);
    expect(performance.now() - started).toBeLessThan(1_200);
    expect(result.attempts.find((item) => item.id === 'blocked')?.status).toBe('failed');
    expect(result.attempts.find((item) => item.id === 'limited')?.status).toBe('rate_limited');
  });
});

it('finds requested documents in a single archive call without accepting another model', async () => {
  const result = await fanOutWebSearch({
    query: 'Does anyone have a scan of the Microbee 32IC service manual?',
    intent: 'question',
    limit: 5,
    filter: 'strict',
    backends: [
      backend(
        'archive-test',
        async () => [
          { title: 'Microbee 32IC service manual', url: 'https://example.org/a' },
          { title: 'Microbee 32ICX service manual', url: 'https://example.org/b' },
        ],
        'longtail',
      ),
    ],
  });
  expect(result.queriesTried).toEqual(['Microbee 32IC service manual']);
  expect(result.results.map((hit) => hit.url)).toEqual(['https://example.org/a']);
});

it('retains meaningful actions, literal phrases and the original fallback', () => {
  const action = 'How do I read a vintage disk with a USB drive';
  expect(queryVariants(action, 'question')[0]).toBe(action);
  const quoted = 'Where can I find "DEC LK201 keyboard"';
  expect(queryVariants(quoted, 'question')[0]).toContain('Where can I find');
  const request = 'Where can I find the DEC LK201 keyboard pinout';
  expect(queryVariants(request, 'question').slice(0, 2)).toEqual([
    'DEC LK201 keyboard pinout',
    request,
  ]);
});
