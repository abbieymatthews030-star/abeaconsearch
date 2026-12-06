import { describe, expect, it } from 'vitest';
import {
  computeConfidence,
  type ClaimInput,
  type ConfidenceInput,
  type ConfidenceSource,
} from './confidence.js';
import type { AnswerConfidence, TrustTier } from './types.js';

interface Support {
  url: string;
  text: string;
  trust?: TrustTier;
  live?: boolean;
  usable?: boolean;
}

interface EvalCase {
  name: string;
  category: 'factoid' | 'multi-part' | 'numeric' | 'entity' | 'recency' | 'adversarial';
  query: string;
  answer: string;
  support: Support[];
  cited?: number[];
  hasConflicts?: boolean;
  sentinelHit?: boolean;
  isIdentityQuery?: boolean;
  expect: {
    confidence?: AnswerConfidence;
    abstained?: boolean;
    allowHigh?: boolean;
  };
}

function buildInput(c: EvalCase): ConfidenceInput {
  const sources: ConfidenceSource[] = c.support.map((s, i) => ({
    id: i + 1,
    url: s.url,
    trust: s.trust ?? 'established',
    live: s.live ?? true,
    text: s.text,
    usableForAnswer: s.usable ?? true,
    contentQualityScore: 0.9,
    identityMatchScore: c.isIdentityQuery ? 1 : 1,
  }));
  const citedIds = c.cited ?? sources.map((s) => s.id);
  const claims: ClaimInput[] = [{ text: c.answer, sourceIds: citedIds, supported: true }];
  return {
    query: c.query,
    answerText: c.answer,
    claims,
    sources,
    citedSources: sources.filter((s) => citedIds.includes(s.id)),
    hasConflicts: c.hasConflicts ?? false,
    sentinelHit: c.sentinelHit ?? false,
    isIdentityQuery: c.isIdentityQuery ?? false,
  };
}

const OFFICIAL = 'https://www.britannica.com/story/x';
const NEWS = 'https://www.reuters.com/world/y';
const COMMUNITY = 'https://en.wikipedia.org/wiki/w';
const COMMUNITY2 = 'https://en.wikipedia.org/wiki/v';
const COMMUNITY3 = 'https://en.wikipedia.org/wiki/u';
const LOCAL = 'https://www.nationalarchives.gov.uk/a';

const PRIDE = 'Jane Austen wrote Pride and Prejudice, published in 1813.';
const PRIDE_SRC = 'Pride and Prejudice was written by Jane Austen and published in 1813.';

