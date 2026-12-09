import {
  classifySourceType,
  isIndieDomain,
  isSeoMegaDomain,
  type SourceType,
} from './source-type.js';
import type { DisplayHit, SearchIntent, SearchMode } from './types.js';

export interface RankableHit {
  hit: DisplayHit;
  plainTitle: string;
  domain?: string;
  /** ISO date when known (index updatedAt, archive capture year, etc.). */
  publishedAt?: string;
}

export interface RerankedHit extends RankableHit {
  hit: DisplayHit & {
    sourceType: SourceType;
    rankReasons: string[];
    score: number;
  };
}

function yearOf(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const match = /^(\d{4})/.exec(value);
  if (!match?.[1]) return undefined;
  const year = Number(match[1]);
  return Number.isFinite(year) && year >= 1990 && year <= 2100 ? year : undefined;
}

function ageBonus(
  publishedAt: string | undefined,
  nowYear: number,
): { bonus: number; reason?: string } {
  const year = yearOf(publishedAt);
  if (year == null) return { bonus: 0 };
  const age = nowYear - year;
  if (age >= 10) return { bonus: 0.85, reason: `older page (${year}) boosted` };
  if (age >= 5) return { bonus: 0.45, reason: `older page (${year}) boosted` };
  if (age >= 2) return { bonus: 0.15, reason: `established page (${year})` };
  return { bonus: 0 };
}

const RECENCY_QUERY_RE =
  /\b(today|latest|breaking|live now|recent|current|updated|update|news|score|weather|stock price)\b/i;

function freshnessBonus(
  publishedAt: string | undefined,
  query: string,
  intent: SearchIntent,
  now: Date,
): { bonus: number; reason?: string } {
  const currentYearMention = /\b(20\d{2})\b/.exec(query);
  const mentionsCurrentYear =
    intent === 'question' &&
    currentYearMention != null &&
    Number(currentYearMention[1]) >= now.getUTCFullYear() - 1;
  if (!publishedAt || (!RECENCY_QUERY_RE.test(query) && !mentionsCurrentYear)) {
    return { bonus: 0 };
  }
  const published = new Date(publishedAt);
  const ageMs = now.getTime() - published.getTime();
  if (!Number.isFinite(ageMs)) return { bonus: 0 };
  if (ageMs < 0) return { bonus: -0.1, reason: 'future-dated source' };
  const days = ageMs / 86_400_000;
  if (days <= 2) return { bonus: 1.1, reason: 'very recent source' };
  if (days <= 7) return { bonus: 0.8, reason: 'recent source' };
  if (days <= 30) return { bonus: 0.45, reason: 'recent source' };
  if (days <= 90) return { bonus: 0.15, reason: 'relatively recent source' };
  if (days >= 365) return { bonus: -0.2, reason: 'stale for a time-sensitive query' };
  return { bonus: 0 };
}

function typeBonus(type: SourceType): { bonus: number; reason: string } {
  switch (type) {
    case 'official':
      return { bonus: 1.6, reason: 'official / primary source' };
    case 'academic':
      return { bonus: 1.35, reason: 'academic / primary document' };
    case 'archive':
      return { bonus: 0.9, reason: 'archive capture' };
    case 'forum':
      return { bonus: 0.55, reason: 'forum / community discussion' };
    case 'blog':
      return { bonus: 0.35, reason: 'independent / blog source' };
    case 'news':
      return { bonus: 0.05, reason: 'news source' };
  }
}

/**
 * Re-score merged hits so indie domains, primary sources, archives and older
 * pages are not drowned by large SEO properties. Every adjustment is recorded
 * in `rankReasons` for the UI. Starts from the existing lexical score so
 * domain quality is not double-counted.
 */
export function rerankHits(
  items: RankableHit[],
  query: string,
  options: { now?: Date; mode?: SearchMode; intent?: SearchIntent } = {},
): RerankedHit[] {
  const now = options.now ?? new Date();
  const mode = options.mode ?? 'deep';
  const ranked: RerankedHit[] = items.map((item) => {
    const sourceType = classifySourceType({
      url: item.hit.url,
      domain: item.domain ?? item.hit.domain,
      provider: item.hit.provider,
    });
    const reasons: string[] = [];
    let score = item.hit.score;

    const domain = item.domain ?? item.hit.domain;
    if (mode === 'deep') {
      const typed = typeBonus(sourceType);
      score += typed.bonus;
      reasons.push(typed.reason);
      if (isIndieDomain(domain)) {
        score += 0.55;
        reasons.push('small / independent domain');
      }
      if (isSeoMegaDomain(domain)) {
        score -= 1.15;
        reasons.push('large SEO site demoted');
      }
    }

    if (item.hit.origin === 'index' && mode === 'deep') {
      score += 0.25;
      reasons.push('local index');
    }

    const freshness = freshnessBonus(
      item.publishedAt ?? item.hit.updatedAt,
      query,
      options.intent ?? 'general',
      now,
    );
    score += freshness.bonus;
    if (freshness.reason) reasons.push(freshness.reason);

    if (mode === 'deep' && !freshness.reason) {
      const age = ageBonus(item.publishedAt ?? item.hit.updatedAt, now.getUTCFullYear());
      score += age.bonus;
      if (age.reason) reasons.push(age.reason);
    }

    const nextHit: DisplayHit & { sourceType: SourceType; rankReasons: string[]; score: number } = {
      ...item.hit,
      sourceType,
      rankReasons: reasons,
      score: Number(score.toFixed(4)),
    };
    return {
      ...item,
      hit: nextHit,
    };
  });

  ranked.sort((a, b) => b.hit.score - a.hit.score);
  return ranked;
}

/**
 * Interleave score-ordered results by domain while preserving each domain's
 * internal order. This reduces repeated-domain clusters without duplicating
 * URL-title deduplication.
 */
export function diversifyByDomain<T extends { domain?: string }>(items: T[]): T[] {
  const buckets = new Map<string, T[]>();
  const unscoped: T[] = [];
  for (const item of items) {
    if (!item.domain) {
      unscoped.push(item);
      continue;
    }
    const key = item.domain.toLowerCase();
    const bucket = buckets.get(key) ?? [];
    bucket.push(item);
    buckets.set(key, bucket);
  }

  const ordered: T[] = [];
  const queue = [...buckets.values()];
  if (unscoped.length > 0) queue.push(unscoped);
  while (queue.some((bucket) => bucket.length > 0)) {
    for (const bucket of queue) {
      const next = bucket.shift();
      if (next) ordered.push(next);
    }
  }
  return ordered;
}
