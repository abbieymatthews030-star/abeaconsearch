import { describe, expect, it } from 'vitest';
import {
  computeConfidence,
  extractQuestionParts,
  registrableDomain,
  type ClaimInput,
  type ConfidenceSource,
} from './confidence.js';

const src = (
  id: number,
  url: string,
  overrides: Partial<ConfidenceSource> = {},
): ConfidenceSource => ({
  id,
  url,
  trust: 'established',
  live: true,
  text: '',
  usableForAnswer: true,
  contentQualityScore: 0.9,
  identityMatchScore: 1,
  ...overrides,
});

const claim = (text: string, sourceIds: number[]): ClaimInput => ({
  text,
  sourceIds,
  supported: true,
});

describe('registrableDomain', () => {
  it('reduces URLs to one site even across subdomains', () => {
    expect(registrableDomain('https://en.wikipedia.org/wiki/Pride_and_Prejudice')).toBe(
      'wikipedia.org',
    );
    expect(registrableDomain('https://news.bbc.co.uk/a')).toBe('bbc.co.uk');
    expect(registrableDomain('https://www.smh.com.au/a')).toBe('smh.com.au');
    expect(registrableDomain('http://2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion/')).toContain(
      '.onion',
    );
    expect(registrableDomain(undefined)).toBeNull();
  });
});

describe('extractQuestionParts', () => {
  it('extracts every checkable part of a multi-part question', () => {
    const parts = extractQuestionParts(
      'Who wrote Pride and Prejudice and when was it published?',
    ).map((p) => p.kind);
    expect(parts).toContain('person');
    expect(parts).toContain('date');
  });
});

describe('computeConfidence', () => {
  it('never awards high confidence to several URLs on one site', () => {
    const sources = [
      src(1, 'https://en.wikipedia.org/wiki/A', { text: 'Jane Austen wrote Pride and Prejudice.' }),
      src(2, 'https://en.wikipedia.org/wiki/B', { text: 'Jane Austen wrote Pride and Prejudice.' }),
      src(3, 'https://en.wikipedia.org/wiki/C', { text: 'Jane Austen wrote Pride and Prejudice.' }),
    ];
    const decision = computeConfidence({
      query: 'who wrote pride and prejudice',
      answerText: 'Jane Austen wrote Pride and Prejudice.',
      claims: [claim('Jane Austen wrote Pride and Prejudice.', [1])],
      sources,
      citedSources: sources,
      hasConflicts: false,
      sentinelHit: false,
      isIdentityQuery: false,
    });
    expect(decision.confidence).not.toBe('high');
    expect(decision.distinctDomains).toBe(1);
    expect(decision.reason).toContain('single website');
  });

  it('abstains when a requested part of the question is missing', () => {
    const sources = [
      src(1, 'https://britannica.com/x', { text: 'Jane Austen wrote Pride and Prejudice.' }),
      src(2, 'https://reuters.com/y', { text: 'Jane Austen wrote Pride and Prejudice.' }),
    ];
    const decision = computeConfidence({
      query: 'Who wrote Pride and Prejudice and when was it published?',
      answerText: 'Jane Austen wrote Pride and Prejudice.',
      claims: [claim('Jane Austen wrote Pride and Prejudice.', [1, 2])],
      sources,
      citedSources: sources,
      hasConflicts: false,
      sentinelHit: false,
      isIdentityQuery: false,
    });
    expect(decision.answerComplete).toBe(false);
    expect(decision.abstained).toBe(true);
    expect(decision.confidence).toBe('low');
    expect(decision.missingParts).toContain('the date or year');
  });

  it('awards high confidence only with diverse, corroborated, complete evidence', () => {
    const sources = [
      src(1, 'https://britannica.com/x', {
        trust: 'official',
        text: 'Jane Austen wrote Pride and Prejudice, published in 1813.',
      }),
      src(2, 'https://reuters.com/y', {
        text: 'Pride and Prejudice by Jane Austen was published in 1813.',
      }),
    ];
    const decision = computeConfidence({
      query: 'Who wrote Pride and Prejudice and when was it published?',
      answerText: 'Jane Austen wrote Pride and Prejudice, published in 1813.',
      claims: [claim('Jane Austen wrote Pride and Prejudice, published in 1813.', [1, 2])],
      sources,
      citedSources: sources,
      hasConflicts: false,
      sentinelHit: false,
      isIdentityQuery: false,
    });
    expect(decision.confidence).toBe('high');
    expect(decision.abstained).toBe(false);
    expect(decision.distinctDomains).toBe(2);
  });

  it('abstains when nothing is supported', () => {
    const sources = [src(1, 'https://example.com/a')];
    const decision = computeConfidence({
      query: 'what is x',
      answerText: 'Unknown.',
      claims: [],
      sources,
      citedSources: [],
      hasConflicts: false,
      sentinelHit: false,
      isIdentityQuery: false,
    });
    expect(decision.confidence).toBe('none');
    expect(decision.abstained).toBe(true);
  });

  it('downgrades on conflicting sources', () => {
    const sources = [src(1, 'https://a.com/x'), src(2, 'https://b.com/y')];
    const decision = computeConfidence({
      query: 'when was it built',
      answerText: 'It was built in 1998.',
      claims: [claim('It was built in 1998.', [1])],
      sources,
      citedSources: sources,
      hasConflicts: true,
      sentinelHit: false,
      isIdentityQuery: false,
    });
    expect(decision.confidence).toBe('low');
    expect(decision.reason).toContain('disagree');
  });
});
