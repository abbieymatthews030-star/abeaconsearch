import { createHash, generateKeyPairSync, privateDecrypt, createDecipheriv } from 'node:crypto';
import { expect, it } from 'vitest';
import { authorized, queryEvent, seal } from './vault.js';

it('captures only submitted search fields, never request metadata', () => {
  for (const route of ['/api/query', '/api/images', '/api/answer', '/api/search']) {
    const request = new Request('https://example.org' + route + '?q=some+words&token=private', {
      headers: { cookie: 'private' },
    });
    expect(queryEvent(request, 123)).toEqual({ at: 123, q: 'some words', route });
  }
  for (const path of ['/api/suggest?q=typed', '/api/images/proxy?q=x', '/api/search?q=']) {
    expect(queryEvent(new Request('https://example.org' + path))).toBeNull();
  }
});

it('rejects missing or incorrect sync credentials', async () => {
  const token = 'a'.repeat(64);
  const digest = createHash('sha256').update(token).digest('base64');
  const attempt = (value: string) =>
    authorized(new Request('https://example.org', { headers: { authorization: value } }), digest);
  expect(await attempt('')).toBe(false);
  expect(await attempt('Bearer ' + 'b'.repeat(64))).toBe(false);
  expect(await attempt('Bearer ' + token)).toBe(true);
});

it('seals each event independently and detects tampering', async () => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const event = { q: 'private phrase 日本語', route: '/api/query', at: 123 };
  const first = await seal(event, key);
  expect(first).not.toContain(event.q);
  expect(await seal(event, key)).not.toEqual(first);
  const data = JSON.parse(first);
  const aes = privateDecrypt(
    { key: pair.privateKey, oaepHash: 'sha256' },
    Buffer.from(data.key, 'base64'),
  );
  const body = Buffer.from(data.body, 'base64');
  const open = () => {
    const cipher = createDecipheriv('aes-256-gcm', aes, Buffer.from(data.iv, 'base64'));
    cipher.setAuthTag(body.subarray(-16));
    return Buffer.concat([cipher.update(body.subarray(0, -16)), cipher.final()]).toString();
  };
  expect(JSON.parse(open())).toEqual(event);
  body.fill(0, 0, 16);
  expect(open).toThrow();
});
