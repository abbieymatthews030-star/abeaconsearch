# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Cloudflare edge cache and search shield.** The Worker stores public HTML
  for a minute and hashed assets for a year in the Cloudflare cache, and
  refuses more than 60 search, answer, or plate calls a minute from one
  address before the container starts. `HEAD` reuses that cache. Deploy sets
  the zone browser cache to respect those lifetimes and purges the HTML urls,
  so Cloudflare's four-hour default does not replace the one-minute pages.
  `abeaconsearch.com` and `www` are custom domains in `wrangler.jsonc`.
- **Worldwide plate checker:** choose a country in the UI, API, CLI, MCP tools,
  or search box (`plate FR AB-123-CD`). Offline format and encoded age/region
  checks cover the listed jurisdictions; live DVLA/DVSA lookups remain GB-only.
- **Deep search mode:** `?mode=deep` / `?deep=1` on `/api/query` (and a Deep
  toggle in the UI) fans out to long-tail keyless providers — Wayback Machine
  CDX, Common Crawl index, Hacker News (Algolia), Reddit JSON, and Marginalia
  (shared `public` API key, or `MARGINALIA_API_KEY`). Each provider has a
  timeout, appears in Settings → Sources, and can be toggled off. Deep mode
  uses `BEACON_DEEP_SEARCH_BUDGET_MS` (default 6s).
- **Indie-aware rerank + source types:** Merged hits are rescored so small /
  independent domains, official / academic / archive sources and older pages
  rise above SEO megasites. Each result carries `sourceType` and
  `rankReasons`; the UI filters by type via `?sourceType=`.
- **Never-empty failures:** When every provider fails (or nothing matches),
  the envelope includes `rewrites` and names failed providers so the UI can
  offer concrete next steps instead of a blank page.
- **Settings customisation:** General prefs for colour theme (system / light /
  dark), text size, content width, spacious density, reduce motion, and
  toggles for snippets, result meta, tags, and search suggestions. Choices
  stay in `localStorage` until changed or restored.
- **Images tab:** keyless image search from Wikimedia Commons and Openverse
  (`GET /api/images`) with a thumbnail grid, source pages and license/creator
  credits. Thumbnails load through an allowlisted same-origin proxy
  (`GET /api/images/proxy`) so the CSP stays `img-src 'self'` and visitors'
  browsers never contact the image hosts. `BEACON_IMAGE_SEARCH=0` removes the
  tab and both endpoints.
- **SafeSearch:** on by default (`BEACON_SAFE_SEARCH`), sent to every provider
  that supports it (DuckDuckGo `kp`, Brave `safesearch`, SearXNG `safesearch`,
  Mojeek `safe`). Exposed as a runtime setting and described in Settings →
  Sources; providers without the parameter are unaffected.
- **Admin access from the web UI:** Settings accepts this instance's
  `BEACON_ADMIN_TOKEN` (kept in the browser tab only) so indexing, crawling,
  provider tests and server settings work again; anonymous visitors see
  locked states instead of dead forms.

### Security

