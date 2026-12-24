import type { SearchDiagnostic } from './api';

export function canSubmit(input: string, pending: string | null): boolean {
  return !!input.trim() && input.trim() !== pending?.trim();
}

export function unavailableSources(
  items: Pick<SearchDiagnostic, 'id' | 'label' | 'status'>[],
): string {
  const labels = items
    .filter(
      ({ id, status }) =>
        id !== 'local_index' &&
        ['error', 'failed', 'partial', 'rate_limited', 'disabled'].includes(status),
    )
    .map(({ label }) => label);
  return [...new Set(labels)].join(', ');
}

// Fixed destinations only. Never forward the search query or the registration.
export const AU_REGO = {
  ACT: 'https://rego.act.gov.au/regosoawicket/public/reg/FindRegistrationPage',
  NSW: 'https://www.service.nsw.gov.au/transaction/check-a-vehicle-registration',
  NT: 'https://nt.gov.au/driving/rego/existing-nt-registration/rego-check',
  QLD: 'https://www.service.transport.qld.gov.au/checkrego/public/Welcome.xhtml',
  SA: 'https://www.sa.gov.au/topics/driving-and-transport/registration/vehicle-registration/check-registration-expiry',
  TAS: 'https://www.transport.tas.gov.au/MRSWebInterface/public/regoLookup/registrationLookup.jsf',
  VIC: 'https://www.vicroads.vic.gov.au/registration/buy-sell-or-transfer-a-vehicle/check-vehicle-registration/vehicle-registration-enquiry-',
  WA: 'https://www.wa.gov.au/service/transport/road-transport/check-your-vehicle-licence-rego-expiry-date',
} as const;

export const PPSR = 'https://www.ppsr.gov.au/searching/do-used-car-or-vehicle-search';
