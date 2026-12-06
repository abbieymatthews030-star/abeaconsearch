import { describe, expect, it, vi } from 'vitest';
import {
  BraveSearchProvider,
  DuckDuckGoProvider,
  MojeekSearchProvider,
  SearxngProvider,
} from './web-search.js';

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function htmlResponse(): Response {
  return new Response('<html><body></body></html>', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  });
}

/** DDG races HTML + JSON; hand each call a fresh response so both can read. */
function duckDuckGoFetch(): ReturnType<typeof vi.fn> {
  return vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('api.duckduckgo.com') ? jsonResponse({}) : htmlResponse(),
  );
}

describe('SafeSearch wiring', () => {
  it('sends kp=1 to DuckDuckGo HTML by default', async () => {
    const fetchImpl = duckDuckGoFetch();
    const provider = new DuckDuckGoProvider({ timeoutMs: 1000, fetchImpl });
    await provider.search('cats', 5);

    const bodies = fetchImpl.mock.calls.map((call) => String(call[1]?.body ?? ''));
    expect(bodies.some((body) => body.includes('kp=1'))).toBe(true);
  });

  it('sends kp=-1 to DuckDuckGo HTML when disabled', async () => {
    const fetchImpl = duckDuckGoFetch();
    const provider = new DuckDuckGoProvider({ timeoutMs: 1000, fetchImpl, safeSearch: false });
    await provider.search('cats', 5);

    const bodies = fetchImpl.mock.calls.map((call) => String(call[1]?.body ?? ''));
    expect(bodies.some((body) => body.includes('kp=-1'))).toBe(true);
  });

  it('sends safesearch=strict to Brave by default and off when disabled', async () => {
    const strictFetch = vi.fn().mockResolvedValue(jsonResponse({ web: { results: [] } }));
    await new BraveSearchProvider('key', { timeoutMs: 1000, fetchImpl: strictFetch }).search(
      'cats',
      5,
    );
    expect(String(strictFetch.mock.calls[0]?.[0])).toContain('safesearch=strict');

    const offFetch = vi.fn().mockResolvedValue(jsonResponse({ web: { results: [] } }));
    await new BraveSearchProvider('key', {
      timeoutMs: 1000,
      fetchImpl: offFetch,
      safeSearch: false,
    }).search('cats', 5);
    expect(String(offFetch.mock.calls[0]?.[0])).toContain('safesearch=off');
  });

  it('sends safesearch=2 to SearXNG by default and 0 when disabled', async () => {
    const strictFetch = vi.fn().mockResolvedValue(jsonResponse({ results: [] }));
    await new SearxngProvider('https://searx.example', {
      timeoutMs: 1000,
      fetchImpl: strictFetch,
    }).search('cats', 5);
    expect(String(strictFetch.mock.calls[0]?.[0])).toContain('safesearch=2');

    const offFetch = vi.fn().mockResolvedValue(jsonResponse({ results: [] }));
    await new SearxngProvider('https://searx.example', {
      timeoutMs: 1000,
      fetchImpl: offFetch,
      safeSearch: false,
    }).search('cats', 5);
    expect(String(offFetch.mock.calls[0]?.[0])).toContain('safesearch=0');
  });

  it('sends safe=1 to Mojeek by default and safe=0 when disabled', async () => {
    const strictFetch = vi.fn().mockResolvedValue(jsonResponse({ response: { results: [] } }));
    await new MojeekSearchProvider('key', { timeoutMs: 1000, fetchImpl: strictFetch }).search(
      'cats',
      5,
    );
    expect(new URL(String(strictFetch.mock.calls[0]?.[0])).searchParams.get('safe')).toBe('1');

    const offFetch = vi.fn().mockResolvedValue(jsonResponse({ response: { results: [] } }));
    await new MojeekSearchProvider('key', {
      timeoutMs: 1000,
      fetchImpl: offFetch,
      safeSearch: false,
    }).search('cats', 5);
    expect(new URL(String(offFetch.mock.calls[0]?.[0])).searchParams.get('safe')).toBe('0');
  });
});
