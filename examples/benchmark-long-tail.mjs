import fs from 'node:fs';
import { detectIntent, queryVariants } from '../src/core/search/intent.ts';

const base = new URL('./long-tail.txt', import.meta.url);
for (const q of fs.readFileSync(base, 'utf8').trim().split(/\r?\n/)) {
  const first = queryVariants(q, detectIntent(q))[0];
  const search = process.argv.includes('--focused') ? first : q;
  try {
    const url = new URL('/api/query', 'https://abeaconsearch.com');
    url.search = new URLSearchParams({ q: search, limit: '5' }).toString();
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) {
      console.log(JSON.stringify({ q, search, status: response.status }));
      if (response.status === 429) break;
    } else {
      const data = await response.json();
      console.log(JSON.stringify({ q, search, data }));
    }
  } catch (error) {
    console.log(JSON.stringify({ q, search, error: error.message }));
  }
  await new Promise((resolve) => setTimeout(resolve, 1100));
}
