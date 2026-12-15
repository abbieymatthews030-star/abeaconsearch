import { describe, expect, it } from 'vitest';
import { detectBarePlate } from './detect.js';

describe('detectBarePlate', () => {
  it('detects a bare UK current-style mark', () => {
    expect(detectBarePlate('AB12CDE')).toEqual({ value: 'AB12CDE', country: 'GB' });
    expect(detectBarePlate('ab12 cde')).toEqual({ value: 'AB12CDE', country: 'GB' });
  });

  it('detects a Dutch sidecode and prefers its structured format over GB dateless', () => {
    expect(detectBarePlate('2737VV')).toEqual({ value: '2737VV', country: 'NL' });
  });

  it('detects a French SIV mark', () => {
    expect(detectBarePlate('AB-123-CD')).toEqual({ value: 'AB123CD', country: 'FR' });
  });

  it('ignores ordinary words, phrases and technical tokens', () => {
    expect(detectBarePlate('github')).toBeNull();
    expect(detectBarePlate('react hooks')).toBeNull();
    expect(detectBarePlate('IPV6')).toBeNull();
    expect(detectBarePlate('COVID19')).toBeNull();
    expect(detectBarePlate('what is the time')).toBeNull();
  });

  it('never joins two plain words into a mark', () => {
    expect(detectBarePlate('route 66')).toBeNull();
    expect(detectBarePlate('formula 1')).toBeNull();
    expect(detectBarePlate('iphone 16')).toBeNull();
    expect(detectBarePlate('catch 22')).toBeNull();
    expect(detectBarePlate('area 51')).toBeNull();
  });

  it('rejects word-plus-number shapes that read as terms', () => {
    expect(detectBarePlate('AREA51')).toBeNull();
    expect(detectBarePlate('IPHONE16')).toBeNull();
    expect(detectBarePlate('7ELEVEN')).toBeNull();
  });

  it('lets the caller’s region disambiguate cross-country formats', () => {
    expect(detectBarePlate('ABC1234', 'US')).toEqual({ value: 'ABC1234', country: 'US' });
    expect(detectBarePlate('ABC1234', 'AU')).toEqual({ value: 'ABC1234', country: 'AU' });
    expect(detectBarePlate('2737VV', 'NL')).toEqual({ value: '2737VV', country: 'NL' });
  });

  it('accepts longer marks used by countries like Ireland', () => {
    expect(detectBarePlate('241-D-12345')).toEqual({ value: '241D12345', country: 'IE' });
  });

  it('ignores bare numbers and digits-only queries', () => {
    expect(detectBarePlate('2024')).toBeNull();
    expect(detectBarePlate('1234567')).toBeNull();
  });

  it('ignores letter-only tokens', () => {
    expect(detectBarePlate('ABCDEF')).toBeNull();
  });

  it('requires a plausible mark length', () => {
    expect(detectBarePlate('A1')).toBeNull();
    expect(detectBarePlate('MP4')).toBeNull();
  });

  it('flags trailing words as ambiguous instead of failing', () => {
    // Three tokens never parse as one mark.
    expect(detectBarePlate('AB12 CDE extra')).toBeNull();
  });
});
