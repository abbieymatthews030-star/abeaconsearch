import type { AnswerConfidence } from './types.js';
import { STOPWORDS } from './extract.js';
import { tokenize } from '../text.js';
import type { TrustTier } from './types.js';

/**
 * A compact public-suffix list for the multi-label suffixes common in search
 * results. Not a full PSL: enough to keep "en.wikipedia.org", "news.bbc.co.uk"
 * and "www.smh.com.au" from being treated as three different sites.
 */
const MULTI_LABEL_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'me.uk',
  'net.uk',
  'ltd.uk',
  'plc.uk',
  'nhs.uk',
  'police.uk',
  'com.au',
  'net.au',
  'org.au',
  'edu.au',
  'gov.au',
  'co.nz',
  'net.nz',
  'org.nz',
  'govt.nz',
  'ac.nz',
  'co.jp',
  'ne.jp',
  'or.jp',
  'ac.jp',
  'go.jp',
  'co.in',
  'net.in',
  'org.in',
  'gen.in',
  'firm.in',
  'ind.in',
  'co.za',
  'org.za',
  'gov.za',
  'ac.za',
  'com.br',
  'net.br',
  'org.br',
  'gov.br',
  'com.mx',
  'org.mx',
  'gob.mx',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'com.tr',
  'com.sg',
  'com.hk',
  'com.tw',
  'com.my',
  'co.id',
  'co.il',
  'co.kr',
  'or.kr',
  'com.ar',
  'com.co',
  'com.pe',
  'com.ve',
  'com.ua',
  'com.pl',
  'com.ru',
  'co.th',
  'in.th',
  'com.ph',
  'com.vn',
  'com.pk',
  'com.bd',
  'com.ng',
  'co.ke',
  'com.eg',
  'com.sa',
  'com.ae',
]);

/** Hostname (eTLD+1) for a URL or bare hostname; null when it cannot be parsed. */
export function registrableDomain(input: string | undefined): string | null {
  if (!input) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(input) ? input : `https://${input}`;
  let hostname: string;
  try {
    hostname = new URL(candidate).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return null;
  }
  if (!hostname) return null;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':')) return hostname;
  const labels = hostname.split('.');
  if (labels.length <= 2) return hostname;
  const lastTwo = labels.slice(-2).join('.');
  if (MULTI_LABEL_SUFFIXES.has(lastTwo)) return labels.slice(-3).join('.');
  return lastTwo;
}

export type QuestionPartKind = 'person' | 'date' | 'place' | 'quantity';

export interface QuestionPart {
  kind: QuestionPartKind;
  label: string;
}

const DATE_RE =
  /\b(?:1[0-9]{3}|20[0-9]{2})\b|\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\b/i;
