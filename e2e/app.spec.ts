import { expect, test, type Page, type Route } from '@playwright/test';

function envelope(
  query: string,
  options: {
    titles?: string[];
    outcome?: 'results' | 'empty' | 'partial' | 'unconfigured' | 'error';
    diagnostics?: Array<Record<string, unknown>>;
  } = {},
) {
  const titles = options.titles ?? [`${query.toUpperCase()} RESULT`];
  const results = titles.map((title, index) => ({
    id: String(index + 1),
    title,
    snippet: 'Mocked snippet',
    url: `https://example.com/${encodeURIComponent(query)}/${index}`,
    domain: 'example.com',
    origin: 'web',
    provider: 'Mock',
    score: 1,
    tags: [],
  }));
  return {
    query,
    intent: 'general',
    outcome: options.outcome ?? 'results',
    synthesis: 'possible',
    mode: 'normal',
    local: {
      query,
      total: 0,
      limit: 10,
      offset: 0,
      tookMs: 1,
      hits: [],
      facets: { tags: {}, sources: {} },
    },
    results,
    total: results.length,
    tookMs: 42,
    attempted: ['Mock'],
    queriesTried: [query],
    diagnostics: options.diagnostics ?? [
      {
        id: 'mock',
        label: 'Mock',
        status: 'ok',
        detail: 'mocked response',
        missingEnv: [],
        tookMs: 12,
        resultCount: results.length,
      },
    ],
    actions: [],
    rewrites: [],
    sourceTypeFacets: {},
  };
}

async function fulfillJson(route: Route, body: unknown): Promise<void> {
  await route
    .fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    .catch(() => {
      /* the page may have aborted this request after a newer search started */
    });
}

async function submitSearch(page: Page, query: string): Promise<void> {
  await page.getByLabel('Search query').fill(query);
  await page.locator('button[type="submit"]').click();
}

test('deep links get page metadata, client navigation updates the URL, and unknown pages are HTML 404s', async ({
  page,
}) => {
  const about = await page.goto('/about');
  await expect(page).toHaveTitle('About Beacon Search');
  await expect(page.getByRole('heading', { name: 'About Beacon Search' })).toBeVisible();
  expect(about?.headers()['x-robots-tag']).toContain('noindex');
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);

  const robots = await page.request.get('/robots.txt');
  expect(await robots.text()).toContain('Disallow: /');
  expect(await robots.text()).not.toContain('Sitemap:');

  const siteNav = page.getByRole('navigation', { name: 'Site' });
  await siteNav.getByRole('button', { name: 'Privacy' }).click();
  await expect(page).toHaveURL(/\/privacy$/);
  await expect(page).toHaveTitle('Privacy · Beacon Search');
  await expect(page.getByRole('heading', { name: 'Query logging on abeaconsearch.com' })).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(/\/about$/);
  await expect(page).toHaveTitle('About Beacon Search');

  await siteNav.getByRole('button', { name: 'Search' }).click();
  await expect(page).toHaveURL(/\/search$/);
  await expect(page).toHaveTitle('Search · Beacon Search');

  const missing = await page.goto('/not-a-real-page');
  expect(missing?.status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();

  const api = await page.request.get('/api/not-a-real-page');
  expect(api.status()).toBe(404);
  expect((await api.json()).error).toBe('not_found');
});

test('settings health falls back to the public probe when admin diagnostics are locked', async ({
  page,
}) => {
  for (const path of ['/api/diagnostics', '/api/settings', '/api/providers']) {
    await page.route(`**${path}`, (route) =>
      route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"unauthorized"}' }),
    );
  }
  await page.goto('/settings');
  const searchApi = page.getByRole('listitem').filter({ hasText: 'Search API' });
  await expect(searchApi).toContainText('Healthy');
  await expect(searchApi).not.toContainText('Unreachable');
});

test('system health lives in Settings instead of the home footer', async ({ page }) => {
  await page.goto('/search');
  await expect(page.getByRole('contentinfo')).not.toContainText(/connected|index status/i);

  await page.getByRole('navigation', { name: 'Site' }).getByRole('button', { name: 'Settings' }).click();
  await expect(page.getByRole('heading', { name: 'System health' })).toBeVisible();
  await expect(page.locator('.health__foot')).toContainText(/\d+ sources? connected/);
});

