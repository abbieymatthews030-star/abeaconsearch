import { beforeEach } from 'vitest';
import { resetProviderRuntime } from '../core/search/provider-runtime.js';

// Provider caches, token buckets, and breakers are process-global on purpose;
// clear them between tests so one test's mocks cannot answer another's query.
beforeEach(() => resetProviderRuntime());