const QUANTITY_RE = /\b\d[\d,]*(?:\.\d+)?\b/;
const NAME_RE = /\b[A-Z][\p{L}'-]{1,20}\s+[A-Z][\p{L}'-]{1,20}\b/u;
const CAPITALISED_RE = /\b[A-Z][\p{L}'-]{2,}\b/u;

/**
 * The parts of a question a complete answer must actually address. Only
 * checkable shapes are returned — "why"/"how" questions get no completeness
 * gate because there is no reliable lexical test for explanation quality.
 */
export function extractQuestionParts(query: string): QuestionPart[] {
  const parts: QuestionPart[] = [];
  if (/\bwho\b|\bwhom\b|\bwhose\b/i.test(query)) {
    parts.push({ kind: 'person', label: 'the person or author' });
  }
  if (
    /\bwhen\b|\bwhat year\b|\bwhich year\b|\bwhat date\b|\bpublication date\b|\brelease date\b|\bpublished\b/i.test(
      query,
    )
  ) {
    parts.push({ kind: 'date', label: 'the date or year' });
  }
  if (/\bwhere\b/i.test(query)) {
    parts.push({ kind: 'place', label: 'the place' });
  }
  if (/\bhow (?:many|much)\b/i.test(query)) {
    parts.push({ kind: 'quantity', label: 'the quantity' });
  }
  return parts;
}

function partAnswered(text: string, part: QuestionPart): boolean {
  switch (part.kind) {
    case 'date':
      return DATE_RE.test(text);
    case 'quantity':
      return QUANTITY_RE.test(text);
    case 'person':
      return NAME_RE.test(text) || CAPITALISED_RE.test(stripSentenceStarts(text));
    case 'place':
      return CAPITALISED_RE.test(stripSentenceStarts(text));
  }
}

/** Remove capitalised words that are only capitalised because they start a sentence. */
function stripSentenceStarts(text: string): string {
  return text.replace(/(^|[.!?]\s+)[A-Z][\p{L}'-]*/gu, ' ');
}

export interface ClaimInput {
  text: string;
  sourceIds: number[];
  supported: boolean;
}

export interface ConfidenceSource {
  id: number;
  url?: string;
  domain?: string;
  trust: TrustTier;
  live?: boolean;
  text?: string;
  usableForAnswer?: boolean;
  contentQualityScore: number;
  identityMatchScore: number;
}

export interface ConfidenceInput {
  query: string;
  answerText: string;
  claims: ClaimInput[];
  /** Every retrieved source, including uncited ones (used to corroborate claims). */
  sources: ConfidenceSource[];
  citedSources: ConfidenceSource[];
  hasConflicts: boolean;
  sentinelHit: boolean;
  isIdentityQuery: boolean;
}

export interface ConfidenceResult {
  confidence: AnswerConfidence;
  reason: string;
  /** True when the answer must be presented as "insufficient evidence". */
  abstained: boolean;
  distinctDomains: number;
  corroboratedClaims: number;
  totalClaims: number;
  answerComplete: boolean;
  missingParts: string[];
}

function sourceDomain(source: ConfidenceSource): string {
  return registrableDomain(source.url ?? source.domain) ?? `source:${source.id}`;
}

function claimTokens(text: string): string[] {
  return [...new Set(tokenize(text.replace(/\[\d+\]/g, ' ')).filter((t) => t.length > 3))].filter(
    (t) => !STOPWORDS.has(t),
  );
}

function textSupportsClaim(sourceText: string, tokens: string[]): boolean {
  if (tokens.length === 0) return false;
  const haystack = new Set(tokenize(sourceText));
  const hits = tokens.filter((t) => haystack.has(t)).length;
  return hits >= 2 && hits / tokens.length >= 0.6;
}

/**
 * Number of distinct registrable domains that support one claim. A claim is
 * corroborated when it cites sources on ≥2 domains, or when its substantive
 * wording also appears in an independent source's text.
 */
function claimSupportDomains(
  claim: ClaimInput,
  byId: Map<number, ConfidenceSource>,
  allSources: ConfidenceSource[],
): Set<string> {
  const cited = new Set(claim.sourceIds);
  const domains = new Set<string>();
  for (const id of cited) {
    const source = byId.get(id);
    if (source) domains.add(sourceDomain(source));
  }
  const tokens = claimTokens(claim.text);
  if (tokens.length >= 2) {
    for (const source of allSources) {
      if (cited.has(source.id) || !source.text) continue;
      if (source.usableForAnswer === false) continue;
      const domain = sourceDomain(source);
      if (domains.has(domain)) continue;
      if (textSupportsClaim(source.text, tokens)) domains.add(domain);
    }
  }
  return domains;
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/**
 * Decide how much confidence the evidence actually earns. High confidence
 * requires independent registrable domains (not merely several URLs on one
 * site), claim-level corroboration, a live high-trust source, and an answer
 * that addresses every checkable part of the question. Anything less is
 * downgraded, and an answer that misses a requested fact is explicitly marked
 * as abstaining rather than being presented as confident.
 */
export function computeConfidence(input: ConfidenceInput): ConfidenceResult {
  const supported = input.claims.filter((c) => c.supported);
  const byId = new Map(input.sources.map((source) => [source.id, source]));
  const supportedDomains = new Set(input.citedSources.map(sourceDomain));
  const corroborated = supported.filter((claim) => {
    const domains = claimSupportDomains(claim, byId, input.sources);
    for (const domain of domains) supportedDomains.add(domain);
    return domains.size >= 2;
  });
  const distinctDomains = supportedDomains.size;

  const parts = extractQuestionParts(input.query);
  const missingParts = parts.filter((part) => !partAnswered(input.answerText, part));
  const answerComplete = missingParts.length === 0;

  const hasOfficialOrEstablished = input.citedSources.some(
    (s) => s.trust === 'official' || s.trust === 'established',
  );
  const hasLive = input.citedSources.some((s) => s.live);
  const avgContentQuality = average(input.citedSources.map((s) => s.contentQualityScore));
  const avgIdentity = input.isIdentityQuery
    ? average(input.citedSources.map((s) => s.identityMatchScore))
    : 1;
  const unsupportedRatio =
    input.claims.length === 0 ? 1 : 1 - supported.length / input.claims.length;
  const uncorroborated = supported.length - corroborated.length;

  const base = {
    distinctDomains,
    corroboratedClaims: corroborated.length,
    totalClaims: supported.length,
    answerComplete,
    missingParts: missingParts.map((part) => part.label),
  };

  if (input.sentinelHit || supported.length === 0) {
    return {
      ...base,
      confidence: 'none',
      reason: 'no statement in the answer could be tied to a retrieved source',
      abstained: true,
    };
  }

  if (input.hasConflicts) {
    return {
      ...base,
      confidence: 'low',
      reason: 'sources disagree on a related point — see search gaps below',
      abstained: false,
    };
  }

  if (!answerComplete) {
    return {
      ...base,
      confidence: 'low',
      reason: `the answer does not address ${missingParts.map((p) => p.label).join(' and ')}`,
      abstained: true,
    };
  }

  if (
    distinctDomains >= 2 &&
    corroborated.length === supported.length &&
    hasOfficialOrEstablished &&
    hasLive &&
    avgIdentity >= 0.9 &&
    unsupportedRatio === 0
  ) {
    return {
      ...base,
      confidence: 'high',
      reason: `${distinctDomains} independent domains corroborate this, including a high-trust live fetch`,
      abstained: false,
    };
  }

  if (
    distinctDomains >= 2 &&
    avgContentQuality >= 0.5 &&
    unsupportedRatio <= 0.5 &&
    corroborated.length > 0
  ) {
    return {
      ...base,
      confidence: 'medium',
      reason:
        `${distinctDomains} independent domains broadly agree, though trust, identity, or claim corroboration is incomplete`,
      abstained: false,
    };
  }

  if (distinctDomains <= 1) {
    return {
      ...base,
      confidence: 'low',
      reason: 'all supporting citations come from a single website; no independent corroboration',
      abstained: false,
    };
  }

  return {
    ...base,
    confidence: 'low',
    reason: hasOfficialOrEstablished
      ? `${Math.round(unsupportedRatio * 100)}% of statements could not be tied to a source`
      : uncorroborated > 0
        ? `${uncorroborated} of ${supported.length} statements lack independent corroboration`
        : 'only weak, single-source, or low-quality evidence is available',
    abstained: false,
  };
}
