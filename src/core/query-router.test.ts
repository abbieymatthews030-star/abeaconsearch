import { describe, expect, it } from 'vitest';
import { classifyQuery } from './query-router.js';

describe('classifyQuery', () => {
  it('classifies bare domains', () => {
    expect(classifyQuery('example.com')).toEqual({ kind: 'domain', value: 'example.com' });
    expect(classifyQuery('Sub.Example.CO.UK')).toEqual({
      kind: 'domain',
      value: 'sub.example.co.uk',
    });
  });

  it('classifies IPv4 and IPv6 addresses before domains', () => {
    expect(classifyQuery('203.0.113.10')).toEqual({ kind: 'ip', value: '203.0.113.10' });
    expect(classifyQuery('::1')).toEqual({ kind: 'ip', value: '::1' });
  });

  it('classifies arithmetic expressions, but not bare numbers', () => {
    expect(classifyQuery('42 * 18')).toEqual({ kind: 'calculation', value: '42 * 18' });
    expect(classifyQuery('(1+2)*3')).toEqual({ kind: 'calculation', value: '(1+2)*3' });
    expect(classifyQuery('2024')).toEqual({ kind: 'general', value: '2024' });
  });

  it('routes natural-language network queries without exposing host internals', () => {
    expect(classifyQuery('What is my IP address')).toEqual({
      kind: 'network',
      value: 'What is my IP address',
    });
    expect(classifyQuery('What is my wifi status')).toEqual({
      kind: 'network',
      value: 'What is my wifi status',
    });
    expect(classifyQuery("What's my IP address?")).toEqual({
      kind: 'network',
      value: "What's my IP address?",
    });
  });

  it('extracts one unambiguous target from a natural-language lookup', () => {
    expect(classifyQuery('Who owns example.com')).toEqual({
      kind: 'domain',
      value: 'example.com',
    });
    expect(classifyQuery('What is 8.8.8.8 registered as?')).toEqual({
      kind: 'ip',
      value: '8.8.8.8',
    });
    expect(classifyQuery('compare example.com and example.org')).toEqual({
      kind: 'general',
      value: 'compare example.com and example.org',
    });
  });

  it('classifies spaced registration marks as one plate', () => {
    expect(classifyQuery('plate AB12 CDE')).toEqual({ kind: 'plate', value: 'AB12CDE' });
    expect(classifyQuery('plate  ab12   cde ')).toEqual({ kind: 'plate', value: 'AB12CDE' });
    expect(classifyQuery('plate AB12 CDZ')).toEqual({ kind: 'plate', value: 'AB12CDZ' });
  });

  it('keeps the first token and flags trailing words as ambiguous', () => {
    expect(classifyQuery('plate ABC123 victoria')).toEqual({
      kind: 'plate',
      value: 'ABC123',
      ambiguous: true,
      note: 'ignored extra words after the registration mark: "victoria"',
    });
  });

  it('classifies "plate <country> <reg>" when the country code is known', () => {
    expect(classifyQuery('plate FR AB-123-CD')).toEqual({
      kind: 'plate',
      value: 'AB123CD',
      country: 'FR',
    });
    expect(classifyQuery('plate US ABC1234')).toEqual({
      kind: 'plate',
      value: 'ABC1234',
      country: 'US',
    });
    // Two-letter token that is not a country stays part of the registration input.
    expect(classifyQuery('plate ZZ ABC123')).toEqual({
      kind: 'plate',
      value: 'ZZABC123',
    });
  });

  it.each([
    ['plate ABC123 au', 'ABC123'],
    ['plate 00AAA AUS', '00AAA'],
    ['plate 12 ABC Australia', '12ABC'],
    ['plate AU ABC 123', 'ABC123'],
  ])('separates the Australian country in %s', (query, value) => {
    expect(classifyQuery(query)).toEqual({ kind: 'plate', value, country: 'AU' });
  });

  it.each(['WA', 'SA', 'NT', 'QLD', 'VIC', 'NSW', 'ACT', 'TAS'])('keeps %s ambiguous', (state) => {
    expect(classifyQuery(`plate 00AAA ${state}`)).toEqual({
      kind: 'plate', value: '00AAA', ambiguous: true, note: expect.stringContaining(state),
    });
  });

  it('detects bare registration marks without the "plate" prefix', () => {
    expect(classifyQuery('AB12CDE')).toEqual({ kind: 'plate', value: 'AB12CDE', country: 'GB' });
    expect(classifyQuery('AB12 CDE')).toEqual({ kind: 'plate', value: 'AB12CDE', country: 'GB' });
    expect(classifyQuery('2737VV')).toEqual({ kind: 'plate', value: '2737VV', country: 'NL' });
  });

  it('does not mistake everyday terms or lookups for plates', () => {
    expect(classifyQuery('github')).toEqual({ kind: 'general', value: 'github' });
    expect(classifyQuery('IPV6')).toEqual({ kind: 'general', value: 'IPV6' });
    expect(classifyQuery('example.com')).toEqual({ kind: 'domain', value: 'example.com' });
    expect(classifyQuery('42 * 18')).toEqual({ kind: 'calculation', value: '42 * 18' });
  });

  it('falls back to a plain search for everything else', () => {
    expect(classifyQuery('react hooks')).toEqual({ kind: 'general', value: 'react hooks' });
    expect(classifyQuery('node.js framework')).toEqual({
      kind: 'general',
      value: 'node.js framework',
    });
  });
});