- **Security headers + CSP:** every response sends a strict
  `Content-Security-Policy` (`script-src 'self'`), `X-Content-Type-Options`,
  `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, and HSTS
  over HTTPS. The inline theme bootstrap moved to `/theme-init.js` and Google
  Fonts were dropped so the bundle is fully self-hosted.
- **CORS allowlist:** cross-origin browser access is opt-in via
  `BEACON_CORS_ORIGIN` (blank = same-origin only); arbitrary and `null`
  origins are never reflected, and credentials stay disabled.
- **Diagnostics gated:** `/api/settings`, `/api/providers` and
  `/api/diagnostics` require the admin token unless the operator sets
  `BEACON_PUBLIC_DIAGNOSTICS=true`; public health and Tor status no longer
  expose the SOCKS URL, data paths or persist errors.
- **Privacy copy matches behaviour:** the Privacy page now states the actual
  third-party requests (search providers, fetched result pages, no bundled
  analytics/CDN assets) and that Tor mode hides queries from the network but
  not from the Beacon server.

### Changed

- **Provider health dashboard:** each real web provider now reports bounded
  runtime latency, attempts, successes, failures, rate-limit counts, and
  last-success/failure freshness without storing query text.
- **Query rewriting and corrections:** quoted phrases are enforced in the local
  index, common misspellings and intent-aware rewrites are reused by web search,
  and empty/error cards surface did-you-mean suggestions.
- **Search result filters:** universal queries now support date range, language,
  region, file type, source type, and recency controls with provider metadata in
  each hit and explicit UI labels for locale-derived values.
- **Natural-language intent routing:** the TypeScript universal box now separates
  question, person, location, network, domain/IP, calculation, and plate
  intents. Embedded targets route to lookups, while "my IP / Wi-Fi / DNS"
  queries return request-visible context with explicit client-network limits.
- **Always-on open-web search:** `/api/query` searches configured live
  providers by default; `web=off` remains the explicit opt-out.
- **Crawler opt-out:** Beacon's HTML metadata, `robots.txt`, Fastify responses,
  and both Caddy deployments now send a complete noindex/noarchive/nosnippet
  directive, while users can still search the open web through Beacon.

### Fixed

- **Production search no longer waits on dead scholarly sources.** Everyday
  queries return as soon as the fast tier has hits. Scholarly sources run for
  research-shaped queries, deep mode, or when the fast tier is empty. DOAJ and
  the Library of Congress, which answer 403 from Cloudflare, run only in deep
  mode. A provider that is blocked, rate-limited, or already circuit-open is
  not asked again for every spelling. The Cloudflare container enables DNS and
  RDAP lookups (`BEACON_LOOKUPS_ENABLED=true`); a Worker value of the same name,
  and `MOJEEK_API_KEY`, are copied into the container. `CONTAINER_REVISION` is
  `2026-12-11.1` so the running container restarts.
- **Tor visibility and fallback results:** Tor chrome stays readable on the
  purple field, content uses white panels, onion URL lines are links, and a
  bounded curated directory remains visible when live SOCKS search fails.
- **System health moved into Settings:** the source-count / index-status line
  no longer sits in the site footer on the home page; Settings → System health
  now carries the connected-source count alongside the per-service rows.
- **Container restarts on deploy:** `cf/worker.js` now bumps
  `CONTAINER_REVISION` with app releases so the Durable Object replaces an
  already-running container from the new image instead of serving the previous
  build after a successful deploy.
- **Real deep links and SEO:** `/about`, `/privacy`, `/history`, `/settings` and
  `/search` now render the app shell with page-specific titles, descriptions,
  robots and canonical URLs (plus a `/docs` → `/about` redirect). Client
  navigation uses the History API with back/forward support, old `#hash`
  bookmarks still work, unknown HTML paths get a themed HTML 404, and `/api/*`
  keeps returning JSON 404s. Sitemap and robots rules updated.
- **Latency visibility:** `/api/query` and `/api/answer` emit a
  `Server-Timing` header and feed bounded rolling p50/p95/max windows exposed
  in `/api/diagnostics` (admin-gated), so the 6s search budget can be checked
  against real traffic.
- **Accessibility pass:** skip-to-content link, main landmark focus on tab
  changes, labelled result list, and polite live regions for search progress,
  result counts and empty/partial states.
- **Answers flag disagreements:** When grounded claims from different sources
  conflict, both sides stay cited and a search-gap note explains that Beacon
  does not pick a winner.
- **Private Docker Compose** sets `BEACON_KEYLESS_WEB_SEARCH=0` by default
  (enable in `.env` when you want keyless live web search on the private
  stack).
- **Faster live search:** `/api/query` no longer waits for every web backend.
  A shared search budget (`BEACON_SEARCH_BUDGET_MS`, default 6s) aborts slow
  providers; everyday queries use a fast tier (Brave / Tavily / SearXNG /
  DuckDuckGo / Wikipedia) first and only call scholarly / archive sources when
  the query looks research-shaped or the fast tier is empty. DuckDuckGo races
  HTML + JSON; pinned answer sources fetch in parallel; domain/IP/calc primary
  cards overlap the web fan-out.
- **Home UI polish:** empty Search tab is a single brand-first composition
  (beacon mark, product name, one line, search CTA). Compact chrome returns
  once you query. IBM Plex Mono + warmer paper/grid atmosphere.
