import { describe, expect, it } from 'vitest';
import { PlateChecker } from '../checker.js';
import { normalizePlate } from '../format.js';
import {
  COUNTRY_DEFINITIONS,
  DEFAULT_COUNTRY_CODE,
  listCountries,
  normalizeCountryCode,
  resolveCountry,
} from './index.js';

describe('plate countries registry', () => {
  it('defaults to GB and lists unique ISO codes', () => {
    expect(DEFAULT_COUNTRY_CODE).toBe('GB');
    const countries = listCountries();
    expect(countries.length).toBeGreaterThan(20);
    expect(countries[0]?.code).toBe('GB');
    const codes = countries.map((c) => c.code);
    expect(new Set(codes).size).toBe(codes.length);
    expect(countries.every((c) => c.example && c.placeholder && c.summary)).toBe(true);
  });

  it('resolves aliases such as UK → GB', () => {
    expect(normalizeCountryCode('uk')).toBe('GB');
    expect(normalizeCountryCode('USA')).toBe('US');
    expect(resolveCountry('UK').code).toBe('GB');
    expect(() => resolveCountry('ZZ')).toThrow(/Unknown plate country/);
  });

  it('keeps every advertised country example valid for its definition', () => {
    const invalid = COUNTRY_DEFINITIONS.filter(
      (country) => !country.classify(normalizePlate(country.example)).valid,
    ).map((country) => `${country.code}:${country.example}`);
    expect(invalid).toEqual([]);
  });
});

