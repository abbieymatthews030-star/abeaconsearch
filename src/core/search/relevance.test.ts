import { describe, expect, it } from 'vitest';
import { assessLocalHit, scoreMatch, significantTokens, webHitIsRelevant } from './relevance.js';

describe('search relevance', () => {
  it('keeps short technical terms and acronyms searchable', () => {
    expect(significantTokens('AI and C++')).toEqual(['ai', 'c']);
    expect(significantTokens('to be')).toEqual(['to', 'be']);
    expect(
      assessLocalHit(
        'AI',
        { title: 'AI systems', body: 'Artificial intelligence systems', tags: [] },
        { fuzzy: true, prefix: true, intent: 'general' },
      ).ok,
    ).toBe(true);
    expect(webHitIsRelevant('C++', 'C++', 'C++ programming', 'A language overview')).toBe(true);
  });

  it('ranks exact and nearby title matches above scattered body-only matches', () => {
    const close = scoreMatch('climate change effects', 'Climate change effects', '');
    const scattered = scoreMatch(
      'climate change effects',
      'A general overview',
      'Climate, technology, policy, and the long-term effects of warming.',
    );

    expect(close).toBeGreaterThan(scattered);
  });
});
