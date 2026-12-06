import { beforeEach } from 'vitest';
import { resetEndpointLatency } from '../core/metrics.js';
import { resetProviderRuntime } from '../core/search/provider-runtime.js';

// Provider caches, token buckets, breakers and latency windows are
// process-global on purpose; clear them between tests so one test's mocks
// cannot answer another's query.
beforeEach(() => {
  resetProviderRuntime();
  resetEndpointLatency();
});
