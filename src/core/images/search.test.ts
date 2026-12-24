import { describe, expect, it, vi } from 'vitest';
import {
  isAllowedThumbnailUrl,
  normalizeThumbnailUrl,
  searchImages,
} from './search.js';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const wikimediaBody = {
  query: {
    searchinfo: { totalhits: 150 },
    pages: [
      {
        pageid: 1,
        title: 'File:Beacon one.jpg',
        imageinfo: [
          {
            thumburl: 'https://thumb.wikimedia.org/one.jpg?utm_source=commons&width=640',
            descriptionurl: 'https://commons.wikimedia.org/wiki/File:Beacon_one.jpg',
            width: 640,
            height: 480,
            mime: 'image/jpeg',
            extmetadata: {
              LicenseShortName: { value: 'CC BY-SA 4.0' },
              Artist: { value: '<a href="https://example.com">Alice</a>' },
            },
          },
        ],
      },
      {
        pageid: 2,
        title: 'File:Beacon two.png',
        imageinfo: [
          {
            thumburl: 'https://upload.wikimedia.org/two.png',
            descriptionurl: 'https://commons.wikimedia.org/wiki/File:Beacon_two.png',
            mime: 'image/png',
          },
        ],
      },
    ],
  },
};

const openverseBody = {
  result_count: 240,
  results: [
    {
      id: 'ov1',
      title: 'Beacon sunset',
      thumbnail: 'https://api.openverse.org/v1/images/ov1/thumb/',
      foreign_landing_url: 'https://www.flickr.com/photos/x/1',
      width: 100,
      height: 80,
      creator: 'Bob',
      license: 'by-sa',
      license_version: '4.0',
      mature: false,
    },
    {
      id: 'ov2',
      title: 'Mature result',
      thumbnail: 'https://api.openverse.org/v1/images/ov2/thumb/',
      foreign_landing_url: 'https://www.flickr.com/photos/x/2',
      license: 'cc0',
      mature: true,
    },
  ],
};

