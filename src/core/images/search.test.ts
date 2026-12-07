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
