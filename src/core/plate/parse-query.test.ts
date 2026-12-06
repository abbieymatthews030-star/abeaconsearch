import { describe, expect, it } from 'vitest';
import { parsePlateQuery } from './parse-query.js';

describe('parsePlateQuery', () => {
  it('joins two tokens when they form a plausible mark', () => {
    expect(parsePlateQuery('AB12 CDE')).toEqual({ value: 'AB12CDE', ambiguous: false });
    expect(parsePlateQuery('ab12-cde')).toEqual({ value: 'AB12CDE', ambiguous: false });
  });

  it('keeps invalid-but-plausible marks intact so the checker can explain them', () => {
    expect(parsePlateQuery('AB12 CDZ')).toEqual({ value: 'AB12CDZ', ambiguous: false });
  });

  it('ignores trailing words and flags them', () => {
    const parsed = parsePlateQuery('ABC123 victoria');
    expect(parsed?.value).toBe('ABC123');
    expect(parsed?.ambiguous).toBe(true);
  });

  it('flags trailing words after a two-token mark', () => {
    const parsed = parsePlateQuery('AB12 CDE extra');
    expect(parsed?.value).toBe('AB12CDE');
    expect(parsed?.ambiguous).toBe(true);
  });

  it('returns null when there is nothing plate-shaped', () => {
    expect(parsePlateQuery('')).toBeNull();
    expect(parsePlateQuery('   ')).toBeNull();
  });
});
