export { browseOnion, type BrowseOptions, type BrowseResult } from './browse.js';
export { isOnionHostname, onionBrowsePath, parseOnionUrl } from './onion.js';
export {
  curatedTorDirectoryHits,
  searchTorNetwork,
  torHitsToDisplay,
  type TorSearchHit,
  type TorSearchOptions,
} from './search.js';
export {
  probeTorSocks,
  torFetch,
  type TorFetchOptions,
  type TorFetchResult,
} from './socks-fetch.js';
export { getTorStatus, resetTorStatusCache } from './status.js';
export type { TorAvailability, TorSearchStatus } from './status.js';
import type { TorSearchStatus } from './status.js';

export interface TorStatus extends TorSearchStatus {
  enabled: boolean;
  /** Only exposed when public diagnostics are enabled. */
  socksUrl?: string;
  /** @deprecated alias of `searchable`, kept for older clients. */
  reachable: boolean;
}
