import { isIP } from 'node:net';
import type { DomainLookup } from './lookups/domain.js';
import type { IpLookup } from './lookups/ip.js';
import { parsePlateQuery } from './plate/parse-query.js';
import type { PlateCheck } from './plate/types.js';
import { CALCULATION_RE, DOMAIN_RE, PLATE_RE } from './query-patterns.js';
import type { SearchEnvelope } from './search/types.js';

/** Aligned with SearchIntent's general bucket for the same search-box idea. */
export type QueryKind = 'domain' | 'ip' | 'calculation' | 'plate' | 'general';

export interface ClassifiedQuery {
  kind: QueryKind;
  value: string;
  /** Set for plate queries whose input contained more than one plausible token. */
  ambiguous?: boolean;
  /** Human-readable explanation of `ambiguous`. */
  note?: string;
}

/**
 * Classify a raw search box query so the universal box can route it to the
 * right lookup. Pure and synchronous — no I/O happens here, only the actual
 * lookups (domain/IP/plate) make network calls.
 */
export function classifyQuery(raw: string): ClassifiedQuery {
  const q = raw.trim();

  if (PLATE_RE.test(q)) {
    const parsed = parsePlateQuery(q.replace(/^plate\s+/i, ''));
    if (parsed) {
      return {
        kind: 'plate',
        value: parsed.value,
        ...(parsed.ambiguous
          ? { ambiguous: true, ...(parsed.note ? { note: parsed.note } : {}) }
          : {}),
      };
    }
  }

  if (CALCULATION_RE.test(q)) return { kind: 'calculation', value: q };

  if (isIP(q)) return { kind: 'ip', value: q };

  if (DOMAIN_RE.test(q)) return { kind: 'domain', value: q.toLowerCase() };

  return { kind: 'general', value: q };
}

export interface DomainPrimary {
  kind: 'domain';
  domain: string;
  enabled: boolean;
  data?: DomainLookup;
}

export interface IpPrimary {
  kind: 'ip';
  ip: string;
  enabled: boolean;
  data?: IpLookup;
}

export interface CalculationPrimary {
  kind: 'calculation';
  expression: string;
  result?: number;
  error?: string;
}

export interface PlatePrimary {
  kind: 'plate';
  data: PlateCheck;
}

export type PrimaryResult = DomainPrimary | IpPrimary | CalculationPrimary | PlatePrimary;

export interface UniversalQueryResponse extends SearchEnvelope {
  kind: QueryKind;
  primary: PrimaryResult | null;
  /** True when the raw input was ambiguous (e.g. extra words after a plate). */
  ambiguous?: boolean;
  /** Explanation for `ambiguous`. */
  queryNote?: string;
}