- **Always-answer policy:** `/api/answer` answers every topic from retrieved
  sources or, when sources are thin/missing, from an LLM knowledge fallback.
  Soft model refusals are retried. The only denials are bestiality and sexual
  or physical violence against women (`denied: true`). The web UI now shows
  knowledge-fallback and deny-list answers instead of hiding `confidence: none`
  prose.

### Added

- **Full website + custom domain packaging:** product site chrome (About /
  Privacy, brand home, hero landing, SEO meta / robots / manifest),
  `BEACON_SITE_URL` / `BEACON_SITE_NAME`, public Compose overlay
  (`docker-compose.public.yml` + `deploy/Caddyfile.public`) that serves your
  domain over HTTPS without basic auth while blocking admin write routes, and
  [`docs/website.md`](docs/website.md) for DNS + deploy without a PaaS.
- **Tor mode:** header Tor toggle (UI ~50% purple / 25% white / 25% black) that
  searches onion services via Ahmia + a curated Tor directory, and opens
  `.onion` links through Beacon’s SOCKS5h proxy (`GET /api/tor/browse`,
  `GET /api/tor/status`, `?tor=true` on `/api/query`). Docker Compose ships a
  `tor` sidecar (`dperson/torproxy`) so users do not need Tor Browser.
- **Deep keyless web sources** for search result lists and answer retrieval:
  OpenAlex, Crossref, arXiv, Europe PMC, Wikidata, Internet Archive, Open
  Library, DOAJ, Library of Congress, and Project Gutenberg (Gutendex). They
  fan out with DuckDuckGo / Wikipedia whenever `BEACON_KEYLESS_WEB_SEARCH` is
  on — no API keys required. Trust tiers treat the new scholarly / archive
  domains as `established`.

### Fixed

- **Settings health with locked diagnostics:** the health panel reported the
  Search API as "Unreachable" for visitors without an admin token because it
  only read the gated `/api/diagnostics`. It now falls back to the public
  `/api/health` probe, so the API still shows healthy while server settings and
  the source inventory stay locked.
- **Trust / reuse polish (50 items):** plate headlines no longer claim “all checks
  passed” when DVLA/MOT were skipped; theft/finance guidance moved to `notices`;
  `checkedAt` is wall-clock with optional `referenceDate`; unsupported answer
  sentences are marked `(unverified)` and high confidence requires a live fetch;
  corrupt index files refuse to load; dropped docs and persist failures are
  surfaced; document mutations flush immediately; answer cache clears on index
  change; all-failed web search returns `outcome: "error"`; health/diagnostics
  report `degraded`; answer busy is `503 busy` (not rate-limit); rate-limit JSON
  is shaped consistently; robots fail-open is warned in crawl/CLI; highlights use
  word boundaries; did-you-mean rewrites multi-word queries; stats expose only
  the index basename; settings PATCH fails when any field errors; timeouts say
  timed out; domain AAAA/MX gaps are noticed; `web=true` forces web search; MCP
  blank search sorts newest; README naming + API table completed.
- **Web UI polish:** safer API error parsing, favicon, hash tabs, brand
  consistency, confirms for destructive clears/resets, crawl/add success stays
  visible, stale results dim while loading, answer copy + smooth citations,
  real answer errors, a11y focus/`aria-*`, history validation and immediate
  re-run, locale counts/dates, domain/IP empty states, honest local-index
  health, settings save errors, required document body, and reduced-motion
  transitions.

### Added

- **Answer weave** (`src/core/answer/`): `GET /api/answer?q=` and the Search tab
  return a short written answer for question-like queries, assembled only from
  retrieved sources. Retrieval combines the local index with optional live web
  search (`brave` / `tavily` / `searxng`), fetching each result through the
  crawler's `robots.txt` / SSRF-guard / timeout stack. Grounded sentences are
  woven into prose by an optional LLM (`ANTHROPIC_API_KEY`, or any
  OpenAI-compatible endpoint) and fall back to a deterministic weave otherwise.
  Every sentence is citation-checked; each source carries a trust tier, a
  retrieval timestamp and a reason, and an overall confidence banner is
  computed. See `docs/answers.md`. All configuration is optional.
