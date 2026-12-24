import { AU_REGO, PPSR, unavailableSources, canSubmit } from './search-feedback';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  apiUrl,
  getAdminToken,
  setAdminToken,
  type AnswerConfidence,
  type AnswerResponse,
  type AnswerSource,
  type BeaconDocument,
  type CalculationPrimary,
  type DiagnosticsResponse,
  type DomainPrimary,
  type EntityMatchType,
  type HealthResponse,
  type ImageSearchResponse,
  type IpPrimary,
  type NetworkPrimary,
  type PlateCheck,
  type PlateCountryInfo,
  type PrimaryResult,
  type ProviderStatus,
  type QueryKind,
  type SearchSort,
  type SettingsEntry,
  type TorStatusResponse,
  type TrustTier,
  type UniversalQueryResponse,
} from './api';
import {
  CLIENT_SETTINGS,
  clientSettingsInSection,
  inSection,
  sanitizeClientSettingValue,
  searchSettings,
  updateRegionOptions,
  serverEntryToDefinition,
  type SettingDefinition,
  type SettingSection,
} from './settings-registry';
import { buildSearchSuggestions, type SearchSuggestion } from './search-suggestions';

type Tab = 'search' | 'images' | 'history' | 'about' | 'privacy' | 'settings';

const DEFAULT_PAGE_SIZE = 10;
const SITE_REPO = 'https://github.com/abbieymatthews030-star/abeaconsearch';

function useDebounced<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

function localeForRegion(region: unknown): string | undefined {
  switch (region) {
    case 'AU':
      return 'en-AU';
    case 'GB':
    case 'UK':
      return 'en-GB';
    case 'US':
      return 'en-US';
    default:
      // Any other region (or none) follows the browser's own locale.
      return undefined;
  }
}

function relativeTime(iso: string, region?: unknown): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return 'unknown';
  const deltaMs = then - Date.now();
  const absMs = Math.abs(deltaMs);
  const locale = localeForRegion(region);
  if (absMs > 86_400_000) {
    return new Date(iso).toLocaleDateString(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  }
  const secs = Math.max(1, Math.round(absMs / 1000));
  const sign = deltaMs > 0 ? 1 : -1;
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ['day', 86_400],
    ['hour', 3_600],
    ['minute', 60],
  ];
  for (const [unit, size] of units) {
    if (secs >= size) return rtf.format(sign * Math.round(secs / size), unit);
  }
  return rtf.format(sign * secs, 'second');
}

function formatCount(n: number, region?: unknown): string {
  return n.toLocaleString(localeForRegion(region));
}

function retentionMs(days: unknown): number | null {
  const n = Number(days);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n * 86_400_000;
}

function pruneHistory(entries: HistoryEntry[], days: unknown): HistoryEntry[] {
  const windowMs = retentionMs(days);
  const cutoff = windowMs == null ? null : Date.now() - windowMs;
  const fresh =
    cutoff == null ? entries : entries.filter((entry) => new Date(entry.at).getTime() >= cutoff);
  return fresh.slice(0, HISTORY_LIMIT);
}

function stripCitations(text: string): string {
  return text.replace(/\s*\[\d+\]/g, '').trim();
}

const TRUST_LABEL: Record<TrustTier, string> = {
  official: 'official',
  established: 'established',
  community: 'unverified reliability',
  unverified: 'unverified',
};

const KIND_LABEL: Record<string, string> = {
  domain: 'domain',
  ip: 'ip address',
  network: 'network',
  calculation: 'calculation',
  plate: 'plate check',
  general: 'search',
};


/** ASCII-style radial dot burst — the "beacon". Pure SVG, inherits color. */
function Beacon({ size = 200 }: { size?: number }): JSX.Element {
  const c = size / 2;
  const maxR = c - size * 0.03;
  const step = size * 0.056;
  const dots: JSX.Element[] = [];
  for (let i = 0; i < 16; i++) {
    const angle = (i / 16) * Math.PI * 2;
    const reach = i % 4 === 0 ? maxR : maxR * 0.6;
    for (let r = size * 0.06; r <= reach + 0.01; r += step) {
      dots.push(
        <circle
          key={`${i}-${r.toFixed(1)}`}
          cx={c + Math.cos(angle) * r}
          cy={c + Math.sin(angle) * r}
          r={r < maxR * 0.32 ? size * 0.013 : size * 0.009}
        />,
      );
    }
  }
  return (
    <svg
      className="beacon"
      viewBox={`0 0 ${size} ${size}`}
      width={size}
      height={size}
      role="img"
      aria-label="Beacon"
    >
      {dots}
      <circle cx={c} cy={c} r={size * 0.02} />
    </svg>
  );
}

// --- Local, per-browser query history ----------------------------------------
// There is no server-side history store — this is a convenience for the
// person at this browser, not shared data, so it lives in localStorage.

const HISTORY_KEY = 'beacon:history';
const HISTORY_LIMIT = 50;

interface HistoryEntry {
  query: string;
  kind: QueryKind;
  at: string;
}

const VALID_KINDS = new Set<QueryKind>([
  'domain',
  'ip',
  'network',
  'calculation',
  'plate',
  'general',
]);

function loadHistory(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const entries: HistoryEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.query !== 'string' || typeof entry.at !== 'string') continue;
      const kind =
        typeof entry.kind === 'string' && VALID_KINDS.has(entry.kind as QueryKind)
          ? (entry.kind as QueryKind)
          : 'general';
      entries.push({ query: entry.query, kind, at: entry.at });
    }
    return entries;
  } catch {
    return [];
  }
}

function saveHistory(entries: HistoryEntry[]): void {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(entries.slice(0, HISTORY_LIMIT)));
  } catch {
    /* storage can be unavailable (private browsing, quota) — history is a convenience */
  }
}

// --- Client-only settings (General / most of Search / most of Privacy) ------
// These never touch the server — they're per-browser preferences, persisted
// to localStorage, metadata-driven by `CLIENT_SETTINGS` in settings-registry.

const CLIENT_SETTINGS_KEY = 'beacon:settings';

type ClientSettingValues = Record<string, unknown>;

function defaultClientSettings(): ClientSettingValues {
  const values: ClientSettingValues = {};
  for (const def of CLIENT_SETTINGS) values[def.id] = def.defaultValue;
  return values;
}

/** Merge stored prefs with defaults; drop unknown keys and invalid option values. */
function loadClientSettings(): ClientSettingValues {
  const defaults = defaultClientSettings();
  try {
    const raw = localStorage.getItem(CLIENT_SETTINGS_KEY);
    if (!raw) return defaults;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return defaults;
    const stored = parsed as Record<string, unknown>;
    const values: ClientSettingValues = { ...defaults };
    for (const def of CLIENT_SETTINGS) {
      if (!(def.id in stored)) continue;
      values[def.id] = sanitizeClientSettingValue(def, stored[def.id]);
    }
    return values;
  } catch {
    return defaults;
  }
}

function saveClientSettings(values: ClientSettingValues): void {
  try {
    const cleaned: ClientSettingValues = {};
    for (const def of CLIENT_SETTINGS) {
      cleaned[def.id] = sanitizeClientSettingValue(def, values[def.id]);
    }
    localStorage.setItem(CLIENT_SETTINGS_KEY, JSON.stringify(cleaned));
  } catch {
    /* storage can be unavailable (private browsing, quota) */
  }
}

const THEME_COLORS = { light: '#f7f6f2', dark: '#0c0c0d' } as const;

function resolveColorTheme(preference: string): 'light' | 'dark' {
  if (preference === 'light' || preference === 'dark') return preference;
  if (typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

/** Keep <html data-theme> and theme-color meta in sync with the saved preference. */
function applyDocumentChrome(preference: string, textSize: string): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (preference === 'light' || preference === 'dark') {
    root.setAttribute('data-theme', preference);
  } else {
    root.removeAttribute('data-theme');
  }
  root.setAttribute(
    'data-text-size',
    textSize === 'small' || textSize === 'large' ? textSize : 'medium',
  );
  const resolved = resolveColorTheme(preference);
  root.style.colorScheme = resolved;
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
    meta.setAttribute('content', THEME_COLORS[resolved]);
  }
}

interface ClientSettingsApi {
  values: ClientSettingValues;
  setValue: (id: string, value: unknown) => void;
  resetIds: (ids: string[]) => void;
}

function useClientSettings(): ClientSettingsApi {
  const [values, setValues] = useState<ClientSettingValues>(() => loadClientSettings());

  const setValue = useCallback((id: string, value: unknown) => {
    setValues((prev) => {
      const def = CLIENT_SETTINGS.find((d) => d.id === id);
      const next = {
        ...prev,
        [id]: def ? sanitizeClientSettingValue(def, value) : value,
      };
      saveClientSettings(next);
      return next;
    });
  }, []);

  const resetIds = useCallback((ids: string[]) => {
    setValues((prev) => {
      const next = { ...prev };
      for (const id of ids) {
        const def = CLIENT_SETTINGS.find((d) => d.id === id);
        if (def) next[id] = def.defaultValue;
      }
      saveClientSettings(next);
      return next;
    });
  }, []);

  return { values, setValue, resetIds };
}

/** How many distinct sources/capabilities Beacon currently has wired up. */
function countConnectedSources(health: HealthResponse | null): number {
  if (!health) return 0;
  let n = 1; // the local full-text index is always available
  if (health.lookups.enabled) n += 1; // domain / IP lookups (DNS + RDAP)
  if (health.plateChecks.vehicleData) n += 1;
  if (health.plateChecks.motHistory) n += 1;
  if (health.answer.webSearch) n += 1;
  if (health.answer.llm.length > 0) n += 1;
  if (health.tor?.enabled) n += 1;
  return n;
}

const TAB_IDS: Tab[] = ['search', 'images', 'history', 'about', 'privacy', 'settings'];

const TAB_PATHS: Record<Tab, string> = {
  search: '/search',
  images: '/images',
  history: '/history',
  about: '/about',
  privacy: '/privacy',
  settings: '/settings',
};

const NOINDEX = 'noindex,nofollow,noarchive,nosnippet';

const TAB_META: Record<Tab, { title: string; description: string; robots: string }> = {
  search: {
    title: 'Search · {site}',
    description:
      'Search the live web across 13 keyless sources at once and get cited answers. No account required.',
    robots: NOINDEX,
  },
  images: {
    title: 'Images · {site}',
    description:
      'Search openly licensed images from Wikimedia Commons and Openverse. No account or API key required.',
    robots: NOINDEX,
  },
  history: {
    title: 'Search history · {site}',
    description: 'Manage the history saved in this browser. See Privacy for server logging.',
    robots: NOINDEX,
  },
  about: {
    title: 'About {site}',
    description:
      '{site} is an open-source metasearch engine with real-time multi-source results, cited answers, and no ads or account.',
    robots: NOINDEX,
  },
  privacy: {
    title: 'Privacy · {site}',
    description:
      'What {site} stores, which third-party requests a query makes, and what Tor mode does and does not hide.',
    robots: NOINDEX,
  },
  settings: {
    title: 'Settings · {site}',
    description: 'Appearance, search, source and privacy settings.',
    robots: NOINDEX,
  },
};

function tabFromHash(hash: string): Tab {
  const raw = hash.replace(/^#/, '');
  // `#docs` was the old About route — keep bookmarks working.
  const id = (raw === 'docs' ? 'about' : raw) as Tab;
  return TAB_IDS.includes(id) ? id : 'search';
}

function tabFromPath(pathname: string): Tab | null {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  if (normalized === '/docs') return 'about';
  return TAB_IDS.find((id) => TAB_PATHS[id] === normalized) ?? null;
}

function tabFromLocation(): Tab {
  if (typeof window === 'undefined') return 'search';
  return tabFromPath(window.location.pathname) ?? tabFromHash(window.location.hash);
}

function setNamedMeta(name: string, content: string): void {
  let tag = document.querySelector(`meta[name="${name}"]`);
  if (!tag) {
    tag = document.createElement('meta');
    tag.setAttribute('name', name);
    document.head.appendChild(tag);
  }
  tag.setAttribute('content', content);
}

function initialQueryFromUrl(): string {
  if (typeof window === 'undefined') return '';
  try {
    return new URLSearchParams(window.location.search).get('q')?.trim() ?? '';
  } catch {
    return '';
  }
}

function siteHost(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

function HeaderClock(): JSX.Element {
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <time
      className="header__clock"
      dateTime={now.toISOString()}
      aria-label={`Local time: ${now.toLocaleString()}`}
    >
      <span className="header__clock-date">
        {now.toLocaleDateString(undefined, {
          weekday: 'short',
          day: 'numeric',
          month: 'short',
        })}
      </span>
      <span className="header__clock-time">
        {now.toLocaleTimeString(undefined, {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        })}
      </span>
    </time>
  );
}

export function App(): JSX.Element {
  const [tab, setTab] = useState<Tab>(() => tabFromLocation());
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [input, setInput] = useState(() => initialQueryFromUrl());
  const [imagesQuery, setImagesQuery] = useState(() => initialQueryFromUrl());
  const [history, setHistory] = useState<HistoryEntry[]>(() => loadHistory());
  const recentSearchQueries = useMemo(() => history.map((entry) => entry.query), [history]);
  const [torMode, setTorMode] = useState(false);
  const clientSettings = useClientSettings();

  const selectTab = useCallback((id: Tab) => {
    setTab(id);
    if (typeof window === 'undefined') return;
    const nextPath = TAB_PATHS[id];
    if (window.location.pathname !== nextPath) {
      window.history.pushState({ tab: id }, '', nextPath);
    }
    window.requestAnimationFrame(() => document.getElementById('main-content')?.focus());
  }, []);

  useEffect(() => {
    const onNavigate = () => setTab(tabFromLocation());
    window.addEventListener('popstate', onNavigate);
    window.addEventListener('hashchange', onNavigate);
    return () => {
      window.removeEventListener('popstate', onNavigate);
      window.removeEventListener('hashchange', onNavigate);
    };
  }, []);

  const refreshHealth = useCallback(() => {
    api
      .health()
      .then(setHealth)
      .catch(() => setHealth(null));
  }, []);
  useEffect(refreshHealth, [refreshHealth]);

  // Offer every supported plate country in Settings → General → Region once
  // the instance reports them.
  useEffect(() => {
    const countries = health?.plateChecks?.countries;
    if (countries && countries.length > 0) updateRegionOptions(countries);
  }, [health]);

  const retentionDays = clientSettings.values.historyRetentionDays;
  const saveSearchHistory = clientSettings.values.saveSearchHistory !== false;
  const region = clientSettings.values.region;
  // Until /api/health answers, keep the tab visible; only hide it when the
  // instance explicitly reports image search as disabled.
  const imagesEnabled = health?.images?.enabled !== false;

  useEffect(() => {
    setHistory((prev) => {
      const next = pruneHistory(prev, retentionDays);
      if (next.length === prev.length && next.every((entry, i) => entry === prev[i])) return prev;
      saveHistory(next);
      return next;
    });
  }, [retentionDays]);

  const recordHistory = useCallback(
    (query: string, kind: QueryKind) => {
      const q = query.trim();
      if (!q || !saveSearchHistory) return;
      setHistory((prev) => {
        const at = new Date().toISOString();
        if (prev[0]?.query === q) {
          const next = [{ ...prev[0], kind, at }, ...prev.slice(1)];
          saveHistory(next);
          return next;
        }
        const next = pruneHistory(
          [{ query: q, kind, at }, ...prev.filter((e) => e.query !== q)],
          retentionDays,
        );
        saveHistory(next);
        return next;
      });
    },
    [retentionDays, saveSearchHistory],
  );

  const clearHistory = useCallback(() => {
    setHistory([]);
    saveHistory([]);
  }, []);

  const [pendingQuery, setPendingQuery] = useState<string | null>(() => {
    const q = initialQueryFromUrl();
    return q || null;
  });

  const runFromHistory = (query: string) => {
    setInput(query);
    setPendingQuery(query);
    selectTab('search');
  };

  const densityRaw = String(clientSettings.values.interfaceDensity ?? 'comfortable');
  const density =
    densityRaw === 'compact' || densityRaw === 'spacious' ? densityRaw : 'comfortable';
  const colorTheme = String(clientSettings.values.colorTheme ?? 'system');
  const textSizeRaw = String(clientSettings.values.textSize ?? 'medium');
  const textSize = textSizeRaw === 'small' || textSizeRaw === 'large' ? textSizeRaw : 'medium';
  const widthRaw = String(clientSettings.values.contentWidth ?? 'default');
  const contentWidth = widthRaw === 'narrow' || widthRaw === 'wide' ? widthRaw : 'default';
  const reduceMotion = clientSettings.values.reduceMotion === true;
  const [torStatus, setTorStatus] = useState<TorStatusResponse | null>(null);

  useEffect(() => {
    if (!torMode) {
      setTorStatus(null);
      return;
    }
    const controller = new AbortController();
    api
      .torStatus(controller.signal)
      .then(setTorStatus)
      .catch(() =>
        setTorStatus({
          enabled: false,
          reachable: false,
          searchable: false,
          status: 'unreachable',
          error: 'Could not reach Tor status endpoint',
          checkedAt: new Date().toISOString(),
        }),
      );
    return () => controller.abort();
  }, [torMode, health?.tor?.enabled]);

  const siteName = health?.site?.name?.trim() || 'Beacon Search';
  const canonicalHost = siteHost(health?.site?.url);
  const tagline = torMode
    ? 'tor · onion search'
    : canonicalHost
      ? canonicalHost
      : 'self-hostable search';
  const isHome = tab === 'search' && input.trim() === '' && !pendingQuery;

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const meta = TAB_META[tab];
    document.title = meta.title.replace('{site}', siteName);
    setNamedMeta('description', meta.description.replace('{site}', siteName));
    setNamedMeta('robots', meta.robots);
    const canonical = document.querySelector('link[rel="canonical"]');
    if (canonical) {
      canonical.setAttribute(
        'href',
        `${window.location.origin}${tab === 'search' ? '/' : TAB_PATHS[tab]}`,
      );
    }
    const app = document.querySelector('meta[name="application-name"]');
    if (app) app.setAttribute('content', siteName);
  }, [tab, siteName]);

  useEffect(() => {
    applyDocumentChrome(colorTheme, textSize);
    if (colorTheme !== 'system' || typeof window === 'undefined') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyDocumentChrome('system', textSize);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [colorTheme, textSize]);

  return (
    <div
      className="app"
      data-density={density}
      data-width={contentWidth}
      data-motion={reduceMotion ? 'reduce' : 'ok'}
      data-tor={torMode ? 'on' : 'off'}
      data-stage={isHome ? 'home' : 'app'}
    >
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <header className="app__header">
        <HeaderClock />
        {!isHome && (
          <button
            type="button"
            className="brand"
            onClick={() => {
              setInput('');
              setPendingQuery(null);
              selectTab('search');
            }}
            aria-label={`${siteName} home`}
          >
            <Beacon size={40} />
            <h1>{siteName}</h1>
            <p>{tagline}</p>
          </button>
        )}
        <div className="header__tools">
          <button
            type="button"
            className={torMode ? 'tor-toggle tor-toggle--on' : 'tor-toggle'}
            aria-pressed={torMode}
            title={
              torMode
                ? 'Turn off Tor mode and return to regular search'
                : 'Turn on Tor mode for onion / deep-web search'
            }
            onClick={() => setTorMode((enabled) => !enabled)}
          >
            <span className="tor-toggle__mark" aria-hidden>
              ◉
            </span>
            Tor
          </button>
          <nav className="tabs" aria-label="Site">
            {(
              [
                ['search', 'Search'],
                ['images', 'Images'],
                ['history', 'History'],
                ['about', 'About'],
                ['privacy', 'Privacy'],
                ['settings', 'Settings'],
              ] as Array<[Tab, string]>
            )
              .filter(([id]) => id !== 'images' || imagesEnabled)
              .map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={tab === id ? 'tabs__btn tabs__btn--active' : 'tabs__btn'}
                onClick={() => selectTab(id)}
                aria-current={tab === id ? 'page' : undefined}
              >
                {label}
              </button>
            ))}
          </nav>
        </div>
        {torMode && (
          <p className="tor-status" role="status">
            {torStatus == null
              ? 'Checking Tor SOCKS…'
              : !torStatus.enabled
                ? 'Tor is disabled on this instance.'
                : !torStatus.reachable
                  ? `Tor offline — ${torStatus.error ?? 'start the Tor sidecar or a local SOCKS proxy'}`
                  : !torStatus.searchable
                    ? (torStatus.error ??
                      'Tor circuit is up, but onion search is unavailable. Results may be limited.')
                    : `Tor circuit ready · onion search available${torStatus.exitIp ? ` · exit ${torStatus.exitIp}` : ''}`}
          </p>
        )}
      </header>

      <main className="app__main" id="main-content" tabIndex={-1}>
        {tab === 'search' && (
          <SearchView
            input={input}
            recentQueries={recentSearchQueries}
            onInputChange={setInput}
            onCommit={recordHistory}
            health={health}
            clientSettings={clientSettings}
            torMode={torMode}
            pendingQuery={pendingQuery}
            onPendingConsumed={() => setPendingQuery(null)}
            siteName={siteName}
          />
        )}
        {tab === 'images' && (
          <ImagesView
            enabled={imagesEnabled}
            query={imagesQuery}
            onQuery={setImagesQuery}
            region={region}
          />
        )}
        {tab === 'history' && (
          <HistoryView
            entries={history}
            region={region}
            onPick={runFromHistory}
            onClear={clearHistory}
          />
        )}
        {tab === 'settings' && (
          <SettingsView
            health={health}
            onSettingsChanged={refreshHealth}
            clientSettings={clientSettings}
            historyCount={history.length}
            onClearHistory={clearHistory}
          />
        )}
        {tab === 'about' && <AboutView siteName={siteName} canonicalHost={canonicalHost} />}
        {tab === 'privacy' && <PrivacyView siteName={siteName} />}
      </main>

      <footer className="app__footer">
        <nav className="app__footer-nav" aria-label="Footer">
          <button type="button" className="linkish" onClick={() => selectTab('about')}>
            About
          </button>
          <button type="button" className="linkish" onClick={() => selectTab('privacy')}>
            Privacy
          </button>
          <a href={SITE_REPO} target="_blank" rel="noreferrer">
            Source
          </a>
          <button
            type="button"
            className="linkish"
            onClick={() => {
              selectTab('about');
              setTimeout(() => document.getElementById('api')?.scrollIntoView(), 0);
            }}
          >
            API
          </button>
        </nav>
      </footer>
    </div>
  );
}