test('the Images tab renders proxied thumbnails and credits the source', async ({ page }) => {
  await page.route('**/api/images?*', (route) =>
    fulfillJson(route, {
      query: 'beacon',
      limit: 30,
      offset: 0,
      total: 1,
      tookMs: 12,
      hits: [
        {
          id: 'wikimedia:1',
          title: 'Beacon at dusk',
          pageUrl: 'https://commons.wikimedia.org/wiki/File:Beacon.jpg',
          thumbnail: 'https://thumb.wikimedia.org/b.jpg',
          provider: 'wikimedia',
          width: 640,
          height: 480,
          license: 'CC BY-SA 4.0',
          creator: 'Alice',
        },
      ],
      providers: [
        { id: 'wikimedia', label: 'Wikimedia Commons', status: 'ok', count: 1, tookMs: 10 },
        { id: 'openverse', label: 'Openverse', status: 'ok', count: 0, tookMs: 9 },
      ],
    }),
  );
  const pixel = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64',
  );
  await page.route('**/api/images/proxy?*', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: pixel }),
  );

  await page.goto('/images');
  await expect(page).toHaveTitle('Images · Beacon Search');
  await page.getByLabel('Search images').fill('beacon');
  await page.getByText('Image filters', {exact:true}).click();
  await page.getByLabel('Creator').fill('Alice');
  await page.getByLabel('Min width (px)').fill('640');
  const request = page.waitForRequest(req => req.url().includes('/api/images?'));
  await page.locator('.images__form').getByRole('button', { name: 'Search' }).click();

  const item = page.getByRole('listitem').filter({ hasText: 'Beacon at dusk' });
  await expect(item).toBeVisible();
  const params = new URL((await request).url()).searchParams;
  expect(params.get('creator')).toBe('Alice');
  expect(params.get('minWidth')).toBe('640');
  await expect(item).toContainText('Alice');
  await expect(item).toContainText('640 &times; 480'.replace('&times;', '\u00d7'));
  await expect(item.locator('img')).toHaveAttribute('src', /\/api\/images\/proxy\?url=/);
  await expect(item).toContainText('Wikimedia Commons · CC BY-SA 4.0');
});

test('reset filters preserves the image query and applies defaults on resubmit', async ({ page }) => {
  const requests: URLSearchParams[] = [];
  await page.route('**/api/images?*', route => {
    const params = new URL(route.request().url()).searchParams;
    requests.push(params);
    return fulfillJson(route, {
      query: params.get('q'), limit: 30, offset: 0, total: 0, tookMs: 1,
      totalRelation: params.has('creator') ? 'exact' : 'estimate', hits: [], providers: [],
    });
  });
  await page.goto('/images');
  const form = page.locator('.images__form');
  const query = form.getByLabel('Search images');
  const search = form.getByRole('button', { name: 'Search' });
  await query.fill('coastal beacon');
  await form.getByText('Image filters', { exact: true }).click();
  const filters = {
    license: 'by', usageRights: 'commercial', safeSearch: 'true', creator: 'Alice',
    minWidth: '640', maxWidth: '1280', minHeight: '480', maxHeight: '960',
  };
  for (const [name, value] of Object.entries(filters)) {
    const control = form.locator('[name="' + name + '"]');
    if (['license', 'usageRights', 'safeSearch'].includes(name)) await control.selectOption(value);
    else await control.fill(value);
  }
  await search.click();
  await expect(page.locator('.images__meta')).toBeVisible();
  expect(Object.fromEntries(requests[0]!)).toEqual({ q: 'coastal beacon', limit: '30', ...filters });
  await form.getByRole('button', { name: 'Reset filters' }).click();
  await expect(query).toHaveValue('coastal beacon');
  for (const name of Object.keys(filters)) {
    await expect(form.locator('[name="' + name + '"]')).toHaveValue('');
  }
  expect(requests).toHaveLength(1);
  await search.click();
  await expect.poll(() => requests.length).toBe(2);
  expect(Object.fromEntries(requests[1]!)).toEqual({ q: 'coastal beacon', limit: '30' });
});

