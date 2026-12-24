import { STOPWORDS } from '../stopwords.js';
import type { BeaconDocument } from '../types.js';
import { tokenize } from '../text.js';
import type { SearchIntent } from './types.js';

const ENGINE_HELP_RE = /minisearch|beacon search/i;
const TRACKING_PARAMS = [
  /^utm_/i,
  /^(fbclid|gclid|msclkid|dclid|twclid|igshid|mc_eid|mc_cid|yclid|_ga|_gl)$/i,
];

export function isFunctionWord(token: string): boolean {
  return STOPWORDS.has(token.toLowerCase());
}

export function significantTokens(query: string): string[] {
  const stripped = query.replace(/["“”]/g, ' ');
  const tokens = [...new Set(tokenize(stripped))];
  const contentTokens = tokens.filter((token) => !STOPWORDS.has(token));
  return contentTokens.length > 0 ? contentTokens : tokens;
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 99;
  const prev = new Array<number>(b.length + 1);
  const next = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    next[0] = i;
    const ac = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const cost = ac === b.charCodeAt(j - 1) ? 0 : 1;
      const del = (prev[j] ?? 99) + 1;
      const ins = (next[j - 1] ?? 99) + 1;
      const sub = (prev[j - 1] ?? 99) + cost;
      next[j] = Math.min(del, ins, sub);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = next[j] ?? 99;
  }
  return prev[b.length] ?? 99;
}

/** True for a typo (perfrmance/performance). False for a different word (matthews/matches). */
export function isCloseSpelling(queryTerm: string, indexedTerm: string): boolean {
  if (queryTerm === indexedTerm) return true;
  if (queryTerm.length < 5 || indexedTerm.length < 5) return false;
  if (Math.abs(queryTerm.length - indexedTerm.length) > 1) return false;
  return levenshtein(queryTerm, indexedTerm) <= 1;
}

export function isEngineHelpDoc(doc: { title: string; body: string }): boolean {
  return ENGINE_HELP_RE.test(`${doc.title}\n${doc.body}`);
}

export interface LocalAssessment {
  ok: boolean;
  coverage: number;
  /** 1 for a normal document, lower for internal engine help that only partly relates. */
  helpFactor: number;
}

function tokenHit(
  term: string,
  pool: Set<string>,
  allowPrefix: boolean,
  allowFuzzy: boolean,
): 'exact' | 'prefix' | 'close' | null {
  if (pool.has(term)) return 'exact';
  for (const have of pool) {
    if (
      allowPrefix &&
      term.length >= 3 &&
      (have.startsWith(term) || (term.startsWith(have) && have.length >= 3))
    ) {
      return 'prefix';
    }
    if (allowFuzzy && isCloseSpelling(term, have)) return 'close';
  }
  return null;
}

function tokenMatch(term: string, hayTokens: string[]): number {
  if (hayTokens.includes(term)) return 1;
  // A neighbouring year or model number is a different record.
  if (/\d/.test(term)) return 0;
  for (const candidate of hayTokens) {
    if (
      term.length >= 3 &&
      candidate.length >= 3 &&
      (candidate.startsWith(term) || term.startsWith(candidate))
    ) {
      return 0.7;
    }
    if (isCloseSpelling(term, candidate)) return 0.45;
  }
  return 0;
}

function containsPhrase(phrase: string[], field: string[]): boolean {
  if (phrase.length === 0 || phrase.length > field.length) return false;
  return field.some(
    (_, start) =>
      start + phrase.length <= field.length &&
      phrase.every((term, offset) => field[start + offset] === term),
  );
}

function orderedProximity(phrase: string[], field: string[]): number {
  if (phrase.length < 2) return 0;
  let fewestExtraTerms = Infinity;
  for (let start = 0; start < field.length; start++) {
    if (field[start] !== phrase[0]) continue;
    let cursor = start + 1;
    let matched = true;
    for (let i = 1; i < phrase.length; i++) {
      while (cursor < field.length && field[cursor] !== phrase[i]) cursor++;
      if (cursor === field.length) {
        matched = false;
        break;
      }
      cursor++;
    }
    if (matched) fewestExtraTerms = Math.min(fewestExtraTerms, cursor - start - phrase.length);
  }
  return Number.isFinite(fewestExtraTerms) ? 1 / (1 + fewestExtraTerms) : 0;
}

export function assessLocalHit(
  query: string,
  doc: Pick<BeaconDocument, 'title' | 'body' | 'tags'>,
  options: { fuzzy: boolean; prefix: boolean; intent: SearchIntent },
): LocalAssessment {
  const tokens = significantTokens(query);
  const help = isEngineHelpDoc(doc);
  const helpFactor = help ? 0.35 : 1;
  if (tokens.length === 0) return { ok: query.trim().length === 0, coverage: 0, helpFactor };

  const titleTokens = new Set(tokenize(doc.title));
  const allTokens = new Set(tokenize(`${doc.title} ${doc.body} ${doc.tags.join(' ')}`));
  const kinds = tokens.map((term) => tokenHit(term, allTokens, options.prefix, options.fuzzy));
  const exactCount = kinds.filter((kind) => kind === 'exact').length;
  const anyCount = kinds.filter((kind) => kind !== null).length;
  const coverage = anyCount / tokens.length;

  if (help) {
    const titleHit = tokens.some((term) => titleTokens.has(term));
    const related = titleHit || (exactCount > 0 && coverage >= 0.5);
    if (!related) return { ok: false, coverage, helpFactor };
  }

  if (options.intent === 'person' || options.intent === 'company') {
    const everyName = tokens.every((term) => {
      const kind = tokenHit(term, allTokens, options.prefix, options.fuzzy);
      return kind === 'exact' || kind === 'prefix' || kind === 'close';
    });
    return { ok: everyName, coverage: everyName ? 1 : coverage, helpFactor: help ? 0.55 : 1 };
  }

  if (anyCount === 0) return { ok: false, coverage, helpFactor };
  if (tokens.length >= 2 && exactCount === 0) return { ok: false, coverage, helpFactor };
  return { ok: coverage >= 0.5, coverage, helpFactor };
}

/** Strip common cross-site tracking params from a URL for display/citation. */
export function stripTrackingParams(url: string): string {
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.some((re) => re.test(key))) u.searchParams.delete(key);
    }
    return u.toString();
  } catch {
    return url;
  }
}

