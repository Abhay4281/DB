import { describe, expect, it } from "vitest";
import { runLoad } from "../src/harness.js";
import { describeMachine } from "../src/machine.js";
import { formatNumber, renderReport } from "../src/report.js";
import { SCENARIOS } from "../src/scenarios.js";
import { median, percentile, summarize } from "../src/stats.js";

describe("percentile (nearest rank)", () => {
  const hundred = Float64Array.from({ length: 100 }, (_, i) => i + 1); // 1..100

  it("returns real samples at the expected ranks", () => {
    expect(percentile(hundred, 50)).toBe(50);
    expect(percentile(hundred, 99)).toBe(99);
    expect(percentile(hundred, 99.9)).toBe(100);
    expect(percentile(hundred, 100)).toBe(100);
    expect(percentile(hundred, 0)).toBe(1);
  });

  it("works for tiny inputs", () => {
    expect(percentile([7], 50)).toBe(7);
    expect(percentile([1, 2], 50)).toBe(1);
    expect(percentile([], 50)).toBeNaN();
  });
});

describe("summarize", () => {
  it("shows what an average hides", () => {
    // 99 fast requests and one very slow one.
    const samples = [...Array.from({ length: 99 }, () => 1000), 1_000_000];
    const s = summarize(samples);
    expect(s.mean).toBeCloseTo(10_990, 5); // describes no request at all
    expect(s.p50).toBe(1000);
    expect(s.p99).toBe(1000);
    expect(s.max).toBe(1_000_000);
  });

  it("sorts numerically, not as text", () => {
    expect(summarize([9, 10, 100]).p50).toBe(10);
  });
});

describe("median", () => {
  it("handles odd and even counts", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

describe("runLoad", () => {
  it("runs callers concurrently and records every measured operation", async () => {
    let running = 0;
    let maxRunning = 0;
    const result = await runLoad(
      async () => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        await new Promise((resolve) => setTimeout(resolve, 2));
        running--;
      },
      { concurrency: 4, durationMs: 100, warmupMs: 20 },
    );
    expect(maxRunning).toBe(4);
    expect(result.latency.count).toBe(result.operations);
    expect(result.operations).toBeGreaterThan(0); // how many depends on how busy the machine is
    expect(result.latency.p50).toBeGreaterThanOrEqual(1500); // ≥ ~2 ms, in µs
  });
});

describe("report", () => {
  it("formats numbers for reading", () => {
    expect(formatNumber(12345.6)).toBe("12,346");
    expect(formatNumber(3.21)).toBe("3.2");
    expect(formatNumber(Number.NaN)).toBe("–");
  });

  it("renders every scenario of a quick run", async () => {
    const settings = { runs: 1, durationMs: 50, warmupMs: 10 };
    const quick = SCENARIOS.filter(
      (s) => s.name.startsWith("engine set, sync none") || s.name === "tcp PING, 1 client",
    );
    const results = [];
    for (const s of quick) results.push(await s.run(settings));
    const report = renderReport(describeMachine(), settings, results);
    expect(report).toMatch(/\| engine set, sync none, 1 caller \| [\d,.]+ \|/);
    expect(report).toMatch(/\| tcp PING, 1 client \|/);
  });
});
