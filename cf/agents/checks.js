const origin = 'https://abeaconsearch.com';
const cases = [
  [
    'Does anyone have a scan of the 1983 Dick Smith electronics catalogue',
    'Dick Smith electronics catalogue 1983',
    /^https:\/\/archive\.org\/details\/dick[-_]smith/i,
  ],
  [
    'How do I find the pinout for a DEC LK201 keyboard',
    'LK201 keyboard pinout',
    /^https:\/\/www\.netbsd\.org\/docs\/Hardware\/Machines\/DEC\/lk201\.html/i,
  ],
];

async function read(path, send) {
  const response = await send(origin + path, {
    signal: AbortSignal.timeout(30000),
    redirect: 'manual',
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

export async function probe(kind, sequence, send = fetch) {
  const start = Date.now();
  const summary = (status, test) => ({ at: start, ms: Date.now() - start, status, test });
  const test =
    kind === 'health' ? 'API health' : ['1983 catalogue', 'LK201 pinout'][sequence % cases.length];
  try {
    if (kind === 'health') {
      const data = await read('/api/health', send);
      return summary(data.status === 'ok' ? 'healthy' : 'degraded', test);
    }
    const [question, shorter, expected] = cases[sequence % cases.length];
    let found = false;
    for (const q of [question, shorter]) {
      const data = await read('/api/query?limit=5&q=' + encodeURIComponent(q), send);
      if (!Array.isArray(data.results)) return summary('invalid response', test);
      if (data.results.some((hit) => expected.test(hit.url))) {
        return summary(q === question ? 'matched' : 'matched on retry', test);
      }
      found ||= data.results.length > 0;
      if (data.diagnostics?.some((item) => item.status === 'rate_limited')) break;
    }
    return summary(found ? 'other sources' : 'empty', test);
  } catch (error) {
    return summary(
      error.name === 'TimeoutError'
        ? 'timeout'
        : error.message === 'HTTP 429'
          ? 'limited'
          : 'unavailable',
      test,
    );
  }
}