describe('image search', () => {
  it('merges Wikimedia and Openverse, interleaves them, and filters mature results', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('commons.wikimedia.org')) return json(wikimediaBody);
      if (url.includes('api.openverse.org')) return json(openverseBody);
      throw new Error(`unexpected URL ${url}`);
    });

    const result = await searchImages('beacon', {
      limit: 10,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.totalRelation).toBe('estimate');
    expect(result.total).toBe(390);
    expect(result.hits.map((hit) => hit.id)).toEqual([
      'wikimedia:1',
      'openverse:ov1',
      'wikimedia:2',
    ]);
    expect(result.providers).toEqual([
      expect.objectContaining({ id: 'wikimedia', status: 'ok', count: 2 }),
      expect.objectContaining({ id: 'openverse', status: 'ok', count: 1 }),
    ]);

    const first = result.hits[0]!;
    expect(first.thumbnail).toBe('https://thumb.wikimedia.org/one.jpg?width=640');
    expect(first.license).toBe('CC BY-SA 4.0');
    expect(first.creator).toBe('Alice');

    const openverse = result.hits[1]!;
    expect(openverse.license).toBe('CC BY-SA 4.0');
    expect(openverse.provider).toBe('openverse');
  });

  it('reports a rate-limited provider without dropping the other source', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('commons.wikimedia.org')) return new Response('', { status: 429 });
      return json(openverseBody);
    });

    const result = await searchImages('beacon', {
      limit: 5,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.hits.map((hit) => hit.provider)).toEqual(['openverse']);
    expect(result.providers[0]).toMatchObject({ id: 'wikimedia', status: 'rate_limited' });
    expect(result.providers[1]).toMatchObject({ id: 'openverse', status: 'ok' });
  });

  it('combines metadata before merging and counts only matching hits', async () => {
    const fetchImpl = async (url: RequestInfo | URL) =>
      json(String(url).includes('commons') ? wikimediaBody : openverseBody);
    const result = await searchImages('x', {
      limit: 1, fetchImpl, creator: 'LIC', license: 'by-sa', usageRights: 'commercial-modify',
      minWidth: 640, maxHeight: 480,
    });
    expect(result.hits.map(hit => hit.creator)).toEqual(['Alice']);
    expect(result.total).toBe(1);
    expect(result.providers.map(p => p.count)).toEqual([1, 0]);
    for (const filter of [{minWidth: 641}, {minHeight: 481}, {license: 'by'}, {creator: 'unknown'}]) {
      expect((await searchImages('x', {limit: 10, fetchImpl, ...filter})).hits).toEqual([]);
    }
  });

  it('requires positive evidence for rights and strict safety', async () => {
    const results = ['by-nc', 'by-nd', 'by-nc-nd', 'cc0', 'pdm', 'by-other', undefined, 'by'].map(
      (license, i) => ({license, mature: i === 7 ? undefined : false,
        thumbnail: 'https://api.openverse.org/' + i, id: String(i)}));
    const fetchImpl = async (url: RequestInfo | URL) => {
      expect(new URL(String(url)).searchParams.get('mature')).toBe('false');
      return json({results});
    };
    for (const [usageRights, ids] of [
      ['commercial', [1,3,4]], ['modify', [0,3,4]], ['commercial-modify', [3,4]], ['public-domain', [3,4]],
    ] as const) {
      const response = await searchImages('x', {limit: 10, fetchImpl, safeSearch: true, usageRights});
      expect(response.providers).toHaveLength(1);
      expect(response.hits.map(hit => hit.id)).toEqual(ids.map(id => 'openverse:' + id));
    }
  });

  const candidate = (id: number) => ({
    id: String(id), mature: false, width: 640, thumbnail: 'https://api.openverse.org/' + id,
  });

  it('finds later matches after empty and rejected pages within a fixed budget', async () => {
    const pages: number[] = [];
    const fetchImpl = async (input: RequestInfo | URL) => {
      const page = Number(new URL(String(input)).searchParams.get('page') ?? 1);
      pages.push(page);
      return json({ page_count: 100, results: page === 1 ? [] : page === 2
        ? [{ ...candidate(1), width: 1 }] : [candidate(2)] });
    };
    const result = await searchImages('x', { safeSearch: true, minWidth: 10, limit: 30, fetchImpl });
    expect(pages).toEqual([1, 2, 3]);
    expect(result).toMatchObject({ total: 1, totalRelation: 'lower-bound', hits: [{ id: 'openverse:2' }] });
    expect(result.nextOffset).toBeUndefined();
  });

  it('slices unique interleaved matches after following Commons continuation', async () => {
    const fetchImpl = async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (!url.hostname.startsWith('commons')) {
        return json({ results: [candidate(1), candidate(1), candidate(2), candidate(3)] });
      }
      return json(url.searchParams.get('gsroffset') === '7'
        ? { query: { pages: wikimediaBody.query.pages } }
        : { continue: { gsroffset: 7 }, query: { pages: [] } });
    };
    const get = (offset: number, limit = 2) => searchImages('x', { minWidth: 1, limit, offset, fetchImpl });
    const first = await get(0);
    const second = await get(2);
    expect(first).toMatchObject({ total: 4, totalRelation: 'exact', nextOffset: 2 });
    expect(second.total).toBe(4);
    expect(second.nextOffset).toBeUndefined();
    expect([...first.hits, ...second.hits].map(hit => hit.id)).toEqual([
      'wikimedia:1', 'openverse:1', 'openverse:2', 'openverse:3',
    ]);
    expect((await get(1, 1)).hits).toEqual(first.hits.slice(1));
    expect(await get(1000)).toMatchObject({ hits: [], total: 4, offset: 1000 });
  });

  it('retains matches and reports a later rate limit', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json({ results: [candidate(1)], page_count: 4 }))
      .mockResolvedValueOnce(json({}, 429));
    const result = await searchImages('x', { safeSearch: true, limit: 1, fetchImpl });
    expect(result).toMatchObject({ total: 1, totalRelation: 'lower-bound',
      providers: [{ status: 'rate_limited', count: 1 }] });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('rejects thumbnails outside the proxy allowlist', () => {
    expect(isAllowedThumbnailUrl('https://thumb.wikimedia.org/a.jpg')).toBe(true);
    expect(isAllowedThumbnailUrl('https://upload.wikimedia.org/a.jpg')).toBe(true);
    expect(isAllowedThumbnailUrl('https://api.openverse.org/v1/images/x/thumb/')).toBe(true);
    expect(isAllowedThumbnailUrl('http://thumb.wikimedia.org/a.jpg')).toBe(false);
    expect(isAllowedThumbnailUrl('https://evil.example/a.jpg')).toBe(false);
    expect(isAllowedThumbnailUrl('not a url')).toBe(false);
    expect(normalizeThumbnailUrl('https://thumb.wikimedia.org/a.jpg?utm_source=x&width=640')).toBe(
      'https://thumb.wikimedia.org/a.jpg?width=640',
    );
    expect(normalizeThumbnailUrl('https://evil.example/a.jpg')).toBeNull();
  });
});
