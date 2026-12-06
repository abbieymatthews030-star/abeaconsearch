import { describe, expect, it } from 'vitest';
import { LatencyWindow } from './metrics.js';

describe('LatencyWindow', () => {
  it('reports zeroes before any sample', () => {
    expect(new LatencyWindow().snapshot()).toEqual({ count: 0, p50: 0, p95: 0, max: 0 });
  });

  it('computes nearest-rank percentiles and caps the window', () => {
    const window = new LatencyWindow(5);
    for (const ms of [10, 20, 30, 40, 50, 60]) window.record(ms);
    // The first sample (10) is evicted once the sixth arrives.
    expect(window.snapshot()).toEqual({ count: 5, p50: 40, p95: 60, max: 60 });
  });

  it('ignores non-finite and negative samples', () => {
    const window = new LatencyWindow();
    window.record(Number.NaN);
    window.record(-5);
    window.record(12.34);
    expect(window.snapshot()).toEqual({ count: 1, p50: 12.3, p95: 12.3, max: 12.3 });
  });
});