test('image paging uses submitted filters and resets on a new search', async ({ page }) => {
  const requests: URLSearchParams[] = [];
  await page.route('**/api/images?*', route => {
    const params = new URL(route.request().url()).searchParams;
    requests.push(params);
    const offset = Number(params.get('offset'));
    return fulfillJson(route, {
      query: 'beacon', limit: 30, offset, total: 31, totalRelation: 'lower-bound',
      nextOffset: offset ? undefined : 30, providers: [], tookMs: 1,
      hits: Array.from({ length: offset ? 1 : 30 }, (_, i) => ({
        id: String(offset + i), title: 'Image ' + (offset + i), provider: 'openverse',
        pageUrl: 'https://example.org/' + (offset + i),
        thumbnail: 'https://api.openverse.org/' + (offset + i),
      })),
    });
  });
  await page.route('**/api/images/proxy?*', route => route.fulfill({ status: 204 }));
  await page.goto('/images');
  await page.getByLabel('Search images').fill('beacon');
  await page.getByText('Image filters', { exact: true }).click();
  await page.getByLabel('Creator').fill('Alice');
  const search = page.locator('.images__form').getByRole('button', { name: 'Search' });
  await search.click();
  await expect(page.locator('.images__meta')).toContainText('at least 31');
  await page.getByLabel('Creator').fill('Bob');
  await page.getByRole('button', { name: 'Load more images' }).click();
  await expect(page.locator('.images__item')).toHaveCount(31);
  expect(requests[1]?.get('offset')).toBe('30');
  expect(requests[1]?.get('creator')).toBe('Alice');
  await search.click();
  await expect(page.locator('.images__item')).toHaveCount(30);
  expect(requests[2]?.has('offset')).toBe(false);
  expect(requests[2]?.get('creator')).toBe('Bob');
});

test('the search button fits beside the input at narrow and wide sizes', async ({ page }) => {
  await page.route('**/api/query?*', (route) => fulfillJson(route, envelope('beacon')));

  const form = page.getByRole('search');
  const input = form.getByRole('combobox', { name: 'Search query' });
  const search = form.getByRole('button', { name: 'Search', exact: true });

  for (const path of ['/', '/?q=beacon']) {
    await page.goto(path);
    for (const width of [280, 320, 375, 768, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(search).toBeInViewport({ ratio: 1 });
      const inputBox = (await input.boundingBox())!;
      const searchBox = (await search.boundingBox())!;

      expect(searchBox.x).toBeGreaterThanOrEqual(inputBox.x + inputBox.width - 1);
      expect(searchBox.x + searchBox.width).toBeLessThanOrEqual(width);
      expect(searchBox.height).toBeGreaterThanOrEqual(44);
    }
  }
});

test('pressing Enter shows a spinner until a failed search finishes', async ({ page }) => {
  let finishSearch!: () => void;
  const pendingSearch = new Promise<void>((resolve) => {
    finishSearch = resolve;
  });
  await page.route('**/api/query?*', (route) => fulfillJson(route, envelope('beacon')));
  await page.goto('/?q=beacon');
  await expect(page.getByText('BEACON RESULT', { exact: true })).toBeVisible();

  await page.route('**/api/query?*', async (route) => {
    await pendingSearch;
    await route.fulfill({ status: 500, json: { error: 'Search failed' } });
  });
  const form = page.getByRole('search');
  const input = form.getByRole('combobox', { name: 'Search query' });
  const spinner = form.locator('.search-button__spinner');

  try {
    await expect(spinner).toHaveCount(0);
    await input.press('Enter');
    await expect(spinner).toBeVisible();
    await expect(page.getByRole('list', { name: 'Search results' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
  } finally {
    finishSearch();
  }

  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
  await expect(spinner).toHaveCount(0);
});

test('a slow earlier search never overwrites a newer one', async ({ page }) => {
  await page.route('**/api/query*', async (route) => {
    const q = new URL(route.request().url()).searchParams.get('q') ?? '';
    if (q === 'alpha') {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route
        .fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(envelope('alpha', { titles: ['ALPHA RESULT'] })),
        })
        .catch(() => {});
      return;
    }
    if (q === 'beta') {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await fulfillJson(route, envelope('beta', { titles: ['BETA RESULT'] }));
      return;
    }
    await route.continue();
  });

  await page.goto('/');
  const warning = page.getByText(/logs submitted queries/i);
  await expect(page.locator('.search--home')).toBeVisible();
  await expect(warning).toHaveCount(0);
  await submitSearch(page, 'alpha');
  const spinner = page.getByRole('search').locator('.search-button__spinner');
  await expect(spinner).toBeVisible();
  await expect(page.locator('.search__status')).toBeVisible();
  await submitSearch(page, 'beta');

  await expect(page.getByText('BETA RESULT')).toBeVisible();
  await expect(warning).toHaveCount(0);
  await expect(spinner).toHaveCount(0);
  await page.waitForTimeout(1800);
  await expect(page.getByText('ALPHA RESULT')).toHaveCount(0);
});

test('partial results are labelled and provider failures stay visible', async ({ page }) => {
  await page.route('**/api/query*', async (route) => {
    const q = new URL(route.request().url()).searchParams.get('q') ?? '';
    if (q !== 'limited') return route.continue();
    await fulfillJson(
      route,
      envelope('limited', {
        titles: [],
        outcome: 'partial',
        diagnostics: [
          {
            id: 'duckduckgo',
            label: 'DuckDuckGo',
            status: 'rate_limited',
            detail: 'rate limited by upstream',
            missingEnv: [],
          },
        ],
      }),
    );
  });

  await page.goto('/');
  await submitSearch(page, 'limited');
  await expect(
    page.getByText('Some sources could not be reached; results may be incomplete.'),
  ).toBeVisible();

  await page.getByText('Search details').click();
  await expect(page.locator('.source-status__chip--rate_limited')).toContainText('rate-limited');
});

test('empty searches offer useful did-you-mean rewrites', async ({ page }) => {
  await page.route('**/api/query*', async (route) => {
    const base = envelope('seach goverment report', {
      titles: [],
      outcome: 'empty',
    });
    await fulfillJson(route, {
      ...base,
      rewrites: ['search government report'],
    });
  });

  await page.goto('/');
  await submitSearch(page, 'seach goverment report');
  await expect(page.getByText('Did you mean:', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'search government report' })).toBeVisible();
});

test('Tor mode reports a disabled instance instead of hanging', async ({ page }) => {
  await page.goto('/');
  const tor = page.getByRole('button', { name: 'Tor', exact: true });
  await tor.click();
  await expect(tor).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('status').filter({ hasText: /Tor is disabled/ })).toBeVisible();
});

