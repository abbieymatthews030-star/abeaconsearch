export interface LatencySnapshot {
  count: number;
  p50: number;
  p95: number;
  max: number;
}

/**
 * Bounded rolling window of response times. Percentiles use the nearest-rank
 * method, which is what an operator needs for a p95 budget without pulling in
 * a histogram dependency.
 */
export class LatencyWindow {
  private readonly values: number[] = [];

  constructor(private readonly capacity = 200) {}

  record(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.values.push(ms);
    if (this.values.length > this.capacity) this.values.shift();
  }

  snapshot(): LatencySnapshot {
    if (this.values.length === 0) return { count: 0, p50: 0, p95: 0, max: 0 };
    const sorted = [...this.values].sort((a, b) => a - b);
    const at = (percentile: number) =>
      sorted[
        Math.min(sorted.length - 1, Math.max(0, Math.ceil(percentile * sorted.length) - 1))
      ]!;
    return {
      count: sorted.length,
      p50: Number(at(0.5).toFixed(1)),
      p95: Number(at(0.95).toFixed(1)),
      max: Number(sorted[sorted.length - 1]!.toFixed(1)),
    };
  }
}

/** Process-wide response-time windows, surfaced in /api/diagnostics. */
export const endpointLatency = {
  query: new LatencyWindow(),
  answer: new LatencyWindow(),
};

/** Test helper: forget observed timings. */
export function resetEndpointLatency(): void {
  endpointLatency.query = new LatencyWindow();
  endpointLatency.answer = new LatencyWindow();
}