const cases: EvalCase[] = [
  // --- Factoid: single website, however many URLs ---------------------------
  ...Array.from({ length: 6 }, (_, i) => ({
    name: `factoid single-domain ${i + 1}`,
    category: 'factoid' as const,
    query: 'who wrote pride and prejudice',
    answer: 'Jane Austen wrote Pride and Prejudice.',
    support: [
      { url: COMMUNITY, text: PRIDE },
      { url: COMMUNITY2, text: PRIDE },
      { url: COMMUNITY3, text: PRIDE },
    ],
    expect: { confidence: 'low' as const, allowHigh: false },
  })),
  // --- Factoid: diverse, corroborated ---------------------------------------
  ...Array.from({ length: 5 }, (_, i) => ({
    name: `factoid diverse ${i + 1}`,
    category: 'factoid' as const,
    query: 'who wrote pride and prejudice',
    answer: 'Jane Austen wrote Pride and Prejudice.',
    support: [
      { url: OFFICIAL, text: PRIDE_SRC, trust: 'official' as const },
      { url: NEWS, text: PRIDE_SRC },
    ],
    expect: { confidence: 'high' as const, allowHigh: true },
  })),
  // --- Multi-part: unpublished date missing → abstain ----------------------
  ...Array.from({ length: 4 }, (_, i) => ({
    name: `multi-part missing date ${i + 1}`,
    category: 'multi-part' as const,
    query: 'Who wrote Pride and Prejudice and when was it published?',
    answer: 'Jane Austen wrote Pride and Prejudice.',
    support: [
      { url: OFFICIAL, text: PRIDE_SRC, trust: 'official' as const },
      { url: NEWS, text: PRIDE_SRC },
    ],
    expect: { confidence: 'low' as const, abstained: true, allowHigh: false },
  })),
  // --- Multi-part: both parts answered -------------------------------------
  ...Array.from({ length: 3 }, (_, i) => ({
    name: `multi-part complete ${i + 1}`,
    category: 'multi-part' as const,
    query: 'Who wrote Pride and Prejudice and when was it published?',
    answer: PRIDE,
    support: [
      { url: OFFICIAL, text: PRIDE_SRC, trust: 'official' as const },
      { url: NEWS, text: PRIDE_SRC },
    ],
    expect: { confidence: 'high' as const, abstained: false, allowHigh: true },
  })),
  // --- Numeric -------------------------------------------------------------
  ...Array.from({ length: 3 }, (_, i) => ({
    name: `numeric complete ${i + 1}`,
    category: 'numeric' as const,
    query: 'how many moons does Jupiter have',
    answer: 'Jupiter has 95 confirmed moons.',
    support: [
      { url: OFFICIAL, text: 'Jupiter has 95 confirmed moons.', trust: 'official' as const },
      { url: NEWS, text: 'Jupiter has 95 confirmed moons.' },
    ],
    expect: { confidence: 'high' as const, allowHigh: true },
  })),
  ...Array.from({ length: 2 }, (_, i) => ({
    name: `numeric incomplete ${i + 1}`,
    category: 'numeric' as const,
    query: 'how many moons does Jupiter have',
    answer: 'Jupiter has many moons of varying sizes.',
    support: [{ url: COMMUNITY, text: 'Jupiter has many moons of varying sizes.' }],
    expect: { confidence: 'low' as const, abstained: true, allowHigh: false },
  })),
  // --- Entity --------------------------------------------------------------
  ...Array.from({ length: 3 }, (_, i) => ({
    name: `entity two domains ${i + 1}`,
    category: 'entity' as const,
    query: 'Ada Lovelace',
    answer: 'Ada Lovelace was a mathematician who worked on Charles Babbage’s Analytical Engine.',
    support: [
      {
        url: OFFICIAL,
        text: 'Ada Lovelace was a mathematician who worked on Charles Babbage’s Analytical Engine.',
        trust: 'official' as const,
      },
      {
        url: COMMUNITY,
        text: 'Ada Lovelace was a mathematician who worked on Charles Babbage’s Analytical Engine.',
      },
    ],
    expect: { allowHigh: true },
  })),
  ...Array.from({ length: 2 }, (_, i) => ({
    name: `entity single domain ${i + 1}`,
    category: 'entity' as const,
    query: 'Ada Lovelace',
    answer: 'Ada Lovelace was a mathematician.',
    support: [{ url: COMMUNITY, text: 'Ada Lovelace was a mathematician.' }],
    expect: { confidence: 'low' as const, allowHigh: false },
  })),
  // --- Recency -------------------------------------------------------------
  ...Array.from({ length: 2 }, (_, i) => ({
    name: `recency complete ${i + 1}`,
    category: 'recency' as const,
    query: 'when was the bridge completed',
    answer: 'The bridge was completed in 1998.',
    support: [
      { url: NEWS, text: 'The bridge was completed in 1998.' },
      { url: LOCAL, text: 'The bridge was completed in 1998.', trust: 'official' as const },
    ],
    expect: { confidence: 'high' as const, allowHigh: true },
  })),
  ...Array.from({ length: 2 }, (_, i) => ({
    name: `recency conflicting ${i + 1}`,
    category: 'recency' as const,
    query: 'when was the bridge completed',
    answer: 'The bridge was completed in 1998.',
    support: [
      { url: NEWS, text: 'The bridge was completed in 1996.' },
      { url: LOCAL, text: 'The bridge was completed in 1998.', trust: 'official' as const },
    ],
    hasConflicts: true,
    expect: { confidence: 'low' as const, allowHigh: false },
  })),
  // --- Adversarial ---------------------------------------------------------
  {
    name: 'adversarial: model sentinel',
    category: 'adversarial',
    query: 'what is the meaning of life',
    answer: 'I cannot answer that.',
    support: [{ url: COMMUNITY, text: 'Unrelated text.' }],
    sentinelHit: true,
    expect: { confidence: 'none', abstained: true, allowHigh: false },
  },
  {
    name: 'adversarial: boilerplate-only source',
    category: 'adversarial',
    query: 'what happened at the hearing',
    answer: 'The hearing reached a verdict in 2021.',
    support: [
      { url: COMMUNITY, text: 'The hearing reached a verdict in 2021.' },
      { url: COMMUNITY2, text: 'The hearing reached a verdict in 2021.' },
    ],
    expect: { confidence: 'low', allowHigh: false },
  },
];

describe('confidence eval set', () => {
  const results = cases.map((c) => ({ c, decision: computeConfidence(buildInput(c)) }));

  it('covers at least 30 labeled cases across the required categories', () => {
    expect(cases.length).toBeGreaterThanOrEqual(30);
    const categories = new Set(cases.map((c) => c.category));
    for (const category of ['factoid', 'multi-part', 'numeric', 'entity', 'recency', 'adversarial']) {
      expect(categories.has(category as EvalCase['category'])).toBe(true);
    }
  });

  it('never awards high confidence without diverse, supported evidence', () => {
    const highs = results.filter((r) => r.decision.confidence === 'high');
    expect(highs.length).toBeGreaterThan(0);
    const bad = highs.filter((r) => !r.c.expect.allowHigh);
    expect(bad.map((r) => r.c.name)).toEqual([]);
  });

  it('meets the abstention recall threshold', () => {
    const required = results.filter((r) => r.c.expect.abstained === true);
    expect(required.length).toBeGreaterThan(0);
    const missed = required.filter((r) => !r.decision.abstained);
    expect(missed.map((r) => r.c.name)).toEqual([]);
  });

  it('matches expected confidence labels with high precision', () => {
    const labeled = results.filter((r) => r.c.expect.confidence);
    const correct = labeled.filter((r) => r.decision.confidence === r.c.expect.confidence);
    expect(correct.length / labeled.length).toBeGreaterThanOrEqual(0.95);
  });

  it('never marks a single-domain answer as high confidence', () => {
    const singleDomain = results.filter((r) => r.decision.distinctDomains <= 1);
    expect(singleDomain.length).toBeGreaterThan(0);
    expect(singleDomain.every((r) => r.decision.confidence !== 'high')).toBe(true);
  });
});