export function canonicalUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    parsed.hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const path = parsed.pathname.replace(/\/+$/, '');
    const params = [...parsed.searchParams.entries()]
      .filter(([key]) => !TRACKING_PARAMS.some((re) => re.test(key)))
      .sort(([a], [b]) => a.localeCompare(b));
    const search = params.length > 0 ? `?${new URLSearchParams(params).toString()}` : '';
    return `${parsed.protocol}//${parsed.hostname}${path}${search}`;
  } catch {
    return url.trim().toLowerCase();
  }
}

export function domainOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return undefined;
  }
}

/** Rank by query-to-content match, without publisher or domain reputation priors. */
export function scoreMatch(query: string, title: string, text: string, helpFactor = 1): number {
  const tokens = significantTokens(query);
  const titleTokens = tokenize(title);
  const textTokens = tokenize(text);
  let score = 0;
  if (containsPhrase(tokens, titleTokens)) score += 5;
  if (containsPhrase(tokens, textTokens)) score += 2.5;
  if (tokens.length > 0) {
    const titleCoverage =
      tokens.reduce((total, term) => total + tokenMatch(term, titleTokens), 0) / tokens.length;
    const textCoverage =
      tokens.reduce((total, term) => total + tokenMatch(term, textTokens), 0) / tokens.length;
    score += titleCoverage * 3;
    score += textCoverage * 1.5;
    score += orderedProximity(tokens, titleTokens) * 1.2;
    score += orderedProximity(tokens, textTokens) * 0.6;
  }
  return Number((score * helpFactor).toFixed(4));
}

export function webHitIsRelevant(
  original: string,
  variant: string,
  title: string,
  snippet: string | undefined,
  url?: string,
): boolean {
  const hay = `${title} ${snippet ?? ''}`.toLowerCase();
  const hayTokens = tokenize(hay);
  const covers = (tokens: string[]) => {
    if (tokens.length === 0) return 0;
    return tokens.filter((term) => tokenMatch(term, hayTokens) > 0).length / tokens.length;
  };
  const originalTokens = significantTokens(original);
  const variantTokens = significantTokens(variant);
  // Every query token has to show up. A shared surname ("Matthews") is not a match
  // for a full name, and a shared word is not a match for a phrase.
  if (covers(originalTokens) >= 1) return true;
  const same =
    originalTokens.length === variantTokens.length &&
    originalTokens.every((term, i) => term === variantTokens[i]);
  if (!same && covers(variantTokens) >= 1) return true;

  // Technical manuals often put the manufacturer in a directory (e.g.
  // /DEC/lk201.html). Require the model in the title and every other
  // term in the visible text. Never use query strings as evidence.
  if (!url || variantTokens.length < 4 || /["“”]/.test(original)) return false;
  const titleTokens = tokenize(title);
  const model = variantTokens.some(
    (term) => /[a-z]/.test(term) && /[0-9]/.test(term) && titleTokens.includes(term),
  );
  if (!model) return false;
  const missing = variantTokens.filter((term) => !tokenMatch(term, hayTokens));
  const acronym = missing[0];
  if (missing.length !== 1 || !acronym || !/^[a-z]{2,5}$/.test(acronym)) return false;
  if (!variant.split(/\s+/).includes(acronym.toUpperCase())) return false;
  return new URL(url).pathname.toLowerCase().split('/').includes(acronym);
}

export function titleKey(title: string): string {
  return tokenize(title.replace(/<[^>]+>/g, ' ')).join(' ');
}
