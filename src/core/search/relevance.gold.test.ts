import { describe, expect, it } from 'vitest';
import type { SearchIntent } from './types.js';
import { assessLocalHit, scoreMatch, webHitIsRelevant } from './relevance.js';

interface Candidate {
  id: string;
  title: string;
  snippet: string;
  relevance: 0 | 1 | 2 | 3;
}

interface GoldCase {
  name: string;
  query: string;
  intent: SearchIntent;
  candidates: Candidate[];
  expectedTop: string[];
  minimumNdcgAt3: number;
}

const GOLD_CASES: GoldCase[] = [
  {
    name: 'common how-to query',
    query: 'reset router password',
    intent: 'question',
    candidates: [
      {
        id: 'official-guide',
        title: 'Reset router password — manufacturer support',
        snippet: 'Factory reset steps for a router password.',
        relevance: 3,
      },
      {
        id: 'community-guide',
        title: 'How I reset my router password',
        snippet: 'A community walkthrough for resetting a home router.',
        relevance: 2,
      },
      {
        id: 'router-shopping',
        title: 'Best routers for fast home Wi-Fi',
        snippet: 'Compare routers, range, and wireless performance.',
        relevance: 0,
      },
    ],
    expectedTop: ['official-guide'],
    minimumNdcgAt3: 0.98,
  },
  {
    name: 'ambiguous one-word query',
    query: 'jaguar',
    intent: 'general',
    candidates: [
      {
        id: 'jaguar-car',
        title: 'Jaguar cars and electric models',
        snippet: 'Current Jaguar vehicles and model information.',
        relevance: 3,
      },
      {
        id: 'jaguar-animal',
        title: 'Jaguar — animal facts',
        snippet: 'Habitat, range, and conservation of the jaguar.',
        relevance: 3,
      },
      {
        id: 'unrelated-language',
        title: 'Java developer jobs',
        snippet: 'Open software engineering roles.',
        relevance: 0,
      },
    ],
    expectedTop: ['jaguar-car', 'jaguar-animal'],
    minimumNdcgAt3: 0.98,
  },
  {
    name: 'local-place query',
    query: 'Coles New Town Hobart',
    intent: 'location',
    candidates: [
      {
        id: 'exact-store',
        title: 'Coles New Town, Hobart',
        snippet: 'Store hours and address for Coles New Town in Hobart.',
        relevance: 3,
      },
      {
        id: 'nearby-store',
        title: 'Coles stores in Hobart',
        snippet: 'New Town and nearby Hobart store locations.',
        relevance: 2,
      },
      {
        id: 'online-groceries',
        title: 'Coles online groceries',
        snippet: 'Delivery and pickup across Australia.',
        relevance: 0,
      },
    ],
    expectedTop: ['exact-store'],
    minimumNdcgAt3: 0.98,
  },
  {
    name: 'scholarly evidence query',
    query: 'CRISPR clinical trial evidence',
    intent: 'question',
    candidates: [
      {
        id: 'primary-paper',
        title: 'CRISPR clinical trial evidence and safety outcomes',
        snippet: 'Primary study reporting CRISPR clinical trial evidence.',
        relevance: 3,
      },
      {
        id: 'scholarly-review',
        title: 'Evidence review of CRISPR clinical trials',
        snippet: 'A systematic review of trial safety and efficacy.',
        relevance: 2,
      },
      {
        id: 'stock-news',
        title: 'CRISPR biotechnology stock forecast',
        snippet: 'Market commentary on gene-editing companies.',
        relevance: 0,
      },
    ],
    expectedTop: ['primary-paper'],
    minimumNdcgAt3: 0.98,
  },
  {
    name: 'current-events query',
    query: '2026 election latest results',
    intent: 'question',
    candidates: [
      {
        id: 'live-results',
        title: '2026 election latest results — live updates',
        snippet: 'Latest 2026 election results and vote counts.',
        relevance: 3,
      },
      {
        id: 'news-summary',
        title: '2026 election results summary',
        snippet: 'The latest election count reported by the election commission.',
        relevance: 2,
      },
      {
        id: 'old-archive',
        title: '2020 election results archive',
        snippet: 'Historical election results and archived coverage.',
        relevance: 0,
      },
    ],
    expectedTop: ['live-results'],
    minimumNdcgAt3: 0.98,
  },
];

function dcgAt3(candidates: Candidate[]): number {
  return candidates.slice(0, 3).reduce((score, candidate, index) => {
    return score + (2 ** candidate.relevance - 1) / Math.log2(index + 2);
  }, 0);
}

function ndcgAt3(candidates: Candidate[]): number {
  const ideal = [...candidates].sort((a, b) => b.relevance - a.relevance);
  const idealDcg = dcgAt3(ideal);
  return idealDcg === 0 ? 1 : dcgAt3(candidates) / idealDcg;
}

describe('gold-standard relevance cases', () => {
  it.each(GOLD_CASES)('$name ranks the labelled sources predictably', (gold) => {
    const ranked = gold.candidates
      .filter((candidate) =>
        webHitIsRelevant(gold.query, gold.query, candidate.title, candidate.snippet),
      )
      .map((candidate) => ({
        ...candidate,
        score: scoreMatch(gold.query, candidate.title, candidate.snippet),
      }))
      .sort((a, b) => b.score - a.score);

    expect(ranked[0]?.id, JSON.stringify(ranked)).toBe(gold.expectedTop[0]);
    expect(ranked.slice(0, gold.expectedTop.length).map((hit) => hit.id)).toEqual(
      expect.arrayContaining(gold.expectedTop),
    );
    expect(ndcgAt3(ranked)).toBeGreaterThanOrEqual(gold.minimumNdcgAt3);
  });

  it('keeps a matching local-index document and rejects partial place matches', () => {
    const relevant = assessLocalHit(
      'Coles New Town Hobart',
      {
        title: 'Coles New Town Hobart',
        body: 'Opening hours and directions for the New Town supermarket.',
        tags: ['local', 'hobart'],
      },
      { fuzzy: true, prefix: true, intent: 'location' },
    );
    const partial = assessLocalHit(
      'Coles New Town Hobart',
      {
        title: 'Coles online groceries',
        body: 'Delivery and pickup across Australia.',
        tags: ['shopping'],
      },
      { fuzzy: true, prefix: true, intent: 'location' },
    );

    expect(relevant.ok).toBe(true);
    expect(relevant.coverage).toBe(1);
    expect(partial.ok).toBe(false);
  });
});
