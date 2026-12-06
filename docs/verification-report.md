# Verification report — P0–P3 hardening

Date: 2026-12-07. Scope: the 15 defects listed for Beacon Search. All checks
below ran locally against `node dist/server/index.js` (production build) with
keyless web search and Tor disabled, so no third-party search API was queried.

## Executed

| Check | Command | Result |
| --- | --- | --- |
| TypeScript | `npm run typecheck` | clean |
| Lint | `npm run lint` | clean (0 warnings) |
| Unit/integration | `npm test` | 42 files, 313 tests passed |
| E2E | `npm run test:e2e` (Edge channel locally, Chromium in CI) | 5/5 passed |
| Build | `npm run build` | server + `web/dist` built |

E2E coverage (`e2e/app.spec.ts`):

1. Deep links `/about`, `/privacy`, `/search` carry page titles, client
   navigation updates the URL, back/forward restores the page, unknown HTML
   paths return an HTML 404 and `/api/*` returns JSON 404.
2. A slow earlier search never overwrites a newer one (out-of-order guard).
3. Partial results show a status message and a visible `rate-limited` source
   chip when a provider is throttled.
4. Tor mode on a disabled instance reports "Tor is disabled on this instance"
   instead of hanging.
5. `plate LA51ABC` renders the offline plate card (`LA51  ABC` formatted).

Manual/local smoke checks on the built server:

- Security headers on `/`: CSP with `script-src 'self'`, `nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, HSTS when
  behind HTTPS.
- CORS: requests with `Origin: https://evil.example` and `Origin: null`
  receive no `Access-Control-Allow-Origin`.
- `/api/settings` and `/api/providers` return 403 without an admin token;
  `/api/health` and `/api/tor/status` omit the SOCKS URL and persist errors.
- `/about`, `/search`, `/privacy/` return rendered shell HTML with page-specific
  `<title>`, `<meta name="robots">` and canonical URL; `/docs` 301s to `/about`.
- `Server-Timing: query;dur=…` present on `/api/query`; diagnostics expose
  rolling p50/p95/max.

Live site (`https://abeaconsearch.com`) was only read with `curl`:

- No admin/write endpoints were called against the live deployment.
- The current live HTML still references Google Fonts and lacks the new SPA
  routes; that is expected until this branch is deployed. No Cloudflare
  Insights/GTM beacon was found in the served HTML.

## Deferred / limitations

- **Docker was unavailable on this machine.** Compose/Caddy changes were not
  exercised locally; CI still builds both Docker images. Tor was exercised only
  through its disabled path, not against a real SOCKS proxy.
- **Streaming progress was not added.** Per-source status is shown after a
  query completes; a streaming/SSE contract would change the public read API
  and was left out of this pass. Latency now has Server-Timing plus p95
  windows to decide whether it is needed.
- **Manual accessibility audit** covered structure (landmarks, skip link, live
  regions, labels, focus) but not a full screen-reader or contrast sweep across
  every theme.
- The 30+ query confidence evaluation is part of the P0 unit suite; it uses
  deterministic fixtures, not live provider responses.

## Safety

- No secrets committed; `.env*` remains ignored except the examples.
- No writes were sent to the live third-party deployment.
