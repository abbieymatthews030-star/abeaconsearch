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

it('accepts a manufacturer directory only with a matching model in the title', () => {
  const q = 'pinout for a DEC LK201 keyboard';
  const matches = (url: string, title = 'LK201 Interface') =>
    webHitIsRelevant(q, q, title, 'Keyboard connector pinout', url);
  expect(matches('https://example.org/DEC/lk201.html')).toBe(true);
  expect(matches('https://example.org/docs/?q=DEC')).toBe(false);
  expect(matches('https://example.org/DEC/lk201.html', 'LK202 Interface')).toBe(false);
});
