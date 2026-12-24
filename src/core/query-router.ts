import { isIP } from 'node:net';
import type { DomainLookup } from './lookups/domain.js';
import type { IpLookup } from './lookups/ip.js';
import { normalizeCountryCode } from './plate/countries/index.js';
import { detectBarePlate } from './plate/detect.js';
import { parsePlateQuery } from './plate/parse-query.js';
import type { PlateCheck } from './plate/types.js';
import { CALCULATION_RE, DOMAIN_RE, NETWORK_QUERY_RE, PLATE_RE } from './query-patterns.js';
import type { SearchEnvelope } from './search/types.js';

/** Aligned with SearchIntent's general bucket for the same search-box idea. */
export type QueryKind = 'domain' | 'ip' | 'network' | 'calculation' | 'plate' | 'general';

export interface ClassifiedQuery {
  kind: QueryKind;
  value: string;
  /** ISO country code supplied before or after the registration. */
  country?: string;
  /** Set for plate queries whose input contained more than one plausible token. */
  ambiguous?: boolean;
  /** Human-readable explanation of `ambiguous`. */
  note?: string;
}

const TARGET_CONTEXT_RE =
  /\b(who owns|whois|lookup|look up|resolve|rdap|dns|who is|what is|where is|check|details for|information about)\b/i;
const DOMAIN_TOKEN_RE =
  /(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}/gi;
const IPV4_TOKEN_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;

function uniqueTarget<T>(values: T[]): T | undefined {
  const unique = [...new Set(values)];
  return unique.length === 1 ? unique[0] : undefined;
}

function embeddedIp(q: string): string | undefined {
  const candidates = (q.match(IPV4_TOKEN_RE) ?? []).filter((value) => isIP(value));
  return uniqueTarget(candidates);
}

function embeddedDomain(q: string): string | undefined {
  const candidates = [...q.matchAll(DOMAIN_TOKEN_RE)]
    .filter((match) => q[(match.index ?? 0) - 1] !== '@')
    .map((match) => match[0].toLowerCase())
    .filter((value) => DOMAIN_RE.test(value));
  return uniqueTarget(candidates);
}

/**
 * Classify a raw search box query so the universal box can route it to the
 * right lookup. Pure and synchronous — no I/O happens here, only the actual
 * lookups (domain/IP/plate) make network calls.
 */
export function classifyQuery(raw: string, options?: { plateHint?: string }): ClassifiedQuery {
  const q = raw.trim();

  if (PLATE_RE.test(q)) {
    const plateInput = q.replace(/^plate\s+/i, '').trim();
    const tokens = plateInput.split(/\s+/).filter(Boolean);
    const explicitCountry = tokens.length > 1 ? normalizeCountryCode(tokens[0]) : null;
    const auSuffix = !explicitCountry && tokens.length > 1 && /^(?:au|aus|australia)$/i.test(tokens.at(-1)!);
    const country = explicitCountry ?? (auSuffix ? 'AU' : undefined);
    if (explicitCountry) tokens.shift();
    else if (auSuffix) tokens.pop();
    const parsed = parsePlateQuery(tokens.join(' '));
    if (parsed) {
      return {
        kind: 'plate',
        value: parsed.value,
        ...(country ? { country } : {}),
        ...(parsed.ambiguous
          ? { ambiguous: true, ...(parsed.note ? { note: parsed.note } : {}) }
          : {}),
      };
    }
  }

  if (CALCULATION_RE.test(q)) return { kind: 'calculation', value: q };

  if (isIP(q)) return { kind: 'ip', value: q };

  if (DOMAIN_RE.test(q)) return { kind: 'domain', value: q.toLowerCase() };

  if (NETWORK_QUERY_RE.test(q)) return { kind: 'network', value: q };

  // A bare registration mark ("AB12 CDE", "2737VV") routes to the plate
  // checker without needing the "plate" prefix.
  const barePlate = detectBarePlate(q, options?.plateHint);
  if (barePlate) {
    return {
      kind: 'plate',
      value: barePlate.value,
      country: barePlate.country,
      ...(barePlate.ambiguous
        ? { ambiguous: true, ...(barePlate.note ? { note: barePlate.note } : {}) }
        : {}),
    };
  }

  if (TARGET_CONTEXT_RE.test(q)) {
    const ip = embeddedIp(q);
    if (ip) return { kind: 'ip', value: ip };
    const domain = embeddedDomain(q);
    if (domain) return { kind: 'domain', value: domain };
  }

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

export interface NetworkPrimary {
  kind: 'network';
  connected: boolean;
  clientIp?: string;
  notes: string[];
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

export type PrimaryResult =
  | DomainPrimary
  | IpPrimary
  | NetworkPrimary
  | CalculationPrimary
  | PlatePrimary;

export interface UniversalQueryResponse extends SearchEnvelope {
  kind: QueryKind;
  primary: PrimaryResult | null;
  /** True when the raw input was ambiguous (e.g. extra words after a plate). */
  ambiguous?: boolean;
  /** Explanation for `ambiguous`. */
  queryNote?: string;
}
