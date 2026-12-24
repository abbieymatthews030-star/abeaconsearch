import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../web/src/api.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  [undefined, false],
  ['force', false],
  ['off', false],
  [undefined, true],
] as const)('omits stale mode for web=%s tor=%s', async (web, tor) => {
  const request = vi.fn(async (_url: string) => Response.json({}));
  vi.stubGlobal('fetch', request);
  const stale = { mode: 'deep' };
  await api.query({ q: 'ABC123', plateHint: 'AU', web, tor, ...stale });
  const params = new URL(request.mock.calls[0]![0], 'https://example.test').searchParams;
  expect(params.has('mode')).toBe(false);
  expect(params.get('plateHint')).toBe('AU');
  expect(params.get('web')).toBe(web ?? null);
  expect(params.get('tor')).toBe(tor ? 'true' : null);
});
