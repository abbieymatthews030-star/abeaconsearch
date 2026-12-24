import test from 'node:test';
import assert from 'node:assert/strict';
import { probe } from './checks.js';
import { dashboard } from './dashboard.js';
test('health stores no API details', async () => {
  const result = await probe('health', 0, async () =>
    Response.json({ status: 'ok', secret: 'private' }),
  );
  assert.equal(result.status, 'healthy');
  assert.ok(!JSON.stringify(result).includes('private'));
});
test('shorter retry must match the expected archive', async () => {
  let calls = 0;
  const result = await probe('search', 0, async (url, options) => {
    assert.equal(options.redirect, 'manual');
    assert.equal(new URL(url).hostname, 'abeaconsearch.com');
    calls++;
    return Response.json({
      results: [
        {
          url:
            calls === 1 ? 'https://other.example' : 'https://archive.org/details/dick-smith-1983',
        },
      ],
    });
  });
  assert.equal(result.status, 'matched on retry');
  assert.equal(calls, 2);
});
test('no retries on throttling, redirects or timeouts', async () => {
  for (const status of [429, 302, 0]) {
    let calls = 0;
    const result = await probe('search', 1, async () => {
      calls++;
      if (!status) throw new DOMException('timeout', 'TimeoutError');
      return new Response(null, { status });
    });
    assert.equal(calls, 1);
    assert.equal(
      result.status,
      status === 429 ? 'limited' : status === 302 ? 'unavailable' : 'timeout',
    );
  }
});
test('dashboard flags stale samples', () => {
  const panel = { hours: 1, history: [{ at: 1, status: 'healthy', test: 'API health', ms: 10 }] };
  assert.match(dashboard({ availability: panel, search: panel }), /Overdue/);
});
