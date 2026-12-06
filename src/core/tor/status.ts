import { probeTorSocks, torFetch } from './socks-fetch.js';

export type TorAvailability = 'ok' | 'unreachable' | 'search-failed';

export interface TorSearchStatus {
  /** SOCKS proxy answers and traffic exits via Tor. */
  reachable: boolean;
  isTor?: boolean;
  exitIp?: string;
  /** Reachable *and* a real onion-index request succeeds — reachable alone is not enough. */
  searchable: boolean;
  status: TorAvailability;
  error?: string;
  checkedAt: string;
}

interface CacheEntry {
  at: number;
  key: string;
  value: TorSearchStatus;
}

const CACHE_MS = 30_000;
let cache: CacheEntry | null = null;

/** Test seam — forget the memoised status. */
export function resetTorStatusCache(): void {
  cache = null;
}

async function probeSearch(socksUrl: string, timeoutMs: number): Promise<string | null> {
  try {
    const result = await torFetch('https://ahmia.fi/', {
      socksUrl,
      timeoutMs,
      maxBytes: 64_000,
      headers: {
        accept: 'text/html',
        'user-agent': 'Mozilla/5.0 (compatible; BeaconSearchTor/1.0)',
      },
    });
    if (result.status >= 500) return `Ahmia returned HTTP ${result.status}`;
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Truthful Tor status: a SOCKS circuit that exits via Tor still cannot search
 * if the onion index in front of it is down. Both are checked, with a short
 * cache so status polling does not add Tor latency to every page view.
 */
export async function getTorStatus(
  socksUrl: string,
  options: { timeoutMs?: number; maxAgeMs?: number; now?: number } = {},
): Promise<TorSearchStatus> {
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? CACHE_MS;
  const key = `${socksUrl}`;
  if (cache && cache.key === key && now - cache.at < maxAgeMs) return cache.value;

  const checkedAt = new Date(now).toISOString();
  const timeoutMs = options.timeoutMs ?? 10_000;
  const probe = await probeTorSocks(socksUrl, timeoutMs);
  let value: TorSearchStatus;
  if (!probe.ok) {
    value = {
      reachable: false,
      searchable: false,
      status: 'unreachable',
      error: probe.error,
      checkedAt,
    };
  } else {
    const searchError = await probeSearch(socksUrl, timeoutMs);
    value = searchError
      ? {
          reachable: true,
          isTor: true,
          exitIp: probe.exitIp,
          searchable: false,
          status: 'search-failed',
          error: `Tor circuit is up, but onion search is unavailable: ${searchError}`,
          checkedAt,
        }
      : {
          reachable: true,
          isTor: true,
          exitIp: probe.exitIp,
          searchable: true,
          status: 'ok',
          checkedAt,
        };
  }

  cache = { at: now, key, value };
  return value;
}