- `src/core/readable.ts`: `fetchHtml` + `extractReadable`, the HTML-to-text
  helpers extracted from the crawler and now shared with answer retrieval.
- `SearchEngine.search` accepts an optional `{ combineWith: 'AND' | 'OR' }`.

- **UK number plate checker** (`src/core/plate/`): offline format classification
  (current / prefix / suffix / Northern Ireland / dateless), age-identifier
  decoding to a registration date range, and DVLA memory-tag → region/office
  lookup. Optional providers for the DVLA Vehicle Enquiry Service (tax & MOT
  status, vehicle details) and the DVSA MOT History API (full history, mileage
  anomaly detection). Exposed as `GET /api/plate/:reg`, `POST /api/plate/check`,
  the `beacon plate` CLI command, and a "Plate check" tab in the web UI.
- Plate checks can be indexed as searchable `plate-check` documents
  (`BEACON_PLATE_INDEX_RESULTS` or `?index=true`).
- **`beacon-mcp`** — a Model Context Protocol server (`@modelcontextprotocol/sdk`,
  stdio) exposing `check_number_plate`, `validate_plate_format`, `decode_plate`,
  `dvla_vehicle_enquiry`, `mot_history`, plus `beacon_search` /
  `beacon_index_document` / `beacon_stats` (which proxy a running HTTP API).
  Project-scoped `.mcp.json` and `docs/mcp.md` included.

### Changed

- The web UI now imports its API response types (`SearchResponse`, `IndexStats`,
  `BeaconDocument`, `PlateCheck`) directly from the backend via a `@core/*` path
  alias, instead of maintaining hand-copied duplicates that could drift. These
  are type-only imports, erased at build time — the bundle is byte-identical.
- Consistency pass (no behaviour change): `/health` and `/api/health` now return
  the same body; HTTP 404s always use `error: "not_found"`; one `fetchWithTimeout`
  helper backs every outbound request; one `slugify` backs ids and tags; the MCP
  server reuses the checker's provider instances (single MOT token cache); the
  DVLA/DVSA request timeout is configurable via `BEACON_PLATE_TIMEOUT_MS`; plate
  provider env vars also accept a `BEACON_` prefix; `readString` trims;
  `loadConfig` merges a partial `plate` override instead of replacing it.

### Fixed

- Boolean query-string params (`?fuzzy=`, `?prefix=`, `?vehicle=`, `?mot=`,
  `?index=`) were parsed with `z.coerce.boolean()`, so `?fuzzy=false` evaluated
  to `true`. Replaced with a param-aware coercion.
- Prefix-era age decoding placed T–Y registrations up to two years too late
  (e.g. a Y-reg shown as 2003); replaced the arithmetic with an explicit
  DVLA period table for both the prefix and suffix eras.
- `PlateCheck.summary.status` now distinguishes `invalid` (malformed mark) from
  `fail` (valid mark, a check failed) — an untaxed car with a valid plate is no
  longer reported as "invalid".
- MOT history: derive the current certificate expiry from the latest passed
  test (the trade API has no vehicle-level expiry field), so an expired MOT is
  actually flagged. Added a timeout to the OAuth token request.
- `PlateChecker.check` no longer throws on an unparseable `referenceDate`, and
  always emits a `dvla-record` / `mot-history` check line (skipped, with a
  reason) instead of silently omitting it.

## [1.0.0] - 2026-09-01

### Added

- In-memory full-text search engine (MiniSearch) with prefix/fuzzy matching,
  title and tag boosting, tag/source facets and highlighted snippets.
- Atomic, debounced JSON snapshot persistence with a versioned on-disk format.
- Fastify REST API: search, document CRUD, bulk import, stats, health, index
  clear, and website crawl.
- Built-in breadth-first web crawler with `robots.txt` support and configurable
  concurrency, delay and page budget.
- React + Vite single-page web UI: search with facets and pagination, add
  document form, crawl form, index status.
- `beacon` CLI: `serve`, `add`, `import`, `crawl`, `search`, `stats`.
- Zero-config environment-variable configuration with `.env` auto-loading.
- Multi-stage Dockerfile (non-root, health check) and `docker-compose.yml`.
- GitHub Actions CI: lint, typecheck, test, build, server + Docker smoke tests
  on Node 20 and 22.
