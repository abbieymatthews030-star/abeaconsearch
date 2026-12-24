# 🔦 Beacon Search

A small, **fully open-source, self-hostable full-text search engine** with a web UI.
No database, no external services — the index lives in memory and is persisted to a
single JSON file. Runs anywhere Node.js 20+ runs, or as a Docker container.

- **Full-text search** with prefix + fuzzy matching, title/tag boosting, tag facets and highlighted snippets (powered by [MiniSearch](https://github.com/lucaong/minisearch)).
- **Always-on open-web search** — every supported universal query fans out across keyed backends (Brave / Tavily / SearXNG / Mojeek) and free keyless ones: DuckDuckGo, Wikipedia, plus scholarly / archive sources (OpenAlex, Semantic Scholar, Crossref, arXiv, Europe PMC, Wikidata, Internet Archive, Open Library, DOAJ, Library of Congress, Project Gutenberg). **Deep mode** also queries Wayback Machine, Common Crawl, Hacker News, Reddit, and Marginalia. Pass `web=off` to opt out. Results are reranked so indie domains, primary sources, and older pages are not drowned by SEO megasites, and each hit is labelled by source type.
- **Natural-language routing** — questions, navigation, research, images, people, local-place phrases, calculations, plates, embedded domains/IPs, and caller-network questions are classified separately before provider fan-out. `what is my IP address` reports only the request-visible address; Beacon explicitly cannot infer Wi-Fi, local LAN, DNS, or device hostname details.
- **Query assistance** — explicit quoted phrases are enforced locally, web searches retry intent-aware rewrites, common misspellings get corrective suggestions, and failed/empty results show “Did you mean” actions.
- **Provider health** — live web fan-outs record bounded, query-free health metrics per source: latency p50/p95/max, attempts, failures, rate limits, and last success/failure timestamps in Settings diagnostics.
- **Not indexed by other search engines** — Beacon's HTML, `robots.txt`, Fastify responses, and Caddy proxy all request `noindex`, keeping the search application itself out of public search indexes.
- **IP address lookup** — type an IPv4 or IPv6 address into the search box for reverse DNS and RDAP network allocation details, including ranges, CIDR blocks, organization, and registration dates.
- **Images tab** — search openly licensed media from Wikimedia Commons and Openverse with no API key. Thumbnails are proxied by this server so browsers never contact the image hosts directly.
- **Answer weave** — question-like queries get a short written answer from retrieved sources (index + live web), with citations, trust tiers, and a confidence banner. When sources are thin or missing, an LLM knowledge fallback still answers (marked unverified). Only bestiality and sexual/physical violence against women are denied.
- **Worldwide number plate checker** — pick a country, validate format (and age/region where that system encodes them). For the UK, optional free DVLA tax/MOT and DVSA MOT history lookups.
- **MCP server** (`beacon-mcp`, built on [`@modelcontextprotocol/sdk`](https://github.com/modelcontextprotocol/typescript-sdk)) exposing the plate checker and the index as tools for Claude & other MCP clients.
- **REST API** built on [Fastify](https://fastify.dev/) with schema validation.
- **Web UI** (React + Vite) for searching, plate checks, adding documents and crawling sites. Search autocomplete can reuse recent queries stored locally in the browser.
- **Tor mode** — one-click onion / Tor-directory search. Results open through Beacon’s
  SOCKS5h proxy (Compose includes a Tor sidecar), so users do not need Tor Browser.
  Proxied pages are sandboxed: scripts and forms are disabled for safety, so some
  interactive sites will not work.
- **Built-in crawler** that indexes a website's pages and respects `robots.txt`.
- **CLI** (`beacon`) for scripting: add, import, crawl, search, stats, plate.
- **Zero-config**: every setting has a sane default. Point it at content and go.

---

## Quick start

### With Node.js

```bash
git clone https://github.com/abbieymatthews030-star/abeaconsearch.git
cd abeaconsearch
npm install
npm run build
npm start
# → http://localhost:7700
```

### Deploy on a website server (Docker Compose)

The production Compose setup puts Caddy in front of Beacon Search. Caddy obtains
and renews HTTPS certificates automatically and requires a username and password.
The app itself has no published host port; only Caddy's HTTP/HTTPS ports are
public. The index and Caddy certificates persist in Docker volumes. No external
search service or API keys are needed for the basic setup.

1. Point a domain's DNS `A`/`AAAA` records at the server and allow inbound TCP
   ports 80 and 443 (UDP 443 is optional, for HTTP/3).
2. On the server, clone this repository over SSH or HTTPS and enter its folder.
   The source files are only used to build the container; the website serves the
   compiled UI and API, not the source repository.
3. Create the private environment file and credentials:

   ```sh
   cp deploy/.env.example .env
   ```

   Edit `.env` with your domain and username. Generate a strong password hash:

   ```sh
   docker run --rm caddy:2-alpine caddy hash-password --plaintext 'a-long-unique-password'
   ```

   Paste the output as `BEACON_PASSWORD_HASH` in `.env`. Keep `.env private; it
   is excluded from Git.

4. Start the site:

   ```sh
   docker compose up -d --build
   ```

   Visit `https://your-domain`. Update with `git pull && docker compose up -d --build` when you choose to install a new version. Back up the `beacon-data`
   Docker volume to preserve the index.

This setup protects the whole UI and API with the same password.

### Public website on your own domain

To publish Beacon as a full site without a login wall (custom domain + HTTPS,
admin write routes blocked at Caddy):

```sh
cp deploy/.env.public.example .env
# set BEACON_DOMAIN and BEACON_SITE_URL
docker compose -f docker-compose.yml -f docker-compose.public.yml up -d --build
```

Step-by-step DNS, registrar, and security notes: [`docs/website.md`](docs/website.md).
The open-source repository remains public; deploying it does not publish the
source files from your website server.

### Deploy on Cloudflare Containers

Beacon runs unchanged in a Cloudflare Container. `cf/worker.js` starts the
container behind a Durable Object, waits for `/api/health`, and proxies API
traffic to Fastify. Public pages and static files are cached at the edge
(`/assets/*` for a year, other files for an hour, HTML routes for a minute),
so a repeat visit does not wake the container. Deploy sets the zone to honor
those lifetimes instead of Cloudflare's four-hour browser default. Search, answer, and plate
calls are limited to 60 a minute per address before the container starts.
`wrangler.jsonc` attaches `abeaconsearch.com` and `www.abeaconsearch.com`.
The image is built from `Dockerfile.cloudflare`; the search index is
ephemeral under `/tmp`.

Cloudflare Containers require the Workers Paid plan ($5/month). Deploys run
from GitHub Actions (`.github/workflows/deploy-cloudflare.yml`) using the
`CLOUDFLARE_API_TOKEN` repository secret; every push to `main` builds the
container image and runs `npx wrangler deploy`. When app code changes, bump
`CONTAINER_REVISION` in `cf/worker.js` too: the Durable Object only replaces an
already-running container when that value changes. To use Workers Builds instead:

1. Push this repository to GitHub.
2. In the Cloudflare dashboard, open **Workers & Pages → abeaconsearch →
   Settings → Builds** and connect the GitHub repository
   (`abbieymatthews030-star/abeaconsearch`, branch `main`). Set the build
   command to `npm run build` and the deploy command to `npx wrangler deploy`.
   If the Worker does not exist yet, use **Create → Workers Builds** instead.
3. Add any optional search keys (`BRAVE_SEARCH_API_KEY`, `TAVILY_API_KEY`,
   `SEARXNG_URL`, `MOJEEK_API_KEY`, `OPENAI_API_KEY`, …) as Worker secrets; the
   Durable Object passes them into the container. Domain and IP cards are on
   unless the `BEACON_LOOKUPS_ENABLED` secret is `false`.
4. The Worker config attaches `abeaconsearch.com` and `www.abeaconsearch.com`
   on deploy. The zone has to be on the same Cloudflare account as the Worker.

Local deploys work too when Docker is running: `npm run deploy:cloudflare`.

For local development, use `npm run dev` or run the app behind your own trusted
reverse proxy. Avoid publishing port 7700 directly on an internet-facing server.

### Development (API + UI with hot reload)

```bash
npm install
npm run dev
# API on :7700, Vite dev server on :5173 (proxies /api to :7700)
```

---

## Adding content

**Crawl a website** (from the UI's _Crawl site_ tab, or):

```bash
npm run cli -- crawl https://example.com --max-pages 100
```

**Import a JSON file** (array of documents, or `{ "documents": [...] }`):

```bash
npm run cli -- import examples/documents.sample.json
```

**Add one document via the API:**

```bash
curl -X POST http://localhost:7700/api/documents \
  -H 'content-type: application/json' \
  -d '{"title":"Hello","body":"world","tags":["demo"]}'
```

After building and installing globally (`npm link` or `npm i -g .`) the CLI is
available as `beacon`.

---

## Naming

| Surface             | Name                           |
| ------------------- | ------------------------------ |
| Product (UI, docs)  | **Beacon Search**              |
| npm package         | `abeaconsearch`                |
| CLI binary          | `beacon`                       |
| MCP server id / bin | `beacon-search` / `beacon-mcp` |

## HTTP API

| Method   | Path                  | Description                                                                                                                                                           |
| -------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/api/health`         | Liveness + document count                                                                                                                                             |
| `GET`    | `/api/stats`          | Index statistics, top tags/sources                                                                                                                                    |
| `GET`    | `/api/search`         | `?q=&limit=&offset=&tags=&source=&fuzzy=&prefix=`                                                                                                                     |
| `GET`    | `/api/query`          | Universal box: classify + search + primary card. Supports `?web=`, `?tor=`, `?mode=deep` (or `?deep=1`), `?sourceType=forum\|archive\|official\|news\|blog\|academic` |
| `GET`    | `/api/suggest`        | Autocomplete suggestions (`?q=&limit=`)                                                                                                                               |
| `GET`    | `/api/answer`         | Woven, cited answer for a query (`?q=&fresh=`) — every claim cited; source disagreements flagged                                                                      |
| `GET`    | `/api/settings`       | List runtime settings                                                                                                                                                 |
| `PATCH`  | `/api/settings`       | Update runtime settings                                                                                                                                               |
| `GET`    | `/api/diagnostics`    | Health + provider probe snapshot                                                                                                                                      |
| `GET`    | `/api/providers`      | Configured source / provider status                                                                                                                                   |
| `GET`    | `/api/documents`      | List documents (`?limit=&offset=`)                                                                                                                                    |
| `GET`    | `/api/documents/:id`  | Fetch one document                                                                                                                                                    |
| `POST`   | `/api/documents`      | Create/replace a document                                                                                                                                             |
| `PUT`    | `/api/documents/:id`  | Replace a document by id                                                                                                                                              |
| `DELETE` | `/api/documents/:id`  | Delete a document                                                                                                                                                     |
| `POST`   | `/api/documents/bulk` | `{ "documents": [...] }`                                                                                                                                              |
| `POST`   | `/api/crawl`          | `{ "url", "maxPages?", "sameOriginOnly?", "tags?" }`                                                                                                                  |
| `POST`   | `/api/index/clear`    | Remove all documents                                                                                                                                                  |
| `GET`    | `/api/plate/countries`| Supported plate countries and examples                                                                                                                                |
| `GET`    | `/api/plate/:reg`     | Check a plate (`?country=&vehicle=&mot=&index=`)                                                                                                                      |
| `POST`   | `/api/plate/check`    | `{ "plate", "country?", "vehicle?", "mot?", "index?" }`                                                                                                                |
| `GET`    | `/api/images`         | Image search (`?q=&limit=&offset=`)                                                                                                                                   |
| `GET`    | `/api/images/proxy`   | Proxy an allowlisted thumbnail (`?url=`)                                                                                                                              |

Universal `/api/query` requests also accept `dateFrom=YYYY-MM-DD`,
`dateTo=YYYY-MM-DD`, `language=`, `region=`, `fileType=`, `sourceType=`, and
`recency=day|week|month|year`. Date/recency/file filters require result metadata;
language and region are best-effort when providers do not publish locale data.

### Search response

```jsonc
{
  "query": "fastify",
  "total": 1,
  "limit": 10,
  "offset": 0,
  "tookMs": 0.42,
  "hits": [
    {
      "id": "fastify-guide",
      "score": 3.14,
      "title": "<mark>Fastify</mark> guide",
      "url": "https://…",
      "tags": ["web"],
      "source": "handbook",
      "snippet": "… build APIs with <mark>Fastify</mark> …",
      "terms": ["fastify"],
    },
  ],
  "facets": { "tags": { "web": 1 }, "sources": { "handbook": 1 } },
}
```

---

## Number plate checker

Pick a country (ISO 3166-1 alpha-2, default `GB`) and run automatic checks on a
registration mark. Every check is `pass` / `warn` / `fail` / `info` / `skipped`.

| Check                                                              | Where                         | Needs               |
| ------------------------------------------------------------------ | ----------------------------- | ------------------- |
| Format & character set for the selected country                    | all countries (offline)       | —                   |
| Age / series / region decode when the national system encodes it   | e.g. GB, IE, DE, TR, IN, …    | —                   |
| Make, colour, year, fuel, **tax status**, **MOT status**           | **GB only** — [DVLA VES](https://register-for-vehicle-enquiry-service.service.gov.uk/) | `DVLA_VES_API_KEY`  |
| Manufacture-year vs plate-age consistency, export marker           | GB — DVLA VES                 | `DVLA_VES_API_KEY`  |
| Full MOT history, pass/fail counts, **odometer anomaly** detection | GB — [DVSA MOT History](https://documentation.history.mot.api.gov.uk/) | `MOT_*` credentials |

Other countries run offline format checks and age/region decoding where their
national system encodes it. Jurisdictions with variable state/province formats
or non-Latin scripts are explicitly marked as structural approximations in the
report; live vehicle / inspection APIs are not wired outside the UK. List all
jurisdictions and their examples with `GET /api/plate/countries`.

```bash
beacon plate "AB12 CDE"                          # UK (default)
beacon plate "AB-123-CD" --country FR            # France SIV
beacon plate "ABC1234" -c US --json
curl 'http://localhost:7700/api/plate/countries'
curl 'http://localhost:7700/api/plate/AB12CDE?country=GB&vehicle=false&mot=false'
# Universal search box:  AB-123-CD   (bare marks are detected automatically;
#                          "plate FR AB-123-CD" forces a country)
```

Set `BEACON_PLATE_INDEX_RESULTS=true` (or pass `index=true`) to save every check
into the search index as a `plate-check` document — so past checks are searchable.

---

## Images

`GET /api/images?q=…` fans out to two keyless image sources — Wikimedia Commons
and [Openverse](https://openverse.org) — and merges their hits by rank. Every
result carries a title, a link to the source page, a thumbnail, the provider,
and the license/creator when the provider reports one.

```bash
curl 'http://localhost:7700/api/images?q=beacon&limit=24'
```

Open **Image filters** and press **Search** to apply or reapply after a reset.
For example, `/api/images?q=beacon&license=by-sa&minWidth=640&usageRights=commercial`.
All supplied criteria must match. Missing metadata cannot satisfy a filter.

| Optional parameter | Meaning |
| --- | --- |
| `license` | Exact family across versions. Use `by`, `by-sa`, `by-nd`, `by-nc`, `by-nc-sa`, `by-nc-nd`, `cc0` or `pdm`. |
| `creator` | Case-insensitive substring, 1 to 80 characters. |
| `usageRights` | `commercial` excludes NC, `modify` excludes ND, `commercial-modify` excludes both, and `public-domain` accepts only public domain or CC0. Only recognized labels qualify. Check conditions and attribution at the source. |
| `minWidth`, `maxWidth`, `minHeight`, `maxHeight` | Inclusive positive integer bounds on original pixels. Inverted ranges return HTTP 400. |
| `safeSearch` | Omit for the server default (normally excludes flagged mature hits but allows unrated images). Explicit `true` requires Openverse to report mature=false and skips unrated Commons. Explicit `false` requests mature results too, overriding the default. Ratings can be wrong. |

Metadata filters and strict safety scan up to three pages per active source
(50 Commons or 20 Openverse candidates per page) under one timeout. Each
request repeats this window, interleaves and deduplicates matches, then applies
the zero-based `offset` and `limit`. `total` counts unique matches across the window.
`totalRelation` is `exact` on exhaustion or `lower-bound` when capped or a source
fails. Follow `nextOffset` only when present to see more known matches. Results
can shift if providers change between requests. Without these filters, including
SafeSearch off alone, `totalRelation` is `estimate` and the legacy offset applies
per source (Openverse rounds down to its page boundary).

The web UI renders the grid in the **Images** tab. Thumbnails are fetched by the
server and proxied through `GET /api/images/proxy?url=…`: only `https` URLs on
`thumb.wikimedia.org`, `upload.wikimedia.org` and `api.openverse.org` are
allowed, SVG is refused, and responses are capped at 8 MiB. Visitors' browsers
therefore never contact the image hosts.

Set `BEACON_IMAGE_SEARCH=0` to remove the tab and disable both endpoints.

---

## Answer weave

`GET /api/answer?q=…` (and the Search tab, automatically, for question-like
queries) returns a short written answer for every allowed topic:

1. **Retrieve** — matching pages from the local index, plus — when
   `BEACON_ANSWER_WEB_SEARCH` names a provider — live web results fetched at
   query time through the same `robots.txt` / SSRF-guard / timeout stack the
   crawler uses.
2. **Ground** — the sentences that best answer the query are extracted and tied
   to the source they came from.
3. **Weave** — those grounded sentences are written into prose by an LLM
   (`ANTHROPIC_API_KEY`, or any OpenAI-compatible endpoint). The model must
   always answer (no moral refusals); soft refusals are retried. Gaps may be
   filled from general knowledge and marked unverified. With no LLM key the
   deterministic weave of the extracts is returned instead.
4. **Attribute** — every sentence carries `[n]` citation markers; each source
   gets a trust tier (`official` / `established` / `community` / `unverified`),
   a retrieval timestamp, and a one-line reason. Statements that can't be tied
   to a source are labelled `unverified`, and a confidence banner
   (`high` / `medium` / `low` / `none`) summarises the whole answer.

The only denied topics are bestiality and sexual or physical violence against
women (`denied: true`). See [`docs/answers.md`](docs/answers.md) for the trust
tiers, confidence rubric, and policy details, and [`.env.example`](.env.example)
for the knobs.

---

## MCP server

`beacon-mcp` is a [Model Context Protocol](https://modelcontextprotocol.io) server
(stdio) exposing the plate checker and the search index as tools. Full details in
[docs/mcp.md](docs/mcp.md).

```bash
npm run build
claude mcp add beacon-search -- node dist/mcp/index.js   # Claude Code
```

Tools: `check_number_plate`, `validate_plate_format`, `decode_plate`,
`dvla_vehicle_enquiry`, `mot_history`, `beacon_search`, `beacon_index_document`,
`beacon_stats`. A project-scoped [`.mcp.json`](.mcp.json) is included.

---

## Configuration

All configuration is via environment variables (or a `.env` file — auto-loaded).
See [`.env.example`](.env.example) for the full list. Common ones:

| Variable                         | Default                    | Description                      |
| -------------------------------- | -------------------------- | -------------------------------- |
| `BEACON_PORT`                    | `7700`                     | HTTP port (`PORT` also honoured) |
| `BEACON_HOST`                    | `0.0.0.0`                  | Bind address                     |
| `BEACON_DATA_DIR`                | `data`                     | Where the index file is stored   |
| `BEACON_INDEX_FILE`              | `<data>/index.json`        | Explicit index path              |
| `BEACON_WEB_DIR`                 | `web/dist`                 | Built web UI directory           |
| `BEACON_CORS_ORIGIN`             | _(all)_                    | Comma-separated allowed origins  |
| `BEACON_LOG_LEVEL`               | `info`                     | `trace`…`error`, or `silent`     |
| `BEACON_CRAWL_MAX_PAGES`         | `50`                       | Default crawl page budget        |
| `BEACON_TOR_ENABLED`             | `true`                     | Tor-mode search + onion browse   |
| `BEACON_TOR_SOCKS`               | `socks5h://127.0.0.1:9050` | Tor SOCKS5h endpoint             |
| `BEACON_TOR_TIMEOUT_MS`          | `45000`                    | Tor fetch timeout                |
| `BEACON_IMAGE_SEARCH`            | `true`                     | Images tab + `/api/images`       |
| `BEACON_IMAGE_SEARCH_TIMEOUT_MS` | `8000`                     | Per-provider image timeout       |

The container image starts a local Tor SOCKS proxy when Tor mode is enabled.
Tor may take time to connect after a cold start; the UI reports connection failures.

---

## How it works

```
             ┌──────────────┐      ┌─────────────────────┐
  HTTP  ───► │  Fastify API │ ───► │   SearchEngine      │
  CLI   ───► │  + web UI    │      │   (MiniSearch)      │
  Crawler ─► └──────────────┘      └─────────┬───────────┘
                                             │ debounced, atomic
                                             ▼
                                    data/index.json  (snapshot)
```

The engine holds every document in memory and mirrors it into a MiniSearch
index. Mutations schedule a debounced, atomic write (`write temp → rename`) of a
versioned JSON snapshot. On startup the snapshot is read back and the index
rebuilt, which keeps the on-disk format stable across dependency upgrades.

---

## Project layout

```
src/core/        search engine, persistence, crawler, robots, config  (no HTTP)
src/core/plate/  number plate format/age/region logic + DVLA/DVSA providers
src/core/images/ keyless image search (Wikimedia Commons + Openverse)
src/server/      Fastify app, routes, entrypoint
src/cli/         `beacon` command
src/mcp/         `beacon-mcp` Model Context Protocol server
web/             React + Vite single-page UI
```

## Scripts

| Script                 | Purpose                                             |
| ---------------------- | --------------------------------------------------- |
| `npm run dev`          | API + UI with hot reload                            |
| `npm run build`        | Compile server + MCP (`dist/`) and UI (`web/dist/`) |
| `npm start`            | Run the compiled server                             |
| `npm run start:mcp`    | Run the compiled MCP server                         |
| `npm test`             | Run the Vitest suite                                |
| `npm run test:e2e`     | Playwright E2E against the production build         |
| `npm run lint`         | ESLint                                              |
| `npm run typecheck`    | `tsc --noEmit`                                      |
| `npm run cli -- <cmd>` | Run the CLI from source                             |
| `npm run mcp`          | Run the MCP server from source                      |

## License

[MIT](LICENSE)
