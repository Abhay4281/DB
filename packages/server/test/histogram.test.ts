import { describe, expect, it } from "vitest";
import { Histogram } from "../src/histogram.js";

/** The exact nearest-rank percentile, to compare against. */
function exact(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(1, Math.ceil((p / 100) * sorted.length)) - 1]!;
}

describe("Histogram", () => {
  it("is empty at first", () => {
    const h = new Histogram();
    expect(h.count).toBe(0);
    expect(h.percentile(50)).toBeNaN();
    expect(h.snapshot()).toMatchObject({ count: 0, buckets: [] });
  });

  it("keeps the count, mean and max exact", () => {
    const h = new Histogram();
    for (const v of [10, 20, 30, 1000]) h.record(v);
    expect(h.snapshot()).toMatchObject({ count: 4, mean: 265, max: 1000 });
  });

  it("gives percentiles within 10% above the exact value, never below", () => {
    const h = new Histogram();
    const values: number[] = [];
    // Latency-like data: mostly around 100 µs, with a long tail up to seconds.
    for (let i = 0; i < 20_000; i++) {
      const v = Math.exp(4.6 + Math.random() * 2 + (Math.random() < 0.01 ? 6 : 0));
      values.push(v);
      h.record(v);
    }
    for (const p of [50, 90, 99, 99.9]) {
      const truth = exact(values, p);
      const estimate = h.percentile(p);
      expect(estimate).toBeGreaterThanOrEqual(truth);
      expect(estimate).toBeLessThanOrEqual(truth * 1.1 + 1e-9);
    }
    expect(h.percentile(100)).toBe(Math.max(...values));
  });

  it("puts values on a bucket edge into the bucket that edge closes", () => {
    const h = new Histogram();
    h.record(1.1 ** 10);
    expect(h.percentile(50)).toBeCloseTo(1.1 ** 10, 9);
  });

  it("handles tiny, huge and invalid values", () => {
    const h = new Histogram();
    h.record(0.2); // below 1 µs: bucket 0
    h.record(1e12); // far beyond the last edge: the last bucket
    h.record(Number.NaN);
    h.record(-5);
    expect(h.count).toBe(2);
    expect(h.percentile(50)).toBeLessThanOrEqual(1);
    expect(h.percentile(100)).toBe(1e12); // capped at the true max
  });

  it("uses fixed memory: the number of buckets doesn't grow with the values", () => {
    const h = new Histogram();
    for (let i = 0; i < 100_000; i++) h.record(Math.random() * 1e8);
    expect(h.snapshot().buckets.length).toBeLessThanOrEqual(191);
  });

  it("lets two snapshots be subtracted, bucket by bucket", () => {
    const h = new Histogram();
    for (let i = 0; i < 100; i++) h.record(50);
    const before = new Map(h.snapshot().buckets);
    for (let i = 0; i < 10; i++) h.record(5000);
    const after = h.snapshot().buckets;
    const between = after
      .map(([edge, n]) => [edge, n - (before.get(edge) ?? 0)] as const)
      .filter(([, n]) => n > 0);
    expect(between).toHaveLength(1);
    expect(between[0]![1]).toBe(10);
    expect(between[0]![0]).toBeGreaterThanOrEqual(5000);
  });
});