test('Tor mode keeps onion fallbacks and chrome readable', async ({ page }) => {
  await page.route('**/api/query*', async (route) => {
    const base = envelope('privacy');
    await fulfillJson(route, {
      ...base,
      total: 1,
      results: [
        {
          ...base.results[0]!,
          id: 'tor:privacy',
          title: 'Privacy Guides (onion)',
          url: `/api/tor/browse?url=${encodeURIComponent('http://2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion/')}`,
          domain: '2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion',
          provider: 'Tor directory',
          tags: ['onion', 'tor'],
        },
      ],
    });
  });

  await page.goto('/');
  const tor = page.getByRole('button', { name: 'Tor', exact: true });
  await tor.click();
  await expect(page.getByText(/directory links remain visible if SOCKS is offline/i)).toBeVisible();
  const headerBackground = await page
    .locator('.app__header')
    .evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(headerBackground).toBe('rgba(0, 0, 0, 0)');

  await submitSearch(page, 'privacy');
  const onion = page.locator('.result__url a');
  await expect(onion).toBeVisible();
  await expect(onion).toHaveAttribute('href', /\/api\/tor\/browse\?url=/);
});

test('a plate query renders the plate card from the offline checker', async ({ page }) => {
  await page.goto('/');
  await submitSearch(page, 'plate LA51ABC');
  await expect(page.locator('.plate__mark')).toHaveText('LA51 ABC');
  await expect(page.locator('.primary-card--plate')).toBeVisible();
});

test('a country-prefixed plate query uses the selected worldwide decoder', async ({ page }) => {
  await page.goto('/');
  await submitSearch(page, 'plate FR AB-123-CD');
  const card = page.locator('.primary-card--plate');
  await expect(card.locator('.plate__mark')).toHaveText('AB-123-CD');
  await expect(card.locator('.plate__facts')).toContainText('France (FR)');
  await expect(card.locator('.checks')).toContainText('Matches the France fr-siv plate format');
});

test('natural-language network queries show request context without host claims', async ({ page }) => {
  await page.goto('/');
  await submitSearch(page, 'What is my IP address');
  const card = page.locator('.primary-card--network');
  await expect(card).toContainText('Visible IP to Beacon');
  await expect(card).toContainText('Connected to Beacon');
  await expect(card).toContainText(/cannot determine.*Wi-Fi/i);
});

