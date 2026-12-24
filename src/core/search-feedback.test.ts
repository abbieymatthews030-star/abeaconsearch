import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AU_REGO, PPSR, canSubmit, unavailableSources } from '../../web/src/search-feedback.js';

describe('search feedback', () => {
  it('blocks duplicate submits until settlement but accepts edits and retries', () => {
    expect(canSubmit('  ', null)).toBe(false);
    expect(canSubmit(' cats ', 'cats')).toBe(false);
    expect(canSubmit('dogs', 'cats')).toBe(true);
    expect(canSubmit('cats', null)).toBe(true);
  });

  it('names affected external sources once and omits idle and successful sources', () => {
    const statuses = [
      'error',
      'failed',
      'rate_limited',
      'partial',
      'disabled',
      'ok',
      'skipped',
      'not_configured',
    ] as const;
    const items = statuses.map((status, i) => ({ id: String(i), label: 'Source ' + i, status }));
    expect(
      unavailableSources([
        ...items,
        ...items,
        { id: 'local_index', label: 'Local', status: 'error' },
      ]),
    ).toBe('Source 0, Source 1, Source 2, Source 3, Source 4');
    expect(unavailableSources([])).toBe('');
  });

  it('offers all eight registries and PPSR without query strings or referrers', () => {
    expect(Object.keys(AU_REGO)).toEqual(['ACT', 'NSW', 'NT', 'QLD', 'SA', 'TAS', 'VIC', 'WA']);
    for (const url of [...Object.values(AU_REGO), PPSR]) {
      expect(url).toMatch(/^https:\/\/[a-z.]+\.(gov|vic)\.au\/[^?#]+$/);
    }
    const app = readFileSync('web/src/App.tsx', 'utf8');
    const links = app.slice(
      app.indexOf("report.country.code === 'AU'"),
      app.indexOf('className="plate__sources"'),
    );
    expect(links.match(/rel="noopener noreferrer"/g)).toHaveLength(2);
    expect(links).toContain('href={url}');
    expect(links).toContain('href={PPSR}');
  });

  it('uses saved theme before boot and animates only when motion is allowed', () => {
    const html = readFileSync('web/index.html', 'utf8');
    expect(html.indexOf('theme-init.js')).toBeLessThan(html.indexOf('class="beacon-boot"'));
    expect(html).toContain('html:not([data-theme]) .beacon-boot');
    expect(html).toContain('html[data-theme="dark"] .beacon-boot');
    expect(html).toContain('prefers-reduced-motion: no-preference');
    expect(html).toContain('class="beacon-boot" role="status"');
  });
});
