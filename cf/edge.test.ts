import { describe, expect, it } from 'vitest';
import {
  allowRequest,
  limitSearch,
  setClientAddress,
  cacheControlFor,
  htmlCacheUrls,
  isExpensiveApi,
  normalizePath,
  pruneBuckets,
} from './edge.js';

describe('cloudflare edge rules', () => {
  it('normalizes trailing slashes', () => {
    expect(normalizePath('/about/')).toBe('/about');
    expect(normalizePath('/')).toBe('/');
  });

  it('purges each cached html route', () => {
    expect(htmlCacheUrls()).toEqual([
      'https://abeaconsearch.com/',
      'https://abeaconsearch.com/search',
      'https://abeaconsearch.com/history',
      'https://abeaconsearch.com/images',
      'https://abeaconsearch.com/about',
      'https://abeaconsearch.com/privacy',
      'https://abeaconsearch.com/settings',
    ]);
  });

  it('caches hashed assets for a year and html pages for a minute', () => {
    expect(cacheControlFor('/assets/index-abc123.js')).toBe('public, max-age=31536000, immutable');
    expect(cacheControlFor('/about')).toBe('public, max-age=60');
    expect(cacheControlFor('/privacy/')).toBe('public, max-age=60');
    expect(cacheControlFor('/og.svg')).toBe('public, max-age=3600');
  });

  it('does not cache api or health responses', () => {
    expect(cacheControlFor('/api/query')).toBeNull();
    expect(cacheControlFor('/api/images/proxy')).toBeNull();
    expect(cacheControlFor('/health')).toBeNull();
    expect(cacheControlFor('/unknown-page')).toBeNull();
  });

  it('treats search calls as expensive and leaves image bytes alone', () => {
    expect(isExpensiveApi('/api/query')).toBe(true);
    expect(isExpensiveApi('/api/answer')).toBe(true);
    expect(isExpensiveApi('/api/plate/AB12CDE')).toBe(true);
    expect(isExpensiveApi('/api/images/proxy')).toBe(false);
    expect(isExpensiveApi('/api/health')).toBe(false);
  });

  it('allows a burst and then asks the caller to wait', () => {
    const buckets = new Map();
    expect(allowRequest(buckets, '1.1.1.1', 0, 2, 60_000).ok).toBe(true);
    expect(allowRequest(buckets, '1.1.1.1', 10, 2, 60_000).ok).toBe(true);
    const denied = allowRequest(buckets, '1.1.1.1', 20, 2, 60_000);
    expect(denied.ok).toBe(false);
    expect(denied.retryAfter).toBeGreaterThan(0);
    expect(allowRequest(buckets, '1.1.1.1', 60_000, 2, 60_000).ok).toBe(true);
  });

  it('drops expired buckets once the map is past the cap', () => {
    const buckets = new Map();
    buckets.set('old', { windowStart: 0, count: 1 });
    buckets.set('fresh', { windowStart: 50_000, count: 1 });
    pruneBuckets(buckets, 60_000, 60_000, 1);
    expect(buckets.has('old')).toBe(false);
    expect(buckets.has('fresh')).toBe(true);
  });
});

describe('search abuse controls', () => {
  it('applies both windows independently per address', () => {
    const minute = new Map();
    const burst = new Map();
    const check = (now: number) => limitSearch(minute, burst, 'a', now);
    for (let i = 0; i < 10; i++) expect(check(0).ok).toBe(true);
    expect(check(1000)).toMatchObject({ ok: false, retryAfter: 9 });
    expect(limitSearch(minute, burst, 'b', 1000).ok).toBe(true);
    expect(check(10000).ok).toBe(true);
    minute.get('a').count = 60;
    expect(check(11000)).toMatchObject({ ok: false, retryAfter: 49 });
    expect(check(60000).ok).toBe(true);
    expect(isExpensiveApi('/api/tor/browse/')).toBe(true);
  });

  it('bounds live counters without evicting an active limit', () => {
    const m = new Map();
    const b = new Map();
    for (let i = 0; i < 10000; i++) limitSearch(m, b, String(i), 0);
    expect(limitSearch(m, b, 'next', 1).ok).toBe(false);
    expect(limitSearch(m, b, 'next', 60000).ok).toBe(true);
    expect(m.size).toBe(10000);
    expect(b.size).toBe(10000);
  });

  it('replaces untrusted proxy chains', () => {
    const headers = new Headers({
      'x-forwarded-for': 'fake',
      forwarded: 'for=fake',
      'cf-connecting-ip': '192.0.2.1',
    });
    setClientAddress(headers);
    expect(headers.get('x-forwarded-for')).toBe('192.0.2.1');
    expect(headers.has('forwarded')).toBe(false);
    headers.delete('cf-connecting-ip');
    setClientAddress(headers);
    expect(headers.has('x-forwarded-for')).toBe(false);
  });
});
