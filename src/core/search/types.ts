import type { SearchResponse } from '../types.js';
import type { SourceType } from './source-type.js';

export type { SourceType } from './source-type.js';

/** Shared search-envelope types. Safe to import from the web UI. */

export type SearchIntent =
  | 'person'
  | 'company'
  | 'domain'
  | 'ip'
  | 'email'
  | 'username'
  | 'phone'
  | 'location'
  | 'network'
  | 'question'
  | 'navigation'
  | 'research'
  | 'image'
  | 'factual'
  | 'calculation'
  | 'plate'
  | 'general';

/** What the search itself found. Distinct from whether a summary could be written. */
export type SearchOutcome = 'results' | 'empty' | 'partial' | 'unconfigured' | 'error';

/** Whether the hits are enough to write a factual summary. Links can still be shown when this is `insufficient`. */
export type SynthesisState = 'possible' | 'insufficient' | 'not_applicable';

export interface InvestigationOptions {
  /** Expand the search toward original records and primary-source documents. */
  preferPrimarySources?: boolean;
  /** Run an additional query for counterarguments and contradictory evidence. */
  seekCounterEvidence?: boolean;
  /** Expand the search toward historical and archived material. */
  searchArchives?: boolean;
}

/** `deep` also fans out to long-tail archives / forums / indie indexes. */
export type SearchMode = 'normal' | 'deep';

export interface DisplayHit {
  id: string;
  /** Highlighted HTML, safe to inject: only `<mark>` tags are added. */
  title: string;
  url?: string;
  /** Highlighted HTML snippet. */
  snippet: string;
  domain?: string;
  origin: 'index' | 'web';
  provider: string;
  score: number;
  tags: string[];
  /** Index `updatedAt`, when this hit came from a stored document. Absent for live web hits. */
  updatedAt?: string;
  /** Provider publication/capture date, when available. */
  publishedAt?: string;
  /** ISO-like language code supplied by the provider, when available. */
  language?: string;
  /** Country/region inferred from provider metadata or URL. */
  region?: string;
  /** Lowercase file extension, when the result points to a document. */
  fileType?: string;
  /** Coarse publisher kind for filtering and badges. */
  sourceType?: SourceType;
  /** Why this hit ranked where it did after the indie/primary-aware rerank. */
  rankReasons?: string[];
}

export interface SearchDiagnostic {
  id: string;
  label: string;
  status:
    | 'ok'
    | 'partial'
    | 'error'
    | 'failed'
    | 'rate_limited'
    | 'disabled'
    | 'not_configured'
    | 'skipped';
  detail: string;
  /** Env vars or settings that would enable this provider. Empty when nothing is missing. */
  missingEnv: string[];
  tookMs?: number;
  resultCount?: number;
}

export interface SearchAction {
  id: 'web' | 'broaden' | 'exact' | 'spelling' | 'add';
  label: string;
  /** When set, the UI runs this query. `add` opens a source-URL field instead. */
  query?: string;
}

export interface SearchEnvelope {
  query: string;
  intent: SearchIntent;
  outcome: SearchOutcome;
  synthesis: SynthesisState;
  /** `deep` includes long-tail providers (Wayback, Common Crawl, HN, Reddit, Marginalia). */
  mode: SearchMode;
  local: SearchResponse;
  results: DisplayHit[];
  total: number;
  tookMs: number;
  /** Human labels for sources that were actually asked, including the local index. */
  attempted: string[];
  /** Query strings sent, in the order they were tried. */
  queriesTried: string[];
  diagnostics: SearchDiagnostic[];
  actions: SearchAction[];
  /** Suggested query rewrites when results are thin or every provider failed. */
  rewrites: string[];
  /** Counts of source types across the full (unpaginated) result set. */
  sourceTypeFacets: Partial<Record<SourceType, number>>;
}
