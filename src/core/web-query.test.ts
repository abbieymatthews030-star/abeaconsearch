import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../web/src/api.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  [undefined, false, null],
  ['normal', false, 'normal'],
  ['deep', false, 'deep'],
  ['normal', true, null],
] as const)('sends mode %s with Tor %s', async (mode, tor, expected) => {
  const request = vi.fn(async (_url: string) => Response.json({}));
  vi.stubGlobal('fetch', request);
  await api.query({ q: 'example', mode, tor });
  const params = new URL(request.mock.calls[0]![0], 'https://example.test').searchParams;
  expect(params.get('mode')).toBe(expected);
  expect(params.has('tor')).toBe(tor);
});
