import {
  COUNTRY_DEFINITIONS,
  DEFAULT_COUNTRY_CODE,
  normalizeCountryCode,
} from './countries/index.js';
import { parsePlateQuery } from './parse-query.js';

export interface BarePlateMatch {
  /** Normalized registration mark (letters/digits only, upper-case). */
  value: string;
  /** ISO country code of the best-matching format. */
  country: string;
  /** True when extra words were present and ignored. */
  ambiguous?: boolean;
  /** Human-readable explanation of `ambiguous`. */
  note?: string;
}

/**
 * Formats whose patterns are loose enough to match everyday letter/number
 * tokens (catch-all and short dateless-style series). A bare query is
 * auto-routed to the plate checker on a structured format match, or on a loose
 * match long enough to be unlikely as an ordinary term.
 */
const LOOSE_FORMATS = new Set([
  'dateless',
  'northern-ireland',
  'ie-legacy',
  'ie-zz',
  'us-general',
  'ca-general',
  'au-general',
  'nz-personalised',
  'za-general',
  'jp-general',
  'kr-general',
]);

/**
 * Tiebreak order when several countries' structured formats accept the same
 * mark — roughly by how common the format is on the road. Unlisted countries
 * rank after these, in catalog order.
 */
const COUNTRY_PRIORITY = [
  'GB',
  'DE',
  'FR',
  'IT',
  'ES',
  'NL',
  'PL',
  'BE',
  'PT',
  'IE',
  'AT',
  'CH',
  'SE',
  'NO',
  'DK',
  'FI',
  'CZ',
  'US',
  'CA',
  'AU',
  'NZ',
  'JP',
];

/** Plate-shaped technical tokens that are never registration marks. */
const NOT_A_PLATE = new Set([
  'IPV4',
  'IPV6',
  'UTF8',
  'UTF16',
  'UTF32',
  'H264',
  'H265',
  'HEVC',
  'HTTP2',
  'HTTP3',
  'COVID19',
  'WEB2',
  'WEB3',
  'CSS3',
  'PHP5',
  'PHP7',
  'PHP8',
  'WIN10',
  'WIN11',
]);

/** "WORD + digits" (AREA51, CATCH22) — the classic shape of a term, not a plate. */
const WORD_THEN_DIGITS_RE = /^[A-Z]{4,}[0-9]{1,4}$/;
/** "digits + WORD" (7ELEVEN) — same idea, reversed. */
const DIGITS_THEN_WORD_RE = /^[0-9]{1,4}[A-Z]{4,}$/;

function priorityOf(code: string): number {
  const index = COUNTRY_PRIORITY.indexOf(code);
  return index === -1 ? COUNTRY_PRIORITY.length : index;
}

/**
 * Detect a registration mark typed without the "plate" prefix. Deliberately
 * conservative so ordinary queries never turn into plate cards:
 *
 * - one token, or two tokens joined only when one of them already mixes
 *   letters and digits ("AB12 CDE", "ABC 12D") — never two plain words
 *   ("route 66");
 * - the mark is 4–8 chars and mixes letters with digits;
 * - "word + number" shapes (AREA51, IPHONE16) and known technical tokens are
 *   rejected unless the caller's own region accepts the mark;
 * - at least one country's format table must accept the mark; structured
 *   formats beat catch-all ones, and ties break by the caller's region hint,
 *   then the default country, then COUNTRY_PRIORITY.
 */
export function detectBarePlate(raw: string, preferredCountry?: string): BarePlateMatch | null {
  const q = raw.trim();
  if (!q || q.includes('?')) return null;
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 2) return null;
  if (tokens.length === 2) {
    // Join two tokens into one mark only when one already mixes letters and
    // digits ("AB12 CDE") and the other is a short letter group ("CDE", never
    // a plain word like "news" in "f1 news").
    if (!tokens.some((token) => /[A-Za-z]/.test(token) && /[0-9]/.test(token))) return null;
    if (tokens.some((token) => /^[A-Za-z]{4,}$/.test(token))) return null;
  }

  const parsed = parsePlateQuery(q);
  if (!parsed) return null;
  const mark = parsed.value;
  if (mark.length < 4 || mark.length > 10) return null;
  if (!/[A-Z]/.test(mark) || !/[0-9]/.test(mark)) return null;
  if (NOT_A_PLATE.has(mark)) return null;

  const matches = COUNTRY_DEFINITIONS.map((country) => ({
    code: country.code,
    result: country.classify(mark),
  })).filter((match) => match.result.valid);
  if (matches.length === 0) return null;

  const hint = normalizeCountryCode(preferredCountry);
  const hintMatch = hint ? matches.find((match) => match.code === hint) : undefined;

  // Term-shaped marks ("word + number") are only trusted when the caller's own
  // region says the mark is a plausible plate there.
  if ((WORD_THEN_DIGITS_RE.test(mark) || DIGITS_THEN_WORD_RE.test(mark)) && !hintMatch) {
    return null;
  }

  const structured = matches.filter((match) => !LOOSE_FORMATS.has(match.result.format));

  // A two-token query ("f1 news", "abc 123") only joins into a mark when a
  // structured format accepts it — catch-all formats would join any two words.
  if (tokens.length === 2 && structured.length === 0 && !hintMatch) return null;

  const pool = structured.length > 0 ? structured : mark.length >= 5 || hintMatch ? matches : [];
  if (pool.length === 0) return null;

  // The caller's own region wins outright: someone who told Beacon their
  // country gets their country's reading of an ambiguous mark.
  const chosen =
    hintMatch ??
    pool.find((match) => match.code === DEFAULT_COUNTRY_CODE) ??
    [...pool].sort((a, b) => priorityOf(a.code) - priorityOf(b.code))[0]!;
  return {
    value: mark,
    country: chosen.code,
    ...(parsed.ambiguous ? { ambiguous: true, ...(parsed.note ? { note: parsed.note } : {}) } : {}),
  };
}
