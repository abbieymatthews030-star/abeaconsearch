import type { SearchQuery } from '../types.js';
import type { SourceType } from './source-type.js';

export type RecencyFilter = 'day' | 'week' | 'month' | 'year';

export interface FilterableResult {
  url?: string;
  publishedAt?: string;
  language?: string;
  region?: string;
  fileType?: string;
  sourceType?: SourceType;
}

const FILE_EXTENSIONS = new Set([
  'pdf',
  'doc',
  'docx',
  'ppt',
  'pptx',
  'xls',
  'xlsx',
  'csv',
  'txt',
  'md',
  'json',
  'xml',
  'rtf',
  'epub',
]);

const REGION_TLDS: Record<string, string> = {
  ae: 'AE',
  ar: 'AR',
  at: 'AT',
  au: 'AU',
  be: 'BE',
  br: 'BR',
  ca: 'CA',
  ch: 'CH',
  cn: 'CN',
  cz: 'CZ',
  de: 'DE',
  dk: 'DK',
  es: 'ES',
  fi: 'FI',
  fr: 'FR',
  hk: 'HK',
  ie: 'IE',
  in: 'IN',
  it: 'IT',
  jp: 'JP',
  kr: 'KR',
  mx: 'MX',
  nl: 'NL',
  no: 'NO',
  nz: 'NZ',
  pl: 'PL',
  pt: 'PT',
  ru: 'RU',
  se: 'SE',
  sg: 'SG',
  tr: 'TR',
  uk: 'GB',
  us: 'US',
  za: 'ZA',
};

export function inferFileType(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    const match = /\.([a-z0-9]{1,6})$/.exec(pathname);
    const extension = match?.[1];
    return extension && FILE_EXTENSIONS.has(extension) ? extension : undefined;
  } catch {
    return undefined;
  }
}

export function inferRegion(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const hostname = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    if (hostname === 'gov' || hostname.endsWith('.gov')) return 'US';
    const labels = hostname.split('.');
    const suffix = labels.at(-1);
    return suffix ? REGION_TLDS[suffix] : undefined;
  } catch {
    return undefined;
  }
}

export function normalizeLanguage(language: string | undefined): string | undefined {
  if (!language) return undefined;
  const normalized = language.trim().toLowerCase().replace('_', '-');
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.test(normalized)) return undefined;
  return normalized.split('-')[0];
}

function resultDate(item: FilterableResult): number | undefined {
  if (!item.publishedAt) return undefined;
  const value = Date.parse(item.publishedAt);
  return Number.isFinite(value) ? value : undefined;
}

function recencyThreshold(value: RecencyFilter, now: Date): number {
  const days = value === 'day' ? 1 : value === 'week' ? 7 : value === 'month' ? 30 : 365;
  return now.getTime() - days * 86_400_000;
}

/**
 * Apply search-result filters. Date, recency, file type, and source type are
 * strict. Language and region are best-effort: explicitly mismatched metadata
 * is removed, while sources with no locale metadata remain visible.
 */
export function passesResultFilters(
  item: FilterableResult,
  filters: Pick<
    SearchQuery,
    'dateFrom' | 'dateTo' | 'language' | 'region' | 'fileType' | 'sourceType' | 'recency'
  >,
  now = new Date(),
): boolean {
  if (filters.sourceType && item.sourceType !== filters.sourceType) return false;

  const language = normalizeLanguage(item.language);
  const wantedLanguage = normalizeLanguage(filters.language);
  if (wantedLanguage && language && language !== wantedLanguage) return false;

  if (filters.region && item.region && item.region.toUpperCase() !== filters.region.toUpperCase()) {
    return false;
  }

  if (filters.fileType && item.fileType?.toLowerCase() !== filters.fileType.toLowerCase()) {
    return false;
  }

  if (filters.dateFrom || filters.dateTo || filters.recency) {
    const published = resultDate(item);
    if (published === undefined) return false;
    if (filters.dateFrom && published < Date.parse(`${filters.dateFrom}T00:00:00.000Z`)) {
      return false;
    }
    if (filters.dateTo && published > Date.parse(`${filters.dateTo}T23:59:59.999Z`)) {
      return false;
    }
    if (filters.recency && published < recencyThreshold(filters.recency, now)) return false;
  }

  return true;
}
