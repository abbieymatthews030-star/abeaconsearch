/* eslint-disable no-console */
/**
 * The zone's default browser TTL is 4 hours, and Cloudflare rewrites any
 * shorter Cache-Control once it caches the response. HTML is cached for a
 * minute, so the deploy asks the zone to keep the origin lifetime and drops
 * the pages that were stored under the old default.
 */
import { htmlCacheUrls } from './edge.js';

const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) {
  console.error('CLOUDFLARE_API_TOKEN is not set');
  process.exit(1);
}

const headers = {
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
};

async function cf(path, init = {}) {
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
    headers,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success === false) {
    const errors = body.errors || [{ message: response.statusText, code: response.status }];
    console.error(JSON.stringify(errors));
    process.exit(1);
  }
  return body;
}

const listed = await cf('/zones?name=abeaconsearch.com');
const zoneId = listed.result?.[0]?.id;
if (!zoneId) {
  console.error('Zone abeaconsearch.com was not found on this account');
  process.exit(1);
}

await cf(`/zones/${zoneId}/settings/browser_cache_ttl`, {
  method: 'PATCH',
  body: JSON.stringify({ value: 0 }),
});

const files = htmlCacheUrls();
await cf(`/zones/${zoneId}/purge_cache`, {
  method: 'POST',
  body: JSON.stringify({ files }),
});

console.log(`Browser cache respects origin headers; purged ${files.length} HTML urls`);
