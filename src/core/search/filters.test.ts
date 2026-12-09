import { describe, expect, it } from 'vitest';
import { searchQuerySchema } from '../types.js';
import {
  inferFileType,
  inferRegion,
  normalizeLanguage,
  passesResultFilters,
} from './filters.js';

describe('search result filters', () => {
  it('infers file, region, and base language metadata', () => {
    expect(inferFileType('https://example.gov/report.PDF')).toBe('pdf');
    expect(inferFileType('https://example.gov/page')).toBeUndefined();
    expect(inferRegion('https://www.example.co.uk/report.pdf')).toBe('GB');
    expect(inferRegion('https://example.com/report')).toBeUndefined();
    expect(normalizeLanguage('EN-us')).toBe('en');
  });

  it('requires dates and files when those strict filters are selected', () => {
    const now = new Date('2026-12-08T12:00:00Z');
    const dated = {
      url: 'https://example.gov/report.pdf',
      publishedAt: '2026-12-05',
      fileType: 'pdf',
    };
    expect(
      passesResultFilters(
        dated,
        {
          dateFrom: '2026-12-01',
          dateTo: '2026-12-08',
          fileType: 'pdf',
          recency: 'week',
        },
        now,
      ),
    ).toBe(true);
    expect(
      passesResultFilters(
        { ...dated, publishedAt: undefined },
        { dateFrom: '2026-12-01' },
        now,
      ),
    ).toBe(false);
    expect(passesResultFilters(dated, { fileType: 'docx' }, now)).toBe(false);
  });

  it('uses locale metadata when supplied and preserves unknown-locale sources', () => {
    expect(
      passesResultFilters(
        { language: 'fr-FR', region: 'FR' },
        { language: 'en', region: 'GB' },
      ),
    ).toBe(false);
    expect(passesResultFilters({}, { language: 'en', region: 'GB' })).toBe(true);
  });

  it('validates API filter values', () => {
    expect(
      searchQuerySchema.parse({
        q: 'report',
        dateFrom: '2026-12-01',
        language: 'EN-us',
        region: 'gb',
        fileType: 'PDF',
        recency: 'month',
      }),
    ).toMatchObject({
      language: 'en-us',
      region: 'GB',
      fileType: 'pdf',
      recency: 'month',
    });
    expect(() =>
      searchQuerySchema.parse({ q: 'report', dateFrom: '12/01/2026' }),
    ).toThrow();
    expect(() =>
      searchQuerySchema.parse({ q: 'report', dateTo: '2026-02-31' }),
    ).toThrow();
  });
});