test('search filters are sent to the API and show result metadata', async ({ page }) => {
  let lastUrl = '';
  await page.route('**/api/query*', async (route) => {
    lastUrl = route.request().url();
    const base = envelope('official report');
    await fulfillJson(route, {
      ...base,
      results: [
        {
          ...base.results[0]!,
          id: 'official-report',
          title: 'Official report',
          url: 'https://www.gov.uk/report.pdf',
          domain: 'gov.uk',
          provider: 'Mock official',
          publishedAt: '2026-12-05',
          language: 'en',
          region: 'GB',
          fileType: 'pdf',
          sourceType: 'official',
        },
      ],
    });
  });

  await page.goto('/');
  await submitSearch(page, 'official report');
  await page.getByText('Search filters', { exact: true }).click();
  const filters = page.locator('.search__filters');
  await filters.getByLabel('Filter start date').fill('2026-12-01');
  await filters.getByLabel('Filter end date').fill('2026-12-31');
  await filters.getByLabel('Recency filter').selectOption('month');
  await filters.getByLabel('Language filter').selectOption('en');
  await filters.getByLabel('Region filter').selectOption('GB');
  await filters.getByLabel('File type filter').selectOption('pdf');

  await expect
    .poll(() => {
      const url = new URL(lastUrl);
      return [
        url.searchParams.get('dateFrom'),
        url.searchParams.get('dateTo'),
        url.searchParams.get('recency'),
        url.searchParams.get('language'),
        url.searchParams.get('region'),
        url.searchParams.get('fileType'),
      ];
    })
    .toEqual(['2026-12-01', '2026-12-31', 'month', 'en', 'GB', 'pdf']);
  const result = page.locator('.result').filter({ hasText: 'Official report' });
  await expect(result).toContainText('PDF');
  await expect(result).toContainText('GB');
  await expect(result).toContainText('en');
});

test('same-query retry runs once and ignores pending duplicates', async ({ page }) => {
  const requests: Route[] = [];
  await page.route('**/api/query*', (route) => {
    requests.push(route);
  });
  await page.goto('/');
  const input = page.getByLabel('Search query');
  await input.fill('cats');
  await input.press('Enter');
  await expect.poll(() => requests.length).toBe(1);
  await requests[0]!.fulfill({ status: 500, json: { error: 'Search failed' } });
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  await input.fill(' cats ');
  await input.press('Enter');
  await page.getByRole('search').dispatchEvent('submit');
  await page.waitForTimeout(500); // Cross the 400 ms typing delay.
  expect(requests).toHaveLength(2);
  await fulfillJson(requests[1]!, envelope('cats'));
  await expect(page.getByText('CATS RESULT', { exact: true })).toBeVisible();
  await input.press('Enter');
  await expect.poll(() => requests.length).toBe(3);
  await fulfillJson(requests[2]!, envelope('cats', { titles: ['UPDATED RESULT'] }));
  await expect(page.getByText('UPDATED RESULT')).toBeVisible();
});

test('editing a pending submission never replays the previous debounced query', async ({ page }) => {
  const queries: string[] = [];
  const pending: Route[] = [];
  await page.route('**/api/query*', (route) => {
    const q = new URL(route.request().url()).searchParams.get('q')!;
    queries.push(q);
    if (q === 'seed') return fulfillJson(route, envelope(q));
    pending.push(route);
  });
  await page.goto('/?q=seed');
  await expect(page.getByText('SEED RESULT', { exact: true })).toBeVisible();
  const input = page.getByLabel('Search query');
  await input.fill('alpha');
  await input.press('Enter');
  await expect.poll(() => pending.length).toBe(1);
  await input.fill('beta');
  await input.press('Enter');
  await expect.poll(() => pending.length).toBe(2);
  await fulfillJson(pending[0]!, envelope('alpha'));
  await page.getByRole('search').dispatchEvent('submit');
  await page.waitForTimeout(500);
  expect(queries).toEqual(['seed', 'alpha', 'beta']);
  await fulfillJson(pending[1]!, envelope('beta'));
  await expect(page.getByText('BETA RESULT', { exact: true })).toBeVisible();
});
