import { classifyPlate, normalizePlate } from './format.js';

export interface PlateQueryParse {
  /** Normalized registration mark (letters/digits only, upper-case). */
  value: string;
  /** True when extra words were present and ignored, or the input is otherwise ambiguous. */
  ambiguous: boolean;
  /** Human-readable hint shown by the UI when `ambiguous` is set. */
  note?: string;
}

/**
 * Parse the remainder of a "plate <...>" search query into one registration
 * mark. UK marks are commonly typed with a space ("AB12 CDE"), so the first
 * two tokens are joined when the result still fits a plate; trailing words
 * ("plate ABC123 victoria") are ignored but flagged as ambiguous rather than
 * silently producing a different mark than the user can see in the box.
 */
export function parsePlateQuery(raw: string): PlateQueryParse | null {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;

  const first = normalizePlate(tokens[0] ?? '');
  if (tokens.length > 1) {
    const joined = normalizePlate(`${tokens[0]} ${tokens[1]}`);
    // A short state hint can fit within the length limit of a single mark.
    const stateHint = first.length >= 5 && /^(NSW|VIC|QLD|SA|WA|TAS|ACT|NT)$/i.test(tokens[1]!);
    if (!stateHint && first.length > 0 && joined.length >= 2 && joined.length <= 8) {
      const trailing = tokens.slice(2);
      return {
        value: joined,
        ambiguous: trailing.length > 0,
        note:
          trailing.length > 0
            ? `ignored extra words after the registration mark: "${trailing.join(' ')}"`
            : undefined,
      };
    }
  }

  if (first.length < 2) return null;
  const rest = tokens.slice(1);
  if (rest.length === 0) return { value: first, ambiguous: false };

  // More than one token but the joined form is not a plausible mark — use the
  // first token (the same behaviour as before) and say what was dropped.
  const classification = classifyPlate(first);
  return {
    value: first,
    ambiguous: true,
    note: classification.valid
      ? `ignored extra words after the registration mark: "${rest.join(' ')}"`
      : `"${raw.trim()}" did not resolve to a single registration mark; checking "${first}"`,
  };
}