function SearchButtonContent({ loading }: { loading: boolean }): JSX.Element {
  return (
    <>
      <span className="search-button__label" data-loading={loading}>
        Search
      </span>
      {loading && <span className="search-button__spinner" aria-hidden="true" />}
    </>
  );
}

function SearchView({
  input,
  recentQueries,
  onInputChange,
  onCommit,
  health,
  clientSettings,
  torMode,
  pendingQuery,
  onPendingConsumed,
  siteName,
}: {
  input: string;
  recentQueries: string[];
  onInputChange: (value: string) => void;
  onCommit: (query: string, kind: QueryKind) => void;
  health: HealthResponse | null;
  clientSettings: ClientSettingsApi;
  torMode: boolean;
  pendingQuery: string | null;
  onPendingConsumed: () => void;
  siteName: string;
}): JSX.Element {
  const resultsPerPage = Number(clientSettings.values.resultsPerPage) || DEFAULT_PAGE_SIZE;
  const openInNewTab = clientSettings.values.openInNewTab !== false;
  const showSnippets = clientSettings.values.showSnippets !== false;
  const showSuggestions = clientSettings.values.showSuggestions !== false;
  const fuzzy = clientSettings.values.fuzzy !== false;
  const allowPartialMatch = clientSettings.values.allowPartialMatch !== false;
  const prefix = clientSettings.values.prefix !== false;
  const webModeRaw = String(clientSettings.values.webMode ?? 'auto');
  const webMode = webModeRaw === 'off' || webModeRaw === 'force' ? webModeRaw : 'auto';
  const directAnswers = health?.answer.autoAnswer ?? true;
  const citationsVisible = clientSettings.values.citationsVisible !== false;
  const region = clientSettings.values.region;
  // Region doubles as the tiebreak country when a bare registration mark fits
  // more than one country's plate format.
  const regionCode = typeof region === 'string' ? region.toUpperCase() : '';
  const plateHint = /^[A-Z]{2}$/.test(regionCode) ? regionCode : undefined;
  const freshness = clientSettings.values.freshness === true;
  const sort: SearchSort = freshness ? 'newest' : 'relevance';

  const [activeSourceType, setActiveSourceType] = useState<
    'forum' | 'archive' | 'official' | 'news' | 'blog' | 'academic' | undefined
  >();
  const [resultFilters, setResultFilters] = useState<{
    dateFrom?: string;
    dateTo?: string;
    language?: string;
    region?: string;
    fileType?: string;
    recency?: 'day' | 'week' | 'month' | 'year';
  }>({});
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<UniversalQueryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const inFlightQuery = useRef<string | null>(null);
  const [query, setQuery] = useState(() => input.trim());

  // Keep the last committed search while an edit is waiting to settle.
  useEffect(() => {
    const timer = setTimeout(() => setQuery(input.trim()), 400);
    return () => clearTimeout(timer);
  }, [input]);
  const answerQuery = useDebounced(input.trim(), 900);
  const historyQuery = useDebounced(input.trim(), 1500);
  const abortRef = useRef<AbortController | null>(null);
  const searchSeq = useRef(0);
  const lastRecordedRef = useRef<string | null>(null);

  const suggestQuery = useDebounced(input, 120);
  const [suggestionResult, setSuggestionResult] = useState<{
    query: string;
    values: string[];
  }>({ query: '', values: [] });
  const indexedSuggestions = useMemo(
    () => (suggestionResult.query === suggestQuery.trim() ? suggestionResult.values : []),
    [suggestQuery, suggestionResult],
  );
  const suggestions = useMemo(
    () =>
      showSuggestions
        ? buildSearchSuggestions(suggestQuery, indexedSuggestions, recentQueries)
        : [],
    [indexedSuggestions, recentQueries, showSuggestions, suggestQuery],
  );
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [activeSuggestion, setActiveSuggestion] = useState(-1);

  const answersEnabled = health?.answer.enabled ?? false;
  const [answer, setAnswer] = useState<AnswerResponse | null>(null);
  const [answerLoading, setAnswerLoading] = useState(false);
  const [answerError, setAnswerError] = useState<string | null>(null);
  const [answerRequested, setAnswerRequested] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const answerAbort = useRef<AbortController | null>(null);
  const previousTorMode = useRef(torMode);

  useEffect(() => () => answerAbort.current?.abort(), []);

  useEffect(() => {
    if (previousTorMode.current === torMode) return;
    previousTorMode.current = torMode;
    abortRef.current?.abort();
    answerAbort.current?.abort();
    setResult(null);
    setError(null);
    setAnswer(null);
    setAnswerError(null);
    setAnswerRequested(false);
    setAnswerLoading(false);
    setLoading(false);
  }, [torMode]);

  useEffect(() => {
    if (pendingQuery == null) return;
    if (pendingQuery !== input) return;
    setQuery(pendingQuery.trim());
    onPendingConsumed();
  }, [pendingQuery, input, onPendingConsumed]);

  const runAnswer = useCallback((q: string, fresh: boolean, urls?: string[]) => {
    answerAbort.current?.abort();
    const controller = new AbortController();
    answerAbort.current = controller;
    setAnswerRequested(true);
    setAnswerLoading(true);
    setAnswerError(null);
    api
      .answer(q, fresh, controller.signal, fresh ? undefined : urls, true)
      .then((res) => {
        setAnswer(res);
        setAnswerError(null);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setAnswerError(err instanceof Error ? err.message : 'Answer failed');
      })
      .finally(() => {
        if (!controller.signal.aborted) setAnswerLoading(false);
      });
  }, []);

  const searchReady = Boolean(result && result.query === answerQuery);
  const citedUrls =
    result && result.query === answerQuery
      ? result.results.map((hit) => hit.url).filter((url): url is string => Boolean(url))
      : [];

  useEffect(() => {
    answerAbort.current?.abort();
    setAnswer(null);
    setAnswerError(null);
    setAnswerRequested(false);
    setAnswerLoading(false);
    if (
      torMode ||
      !answersEnabled ||
      !directAnswers ||
      !answerQuery ||
      !/^(?:who|what|when|where|why|how|is|are|can|does|explain|compare|define)\b|\?$/i.test(answerQuery) ||
      !searchReady ||
      (result?.query === answerQuery && result.kind === 'network')
    )
      return;
    runAnswer(answerQuery, false, citedUrls);
    // citedUrls is derived from `result`; depending on the array identity would refetch every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answerQuery, searchReady, answersEnabled, directAnswers, torMode, result, runAnswer]);

  useEffect(() => {
    setPage(0);
  }, [
    query,
    activeSourceType,
    resultFilters,
    sort,
    fuzzy,
    allowPartialMatch,
    prefix,
    torMode,
    webMode,
  ]);

  useEffect(() => {
    abortRef.current?.abort();
    const seq = ++searchSeq.current;
    inFlightQuery.current = query.trim() || null;
    if (!query.trim()) {
      setLoading(false);
      setResult(null);
      setError(null);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    // Drop any result from a different query immediately, so cards, counts
    // and diagnostics can never mix two searches. A result for the same query
    // (pagination, re-submit) stays visible while it refreshes.
    setResult((prev) => (prev && prev.query === query.trim() ? prev : null));
    setError(null);
    setLoading(true);
    const webParam: 'force' | 'off' | undefined = torMode
      ? 'off'
      : webMode === 'force'
        ? 'force'
        : webMode === 'off'
          ? 'off'
          : undefined;
    api
      .query(
        {
          q: query,
          limit: resultsPerPage,
          offset: page * resultsPerPage,
          sort,
          allowPartialMatch,
          fuzzy,
          prefix,
          web: webParam,
          tor: torMode || undefined,
          sourceType: activeSourceType,
          plateHint,
          ...resultFilters,
        },
        controller.signal,
      )
      .then((res) => {
        if (seq !== searchSeq.current || controller.signal.aborted) return;
        setResult(res);
        setError(null);
      })
      .catch((err: unknown) => {
        if (seq !== searchSeq.current || controller.signal.aborted) return;
        setResult(null);
        setError(err instanceof Error ? err.message : 'Search failed');
      })
      .finally(() => {
        if (seq !== searchSeq.current || controller.signal.aborted) return;
        inFlightQuery.current = null;
        setLoading(false);
      });
    return () => controller.abort();
  }, [
    query,
    page,
    sort,
    resultsPerPage,
    fuzzy,
    allowPartialMatch,
    prefix,
    activeSourceType,
    resultFilters,
    webMode,
    torMode,
    plateHint,
    retryNonce,
  ]);

  const pageScrollRef = useRef(page);
  useEffect(() => {
    if (pageScrollRef.current === page) return;
    pageScrollRef.current = page;
    const preferReduce =
      clientSettings.values.reduceMotion === true ||
      (typeof window !== 'undefined' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    window.scrollTo({ top: 0, behavior: preferReduce ? 'auto' : 'smooth' });
  }, [page, clientSettings.values.reduceMotion]);

  useEffect(() => {
    const q = historyQuery.trim();
    if (!q || q === lastRecordedRef.current) return;
    lastRecordedRef.current = q;
    onCommit(q, result && result.query === q ? result.kind : ('general' as QueryKind));
  }, [historyQuery, result, onCommit]);

  useEffect(() => {
    const q = suggestQuery.trim();
    // An empty local index can only return empty suggestions, so skip the call;
    // recent queries and query-shape hints are computed client-side.
    if (!showSuggestions || q.length < 2 || health?.documents === 0) {
      setSuggestionResult({ query: q, values: [] });
      return;
    }
    const controller = new AbortController();
    api
      .suggest(q, controller.signal)
      .then((res) =>
        setSuggestionResult({
          query: q,
          values: res.suggestions.filter((s) => s.toLowerCase() !== q.toLowerCase()),
        }),
      )
      .catch(() => {
        /* suggestions are a convenience; ignore failures */
      });
    return () => controller.abort();
  }, [suggestQuery, showSuggestions, health?.documents]);

  useEffect(() => {
    setActiveSuggestion(-1);
  }, [suggestions]);

  const pickSuggestion = (s: string) => {
    onInputChange(s);
    setSuggestOpen(false);
    setActiveSuggestion(-1);
  };

  // Rendering is keyed to the query currently in flight — never to whatever
  // response happened to arrive last.
  const currentResult = result && result.query === query.trim() ? result : null;
  const currentAnswer = answer && answer.query === query.trim() && currentResult ? answer : null;
  const hits = currentResult?.results ?? [];
  const totalPages = currentResult
    ? Math.max(1, Math.ceil(currentResult.total / resultsPerPage))
    : 1;
  const facetSourceTypes = useMemo(
    () =>
      currentResult?.sourceTypeFacets
        ? Object.entries(currentResult.sourceTypeFacets)
            .filter((row): row is [string, number] => typeof row[1] === 'number')
            .sort((a, b) => b[1] - a[1])
        : [],
    [currentResult?.sourceTypeFacets],
  );

  // Always show the answer card when we have prose — including knowledge
  // fallbacks (confidence "none") and the narrow deny-list response.
  const answerHasProse = Boolean(
    currentAnswer &&
    (currentAnswer.denied ||
      currentAnswer.answer.trim().length > 0 ||
      (currentAnswer.candidates?.length ?? 0) > 0 ||
      currentAnswer.claims.length > 0),
  );
  const showEmpty = Boolean(
    currentResult &&
    query.trim() &&
    hits.length === 0 &&
    !loading &&
    !currentResult.primary &&
    !answerLoading &&
    !answerHasProse,
  );
  const unavailable = showEmpty ? unavailableSources(currentResult?.diagnostics ?? []) : '';
  const torIssue = torMode
    ? currentResult?.diagnostics.find((item) => item.id === 'tor' && item.status !== 'ok')?.detail
    : undefined;
  // Use live input (not debounced query) so home/hero exits as soon as the
  // shell leaves `data-stage="home"` — avoids duplicate brand chrome while typing.
  const showReady = Boolean(!input.trim() && !loading);

  const submitQuery = (q: string) => {
    if (!canSubmit(q, inFlightQuery.current)) return;
    inFlightQuery.current = q;
    setQuery(q);
    setSuggestOpen(false);
    setActiveSuggestion(-1);
    setLoading(true);
    setRetryNonce((n) => n + 1);
  };

  const searchForm = (
    <form
      className={showReady ? 'search__box search__box--hero' : 'search__box'}
      onSubmit={(event) => {
        event.preventDefault();
        submitQuery(input.trim());
      }}
      role="search"
    >
      <div className="search__field">
        <input
          type="search"
          enterKeyHint="search"
          autoFocus
          placeholder={showReady ? 'Ask, look up, or search…' : 'Search anything…'}
          value={input}
          onChange={(event) => {
            onInputChange(event.target.value);
            setSuggestOpen(true);
          }}
          onFocus={() => setSuggestOpen(true)}
          onBlur={() => setTimeout(() => setSuggestOpen(false), 120)}
          onKeyDown={(event) => {
            const open = suggestOpen && suggestions.length > 0;
            if (event.key === 'Escape') {
              setSuggestOpen(false);
              setActiveSuggestion(-1);
            } else if (event.key === 'ArrowDown') {
              if (!open) return;
              event.preventDefault();
              setActiveSuggestion((i) => (i + 1) % suggestions.length);
            } else if (event.key === 'ArrowUp') {
              if (!open) return;
              event.preventDefault();
              setActiveSuggestion((i) => (i <= 0 ? suggestions.length - 1 : i - 1));
            } else if (event.key === 'Enter') {
              const chosen = open ? suggestions[activeSuggestion]?.value : undefined;
              if (!chosen) return;
              event.preventDefault();
              onInputChange(chosen);
              submitQuery(chosen.trim());
            }
          }}
          aria-label="Search query"
          aria-autocomplete="list"
          role="combobox"
          aria-haspopup="listbox"
          aria-expanded={suggestOpen && suggestions.length > 0}
          aria-controls="search-suggest-list"
          aria-activedescendant={
            activeSuggestion >= 0 ? `search-suggest-${activeSuggestion}` : undefined
          }
        />
        <button type="submit" className="search__submit"
          aria-busy={loading}
          disabled={!canSubmit(input, loading ? query : null)}>
          <SearchButtonContent loading={loading && !!input.trim() && input.trim() === query.trim()} />
        </button>
      </div>
      {suggestOpen && input.trim().length >= 2 && suggestions.length > 0 && (
        <ul className="suggest" role="listbox" id="search-suggest-list">
          {suggestions.map((suggestion: SearchSuggestion, i) => (
            <li key={`${suggestion.source}:${suggestion.value}`}>
              <button
                type="button"
                id={`search-suggest-${i}`}
                role="option"
                aria-selected={i === activeSuggestion}
                className={i === activeSuggestion ? 'active' : undefined}
                onMouseEnter={() => setActiveSuggestion(i)}
                onMouseDown={(event) => {
                  event.preventDefault();
                  pickSuggestion(suggestion.value);
                }}
              >
                {suggestion.value}
                {suggestion.source === 'recent' && <span className="suggest__source">Recent</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </form>
  );

  const loggingNotice = (
    <small>ABeaconSearch logs submitted queries for 30 days. Avoid sensitive details. <a href="/privacy">Privacy</a></small>
  );

  if (showReady) {
    return (
      <section className="search search--home" data-search-intent={result?.intent}>
        <div className="hero">
          <div className="hero__mark">
            <Beacon size={148} />
          </div>
          <h1 className="hero__brand">{siteName}</h1>
          {searchForm}
          {loggingNotice}
          <p className="hero__hint">
            {torMode ? 'Tor mode on · directory links remain visible if SOCKS is offline' : 'No account required'}
          </p>
        </div>
      </section>
    );
  }

  return (
    <section
      className="search"
      data-search-intent={currentResult?.intent}
      data-search-synthesis={currentResult?.synthesis}
    >
      {searchForm}
      {loggingNotice}

      {error && (
        <p className="notice notice--error">
          {error}{' '}
          <button type="button" className="btn" onClick={() => submitQuery(input.trim())}>
            Retry
          </button>
        </p>
      )}

      {torMode && torIssue && hits.length > 0 && (
        <p className="notice" role="status">
          Partial Tor results — {torIssue}
        </p>
      )}

      {currentResult?.ambiguous && currentResult.queryNote && (
        <p className="notice" role="status">
          {currentResult.queryNote}
        </p>
      )}

      {currentResult?.primary && <PrimaryCard primary={currentResult.primary} />}

      {currentResult && (
        <>
          {(currentResult.total > 0 || (!answerRequested && !answerLoading)) && (
            <div className="search__meta" aria-live="polite">
              <strong>{formatCount(currentResult.total, region)}</strong> results ·{' '}
              {currentResult.tookMs} ms
            </div>
          )}
        </>
      )}

      {currentResult &&
        (currentResult.attempted.length > 0 ||
          currentResult.queriesTried.length > 0 ||
          currentResult.diagnostics.length > 0) && (
          <details className="search__details">
            <summary>Search details</summary>
            {currentResult.attempted.length > 0 && (
              <p>
                <strong>Attempted:</strong> {currentResult.attempted.join(', ')}
              </p>
            )}
            {currentResult.queriesTried.length > 0 && (
              <p>
                <strong>Queries tried:</strong> {currentResult.queriesTried.join(' · ')}
              </p>
            )}
            {currentResult.diagnostics.length > 0 && (
              <div className="source-status" aria-label="Search source status">
                {currentResult.diagnostics.map((item) => (
                  <span
                    key={item.id}
                    className={`source-status__chip source-status__chip--${item.status}`}
                  >
                    {item.label}
                    <em>{item.status.replaceAll('_', '-')}</em>
                  </span>
                ))}
              </div>
            )}
          </details>
        )}

      {loading && query.trim() && (
        <p className="search__status" role="status">
          {torMode
            ? 'Searching onion sources over Tor…'
            : 'Searching the web…'}
        </p>
      )}

      {facetSourceTypes.length > 0 && (
        <div className="chips chips--facets" aria-label="Filter by source type">
          {facetSourceTypes.map(([type, count]) => (
            <button
              key={type}
              type="button"
              className={activeSourceType === type ? 'chip chip--active' : 'chip'}
              onClick={() =>
                setActiveSourceType((prev) =>
                  prev === type
                    ? undefined
                    : (type as 'forum' | 'archive' | 'official' | 'news' | 'blog' | 'academic'),
                )
              }
            >
              {type} <span className="chip__count">{formatCount(count, region)}</span>
            </button>
          ))}
        </div>
      )}

      {!torMode && query.trim() && (
        <details className="search__filters">
          <summary>Search filters</summary>
          <div className="search__filters-grid">
            <label>
              From
              <input
                type="date"
                aria-label="Filter start date"
                value={resultFilters.dateFrom ?? ''}
                onChange={(event) =>
                  setResultFilters((current) => ({
                    ...current,
                    dateFrom: event.target.value || undefined,
                  }))
                }
              />
            </label>
            <label>
              To
              <input
                type="date"
                aria-label="Filter end date"
                value={resultFilters.dateTo ?? ''}
                onChange={(event) =>
                  setResultFilters((current) => ({
                    ...current,
                    dateTo: event.target.value || undefined,
                  }))
                }
              />
            </label>
            <label>
              Recency
              <select
                aria-label="Recency filter"
                value={resultFilters.recency ?? ''}
                onChange={(event) =>
                  setResultFilters((current) => ({
                    ...current,
                    recency: (event.target.value ||
                      undefined) as typeof resultFilters.recency,
                  }))
                }
              >
                <option value="">Any time</option>
                <option value="day">Past day</option>
                <option value="week">Past week</option>
                <option value="month">Past month</option>
                <option value="year">Past year</option>
              </select>
            </label>
            <label>
              Language
              <select
                aria-label="Language filter"
                value={resultFilters.language ?? ''}
                onChange={(event) =>
                  setResultFilters((current) => ({
                    ...current,
                    language: event.target.value || undefined,
                  }))
                }
              >
                <option value="">Any language</option>
                <option value="en">English</option>
                <option value="fr">French</option>
                <option value="de">German</option>
                <option value="es">Spanish</option>
                <option value="it">Italian</option>
                <option value="pt">Portuguese</option>
                <option value="zh">Chinese</option>
                <option value="ja">Japanese</option>
                <option value="ko">Korean</option>
              </select>
            </label>
            <label>
              Region
              <select
                aria-label="Region filter"
                value={resultFilters.region ?? ''}
                onChange={(event) =>
                  setResultFilters((current) => ({
                    ...current,
                    region: event.target.value || undefined,
                  }))
                }
              >
                <option value="">Any region</option>
                {['AU', 'CA', 'DE', 'FR', 'GB', 'IN', 'JP', 'US'].map((code) => (
                  <option key={code} value={code}>
                    {code}
                  </option>
                ))}
              </select>
            </label>
            <label>
              File type
              <select
                aria-label="File type filter"
                value={resultFilters.fileType ?? ''}
                onChange={(event) =>
                  setResultFilters((current) => ({
                    ...current,
                    fileType: event.target.value || undefined,
                  }))
                }
              >
                <option value="">Any type</option>
                {['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'csv', 'md', 'json'].map(
                  (type) => (
                    <option key={type} value={type}>
                      {type.toUpperCase()}
                    </option>
                  ),
                )}
              </select>
            </label>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => setResultFilters({})}
              disabled={Object.values(resultFilters).every((value) => !value)}
            >
              Clear filters
            </button>
          </div>
          <p className="search__filters-note">
            Language and region use provider metadata; sources without locale metadata stay
            visible. Date and file filters require result metadata.
          </p>
        </details>
      )}

      <ol
        className={
          loading && result && result.query !== query.trim() ? 'results results--stale' : 'results'
        }
        aria-busy={loading}
        aria-label="Search results"
      >
        {hits.map((hit) => (
          <li key={hit.id} className="result" data-search-score={hit.score}>
            <h3 className="result__title">
              {hit.url ? (
                <a
                  href={apiUrl(hit.url)}
                  target={openInNewTab ? '_blank' : undefined}
                  rel="noreferrer"
                >
                  <span dangerouslySetInnerHTML={{ __html: hit.title }} />
                </a>
              ) : (
                <span dangerouslySetInnerHTML={{ __html: hit.title }} />
              )}
            </h3>
            {(hit.domain || hit.url) && (
              <div className="result__url">
                {torMode && hit.url ? (
                  <a
                    href={apiUrl(hit.url)}
                    target={openInNewTab ? '_blank' : undefined}
                    rel="noreferrer"
                  >
                    {hit.domain || hit.url}
                  </a>
                ) : (
                  hit.domain || hit.url
                )}
              </div>
            )}
            {showSnippets && hit.snippet && (
              <p className="result__snippet" dangerouslySetInnerHTML={{ __html: hit.snippet }} />
            )}
            <div className="result__foot">
              {hit.sourceType && <span className="result__source">{hit.sourceType}</span>}
              {hit.language && <span className="result__source">{hit.language}</span>}
              {hit.region && <span className="result__source">{hit.region}</span>}
              {hit.fileType && <span className="result__source">{hit.fileType.toUpperCase()}</span>}
              {hit.publishedAt && (
                <time dateTime={hit.publishedAt}>{relativeTime(hit.publishedAt, region)}</time>
              )}
              <span className="result__source">
                {hit.origin === 'web' ? `Web · ${hit.provider}` : hit.provider}
              </span>
              {hit.updatedAt && <span>{relativeTime(hit.updatedAt, region)}</span>}
            </div>
            {hit.rankReasons && hit.rankReasons.length > 0 && (
              <p className="result__rank-reasons">Ranked for: {hit.rankReasons.join(' · ')}</p>
            )}
          </li>
        ))}
      </ol>

      {showEmpty && (
        <div className="search__empty" role="status">
          <p>
            {torIssue
              ? 'Tor search is unavailable.'
              : currentResult?.outcome === 'unconfigured'
                ? 'No search sources are connected.'
                : currentResult?.outcome === 'error'
                  ? 'Search could not be completed.'
                  : currentResult?.outcome === 'partial'
                    ? 'Some sources could not be reached; results may be incomplete.'
                    : 'No results found.'}
          </p>
          {unavailable && <p>Unavailable or incomplete sources: {unavailable}</p>}
          {currentResult?.rewrites?.length ? (
            <div className="empty__actions">
              <strong>Did you mean:</strong>
              {currentResult.rewrites?.map((rewrite) => (
                <button
                  key={rewrite}
                  type="button"
                  className="chip"
                  onClick={() => pickSuggestion(rewrite)}
                >
                  {rewrite}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      )}

      {currentResult && currentResult.total > resultsPerPage && (
        <div className="pager">
          <button type="button" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
            ← Previous
          </button>
          <span>
            Page {page + 1} / {totalPages}
          </span>
          <button
            type="button"
            disabled={page + 1 >= totalPages}
            onClick={() => setPage((p) => p + 1)}
          >
            Next →
          </button>
        </div>
      )}

      {answersEnabled &&
        answerQuery &&
        searchReady &&
        currentResult?.kind !== 'network' &&
        !answerRequested && (
        <button
          type="button"
          className="answer__cta"
          onClick={() => runAnswer(answerQuery, false, citedUrls)}
        >
          Write an answer
        </button>
      )}

      {answerError && answerRequested && (
        <p className="notice notice--error">
          Couldn’t write a summary.{' '}
          {answerError.length > 160 ? `${answerError.slice(0, 160)}…` : answerError}
        </p>
      )}

      {!loading && answerLoading && (
        <p className="search__status">Weaving an answer from live sources…</p>
      )}

      {answerRequested && answerHasProse && (
        <AnswerCard
          data={currentAnswer}
          loading={answerLoading}
          citationsVisible={citationsVisible}
          region={region}
          onRefresh={() => runAnswer(answerQuery || query, true)}
        />
      )}
    </section>
  );
}

// --- Adaptive result cards ----------------------------------------------------
// The universal box can return a structured "primary" result shaped like what
// it actually is, rather than forcing every answer through the same
// title/url/snippet template.

function PrimaryCard({ primary }: { primary: PrimaryResult }): JSX.Element {
  switch (primary.kind) {
    case 'domain':
      return <DomainCard primary={primary} />;
    case 'ip':
      return <IpCard primary={primary} />;
    case 'network':
      return <NetworkCard primary={primary} />;
    case 'calculation':
      return <CalculationCard primary={primary} />;
    case 'plate':
      return <PlateSearchCard initial={primary.data} />;
  }
}

function formatLookupDate(iso: string): string {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return iso.slice(0, 10);
  return new Date(iso).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function DomainCard({ primary }: { primary: DomainPrimary }): JSX.Element {
  const data = primary.data;
  return (
    <section className="primary-card primary-card--domain">
      <div className="primary-card__head">
        <span className="primary-card__tag">DOMAIN</span>
        <strong className="primary-card__title">{primary.domain}</strong>
      </div>
      {!primary.enabled && (
        <p className="notice">
          Domain lookups are off on this instance. Turn them on in Settings → Domain / IP
          lookups to resolve the registration behind this domain.
        </p>
      )}
      {primary.enabled && !data && (
        <p className="notice">No registration data returned for this domain.</p>
      )}
      {data && (
        <>
          <dl className="kv">
            {data.addresses.length > 0 && (
              <div>
                <dt>IPv4</dt>
                <dd>{data.addresses.join(', ')}</dd>
              </div>
            )}
            {data.ipv6Addresses.length > 0 && (
              <div>
                <dt>IPv6</dt>
                <dd>{data.ipv6Addresses.join(', ')}</dd>
              </div>
            )}
            {data.nameservers.length > 0 && (
              <div>
                <dt>Nameservers</dt>
                <dd>{data.nameservers.join(', ')}</dd>
              </div>
            )}
            {data.mailExchanges.length > 0 && (
              <div>
                <dt>Mail (MX)</dt>
                <dd>{data.mailExchanges.join(', ')}</dd>
              </div>
            )}
            {data.registrar && (
              <div>
                <dt>Registrar</dt>
                <dd>{data.registrar}</dd>
              </div>
            )}
            {data.createdDate && (
              <div>
                <dt>Registered</dt>
                <dd>{formatLookupDate(data.createdDate)}</dd>
              </div>
            )}
            {data.expiresDate && (
              <div>
                <dt>Expires</dt>
                <dd>{formatLookupDate(data.expiresDate)}</dd>
              </div>
            )}
          </dl>
          {data.notices.length > 0 && (
            <ul className="primary-card__notices">
              {data.notices.map((notice, i) => (
                <li key={i}>{notice}</li>
              ))}
            </ul>
          )}
          <p className="primary-card__sources">Sources: DNS · RDAP</p>
        </>
      )}
    </section>
  );
}

function IpCard({ primary }: { primary: IpPrimary }): JSX.Element {
  const data = primary.data;
  return (
    <section className="primary-card primary-card--ip">
      <div className="primary-card__head">
        <span className="primary-card__tag">IP ADDRESS</span>
        <strong className="primary-card__title">{primary.ip}</strong>
      </div>
      {!primary.enabled && (
        <p className="notice">
          IP lookups are off on this instance. Turn them on in Settings → Domain / IP lookups to
          resolve the network behind this address.
        </p>
      )}
      {primary.enabled && !data && (
        <p className="notice">No registration data returned for this address.</p>
      )}
      {data && (
        <>
          <dl className="kv">
            {data.organization && (
              <div>
                <dt>Organization</dt>
                <dd>{data.organization}</dd>
              </div>
            )}
            {data.network && (
              <div>
                <dt>Network name</dt>
                <dd>{data.network}</dd>
              </div>
            )}
            {data.networkType && (
              <div>
                <dt>Network type</dt>
                <dd>{data.networkType}</dd>
              </div>
            )}
            {data.networkRange && (
              <div>
                <dt>Address range</dt>
                <dd>{data.networkRange}</dd>
              </div>
            )}
            {data.cidrBlocks.length > 0 && (
              <div>
                <dt>CIDR</dt>
                <dd>{data.cidrBlocks.join(', ')}</dd>
              </div>
            )}
            {data.country && (
              <div>
                <dt>Registry country code</dt>
                <dd>{data.country}</dd>
              </div>
            )}
            {data.reverseDns.length > 0 && (
              <div>
                <dt>Reverse DNS</dt>
                <dd>{data.reverseDns.join(', ')}</dd>
              </div>
            )}
            {data.rdapHandle && (
              <div>
                <dt>RDAP handle</dt>
                <dd>{data.rdapHandle}</dd>
              </div>
            )}
            {data.parentHandle && (
              <div>
                <dt>Parent network</dt>
                <dd>{data.parentHandle}</dd>
              </div>
            )}
            {data.registeredDate && (
              <div>
                <dt>Registered</dt>
                <dd>{formatLookupDate(data.registeredDate)}</dd>
              </div>
            )}
            {data.updatedDate && (
              <div>
                <dt>Last changed</dt>
                <dd>{formatLookupDate(data.updatedDate)}</dd>
              </div>
            )}
          </dl>
          {data.notices.length > 0 && (
            <ul className="primary-card__notices">
              {data.notices.map((notice, i) => (
                <li key={i}>{notice}</li>
              ))}
            </ul>
          )}
          <p className="primary-card__sources">
            Sources: Reverse DNS · RDAP ·{' '}
            <a
              href={`https://rdap.org/ip/${encodeURIComponent(primary.ip)}`}
              target="_blank"
              rel="noreferrer"
            >
              Open registration record
            </a>
          </p>
          <p className="primary-card__sources">
            Registry details describe the network allocation, not a precise location or an
            individual user.
          </p>
        </>
      )}
    </section>
  );
}

function NetworkCard({ primary }: { primary: NetworkPrimary }): JSX.Element {
  return (
    <section className="primary-card primary-card--network">
      <div className="primary-card__head">
        <span className="primary-card__tag">NETWORK</span>
        <strong className="primary-card__title">Current connection</strong>
      </div>
      <dl className="kv">
        <div>
          <dt>Visible IP to Beacon</dt>
          <dd>{primary.clientIp ?? 'Not available'}</dd>
        </div>
        <div>
          <dt>Connection</dt>
          <dd>{primary.connected ? 'Connected to Beacon' : 'Unknown'}</dd>
        </div>
      </dl>
      <p className="notice">{primary.notes.join(' ')}</p>
    </section>
  );
}

function CalculationCard({ primary }: { primary: CalculationPrimary }): JSX.Element {
  return (
    <section className="primary-card primary-card--calculation">
      <div className="primary-card__head">
        <span className="primary-card__tag">CALCULATION</span>
      </div>
      {primary.error ? (
        <p className="notice notice--error">{primary.error}</p>
      ) : (
        <p className="primary-card__result">
          {primary.expression} = <strong>{primary.result}</strong>
        </p>
      )}
    </section>
  );
}

// --- History -------------------------------------------------------------

function HistoryView({
  entries,
  region,
  onPick,
  onClear,
}: {
  entries: HistoryEntry[];
  region: unknown;
  onPick: (query: string) => void;
  onClear: () => void;
}): JSX.Element {
  return (
    <section className="history">
      <div className="history__actions">
        <p className="notice">Recent queries, stored locally in this browser.</p>
        {entries.length > 0 && (
          <button
            type="button"
            className="btn btn--danger"
            onClick={() => {
              if (window.confirm('Clear all saved search history in this browser?')) onClear();
            }}
          >
            Clear history
          </button>
        )}
      </div>

      {entries.length > 0 ? (
        <ul className="history__list">
          {entries.map((entry, i) => (
            <li key={`${entry.query}-${i}`} className="history__row">
              <button type="button" className="history__query" onClick={() => onPick(entry.query)}>
                {entry.query}
              </button>
              <span className="history__kind">{KIND_LABEL[entry.kind] ?? entry.kind}</span>
              <span className="history__time">{relativeTime(entry.at, region)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <div className="empty">
          <Beacon size={120} />
          <strong>No history yet</strong>
          <span>Queries you run will show up here.</span>
        </div>
      )}
    </section>
  );
}

function ImagesView({
  enabled,
  query,
  onQuery,
  region,
}: {
  enabled: boolean;
  query: string;
  onQuery: (query: string) => void;
  region: unknown;
}): JSX.Element {
  const [input, setInput] = useState(query);
  const submitted = useRef(new URLSearchParams());
  const filterForm = useRef<HTMLFormElement>(null);
  const [data, setData] = useState<ImageSearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);
  const lastRequested = useRef<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  const run = useCallback(
    (raw: string, previous?: ImageSearchResponse) => {
      const q = raw.trim();
      onQuery(q);
      lastRequested.current = q;
      const filters = new URLSearchParams();
      if (previous) {
        submitted.current.forEach((value, key) => filters.set(key, value));
        filters.set('offset', String(previous.nextOffset));
      } else if (filterForm.current) {
        submitted.current = filters;
        new FormData(filterForm.current).forEach((value, key) => {
          if (typeof value === 'string' && value.trim()) filters.set(key, value.trim());
        });
      }
      if (typeof window !== 'undefined') {
        window.history.replaceState(
          { tab: 'images' },
          '',
          q ? `/images?q=${encodeURIComponent(q)}` : '/images',
        );
      }
      controllerRef.current?.abort();
      const id = requestRef.current + 1;
      requestRef.current = id;
      setError(null);
      if (!q) {
        setData(null);
        setLoading(false);
        return;
      }
      const controller = new AbortController();
      controllerRef.current = controller;
      setLoading(true);
      if (!previous) setData(null);
      api
        .images(q, 30, controller.signal, filters)
        .then((res) => {
          if (requestRef.current !== id) return;
          if (!previous) return setData(res);
          if (res.providers.some((provider, i) => provider.status !== previous.providers[i]?.status)) {
            setError('Image sources changed. Search again to refresh results.');
            return;
          }
          const extra = res.hits.filter(hit => !previous.hits.some(old =>
            old.id === hit.id || (old.pageUrl === hit.pageUrl && old.thumbnail === hit.thumbnail)));
          setData({ ...res, hits: [...previous.hits, ...extra] });
        })
        .catch((err: unknown) => {
          if (requestRef.current !== id || controller.signal.aborted) return;
          setError(err instanceof Error ? err.message : 'Image search failed');
        })
        .finally(() => {
          if (requestRef.current === id) setLoading(false);
        });
    },
    [onQuery],
  );

  useEffect(() => {
    setInput(query);
  }, [query]);

  // Run a deep-linked / preserved query once; a submit already marks it as
  // requested, so the prop update cannot fire a duplicate fetch.
  useEffect(() => {
    if (!enabled || !query) return;
    if (data?.query === query || lastRequested.current === query) return;
    run(query);
  }, [enabled, query, data?.query, run]);

  useEffect(() => () => controllerRef.current?.abort(), []);

  if (!enabled) {
    return (
      <section className="images">
        <p className="notice" role="status">
          Image search is disabled on this instance.
        </p>
      </section>
    );
  }

  const failedProviders =
    data?.providers.filter((provider) => provider.status !== 'ok') ?? [];
  const providerNote = failedProviders
    .map(
      (provider) =>
        `${provider.label} ${provider.status === 'rate_limited' ? 'rate-limited' : 'unavailable'}`,
    )
    .join(', ');

  return (
    <section className="images">
      <form
        ref={filterForm}
        className="images__form"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          run(input);
        }}
      >
        <label className="visually-hidden" htmlFor="images-query">
          Search images
        </label>
        <input
          id="images-query"
          type="search"
          enterKeyHint="search"
          value={input}
          placeholder="Search images…"
          autoComplete="off"
          onChange={(event) => setInput(event.target.value)}
        />
        <button type="submit" className="btn" disabled={!input.trim() || loading}>
          <SearchButtonContent loading={loading} />
        </button>
        <details className="images__filters">
          <summary>Image filters</summary>
          <div>
            <label>License
              <select name="license">
                <option value="">Any license</option>
                {['by', 'by-sa', 'by-nd', 'by-nc', 'by-nc-sa', 'by-nc-nd'].map((code) =>
                  <option key={code} value={code}>CC {code.toUpperCase()}</option>)}
                <option value="cc0">CC0</option>
                <option value="pdm">Public domain</option>
              </select>
            </label>
            <label>Creator<input name="creator" maxLength={80} /></label>
            <label>Usage rights
              <select name="usageRights">
                <option value="">Any rights</option>
                <option value="commercial">Commercial use</option>
                <option value="modify">Modifications</option>
                <option value="commercial-modify">Commercial modifications</option>
                <option value="public-domain">Public domain or CC0</option>
              </select>
            </label>
            <label>SafeSearch
              <select name="safeSearch">
                <option value="">Server default</option>
                <option value="true">Strict (rated only)</option>
                <option value="false">Off</option>
              </select>
            </label>
            {(['minWidth', 'maxWidth', 'minHeight', 'maxHeight'] as const).map((key, i) =>
              <label key={key}>{['Min width', 'Max width', 'Min height', 'Max height'][i]} (px)
                <input name={key} type="number" min="1" step="1" />
              </label>)}
            <button type="reset" className="btn">Reset filters</button>
          </div>
          <small>Press Search to apply. Strict excludes unrated images, including Wikimedia Commons.</small>
        </details>
      </form>

      <p className="images__hint">
        Images from Wikimedia Commons and Openverse. Check license terms and attribution at the source before reuse.
      </p>

      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}

      {loading && (
        <p className="images__status" role="status">
          Searching images…
        </p>
      )}

      {data && (
        <>
          <p className="images__meta" aria-live="polite">
            {data.totalRelation === 'lower-bound'
              ? data.hits.length ? `Showing ${data.hits.length} of at least ${data.total} images` : 'No matches in the results checked'
              : data.totalRelation === 'exact'
              ? `Showing ${data.hits.length} of ${data.total} images`
              : data.hits.length === 0
              ? 'No images found'
              : `≈ ${formatCount(data.total, region)} images`}{' '}
            · {data.tookMs} ms
            {providerNote ? ` · ${providerNote}` : ''}
          </p>
          {data.hits.length > 0 ? (
            <ul className="images__grid">
              {data.hits.map((hit) => (
                <li key={hit.id} className="images__item">
                  <a
                    className="images__link"
                    href={hit.pageUrl}
                    target="_blank"
                    rel="noreferrer"
                    title={hit.title}
                  >
                    <img
                      src={`/api/images/proxy?url=${encodeURIComponent(hit.thumbnail)}`}
                      alt={hit.title}
                      loading="lazy"
                      decoding="async"
                    />
                    <span className="images__caption">{hit.title}</span>
                  </a>
                  <span className="images__source">
                    {hit.provider === 'wikimedia' ? 'Wikimedia Commons' : 'Openverse'}
                    {' · '}{hit.license || 'License unknown'}
                  </span>
                  <span className="images__source">
                    {hit.creator || 'Creator unknown'} &middot; {hit.width ?? '?'} &times; {hit.height ?? '?'} px
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="empty">
              <Beacon size={96} />
              <strong>{data.totalRelation === 'lower-bound' ? 'Search incomplete' : 'No images found'}</strong>
              <span>Try a shorter or different query.</span>
            </div>
          )}
          {data.nextOffset !== undefined && (
            <button className="btn" disabled={loading} onClick={() => run(data.query, data)}>
              Load more images
            </button>
          )}
          {data.totalRelation === 'lower-bound' && (
            <p role="status">Only part of the search was checked. More matches may exist.</p>
          )}
        </>
      )}

      {!loading && !data && !error && (
        <div className="empty images__empty">
          <Beacon size={110} />
          <strong>Search openly licensed images</strong>
          <span>Wikimedia Commons and Openverse, no API key required.</span>
        </div>
      )}
    </section>
  );
}

function LibraryView({
  onDone,
  pageSize,
  region,
}: {
  onDone: () => void;
  pageSize: number;
  region: unknown;
}): JSX.Element {
  const [docs, setDocs] = useState<BeaconDocument[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [panel, setPanel] = useState<'add' | 'edit' | 'crawl' | 'import' | null>(null);
  const [editing, setEditing] = useState<BeaconDocument | null>(null);
  const [detail, setDetail] = useState<BeaconDocument | null>(null);
  const docsAbort = useRef<AbortController | null>(null);

  const refresh = useCallback(() => {
    docsAbort.current?.abort();
    const controller = new AbortController();
    docsAbort.current = controller;
    setLoading(true);
    api
      .documents({ limit: pageSize, offset: page * pageSize }, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setDocs(res.documents);
        setTotal(res.total);
        setError(null);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Failed to load documents');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
  }, [page, pageSize]);

  useEffect(() => {
    refresh();
    return () => docsAbort.current?.abort();
  }, [refresh]);

  const handleMutated = () => {
    setPage(0);
    refresh();
    onDone();
  };

  const remove = (doc: BeaconDocument) => {
    if (!window.confirm(`Remove "${doc.title}" from the index?`)) return;
    api
      .deleteDocument(doc.id)
      .then(() => {
        handleMutated();
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Failed to remove'));
  };

  const clearAll = () => {
    if (!window.confirm(`Remove all ${total.toLocaleString()} documents from the index?`)) return;
    api
      .clearIndex()
      .then(() => {
        handleMutated();
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Failed to clear'));
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const openDetail = (id: string) => {
    api
      .document(id)
      .then((doc) => {
        setDetail(doc);
        setError(null);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Failed to load'));
  };

  const startEdit = (doc: BeaconDocument) => {
    setEditing(doc);
    setPanel('edit');
  };

  return (
    <section className="library">
      <h2>Indexed documents</h2>
      <div className="library__actions">
        <button
          type="button"
          className={panel === 'add' ? 'btn btn--active' : 'btn'}
          onClick={() => setPanel((p) => (p === 'add' ? null : 'add'))}
        >
          + Add document
        </button>
        <button
          type="button"
          className={panel === 'import' ? 'btn btn--active' : 'btn'}
          onClick={() => setPanel((p) => (p === 'import' ? null : 'import'))}
        >
          Import JSON
        </button>
        <button
          type="button"
          className={panel === 'crawl' ? 'btn btn--active' : 'btn'}
          onClick={() => setPanel((p) => (p === 'crawl' ? null : 'crawl'))}
        >
          Crawl site
        </button>
        {total > 0 && (
          <button type="button" className="btn btn--danger" onClick={clearAll}>
            Clear index
          </button>
        )}
      </div>

      {panel === 'add' && <AddView onDone={handleMutated} />}
      {panel === 'edit' && editing && (
        <AddView
          initial={editing}
          onDone={() => {
            setEditing(null);
            setPanel(null);
            handleMutated();
          }}
        />
      )}
      {panel === 'import' && <ImportView onDone={handleMutated} />}
      {panel === 'crawl' && <CrawlView onDone={handleMutated} />}
      {detail && (
        <article className="library__detail">
          <div className="library__actions">
            <strong>{detail.title}</strong>
            <span>{detail.id}</span>
            <button type="button" className="btn" onClick={() => startEdit(detail)}>
              edit
            </button>
            <button type="button" className="btn" onClick={() => setDetail(null)}>
              close
            </button>
          </div>
          {detail.source && <p className="notice">Source: {detail.source}</p>}
          <p className="answer__quote">{detail.body || '(empty body)'}</p>
        </article>
      )}

      {error && <p className="notice notice--error">{error}</p>}

      <p className="search__meta">
        <strong>{formatCount(total, region)}</strong> document{total === 1 ? '' : 's'} indexed
        {loading && (
          <>
            {' · '}
            <span className="search__updating" aria-hidden /> loading
          </>
        )}
      </p>

      {docs.length > 0 ? (
        <ul className="library__list">
          {docs.map((doc) => (
            <li key={doc.id} className="library__row">
              <div className="library__row-main">
                <strong className="library__row-title">
                  {doc.url ? (
                    <a href={doc.url} target="_blank" rel="noreferrer">
                      {doc.title}
                    </a>
                  ) : (
                    doc.title
                  )}
                </strong>
                <div className="library__row-meta">
                  <span>{doc.id}</span>
                  {doc.source && <span>{doc.source}</span>}
                  {doc.tags.length > 0 && <span>{doc.tags.join(', ')}</span>}
                  <span>{relativeTime(doc.updatedAt, region)}</span>
                </div>
              </div>
              <button type="button" className="library__action" onClick={() => openDetail(doc.id)}>
                view
              </button>
              <button type="button" className="library__action" onClick={() => startEdit(doc)}>
                edit
              </button>
              <button
                type="button"
                className="library__remove"
                onClick={() => remove(doc)}
                aria-label={`Remove ${doc.title}`}
              >
                remove
              </button>
            </li>
          ))}
        </ul>
      ) : (
        !loading && (
          <div className="empty">
            <Beacon size={120} />
            <strong>Index empty</strong>
            <span>Add a document or crawl a site to get started.</span>
          </div>
        )
      )}

      {total > pageSize && (
        <div className="pager">
          <button type="button" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
            ← Previous
          </button>
          <span>
            Page {page + 1} / {totalPages}
          </span>
          <button
            type="button"
            disabled={page + 1 >= totalPages}
            onClick={() => setPage((p) => p + 1)}
          >
            Next →
          </button>
        </div>
      )}
    </section>
  );
}

const CONFIDENCE_LABEL: Record<AnswerConfidence, string> = {
  high: 'High confidence',
  medium: 'Medium confidence',
  low: 'Low confidence',
  none: 'No summary',
};

function ConfidenceBadge({ confidence }: { confidence: AnswerConfidence }): JSX.Element {
  const cls =
    confidence === 'high' || confidence === 'medium'
      ? 'badge badge--ok'
      : confidence === 'low'
        ? 'badge badge--warn'
        : 'badge badge--muted';
  return <span className={cls}>{CONFIDENCE_LABEL[confidence]}</span>;
}

const MATCH_LABEL: Partial<Record<EntityMatchType, string>> = {
  exact: 'Exact name match',
  partial: 'Possible match',
  different: 'Different entity',
  topical: 'Related topic',
};

/** A source's subject-match label is a separate signal from its trust/reliability — never collapse the two. */
function sourceMatchLabel(source: AnswerSource): string | undefined {
  const byMatch = MATCH_LABEL[source.matchType];
  if (byMatch) return byMatch;
  if (!source.usedInAnswer) return 'Low content quality';
  return undefined;
}

function AnswerCard({
  data,
  loading,
  citationsVisible,
  region,
  onRefresh,
}: {
  data: AnswerResponse | null;
  loading: boolean;
  citationsVisible: boolean;
  region: unknown;
  onRefresh: () => void;
}): JSX.Element {
  const [copyNote, setCopyNote] = useState<string | null>(null);

  const cite = (id: number) =>
    citationsVisible ? (
      <a
        key={id}
        href={`#answer-src-${id}`}
        className="cite"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById(`answer-src-${id}`)?.scrollIntoView({
            behavior: 'smooth',
            block: 'nearest',
          });
        }}
      >
        [{id}]
      </a>
    ) : null;

  const copyAnswer = () => {
    if (!data) return;
    const text =
      data.claims.length > 0
        ? stripCitations(data.claims.map((c) => c.text).join(' '))
        : stripCitations(data.answer);
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopyNote('Copied');
        setTimeout(() => setCopyNote(null), 1500);
      },
      () => {
        setCopyNote('Copy failed');
        setTimeout(() => setCopyNote(null), 1500);
      },
    );
  };

  return (
    <section
      className="answer"
      aria-busy={loading}
      aria-label={data ? `Answer for ${data.query}` : 'Answer'}
      data-identity-confidence={data?.identityConfidence}
      data-source-quality={data?.sourceQuality}
    >
      <div className="answer__head">
        <span className="answer__tag">
          {data?.denied ? 'QUERY NOT ANSWERED' : 'SOURCE-BACKED SUMMARY'}
        </span>
        {data && !data.denied && <ConfidenceBadge confidence={data.confidence} />}
        {data?.denied && data.denyCategory && (
          <span className="badge badge--muted">{data.denyCategory.replaceAll('_', ' ')}</span>
        )}
        {data?.cached && <span className="badge badge--muted">cached</span>}
        {data && !data.denied && (data.distinctDomains ?? 0) > 0 && (
          <span className="badge badge--muted">
            {data.distinctDomains} independent site{data.distinctDomains === 1 ? '' : 's'}
          </span>
        )}
        {loading && <span className="search__updating" aria-hidden />}
        <span className="answer__spacer" />
        {data && !data.denied && (
          <>
            <button type="button" className="answer__refresh" onClick={copyAnswer}>
              {copyNote ?? 'Copy'}
            </button>
            <button type="button" className="answer__refresh" onClick={onRefresh}>
              Refresh summary
            </button>
          </>
        )}
      </div>

      {!data && loading && (
        <p className="answer__body answer__body--wait">
          Reading sources and preparing a cited summary…
        </p>
      )}

      {data && (
        <>
          <p className="answer__reason">{data.confidenceReason}</p>
          {data.abstained && (
            <p className="notice" role="status">
              <strong>Insufficient evidence.</strong>{' '}
              {data.missingParts && data.missingParts.length > 0
                ? `This answer does not establish ${data.missingParts.join(', ')}.`
                : 'Treat this as a partial answer — it is not backed by enough independent evidence.'}
            </p>
          )}
          {data.warnings.length > 0 && (
            <ul className="answer__gaps">
              {data.warnings.map((warning, i) => (
                <li key={i}>{warning}</li>
              ))}
            </ul>
          )}

          {data.candidates && data.candidates.length > 0 ? (
            <>
              <p className="answer__body">{data.answer}</p>
              <ol className="answer__candidates">
                {data.candidates.map((candidate, i) => (
                  <li key={i} className="answer__candidate">
                    <div className="answer__candidate-head">
                      <strong>{candidate.label}</strong>
                      {MATCH_LABEL[candidate.matchType] && (
                        <span className={`match match--${candidate.matchType}`}>
                          {MATCH_LABEL[candidate.matchType]}
                        </span>
                      )}
                    </div>
                    <p className="answer__candidate-summary">
                      {citationsVisible ? candidate.summary : stripCitations(candidate.summary)}{' '}
                      {candidate.sourceIds.map((id) => cite(id))}
                    </p>
                  </li>
                ))}
              </ol>
            </>
          ) : data.claims.length > 0 ? (
            <p className="answer__body">
              {data.claims.map((claim, i) => (
                <span key={i} className={claim.supported ? 'claim' : 'claim claim--unverified'}>
                  {citationsVisible ? claim.text : stripCitations(claim.text)}{' '}
                  {claim.sourceIds.map((id) => cite(id))}
                  {!claim.supported && <span className="claim__flag">unverified</span>}{' '}
                </span>
              ))}
            </p>
          ) : (
            <p className="answer__body">{data.answer}</p>
          )}

          {data.disclaimer && <p className="answer__disclaimer">{data.disclaimer}</p>}

          {data.searchGaps.length > 0 && (
            <div className="answer__gaps">
              <span className="answer__gaps-tag">Search gaps</span>
              <ul>
                {data.searchGaps.map((gap, i) => (
                  <li key={i}>{gap}</li>
                ))}
              </ul>
            </div>
          )}

          {data.sources.length > 0 && (
            <ol className="answer__sources">
              {data.sources.map((source) => (
                <li key={source.id} id={`answer-src-${source.id}`} className="answer__source">
                  <div className="answer__source-head">
                    <span className="answer__source-n">[{source.id}]</span>
                    {source.url ? (
                      <a href={source.url} target="_blank" rel="noreferrer">
                        {source.title}
                      </a>
                    ) : (
                      <span>{source.title}</span>
                    )}
                  </div>
                  <div className="answer__source-meta">
                    {sourceMatchLabel(source) && (
                      <span className={`match match--${source.matchType}`}>
                        {sourceMatchLabel(source)}
                      </span>
                    )}
                    <span className={`trust trust--${source.trust}`}>
                      {TRUST_LABEL[source.trust]}
                    </span>
                    <span>{source.origin}</span>
                    {source.domain && <span>{source.domain}</span>}
                    <span>
                      {source.live ? 'fetched ' : 'indexed '}
                      {relativeTime(source.retrievedAt, region)}
                    </span>
                  </div>
                  <div className="answer__source-why">{source.trustReason}</div>
                  <p className="answer__quote">“{source.quote}”</p>
                </li>
              ))}
            </ol>
          )}

          <p className="answer__foot">
            {data.sources.length} source{data.sources.length === 1 ? '' : 's'} · {data.synthesizer}{' '}
            · {data.tookMs} ms · generated {relativeTime(data.generatedAt, region)}
          </p>
        </>
      )}
    </section>
  );
}

function AddView({
  onDone,
  initial,
}: {
  onDone: () => void;
  initial?: BeaconDocument;
}): JSX.Element {
  const [docId, setDocId] = useState(initial?.id ?? '');
  const [title, setTitle] = useState(initial?.title ?? '');
  const [body, setBody] = useState(initial?.body ?? '');
  const [url, setUrl] = useState(initial?.url ?? '');
  const [source, setSource] = useState(initial?.source ?? '');
  const [tags, setTags] = useState(initial?.tags.join(', ') ?? '');
  const [status, setStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const parsedTags = tags
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setStatus(null);
    const payload = {
      title: title.trim(),
      body,
      url: url.trim() || undefined,
      source: source.trim() || undefined,
      tags: parsedTags,
    };
    const request = initial
      ? api.updateDocument(initial.id, payload)
      : api.addDocument({ ...payload, id: docId.trim() || undefined });
    request
      .then((doc) => {
        setStatus({ kind: 'ok', text: `Indexed "${doc.title}" (id: ${doc.id})` });
        if (!initial) {
          setDocId('');
          setTitle('');
          setBody('');
          setUrl('');
          setSource('');
          setTags('');
        }
        onDone();
      })
      .catch((err: unknown) =>
        setStatus({ kind: 'error', text: err instanceof Error ? err.message : 'Failed' }),
      )
      .finally(() => setBusy(false));
  };

  return (
    <form className="form" onSubmit={submit}>
      <label>
        Id {initial ? '' : '(optional, stable across re-adds)'}
        <input
          value={initial ? initial.id : docId}
          onChange={(e) => setDocId(e.target.value)}
          readOnly={Boolean(initial)}
          maxLength={512}
        />
      </label>
      <label>
        Title
        <input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={1024} />
      </label>
      <label>
        Source (optional)
        <input
          value={source}
          onChange={(e) => setSource(e.target.value)}
          placeholder="handbook"
          maxLength={256}
        />
      </label>
      <label>
        URL (optional)
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          type="url"
          placeholder="https://…"
        />
      </label>
      <label>
        Tags (comma-separated)
        <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="docs, guide" />
      </label>
      <label>
        Body
        <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={10} required />
      </label>
      <button
        type="submit"
        className="btn"
        disabled={busy || title.trim() === '' || body.trim() === ''}
      >
        {busy ? 'Indexing…' : initial ? 'Save changes' : 'Add to index'}
      </button>
      {status && (
        <p className={status.kind === 'ok' ? 'notice notice--ok' : 'notice notice--error'}>
          {status.text}
        </p>
      )}
    </form>
  );
}

function ImportView({ onDone }: { onDone: () => void }): JSX.Element {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setStatus(null);
    let documents: unknown[];
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) documents = parsed;
      else if (
        parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { documents?: unknown }).documents)
      ) {
        documents = (parsed as { documents: unknown[] }).documents;
      } else {
        throw new Error(
          'Expected a JSON array or { "documents": [...] }, the same shape the CLI imports.',
        );
      }
    } catch (err) {
      setBusy(false);
      setStatus({ kind: 'error', text: err instanceof Error ? err.message : 'Invalid JSON' });
      return;
    }
    api
      .bulkImport(documents)
      .then((res) => {
        setStatus({
          kind: 'ok',
          text: `Indexed ${res.indexed} document${res.indexed === 1 ? '' : 's'}.`,
        });
        setText('');
        onDone();
      })
      .catch((err: unknown) =>
        setStatus({ kind: 'error', text: err instanceof Error ? err.message : 'Import failed' }),
      )
      .finally(() => setBusy(false));
  };

  return (
    <form className="form" onSubmit={submit}>
      <p className="notice">
        Paste the same JSON <code>beacon import</code> accepts: an array of documents, or{' '}
        <code>{'{ "documents": [ ... ] }'}</code>. Each item may set <code>id</code>,{' '}
        <code>title</code>, <code>body</code>, <code>url</code>, <code>tags</code>, and{' '}
        <code>source</code>.
      </p>
      <label>
        JSON
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={10} required />
      </label>
      <button type="submit" className="btn" disabled={busy || text.trim() === ''}>
        {busy ? 'Importing…' : 'Import'}
      </button>
      {status && (
        <p className={status.kind === 'ok' ? 'notice notice--ok' : 'notice notice--error'}>
          {status.text}
        </p>
      )}
    </form>
  );
}

function CrawlView({ onDone }: { onDone: () => void }): JSX.Element {
  const [url, setUrl] = useState('');
  const [maxPages, setMaxPages] = useState('50');
  const [tags, setTags] = useState('');
  const [sameOriginOnly, setSameOriginOnly] = useState(true);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [report, setReport] = useState<{
    errors: Array<{ url: string; error: string }>;
    skipped: Array<{ url: string; reason: string }>;
    warnings: string[];
  } | null>(null);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setStatus(null);
    setReport(null);
    api
      .crawl({
        url: url.trim(),
        maxPages: Number(maxPages) || undefined,
        sameOriginOnly,
        tags: tags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
      })
      .then((res) => {
        setReport({
          errors: res.errors,
          skipped: res.skipped,
          warnings: res.warnings ?? [],
        });
        setStatus({
          kind: 'ok',
          text: `Crawled ${res.pagesCrawled} pages, indexed ${res.documentsIndexed}, ${res.errors.length} errors, ${res.skipped.length} skipped${res.robotsStatus ? ` (robots: ${res.robotsStatus})` : ''}.`,
        });
        onDone();
      })
      .catch((err: unknown) =>
        setStatus({ kind: 'error', text: err instanceof Error ? err.message : 'Crawl failed' }),
      )
      .finally(() => setBusy(false));
  };

  return (
    <form className="form" onSubmit={submit}>
      <p className="notice">
        Fetches HTML pages starting from a URL and indexes the text. Respects{' '}
        <code>robots.txt</code>. Large crawls can take a while — the request completes when the
        crawl finishes.
      </p>
      <label>
        Start URL
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          type="url"
          required
          placeholder="https://example.com"
        />
      </label>
      <label>
        Max pages
        <input
          value={maxPages}
          onChange={(e) => setMaxPages(e.target.value)}
          type="number"
          min={1}
          max={2000}
        />
      </label>
      <label>
        Tags (comma-separated)
        <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="website" />
      </label>
      <label>
        <input
          type="checkbox"
          checked={sameOriginOnly}
          onChange={(e) => setSameOriginOnly(e.target.checked)}
        />{' '}
        Same origin only
      </label>
      <button type="submit" className="btn" disabled={busy || url.trim() === ''}>
        {busy ? 'Crawling…' : 'Start crawl'}
      </button>
      {status && (
        <p className={status.kind === 'ok' ? 'notice notice--ok' : 'notice notice--error'}>
          {status.text}
        </p>
      )}
      {report && report.warnings.length > 0 && (
        <ul className="answer__gaps">
          {report.warnings.map((warning, i) => (
            <li key={`warn-${i}`}>{warning}</li>
          ))}
        </ul>
      )}
      {report && report.errors.length > 0 && (
        <ul className="answer__gaps">
          {report.errors.map((item) => (
            <li key={item.url}>
              {item.url}: {item.error}
            </li>
          ))}
        </ul>
      )}
      {report && report.skipped.length > 0 && (
        <ul className="answer__gaps">
          {report.skipped.map((item) => (
            <li key={`${item.url}-${item.reason}`}>
              skipped {item.url}: {item.reason}
            </li>
          ))}
        </ul>
      )}
    </form>
  );
}

const STATUS_ICON: Record<string, string> = {
  pass: 'ok',
  warn: 'warn',
  fail: 'fail',
  info: 'info',
  skipped: 'skip',
};

/** The plate-check report, shared by the advanced Settings tool and the universal box's plate card. */
function PlateReport({ report }: { report: PlateCheck }): JSX.Element {
  const badgeClass =
    report.summary.status === 'ok'
      ? 'badge badge--ok'
      : report.summary.status === 'attention'
        ? 'badge badge--warn'
        : 'badge badge--fail';

  return (
    <div className="plate__report">
      <div className="plate__headline">
        <span className={badgeClass}>{report.summary.status}</span>
        <div>
          <strong className="plate__mark">{report.formatted}</strong>
          <span className="plate__desc">{report.summary.headline}</span>
        </div>
      </div>

      <dl className="plate__facts">
        <div>
          <dt>Country</dt>
          <dd>
            {report.country?.name ?? 'United Kingdom'} ({report.country?.code ?? 'GB'})
          </dd>
        </div>
        <div>
          <dt>Format</dt>
          <dd>{report.format}</dd>
        </div>
        {report.age && (
          <div>
            <dt>Age</dt>
            <dd>
              {report.age.description} (~{report.age.ageYears} yrs)
            </dd>
          </div>
        )}
        {report.region && (
          <div>
            <dt>Region</dt>
            <dd>{formatPlateRegion(report.region)}</dd>
          </div>
        )}
        {report.vehicle && (
          <div>
            <dt>Vehicle</dt>
            <dd>
              {[
                report.vehicle.colour,
                report.vehicle.make,
                report.vehicle.fuelType,
                report.vehicle.yearOfManufacture,
              ]
                .filter(Boolean)
                .join(' · ')}
            </dd>
          </div>
        )}
      </dl>

      <ul className="checks">
        {report.checks.map((check) => (
          <li key={check.id} className={`checks__item checks__item--${check.status}`}>
            <span className="checks__icon" aria-hidden>
              {STATUS_ICON[check.status] ?? '–'}
            </span>
            <span className="checks__label">{check.label}</span>
            <span className="checks__detail">{check.detail}</span>
          </li>
        ))}
      </ul>

      {report.notices?.length > 0 && (
        <ul className="primary-card__notices">
          {report.notices.map((notice, i) => (
            <li key={i}>{notice}</li>
          ))}
        </ul>
      )}

      {report.mot && report.mot.tests.length > 0 && (
        <details className="plate__mot">
          <summary>
            MOT history — {report.mot.totalTests} tests ({report.mot.passed} passed,{' '}
            {report.mot.failed} failed)
          </summary>
          <ul>
            {report.mot.tests.slice(0, 12).map((test, i) => (
              <li key={test.motTestNumber ?? i}>
                {test.completedDate?.slice(0, 10)} — <strong>{test.testResult}</strong>
                {typeof test.odometerValue === 'number'
                  ? ` · ${test.odometerValue.toLocaleString()} ${test.odometerUnit ?? ''}`
                  : ''}
                {test.defects.length > 0 ? ` · ${test.defects.length} defect(s)` : ''}
              </li>
            ))}
          </ul>
        </details>
      )}

      {report.country.code === 'AU' && (
        <section aria-label="Official Australian vehicle checks">
          <p>Check rego with the issuing state or territory. These links do not send your plate.</p>
          <div className="empty__actions" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem' }}>
            {Object.entries(AU_REGO).map(([state, url]) => (
              <a key={state} href={url} target="_blank" rel="noopener noreferrer">{state}</a>
            ))}
          </div>
          <p>
            <a href={PPSR} target="_blank" rel="noopener noreferrer">PPSR vehicle search</a>
            {' '}requires a VIN or chassis number.
          </p>
        </section>
      )}
      <p className="plate__sources">Sources: {report.sources.join(', ')}</p>
    </div>
  );
}

function referenceIso(date: string): string | undefined {
  if (!date) return undefined;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

function formatPlateRegion(region: NonNullable<PlateCheck['region']>): string {
  const unique = [...new Set([region.office, region.region, region.country].filter(Boolean))];
  if (unique.length <= 1) return unique[0] ?? '';
  if (unique.length === 2) return `${unique[0]}, ${unique[1]}`;
  return `${unique[0]}, ${unique[1]} (${unique[2]})`;
}

function usePlateCountries(): {
  countries: PlateCountryInfo[];
  defaultCountry: string;
  ready: boolean;
} {
  const [countries, setCountries] = useState<PlateCountryInfo[]>([]);
  const [defaultCountry, setDefaultCountry] = useState('GB');
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .plateCountries()
      .then((res) => {
        if (cancelled) return;
        setCountries(res.countries);
        setDefaultCountry(res.defaultCountry || 'GB');
        setReady(true);
      })
      .catch(() => {
        if (cancelled) return;
        setCountries([
          {
            code: 'GB',
            name: 'United Kingdom',
            plateLabel: 'number plate',
            example: 'AB12 CDE',
            placeholder: 'AB12 CDE',
            maxInputLength: 16,
            authority: 'DVLA / DVA',
            liveVehicleData: true,
            liveInspectionHistory: true,
            summary: 'UK plates',
          },
        ]);
        setReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return { countries, defaultCountry, ready };
}

function PlateOptions({
  country,
  countries,
  vehicle,
  mot,
  index,
  referenceDate,
  showCountrySelect = true,
  onCountry,
  onVehicle,
  onMot,
  onIndex,
  onReferenceDate,
}: {
  country: string;
  countries: PlateCountryInfo[];
  vehicle: boolean;
  mot: boolean;
  index: boolean;
  referenceDate: string;
  showCountrySelect?: boolean;
  onCountry: (value: string) => void;
  onVehicle: (value: boolean) => void;
  onMot: (value: boolean) => void;
  onIndex: (value: boolean) => void;
  onReferenceDate: (value: string) => void;
}): JSX.Element {
  const selected = countries.find((c) => c.code === country) ?? countries[0];
  const liveVehicle = selected?.liveVehicleData ?? false;
  const liveMot = selected?.liveInspectionHistory ?? false;

  return (
    <div className="plate__opts">
      {showCountrySelect && (
        <label className="plate__country">
          Country
          <select
            value={country}
            onChange={(e) => onCountry(e.target.value)}
            aria-label="Plate country"
          >
            {countries.map((c) => (
              <option key={c.code} value={c.code}>
                {c.name} ({c.code})
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        <input
          type="checkbox"
          checked={vehicle}
          disabled={!liveVehicle}
          onChange={(e) => onVehicle(e.target.checked)}
        />{' '}
        {liveVehicle ? 'Live vehicle data (DVLA)' : 'Live vehicle data (not available)'}
      </label>
      <label>
        <input
          type="checkbox"
          checked={mot}
          disabled={!liveMot}
          onChange={(e) => onMot(e.target.checked)}
        />{' '}
        {liveMot ? 'MOT history (DVSA)' : 'Inspection history (not available)'}
      </label>
      {getAdminToken() && (
        <label>
          <input type="checkbox" checked={index} onChange={(e) => onIndex(e.target.checked)} /> Save
          to index
        </label>
      )}
      <label>
        Reference date
        <input
          type="date"
          value={referenceDate}
          onChange={(e) => onReferenceDate(e.target.value)}
        />
      </label>
      {selected && <p className="plate__country-hint">{selected.summary}</p>}
    </div>
  );
}

function PlateSearchCard({ initial }: { initial: PlateCheck }): JSX.Element {
  const { countries, defaultCountry, ready } = usePlateCountries();
  const [country, setCountry] = useState(initial.country?.code ?? 'GB');
  const [vehicle, setVehicle] = useState(true);
  const [mot, setMot] = useState(true);
  const [index, setIndex] = useState(false);
  const [referenceDate, setReferenceDate] = useState('');
  const [report, setReport] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setReport(initial);
    if (initial.country?.code) setCountry(initial.country.code);
  }, [initial]);

  useEffect(() => {
    if (ready && !initial.country?.code) setCountry(defaultCountry);
  }, [ready, defaultCountry, initial.country?.code]);

  useEffect(() => {
    const selected = countries.find((c) => c.code === country);
    if (selected && !selected.liveVehicleData) setVehicle(false);
    if (selected && !selected.liveInspectionHistory) setMot(false);
    if (selected?.liveVehicleData) setVehicle(true);
    if (selected?.liveInspectionHistory) setMot(true);
  }, [country, countries]);

  useEffect(() => {
    let cancelled = false;
    api
      .settings()
      .then((res) => {
        if (cancelled) return;
        const entry = res.settings.find((s) => s.id === 'plateIndexResults');
        if (typeof entry?.value === 'boolean') setIndex(entry.value);
      })
      .catch(() => {
        /* keep the false default when settings are unavailable */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    api
      .checkPlate({
        plate: initial.input,
        country,
        vehicle,
        mot,
        index: index && Boolean(getAdminToken()),
        referenceDate: referenceIso(referenceDate),
      })
      .then(setReport)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Check failed'))
      .finally(() => setBusy(false));
  };

  return (
    <section className="primary-card primary-card--plate">
      <form className="plate__form" onSubmit={submit}>
        <PlateOptions
          country={country}
          countries={countries}
          vehicle={vehicle}
          mot={mot}
          index={index}
          referenceDate={referenceDate}
          showCountrySelect={false}
          onCountry={setCountry}
          onVehicle={setVehicle}
          onMot={setMot}
          onIndex={setIndex}
          onReferenceDate={setReferenceDate}
        />
        <button type="submit" className="btn" disabled={busy || !ready}>
          {busy ? 'Checking…' : 'Run checks'}
        </button>
      </form>
      {error && <p className="notice notice--error">{error}</p>}
      <PlateReport report={report} />
    </section>
  );
}

function PlateView({
  onDone,
  defaultIndex = false,
}: {
  onDone: () => void;
  defaultIndex?: boolean;
}): JSX.Element {
  const { countries, defaultCountry, ready } = usePlateCountries();
  const [country, setCountry] = useState('GB');
  const [input, setInput] = useState('');
  const [vehicle, setVehicle] = useState(true);
  const [mot, setMot] = useState(true);
  const [index, setIndex] = useState(defaultIndex);
  const [referenceDate, setReferenceDate] = useState('');
  const [report, setReport] = useState<PlateCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const selected = countries.find((c) => c.code === country) ?? countries[0];

  useEffect(() => {
    setIndex(defaultIndex);
  }, [defaultIndex]);

  useEffect(() => {
    if (ready) setCountry(defaultCountry);
  }, [ready, defaultCountry]);

  useEffect(() => {
    if (!selected) return;
    setVehicle(selected.liveVehicleData);
    setMot(selected.liveInspectionHistory);
  }, [selected]);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    api
      .checkPlate({
        plate: input.trim(),
        country,
        vehicle,
        mot,
        index: index && Boolean(getAdminToken()),
        referenceDate: referenceIso(referenceDate),
      })
      .then((res) => {
        setReport(res);
        if (index) onDone();
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Check failed'))
      .finally(() => setBusy(false));
  };

  return (
    <section className="plate">
      <form className="plate__form" onSubmit={submit}>
        <label className="plate__country plate__country--inline">
          <span className="visually-hidden">Country</span>
          <select
            className="plate__country-select"
            value={country}
            onChange={(e) => setCountry(e.target.value)}
            aria-label="Plate country"
            disabled={!ready}
          >
            {countries.map((c) => (
              <option key={c.code} value={c.code}>
                {c.name} ({c.code})
              </option>
            ))}
          </select>
        </label>
        <input
          className="plate__input"
          value={input}
          onChange={(e) => setInput(e.target.value.toUpperCase())}
          placeholder={selected?.placeholder ?? 'AB12 CDE'}
          aria-label="Registration mark"
          maxLength={selected?.maxInputLength ?? 24}
        />
        <button type="submit" className="btn" disabled={busy || !ready || input.trim() === ''}>
          {busy ? 'Checking…' : 'Run checks'}
        </button>
      </form>
      <PlateOptions
        country={country}
        countries={countries}
        vehicle={vehicle}
        mot={mot}
        index={index}
        referenceDate={referenceDate}
        onCountry={setCountry}
        onVehicle={setVehicle}
        onMot={setMot}
        onIndex={setIndex}
        onReferenceDate={setReferenceDate}
      />

      {error && <p className="notice notice--error">{error}</p>}

      {report && <PlateReport report={report} />}
    </section>
  );
}

function AboutView({
  siteName,
  canonicalHost,
}: {
  siteName: string;
  canonicalHost: string | null;
}): JSX.Element {
  return (
    <section className="prose">
      <h2>About {siteName}</h2>
      <p>
        {siteName} is a full search website you can run on your own domain. It keeps a full-text
        index in memory (powered by MiniSearch) and persists it to a single JSON file — no database
        required for the core index. Deploy with Docker + Caddy for automatic HTTPS.
      </p>
      {canonicalHost && (
        <p>
          This instance is published at <code>{canonicalHost}</code>.
        </p>
      )}
      <h3>What you can search</h3>
      <p>
        The Search box is universal. Every supported query fans out across live web sources and
        configured providers by default, while <code>/api/search</code> keeps the dedicated local
        index separate. Natural-language questions route to the appropriate search intent; literal
        or embedded domains and IPs get lookup cards, network questions report only what the
        request reveals, and Beacon evaluates arithmetic, checks vehicle registration marks
        across supported countries — typed as-is, no prefix needed — and builds cited answers
        from retrieved sources. Optional Tor mode searches
        onion services through a SOCKS proxy. This site asks other search engines not to index it.
      </p>
      <h3>Self-host on your domain</h3>
      <p>
        Point DNS at a server, set <code>BEACON_DOMAIN</code> (and <code>BEACON_SITE_URL</code>),
        then start Compose. Private mode uses HTTP basic auth; public website mode serves the site
        openly while blocking admin write routes. See <code>docs/website.md</code> in the
        repository.
      </p>
      <h3 id="api">API</h3>
      <p>
        Read-only endpoints are public; responses are JSON. Write routes require this instance&apos;s
        admin token and may be disabled on public deployments.
      </p>
      <ul>
        <li>
          <code>GET /api/search?q=…</code> · <code>GET /api/query?q=…</code>
        </li>
        <li>
          <code>GET /api/answer?q=…</code> · <code>GET /api/suggest?q=…</code>
        </li>
        <li>
          <code>GET /api/plate/:reg</code> · <code>GET /api/health</code>
        </li>
        <li>
          <code>GET /api/images?q=…</code> · <code>GET /api/images/proxy?url=…</code>
        </li>
        <li>
          <code>GET /api/documents</code> · <code>POST /api/crawl</code> (often locked on public
          hosts)
        </li>
      </ul>
      <h3>Open source</h3>
      <p>
        MIT licensed. CLI (<code>beacon</code>) and MCP server (<code>beacon-mcp</code>) ship with
        the same package.{' '}
        <a href={SITE_REPO} target="_blank" rel="noreferrer">
          Source on GitHub
        </a>
        .
      </p>
    </section>
  );
}

function PrivacyView({ siteName }: { siteName: string }): JSX.Element {
  return (
    <section className="prose">
      <h2>Privacy</h2>
      <p>
        {siteName} is self-hosted software. What is logged or stored depends on how this instance is
        configured by its operator — there is no Beacon Search cloud that receives your queries by
        default.
      </p>
      <h3>Query logging on abeaconsearch.com</h3>
      <p>
        The operator archives submitted search, image and answer queries, including Tor searches
        sent through these endpoints, to review search quality. Successful requests include
        searches with no matches. The archive contains the full query, time and endpoint.
        It does not add your IP address, cookies or device details. Query text can identify you.
        Avoid entering private or sensitive information.
      </p>
      <p>
        Cloudflare buffers encrypted records until delivery or expiry after seven days.
        The operator can decrypt them on a Windows PC. The local sync removes records older
        than 30 days when it runs. Clearing or disabling browser history does not delete these records.
      </p>
      <h3>On this device</h3>
      <ul>
        <li>
          Search history and most UI preferences stay in your browser&apos;s{' '}
          <code>localStorage</code> unless you clear them in Settings.
        </li>
        <li>You can turn off saving search history and shorten retention in Settings → Privacy.</li>
      </ul>
      <h3>On this server</h3>
      <ul>
        <li>
          Your query reaches this server, which fans it out to the web and scholarly sources that
          are enabled. Those upstream services see the query (and the server&apos;s IP, not yours
          directly).
        </li>
        <li>The local search index is a JSON file on the host (or Docker volume).</li>
        <li>
          Optional answer-model keys (Anthropic / OpenAI-compatible endpoints) are used only to
          rewrite answers from retrieved sources — never required for search itself.
        </li>
      </ul>
      <h3>Third-party requests</h3>
      <ul>
        <li>
          No analytics, advertising or tracking scripts are bundled with {siteName}. Fonts and all
          other assets are served from this site, not a font CDN.
        </li>
        <li>
          Image search sends the query to Wikimedia Commons and Openverse. Thumbnails are fetched by
          this server and proxied back, so your browser does not contact those hosts; opening an
          image&apos;s source page does.
        </li>
        <li>
          A reverse proxy, CDN or hosting provider in front of this instance (for example
          Cloudflare) may collect request metadata such as IP address, user agent and full URL under
          its own policy. That collection is controlled by the operator, not by Beacon.
        </li>
        <li>The operator may keep standard server access logs; ask them for retention details.</li>
      </ul>
      <h3>Tor mode</h3>
      <p>
        When Tor is on, onion search and `.onion` browsing go through the configured SOCKS5h proxy.
        Tor hides the destination from your local network; it does not hide the query from this
        Beacon server, which still receives it so it can search and render results.
      </p>
      <h3>Operator note</h3>
      <p>
        If you run a public website, review <code>docs/website.md</code> and keep admin write routes
        blocked (the public Caddyfile does this by default).
      </p>
    </section>
  );
}

const SECTIONS: Array<[SettingSection, string]> = [
  ['general', 'General'],
  ['search', 'Search'],
  ['sources', 'Sources'],
  ['ai', 'Answers'],
  ['privacy', 'Privacy'],
  ['advanced', 'Advanced'],
];
const SECTION_LABEL: Record<SettingSection, string> = Object.fromEntries(SECTIONS) as Record<
  SettingSection,
  string
>;

/** A client (localStorage) or server (/api/settings) setting, rendered from its registry metadata. */
function SettingField({
  def,
  value,
  onChange,
  error,
  pending,
}: {
  def: SettingDefinition;
  value: unknown;
  onChange: (value: unknown) => void;
  error?: string;
  pending?: boolean;
}): JSX.Element {
  const id = `setting-${def.id}`;
  return (
    <div className={pending ? 'setting setting--pending' : 'setting'}>
      <div className="setting__row">
        <div className="setting__text">
          <label htmlFor={id} className="setting__label">
            {def.label}
          </label>
          {def.requiresRestart && <span className="setting__badge">restart required</span>}
          {def.description && <p className="setting__desc">{def.description}</p>}
        </div>
        <div className="setting__control">
          {def.type === 'toggle' && (
            <input
              id={id}
              type="checkbox"
              checked={Boolean(value)}
              onChange={(e) => onChange(e.target.checked)}
            />
          )}
          {def.type === 'select' && (
            <select id={id} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)}>
              {def.options?.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          )}
          {def.type === 'number' && (
            <input
              id={id}
              type="number"
              value={String(value ?? '')}
              min={def.min}
              max={def.max}
              onChange={(e) => onChange(e.target.value)}
            />
          )}
          {def.type === 'text' && (
            <input
              id={id}
              type="text"
              value={String(value ?? '')}
              onChange={(e) => onChange(e.target.value)}
            />
          )}
        </div>
      </div>
      {error && <p className="setting__error">{error}</p>}
    </div>
  );
}

function coerceClientValue(def: SettingDefinition, raw: unknown): unknown {
  return def.type === 'select' && typeof def.defaultValue === 'number' ? Number(raw) : raw;
}

function serverDefsFor(
  section: SettingSection,
  serverSettings: SettingsEntry[],
  llmNames: readonly string[],
): SettingDefinition[] {
  return serverSettings
    .map((entry) => serverEntryToDefinition(entry, llmNames))
    .filter((def) => inSection(def, section));
}

function SettingsSection({
  title,
  section,
  clientSettings,
  serverSettings,
  llmNames,
  pendingServer,
  serverErrors,
  onServerChange,
  onReset,
}: {
  title: string;
  section: SettingSection;
  clientSettings: ClientSettingsApi;
  serverSettings: SettingsEntry[];
  llmNames: readonly string[];
  pendingServer: Record<string, boolean | number | string>;
  serverErrors: Record<string, string>;
  onServerChange: (def: SettingDefinition, value: unknown) => void;
  onReset: () => void;
}): JSX.Element {
  const defs = [
    ...clientSettingsInSection(section),
    ...serverDefsFor(section, serverSettings, llmNames),
  ];
  return (
    <section className="settings__section">
      <div className="settings__section-head">
        <h2>{title}</h2>
        <button type="button" className="settings__restore" onClick={onReset}>
          Restore defaults
        </button>
      </div>
      <div className="settings__fields">
        {defs.map((def) => {
          if (def.scope === 'client') {
            return (
              <SettingField
                key={def.id}
                def={def}
                value={clientSettings.values[def.id]}
                onChange={(v) => clientSettings.setValue(def.id, coerceClientValue(def, v))}
              />
            );
          }
          const entry = serverSettings.find((e) => e.id === def.id);
          if (!entry) return null;
          const pendingVal = pendingServer[def.id];
          const value = pendingVal !== undefined ? pendingVal : entry.value;
          return (
            <SettingField
              key={def.id}
              def={def}
              value={value}
              error={serverErrors[def.id]}
              pending={pendingVal !== undefined}
              onChange={(v) => onServerChange(def, v)}
            />
          );
        })}
      </div>
    </section>
  );
}

const PROVIDER_STATUS_LABEL: Record<ProviderStatus['status'], string> = {
  connected: 'Connected',
  available: 'Available',
  disabled: 'Disabled',
  not_configured: 'Not configured',
  error: 'Error',
};
const PROVIDER_DOT_CLASS: Record<ProviderStatus['status'], string> = {
  connected: 'dot--ok',
  available: 'dot--ok',
  disabled: 'dot--off',
  not_configured: 'dot--warn',
  error: 'dot--fail',
};
const PROVIDER_GROUP_LABEL: Record<ProviderStatus['group'], string> = {
  web: 'Web',
  network: 'Network',
  vehicle: 'Vehicle data',
  ai: 'Answers',
  privacy: 'Privacy',
};
const PROVIDER_GROUPS: Array<ProviderStatus['group']> = [
  'web',
  'network',
  'vehicle',
  'ai',
  'privacy',
];

function SourcesSection({
  providers,
  onTested,
  region,
  serverSettings,
  llmNames,
  pendingServer,
  serverErrors,
  onServerChange,
  onReset,
}: {
  providers: ProviderStatus[] | null;
  onTested: () => void;
  region: unknown;
  serverSettings: SettingsEntry[];
  llmNames: readonly string[];
  pendingServer: Record<string, boolean | number | string>;
  serverErrors: Record<string, string>;
  onServerChange: (def: SettingDefinition, value: unknown) => void;
  onReset?: () => void;
}): JSX.Element {
  const [testing, setTesting] = useState<string | null>(null);
  const canAdmin = Boolean(getAdminToken());

  const runTest = (id: string) => {
    setTesting(id);
    api
      .testProvider(id)
      .catch(() => {
        /* the row's own status will show "error"; nothing more to surface here */
      })
      .finally(() => {
        setTesting(null);
        onTested();
      });
  };

  return (
    <section className="settings__section">
      <div className="settings__section-head">
        <h2>Sources</h2>
        {onReset && (
          <button type="button" className="settings__restore" onClick={onReset}>
            Restore defaults
          </button>
        )}
      </div>
      <p className="notice">
        Every source Beacon can actually use right now, derived live from its configuration —
        nothing here is hard-coded.
      </p>
      <p className="notice">
        SafeSearch is on by default. While enabled, DuckDuckGo, Brave, SearXNG and Mojeek are asked
        to filter adult results; providers without a SafeSearch parameter are unaffected. Admins
        can turn it off below.
      </p>
      {!canAdmin && providers?.some((p) => p.testable) && (
        <p className="notice">
          Connection tests are locked on this instance. Add the admin token under Settings → General
          to test a source.
        </p>
      )}
      <div className="settings__fields">
        {serverDefsFor('sources', serverSettings, llmNames).map((def) => {
          const entry = serverSettings.find((e) => e.id === def.id);
          if (!entry) return null;
          const pendingVal = pendingServer[def.id];
          return (
            <SettingField
              key={def.id}
              def={def}
              value={pendingVal !== undefined ? pendingVal : entry.value}
              error={serverErrors[def.id]}
              pending={pendingVal !== undefined}
              onChange={(v) => onServerChange(def, v)}
            />
          );
        })}
      </div>
      {!providers && (
        <p className="notice">
          {canAdmin
            ? 'Loading…'
            : 'The source inventory is not public on this instance. Add the admin token under Settings → General to see it.'}
        </p>
      )}
      {providers &&
        PROVIDER_GROUPS.map((group) => {
          const items = providers.filter((p) => p.group === group);
          if (items.length === 0) return null;
          return (
            <div key={group} className="provider-group">
              <h3>{PROVIDER_GROUP_LABEL[group]}</h3>
              <ul className="provider-list">
                {items.map((p) => (
                  <li key={p.id} className="provider-row">
                    <span className={`dot ${PROVIDER_DOT_CLASS[p.status]}`} aria-hidden />
                    <div className="provider-row__text">
                      <strong>{p.label}</strong>
                      <span className="provider-row__detail">{p.detail}</span>
                    </div>
                    <span className="provider-row__status">{PROVIDER_STATUS_LABEL[p.status]}</span>
                    {typeof p.latencyMs === 'number' && (
                      <span className="provider-row__latency">{p.latencyMs} ms</span>
                    )}
                    {p.lastCheckedAt && (
                      <span className="provider-row__checked">
                        {relativeTime(p.lastCheckedAt, region)}
                      </span>
                    )}
                    {p.health && (
                      <div className="provider-row__health">
                        <span>
                          {p.health.successes}/{p.health.attempts} successful
                        </span>
                        <span>{p.health.failures} failures</span>
                        <span>{p.health.rateLimits} rate limits</span>
                        <span>
                          p50 {Math.round(p.health.latency.p50)} ms · p95{' '}
                          {Math.round(p.health.latency.p95)} ms
                        </span>
                        <span>
                          {p.health.lastSuccessAt
                            ? `last success ${relativeTime(p.health.lastSuccessAt, region)}`
                            : 'no successful response yet'}
                        </span>
                        {p.health.lastFailureKind && p.health.lastFailureAt && (
                          <span>
                            last failure {p.health.lastFailureKind.replace(/_/g, ' ')}{' '}
                            {relativeTime(p.health.lastFailureAt, region)}
                          </span>
                        )}
                      </div>
                    )}
                    {p.testable && canAdmin && (
                      <button
                        type="button"
                        className="btn btn--sm"
                        onClick={() => runTest(p.id)}
                        disabled={testing === p.id}
                      >
                        {testing === p.id ? 'Testing…' : 'Test connection'}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
    </section>
  );
}

function PrivacySection({
  clientSettings,
  serverSettings,
  llmNames,
  pendingServer,
  serverErrors,
  onServerChange,
  onReset,
  historyCount,
  onClearHistory,
}: {
  clientSettings: ClientSettingsApi;
  serverSettings: SettingsEntry[];
  llmNames: readonly string[];
  pendingServer: Record<string, boolean | number | string>;
  serverErrors: Record<string, string>;
  onServerChange: (def: SettingDefinition, value: unknown) => void;
  onReset: () => void;
  historyCount: number;
  onClearHistory: () => void;
}): JSX.Element {
  const defs = [
    ...clientSettingsInSection('privacy'),
    ...serverDefsFor('privacy', serverSettings, llmNames),
  ];
  return (
    <section className="settings__section">
      <div className="settings__section-head">
        <h2>Privacy</h2>
        <button type="button" className="settings__restore" onClick={onReset}>
          Restore defaults
        </button>
      </div>
      <div className="settings__fields">
        {defs.map((def) => {
          if (def.scope === 'client') {
            return (
              <SettingField
                key={def.id}
                def={def}
                value={clientSettings.values[def.id]}
                onChange={(v) => clientSettings.setValue(def.id, coerceClientValue(def, v))}
              />
            );
          }
          const entry = serverSettings.find((e) => e.id === def.id);
          if (!entry) return null;
          const pendingVal = pendingServer[def.id];
          const value = pendingVal !== undefined ? pendingVal : entry.value;
          return (
            <SettingField
              key={def.id}
              def={def}
              value={value}
              error={serverErrors[def.id]}
              pending={pendingVal !== undefined}
              onChange={(v) => onServerChange(def, v)}
            />
          );
        })}
      </div>

      <div className="settings__history-action">
        <span>
          {historyCount} saved quer{historyCount === 1 ? 'y' : 'ies'} in this browser
        </span>
        <button
          type="button"
          className="btn btn--danger"
          onClick={() => {
            if (window.confirm('Clear all saved search history in this browser?')) onClearHistory();
          }}
          disabled={historyCount === 0}
        >
          Clear history
        </button>
      </div>

      <div className="prose prose--compact">
        <h3>What leaves this server</h3>
        <ul>
          <li>
            A domain/IP typed into the search box goes to public DNS resolvers and RDAP registries —
            no account, no key.
          </li>
          <li>
            A question-like query, when answer generation is on and a web search provider is
            configured, is sent to that provider, and the pages it returns are fetched directly.
          </li>
          <li>
            A configured answer model (Anthropic, or an OpenAI-compatible endpoint) receives the
            retrieved source extracts, not your raw query, to write the final answer.
          </li>
          <li>
            A plate check validates the mark for the selected country. For the UK, it can also query
            DVLA/DVSA when those APIs are configured.
          </li>
          <li>Nothing else leaves this server. There is no analytics or telemetry in Beacon.</li>
        </ul>
      </div>
    </section>
  );
}

const RANKING_IDS = ['answerTrustedDomains', 'answerStripTrackingParams'];
const NETWORK_IDS = ['lookupsTimeoutMs'];
const CRAWL_IDS = [
  'crawlMaxPages',
  'crawlConcurrency',
  'crawlTimeoutMs',
  'crawlDelayMs',
  'crawlAllowPrivateHosts',
];
const LOCAL_INDEX_IDS = ['persistDebounceMs'];
const TIMEOUT_IDS = [
  'plateTimeoutMs',
  'answerFetchTimeoutMs',
  'answerLlmTimeoutMs',
  'rateLimitMax',
  'rateLimitWindowMs',
];
const MASTER_IDS = ['answerEnabled'];

function AdvancedSection({
  serverSettings,
  llmNames,
  pendingServer,
  serverErrors,
  onServerChange,
  onReset,
  diagnostics,
  onDocumentsChanged,
  pageSize,
  region,
  adminUnlocked,
}: {
  serverSettings: SettingsEntry[];
  llmNames: readonly string[];
  pendingServer: Record<string, boolean | number | string>;
  serverErrors: Record<string, string>;
  onServerChange: (def: SettingDefinition, value: unknown) => void;
  onReset: () => void;
  diagnostics: DiagnosticsResponse | null;
  onDocumentsChanged: () => void;
  pageSize: number;
  region: unknown;
  adminUnlocked: boolean;
}): JSX.Element {
  const defs = serverSettings.map((entry) => serverEntryToDefinition(entry, llmNames));
  const byIds = (ids: string[]) =>
    ids
      .map((id) => defs.find((d) => d.id === id))
      .filter((d): d is SettingDefinition => Boolean(d));
  const grouped = new Set<string>([
    ...RANKING_IDS,
    ...NETWORK_IDS,
    ...CRAWL_IDS,
    ...LOCAL_INDEX_IDS,
    ...TIMEOUT_IDS,
    ...MASTER_IDS,
  ]);
  const other = defs.filter((def) => def.section === 'advanced' && !grouped.has(def.id));

  const field = (def: SettingDefinition) => {
    const entry = serverSettings.find((e) => e.id === def.id);
    if (!entry) return null;
    const pendingVal = pendingServer[def.id];
    const value = pendingVal !== undefined ? pendingVal : entry.value;
    return (
      <SettingField
        key={def.id}
        def={def}
        value={value}
        error={serverErrors[def.id]}
        pending={pendingVal !== undefined}
        onChange={(v) => onServerChange(def, v)}
      />
    );
  };

  return (
    <section className="settings__section">
      <div className="settings__section-head">
        <h2>Advanced</h2>
        <button type="button" className="settings__restore" onClick={onReset}>
          Restore defaults
        </button>
      </div>
      <p className="notice">
        Developer-level configuration. Defaults are sensible — change these only if you know why.
      </p>
      {serverSettings.length === 0 && (
        <p className="notice">
          Server settings are unavailable without this instance&apos;s admin token (Settings →
          General).
        </p>
      )}

      <details className="settings__group">
        <summary>Ranking</summary>
        <div className="settings__fields">{byIds(RANKING_IDS).map(field)}</div>
      </details>

      <details className="settings__group">
        <summary>Query classification</summary>
        <p className="notice">
          The universal box's classifier (domain / IP / calculation / plate / plain search) runs on
          fixed rules — there is nothing to configure here yet.
        </p>
      </details>

      <details className="settings__group">
        <summary>Network lookups</summary>
        <div className="settings__fields">{byIds(NETWORK_IDS).map(field)}</div>
      </details>

      <details className="settings__group">
        <summary>Crawling</summary>
        <div className="settings__fields">{byIds(CRAWL_IDS).map(field)}</div>
      </details>

      <details className="settings__group">
        <summary>Local index</summary>
        <div className="settings__fields">{byIds(LOCAL_INDEX_IDS).map(field)}</div>
        {adminUnlocked ? (
          <LibraryView onDone={onDocumentsChanged} pageSize={pageSize} region={region} />
        ) : (
          <p className="notice">
            Document administration is locked on this instance. Add the admin token under Settings
            → General to add, crawl, edit or remove indexed documents.
          </p>
        )}
        <h3 className="settings__subhead">Number plate checker (advanced)</h3>
        <PlateView
          onDone={onDocumentsChanged}
          defaultIndex={
            serverSettings.find((entry) => entry.id === 'plateIndexResults')?.value === true
          }
        />
      </details>

      <details className="settings__group">
        <summary>Timeouts / retries</summary>
        <div className="settings__fields">{byIds(TIMEOUT_IDS).map(field)}</div>
      </details>

      <details className="settings__group">
        <summary>Answer engine (master switch)</summary>
        <div className="settings__fields">{byIds(MASTER_IDS).map(field)}</div>
      </details>

      {other.length > 0 && (
        <details className="settings__group">
          <summary>Other</summary>
          <div className="settings__fields">{other.map(field)}</div>
        </details>
      )}

      <details className="settings__group">
        <summary>API</summary>
        <ul className="settings__api-list">
          <li>
            <code>GET /api/search</code> · <code>GET /api/query</code> ·{' '}
            <code>GET /api/suggest</code>
          </li>
          <li>
            <code>GET/POST/PUT/DELETE /api/documents</code> · <code>POST /api/documents/bulk</code>
          </li>
          <li>
            <code>POST /api/crawl</code> · <code>POST /api/index/clear</code>
          </li>
          <li>
            <code>GET /api/plate/:reg</code> · <code>POST /api/plate/check</code>
          </li>
          <li>
            <code>GET /api/answer</code>
          </li>
          <li>
            <code>GET/PATCH /api/settings</code> · <code>POST /api/settings/reset</code>
          </li>
          <li>
            <code>GET /api/providers</code> · <code>POST /api/providers/:id/test</code>
          </li>
          <li>
            <code>GET /api/health</code> · <code>GET /api/diagnostics</code> ·{' '}
            <code>GET /api/stats</code>
          </li>
        </ul>
      </details>

      <details className="settings__group">
        <summary>MCP</summary>
        <p className="notice">
          <code>beacon-mcp</code> exposes the plate checker and the search index as tools for MCP
          clients. See the Docs tab for the CLI commands.
        </p>
      </details>

      <details className="settings__group" open>
        <summary>Diagnostics</summary>
        {diagnostics ? (
          <dl className="diagnostics">
            <div>
              <dt>Status</dt>
              <dd>{diagnostics.status}</dd>
            </div>
            <div>
              <dt>Uptime</dt>
              <dd>{Math.round(diagnostics.uptimeSeconds / 60)}m</dd>
            </div>
            <div>
              <dt>Last checked</dt>
              <dd>{relativeTime(diagnostics.checkedAt, region)}</dd>
            </div>
            <div>
              <dt>Documents</dt>
              <dd>{diagnostics.documents.toLocaleString()}</dd>
            </div>
            <div>
              <dt>Tags</dt>
              <dd>{diagnostics.tags}</dd>
            </div>
            <div>
              <dt>Sources (tag)</dt>
              <dd>{diagnostics.sources}</dd>
            </div>
            <div>
              <dt>Last persisted</dt>
              <dd>
                {diagnostics.lastPersistedAt
                  ? relativeTime(diagnostics.lastPersistedAt, region)
                  : 'never'}
              </dd>
            </div>
          </dl>
        ) : (
          <p className="notice">Diagnostics unavailable.</p>
        )}
      </details>
    </section>
  );
}

const HEALTH_ROW_LABEL: Partial<Record<string, string>> = {
  domain_lookups: 'DNS / RDAP',
  dvla_vehicle: 'Vehicle data',
};

function HealthPanel({
  diagnostics,
  health,
  region,
  onRefresh,
  onSeeDetails,
}: {
  diagnostics: DiagnosticsResponse | null;
  health: HealthResponse | null;
  region: unknown;
  onRefresh: () => void;
  onSeeDetails: () => void;
}): JSX.Element {
  const localIndexRow = ((): {
    label: string;
    status: ProviderStatus['status'];
    detail: string;
  } => {
    if (!diagnostics && !health) {
      return { label: 'Local index', status: 'error', detail: 'Unreachable' };
    }
    const persistError = diagnostics?.lastPersistError ?? health?.lastPersistError;
    if (persistError) {
      return {
        label: 'Local index',
        status: 'error',
        detail: persistError.length > 80 ? `${persistError.slice(0, 80)}…` : persistError,
      };
    }
    const status = diagnostics?.status ?? health?.status;
    if (status === 'degraded') {
      return { label: 'Local index', status: 'available', detail: 'Degraded' };
    }
    if (health?.indexEmpty) {
      return { label: 'Local index', status: 'available', detail: 'Empty' };
    }
    return { label: 'Local index', status: 'connected', detail: 'Ready' };
  })();

  // /api/diagnostics is admin-gated, so a visitor without a token still sees a
  // healthy API via the public /api/health probe.
  const apiOnline = Boolean(diagnostics || health);
  const rows: Array<{ label: string; status: ProviderStatus['status']; detail: string }> = [
    {
      label: 'Search API',
      status: apiOnline ? 'connected' : 'error',
      detail: apiOnline ? 'Healthy' : 'Unreachable',
    },
    localIndexRow,
  ];

  if (diagnostics) {
    for (const p of diagnostics.providers) {
      if (p.id === 'local_index' || p.id === 'crawler') continue;
      if (p.id === 'answer_llm') {
        const llmOn = Boolean(health && health.answer.llm.length > 0);
        rows.push({
          label: 'Answer engine',
          status: llmOn ? 'connected' : health?.answer.enabled ? 'available' : 'disabled',
          detail: llmOn
            ? health!.answer.llm.join(', ')
            : health?.answer.enabled
              ? 'Extractive'
              : 'Disabled',
        });
        continue;
      }
      const connectedDetail =
        p.status === 'connected' && typeof p.latencyMs === 'number'
          ? `Connected · ${p.latencyMs} ms`
          : PROVIDER_STATUS_LABEL[p.status];
      const label =
        p.id === 'answer_web_search'
          ? (health?.answer.webSearch ?? p.label)
          : (HEALTH_ROW_LABEL[p.id] ?? p.label);
      rows.push({ label, status: p.status, detail: connectedDetail });
    }
  }

  const sourceCount = countConnectedSources(health);

  return (
    <section className="health">
      <div className="health__head">
        <h2>System health</h2>
        <div className="health__actions">
          <button type="button" className="health__action" onClick={onRefresh}>
            refresh
          </button>
          <button type="button" className="health__action" onClick={onSeeDetails}>
            detailed diagnostics
          </button>
        </div>
      </div>
      <ul className="health__list">
        {rows.map((r) => (
          <li key={r.label}>
            <span className={`dot ${PROVIDER_DOT_CLASS[r.status]}`} aria-hidden />
            <span className="health__label">{r.label}</span>
            <span className="health__detail">{r.detail}</span>
          </li>
        ))}
      </ul>
      <p className="health__foot">
        {health
          ? `${sourceCount} source${sourceCount === 1 ? '' : 's'} connected`
          : 'Source status unavailable'}
        {diagnostics && (
          <>
            {' · '}Uptime {Math.round(diagnostics.uptimeSeconds / 60)}m · checked{' '}
            {relativeTime(diagnostics.checkedAt, region)}
          </>
        )}
        {health ? ` · ${health.documents.toLocaleString()} documents` : ''}
      </p>
    </section>
  );
}

function AdminAccessPanel({ onChanged }: { onChanged: () => void }): JSX.Element {
  const [token, setToken] = useState(getAdminToken());
  const [saved, setSaved] = useState(false);
  const apply = () => {
    const next = token.trim();
    setAdminToken(next);
    setToken(next);
    setSaved(true);
    onChanged();
  };
  const forget = () => {
    setAdminToken('');
    setToken('');
    setSaved(false);
    onChanged();
  };
  return (
    <details className="settings__group" open={!getAdminToken()}>
      <summary>Instance administration</summary>
      <p className="notice">
        Server-side settings, indexing and crawling are protected on public deployments. Paste this
        instance&apos;s admin token to edit them. It is kept in this browser tab only.
      </p>
      <div className="settings__token">
        <label>
          <span>Admin token</span>
          <input
            type="password"
            value={token}
            autoComplete="off"
            placeholder="Token from BEACON_ADMIN_TOKEN"
            onChange={(event) => {
              setToken(event.target.value);
              setSaved(false);
            }}
          />
        </label>
        <button type="button" className="btn btn--active" onClick={apply} disabled={!token.trim()}>
          Use token
        </button>
        {getAdminToken() && (
          <button type="button" className="btn" onClick={forget}>
            Forget
          </button>
        )}
      </div>
      {saved && (
        <p className="notice notice--ok" role="status">
          Admin token saved for this tab.
        </p>
      )}
    </details>
  );
}

function SettingsView({
  health,
  onSettingsChanged,
  clientSettings,
  historyCount,
  onClearHistory,
}: {
  health: HealthResponse | null;
  onSettingsChanged: () => void;
  clientSettings: ClientSettingsApi;
  historyCount: number;
  onClearHistory: () => void;
}): JSX.Element {
  const [section, setSection] = useState<SettingSection>('general');
  const [serverSettings, setServerSettings] = useState<SettingsEntry[]>([]);
  const [pendingServer, setPendingServer] = useState<Record<string, boolean | number | string>>({});
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsResponse | null>(null);
  const [providers, setProviders] = useState<ProviderStatus[] | null>(null);
  const [settingsQuery, setSettingsQuery] = useState('');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [resetError, setResetError] = useState<string | null>(null);
  const [adminUnlocked, setAdminUnlocked] = useState(() => Boolean(getAdminToken()));

  const refreshSettings = useCallback(() => {
    api
      .settings()
      .then((res) => setServerSettings(res.settings))
      .catch(() => {
        /* leave the previous list in place — the fields just won't update */
      });
  }, []);
  useEffect(refreshSettings, [refreshSettings]);

  const refreshDiagnostics = useCallback(() => {
    api
      .diagnostics()
      .then(setDiagnostics)
      .catch(() => setDiagnostics(null));
  }, []);
  useEffect(refreshDiagnostics, [refreshDiagnostics]);

  const refreshProviders = useCallback(() => {
    api
      .providers()
      .then((res) => setProviders(res.providers))
      .catch(() => setProviders(null));
  }, []);
  useEffect(refreshProviders, [refreshProviders]);

  const refreshAll = () => {
    refreshDiagnostics();
    refreshProviders();
  };

  const handleServerChange = (def: SettingDefinition, raw: unknown) => {
    if (!getAdminToken()) {
      setServerErrors((prev) => ({
        ...prev,
        [def.id]:
          'Server settings are read-only until this instance’s admin token is added under General.',
      }));
      return;
    }
    setServerErrors((prev) => {
      if (!(def.id in prev)) return prev;
      const next = { ...prev };
      delete next[def.id];
      return next;
    });
    if (def.type === 'toggle' || def.type === 'select') {
      const value = def.type === 'toggle' ? Boolean(raw) : String(raw);
      api
        .patchSettings({ [def.id]: value })
        .then((res) => {
          setServerSettings(res.settings);
          const fieldError = res.errors[def.id];
          if (fieldError) setServerErrors((prev) => ({ ...prev, [def.id]: fieldError }));
          onSettingsChanged();
        })
        .catch((err: unknown) =>
          setServerErrors((prev) => ({
            ...prev,
            [def.id]: err instanceof Error ? err.message : 'Failed to save',
          })),
        );
    } else {
      setPendingServer((prev) => ({ ...prev, [def.id]: raw as string }));
    }
  };

  const saveChanges = () => {
    if (!getAdminToken()) {
      setSaveError('Add this instance’s admin token under General before saving server settings.');
      return;
    }
    setSaving(true);
    setSaveError(null);
    const patch: Record<string, boolean | number | string> = {};
    for (const [id, raw] of Object.entries(pendingServer)) {
      const entry = serverSettings.find((item) => item.id === id);
      patch[id] = entry?.type === 'number' ? Number(raw) : raw;
    }
    api
      .patchSettings(patch)
      .then((res) => {
        setServerSettings(res.settings);
        setServerErrors(res.errors);
        setPendingServer((prev) => {
          const next = { ...prev };
          for (const id of res.applied) delete next[id];
          return next;
        });
        onSettingsChanged();
      })
      .catch((err: unknown) => {
        setSaveError(err instanceof Error ? err.message : 'Failed to save settings');
      })
      .finally(() => setSaving(false));
  };

  const discardChanges = () => {
    setPendingServer({});
    setServerErrors({});
    setSaveError(null);
  };

  const llmNames = health?.answer.llm ?? [];
  const pageSize = Number(clientSettings.values.resultsPerPage) || DEFAULT_PAGE_SIZE;
  const region = clientSettings.values.region;
  const liveServerDefs = serverSettings.map((entry) => serverEntryToDefinition(entry, llmNames));

  const resetSection = (target: SettingSection) => {
    if (!window.confirm(`Restore defaults for ${SECTION_LABEL[target]}?`)) return;
    setResetError(null);
    const defs = [
      ...clientSettingsInSection(target),
      ...liveServerDefs.filter((def) => inSection(def, target)),
    ];
    const clientIds = defs.filter((d) => d.scope === 'client').map((d) => d.id);
    const serverIds = defs.filter((d) => d.scope === 'server').map((d) => d.id);
    if (clientIds.length > 0) clientSettings.resetIds(clientIds);
    if (serverIds.length > 0 && !getAdminToken()) {
      setResetError(
        'Add this instance’s admin token under General before restoring server defaults.',
      );
    }
    if (serverIds.length > 0 && getAdminToken()) {
      api
        .resetSettings(serverIds)
        .then((res) => {
          setServerSettings(res.settings);
          setPendingServer((prev) => {
            const next = { ...prev };
            for (const id of serverIds) delete next[id];
            return next;
          });
          setServerErrors((prev) => {
            const next = { ...prev };
            for (const id of serverIds) delete next[id];
            return next;
          });
          onSettingsChanged();
        })
        .catch((err: unknown) => {
          setResetError(err instanceof Error ? err.message : 'Failed to restore defaults');
        });
    }
  };

  const pendingCount = Object.keys(pendingServer).length;
  const foundSettings = settingsQuery.trim() ? searchSettings(settingsQuery, liveServerDefs) : [];

  return (
    <section className="settings">
      <HealthPanel
        diagnostics={diagnostics}
        health={health}
        region={region}
        onRefresh={refreshAll}
        onSeeDetails={() => setSection('advanced')}
      />

      <div className="settings__search">
        <input
          type="search"
          placeholder="Search settings…"
          value={settingsQuery}
          onChange={(e) => setSettingsQuery(e.target.value)}
        />
        {settingsQuery.trim() && (
          <ul className="settings__search-results">
            {foundSettings.length === 0 && (
              <li className="settings__search-empty">No matching settings.</li>
            )}
            {foundSettings.map((def) => (
              <li key={def.id}>
                <button
                  type="button"
                  onClick={() => {
                    setSection(def.section);
                    setSettingsQuery('');
                  }}
                >
                  {def.label}{' '}
                  <span className="settings__search-section">{SECTION_LABEL[def.section]}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="settings__layout">
        <nav className="settings__nav" aria-label="Settings sections">
          {SECTIONS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={
                section === id ? 'settings__nav-btn settings__nav-btn--active' : 'settings__nav-btn'
              }
              onClick={() => setSection(id)}
            >
              {label}
            </button>
          ))}
        </nav>

        <div className="settings__panel">
          {section === 'general' && (
            <>
              <p className="settings__persist-note">
                Appearance and display choices below are saved in this browser and keep applying
                until you change them or restore defaults.
              </p>
              <AdminAccessPanel
                onChanged={() => {
                  setAdminUnlocked(Boolean(getAdminToken()));
                  refreshSettings();
                  refreshAll();
                }}
              />
              {!adminUnlocked && (
                <p className="notice">
                  Server-side settings are read-only on this visit. Add the admin token above to
                  change indexing, crawling, providers or timeouts.
                </p>
              )}
              <SettingsSection
                title="General"
                section="general"
                clientSettings={clientSettings}
                serverSettings={serverSettings}
                llmNames={llmNames}
                pendingServer={pendingServer}
                serverErrors={serverErrors}
                onServerChange={handleServerChange}
                onReset={() => resetSection('general')}
              />
            </>
          )}
          {section === 'search' && (
            <SettingsSection
              title="Search"
              section="search"
              clientSettings={clientSettings}
              serverSettings={serverSettings}
              llmNames={llmNames}
              pendingServer={pendingServer}
              serverErrors={serverErrors}
              onServerChange={handleServerChange}
              onReset={() => resetSection('search')}
            />
          )}
          {section === 'sources' && (
            <SourcesSection
              providers={providers}
              onTested={refreshProviders}
              region={region}
              serverSettings={serverSettings}
              llmNames={llmNames}
              pendingServer={pendingServer}
              serverErrors={serverErrors}
              onServerChange={handleServerChange}
              onReset={() => resetSection('sources')}
            />
          )}
          {section === 'ai' && (
            <SettingsSection
              title="Answers"
              section="ai"
              clientSettings={clientSettings}
              serverSettings={serverSettings}
              llmNames={llmNames}
              pendingServer={pendingServer}
              serverErrors={serverErrors}
              onServerChange={handleServerChange}
              onReset={() => resetSection('ai')}
            />
          )}
          {section === 'privacy' && (
            <PrivacySection
              clientSettings={clientSettings}
              serverSettings={serverSettings}
              llmNames={llmNames}
              pendingServer={pendingServer}
              serverErrors={serverErrors}
              onServerChange={handleServerChange}
              onReset={() => resetSection('privacy')}
              historyCount={historyCount}
              onClearHistory={onClearHistory}
            />
          )}
          {section === 'advanced' && (
            <AdvancedSection
              serverSettings={serverSettings}
              llmNames={llmNames}
              pendingServer={pendingServer}
              serverErrors={serverErrors}
              onServerChange={handleServerChange}
              onReset={() => resetSection('advanced')}
              diagnostics={diagnostics}
              onDocumentsChanged={refreshAll}
              pageSize={pageSize}
              region={region}
              adminUnlocked={adminUnlocked}
            />
          )}
        </div>
      </div>

      {(saveError || resetError) && (
        <p className="notice notice--error" role="alert">
          {saveError || resetError}
        </p>
      )}

      {pendingCount > 0 && (
        <div className="settings__unsaved" role="status">
          <span>
            {pendingCount} unsaved change{pendingCount === 1 ? '' : 's'}
          </span>
          <button type="button" className="btn" onClick={discardChanges} disabled={saving}>
            Discard
          </button>
          <button type="button" className="btn btn--active" onClick={saveChanges} disabled={saving}>
            {saving ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      )}
    </section>
  );
}