describe('country format checks', () => {
  const checker = new PlateChecker({ now: () => new Date('2026-09-01T00:00:00Z') });

  it('keeps shared Australian formats ambiguous without changing display or format ID', async () => {
    const report = await checker.check('abc-123', { country: 'AUS' });
    expect(report).toMatchObject({ valid: true, format: 'au-vic', formatted: 'ABC 123', region: null });
    expect(report.notices.join(' ')).toContain('Several states');
  });

  it.each([
    ['YAB12C', 'au-act', 'ACT'],
    ['ABC12D', 'au-wa', 'WA'],
    ['1AB2CD', 'au-vic', 'VIC'],
    ['AB12CD', 'au-nsw', 'NSW'],
    ['123ABC', 'au-qld', 'QLD'],
  ])('treats %s as an Australian state hint', async (plate, format, memoryTag) => {
    const report = await checker.check(plate, { country: 'AU' });
    expect(report).toMatchObject({ format, region: { memoryTag } });
    expect(report.notices.join(' ')).toContain('pattern suggests');
  });

  it.each([
    ['00aaa', '00 AAA'],
    ['12 ABC', '12 ABC'],
    ['123ABC', '123 ABC'],
  ])('formats %s with a tentative Queensland hint', async (plate, formatted) => {
    const report = await checker.check(plate, { country: 'AU' });
    expect(report).toMatchObject({ valid: true, format: 'au-qld', formatted, region: { memoryTag: 'QLD' } });
    expect(report.notices.join(' ')).toContain('pattern suggests Queensland');
  });

  it('validates a French SIV plate and skips live vehicle APIs', async () => {
    const report = await checker.check('AB-123-CD', {
      country: 'FR',
      includeVehicleData: true,
      includeMotHistory: true,
    });
    expect(report.valid).toBe(true);
    expect(report.country).toEqual({ code: 'FR', name: 'France' });
    expect(report.format).toBe('fr-siv');
    expect(report.formatted).toBe('AB-123-CD');
    expect(report.checks.find((c) => c.id === 'dvla-record')?.status).toBe('skipped');
    expect(report.checks.find((c) => c.id === 'mot-history')?.status).toBe('skipped');
    expect(report.checks.find((c) => c.id === 'dvla-record')?.detail).toMatch(/France/);
  });

  it('rejects SIV plates that use I/O/U', async () => {
    const report = await checker.check('AI-123-CD', { country: 'FR', includeVehicleData: false });
    expect(report.valid).toBe(false);
    expect(report.summary.status).toBe('invalid');
  });

  it('decodes an Irish county and year', async () => {
    const report = await checker.check('241-D-12345', {
      country: 'IE',
      includeVehicleData: false,
      includeMotHistory: false,
    });
    expect(report.valid).toBe(true);
    expect(report.format).toBe('ie-current');
    expect(report.age?.approxYear).toBe(2024);
    expect(report.region?.region).toBe('Dublin');
    expect(report.formatted).toBe('241-D-12345');
  });

  it('validates Spanish 2000– plates without vowels', async () => {
    const ok = await checker.check('1234 BBC', { country: 'ES', includeVehicleData: false });
    expect(ok.valid).toBe(true);
    expect(ok.format).toBe('es-current');
    const bad = await checker.check('1234 ABA', { country: 'ES', includeVehicleData: false });
    expect(bad.valid).toBe(false);
  });

  it('validates German distinguishing-sign layout', async () => {
    const report = await checker.check('B AB 1234', { country: 'DE', includeVehicleData: false });
    expect(report.valid).toBe(true);
    expect(report.format).toBe('de-standard');
    expect(report.region?.memoryTag).toBe('B');
    expect(report.formatted).toBe('B AB 1234');
  });

  it('validates Brazilian Mercosur plates', async () => {
    const report = await checker.check('ABC1D23', { country: 'BR', includeVehicleData: false });
    expect(report.valid).toBe(true);
    expect(report.format).toBe('br-mercosur');
  });

  it('validates Indian RTO plates and BH series year', async () => {
    const rto = await checker.check('MH 12 AB 1234', { country: 'IN', includeVehicleData: false });
    expect(rto.valid).toBe(true);
    expect(rto.region?.memoryTag).toBe('MH');
    const bh = await checker.check('22 BH 1234 AA', { country: 'IN', includeVehicleData: false });
    expect(bh.valid).toBe(true);
    expect(bh.age?.approxYear).toBe(2022);
  });

  it('keeps GB behaviour and country metadata', async () => {
    const report = await checker.check('AB12 CDE', {
      country: 'GB',
      includeVehicleData: false,
      includeMotHistory: false,
    });
    expect(report.valid).toBe(true);
    expect(report.country.code).toBe('GB');
    expect(report.format).toBe('current');
    expect(report.region?.office).toBe('Peterborough');
  });

  it('accepts US general plates and explains state variance', async () => {
    const report = await checker.check('ABC 1234', { country: 'US', includeVehicleData: false });
    expect(report.valid).toBe(true);
    expect(report.format).toBe('us-general');
    expect(report.notices.some((n) => /state/i.test(n))).toBe(true);
  });

  it('distinguishes Portuguese plate eras', async () => {
    const examples = await Promise.all([
      checker.check('AB-12-CD', { country: 'PT', includeVehicleData: false }),
      checker.check('12-AB-34', { country: 'PT', includeVehicleData: false }),
      checker.check('12-34-AB', { country: 'PT', includeVehicleData: false }),
      checker.check('AB-12-34', { country: 'PT', includeVehicleData: false }),
    ]);
    expect(examples.map((report) => report.format)).toEqual([
      'pt-2020',
      'pt-2005',
      'pt-1992',
      'pt-legacy',
    ]);
  });

  it('rejects disallowed Italian letters and Turkish provinces', async () => {
    const italy = await checker.check('AI 123 BC', { country: 'IT', includeVehicleData: false });
    const turkey = await checker.check('99 ABC 123', { country: 'TR', includeVehicleData: false });
    expect(italy.valid).toBe(false);
    expect(turkey.valid).toBe(false);
  });

  it('fails future encoded year identifiers instead of reporting negative ages', async () => {
    const ireland = await checker.check('991-D-12345', {
      country: 'IE',
      includeVehicleData: false,
      includeMotHistory: false,
    });
    const india = await checker.check('99 BH 1234 AA', {
      country: 'IN',
      includeVehicleData: false,
      includeMotHistory: false,
    });
    for (const report of [ireland, india]) {
      expect(report.age).toBeNull();
      expect(report.checks.some((check) => check.id === 'age' && check.status === 'fail')).toBe(
        true,
      );
      expect(report.summary.status).toBe('fail');
    }
  });
});
