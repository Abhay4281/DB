import type { MetricsReport } from "@kvdb/server";
import { describe, expect, it } from "vitest";
import { LiveTracker, addBuckets, bucketPercentile, subtractBuckets } from "../src/live.js";

type Buckets = Array<[number, number]>;

/** A METRICS report with only the fields that matter here. */
function report(options: {
  uptime: number;
  accepted?: number;
  commands?: Record<string, { calls: number; errors?: number; buckets?: Buckets; max?: number }>;
  bytes?: [number, number];
  commits?: [number, number];
}): MetricsReport {
  const commands: MetricsReport["commands"] = {};
  for (const [name, c] of Object.entries(options.commands ?? {})) {
    commands[name] = {
      calls: c.calls,
      errors: c.errors ?? 0,
      latency: {
        count: c.calls,
        mean: 0,
        p50: 0,
        p90: 0,
        p99: 0,
        p999: 0,
        max: c.max ?? 0,
        buckets: c.buckets ?? [],
      },
    };
  }
  return {
    uptimeSeconds: options.uptime,
    connections: { open: 1, accepted: options.accepted ?? 1, rejected: 0, idleClosed: 0 },
    bytes: { received: options.bytes?.[0] ?? 0, sent: options.bytes?.[1] ?? 0 },
    protocolErrors: 0,
    commands,
    engine: {
      keys: 3,
      totalBytes: 100,
      liveBytes: 60,
      segments: [],
      commits: { batches: options.commits?.[0] ?? 0, writes: options.commits?.[1] ?? 0 },
    },
  };
}

describe("bucket arithmetic", () => {
  it("subtracts an older snapshot, keeping only what happened in between", () => {
    expect(
      subtractBuckets(
        [
          [10, 5],
          [20, 7],
          [30, 1],
        ],
        [
          [10, 5],
          [20, 3],
        ],
      ),
    ).toEqual([
      [20, 4],
      [30, 1],
    ]);
    expect(subtractBuckets([[10, 2]], undefined)).toEqual([[10, 2]]);
  });

  it("adds lists together in edge order", () => {
    expect(
      addBuckets([
        [
          [20, 1],
          [5, 2],
        ],
        [[20, 3]],
      ]),
    ).toEqual([
      [5, 2],
      [20, 4],
    ]);
  });

  it("reads percentiles as bucket upper edges, and the max for the open last bucket", () => {
    const buckets: Buckets = [
      [10, 98],
      [100, 1],
      [Number.MAX_VALUE, 1],
    ];
    expect(bucketPercentile(buckets, 50, 5e7)).toBe(10);
    expect(bucketPercentile(buckets, 99, 5e7)).toBe(100);
    expect(bucketPercentile(buckets, 100, 5e7)).toBe(5e7);
    expect(bucketPercentile([], 50, 1)).toBeNull();
  });
});

describe("LiveTracker", () => {
  it("turns totals into per-second rates", () => {
    const t = new LiveTracker();
    t.add({
      at: 0,
      metrics: report({ uptime: 10, commands: { GET: { calls: 100 } }, bytes: [1000, 5000] }),
    });
    const p = t.add({
      at: 2000,
      metrics: report({
        uptime: 12,
        commands: { GET: { calls: 300, errors: 4 }, SET: { calls: 50 } },
        bytes: [3000, 9000],
      }),
    });
    expect(p.opsByCommand).toEqual({ GET: 100, SET: 25 });
    expect(p.opsPerSecond).toBe(125);
    expect(p.errorsPerSecond).toBe(2);
    expect(p.bytesInPerSecond).toBe(1000);
    expect(p.bytesOutPerSecond).toBe(2000);
  });

  it("leaves the dashboard's own METRICS calls out of everything", () => {
    const t = new LiveTracker();
    t.add({ at: 0, metrics: report({ uptime: 1, commands: { METRICS: { calls: 1 } } }) });
    const p = t.add({
      at: 1000,
      metrics: report({ uptime: 2, commands: { METRICS: { calls: 2 } } }),
    });
    expect(p.opsPerSecond).toBe(0);
    expect(p.opsByCommand).toEqual({});
    expect(p.latency.count).toBe(0);
  });

  it("computes latency over the last window only, not since start", () => {
    const t = new LiveTracker(10);
    // An hour of fast requests...
    t.add({
      at: 0,
      metrics: report({ uptime: 3600, commands: { GET: { calls: 1e6, buckets: [[50, 1e6]] } } }),
    });
    // ...then 10 seconds of slow ones.
    const p = t.add({
      at: 10_000,
      metrics: report({
        uptime: 3610,
        commands: {
          GET: {
            calls: 1e6 + 1000,
            buckets: [
              [50, 1e6],
              [5000, 1000],
            ],
          },
        },
      }),
    });
    expect(p.latency).toEqual({ count: 1000, p50: 5000, p99: 5000 });
    expect(p.windowSeconds).toBe(10);
    // Since start, p99 would still say 50 µs: the slow window would be invisible.
  });

  it("slides the window forward as readings arrive", () => {
    const t = new LiveTracker(10);
    for (let s = 0; s <= 30; s++) {
      const p = t.add({
        at: s * 1000,
        metrics: report({
          uptime: s,
          commands: { GET: { calls: s * 10, buckets: [[50, s * 10]] } },
        }),
      });
      if (s >= 10) {
        expect(p.windowSeconds).toBe(10);
        expect(p.latency.count).toBe(100); // 10 seconds × 10 per second
      }
    }
  });

  it("starts over when the server restarts, instead of showing negative rates", () => {
    const t = new LiveTracker();
    t.add({
      at: 0,
      metrics: report({ uptime: 500, accepted: 9, commands: { GET: { calls: 5000 } } }),
    });
    const p = t.add({
      at: 1000,
      metrics: report({ uptime: 0, accepted: 1, commands: { GET: { calls: 3 } } }),
    });
    expect(p.opsPerSecond).toBe(0); // no previous reading since the restart: no rate yet
    const q = t.add({
      at: 2000,
      metrics: report({ uptime: 1, accepted: 1, commands: { GET: { calls: 13 } } }),
    });
    expect(q.opsPerSecond).toBe(10);
  });

  it("measures the window from the new server's zero after a restart", () => {
    // Rates alone can't show a missed restart (a negative difference is clamped to 0), but the
    // window's figures can: subtracted from the old server's totals, they come out wrong.
    const before = {
      uptime: 500,
      accepted: 9,
      commands: { GET: { calls: 5000, buckets: [[10, 5000]] as Buckets, max: 10 } },
      commits: [1000, 4000] as [number, number],
    };
    const after = {
      uptime: 0,
      accepted: 1,
      commands: { GET: { calls: 3, buckets: [[10, 3]] as Buckets, max: 10 } },
      commits: [2, 6] as [number, number],
    };
    const t = new LiveTracker();
    t.add({ at: 0, metrics: report(before) });
    const p = t.add({ at: 1000, metrics: report(after) });
    expect(p.latency.count).toBe(3); // the new server's 3 commands, not 3 − 5000
    expect(p.writesPerCommit).toBe(3); // 6 writes in 2 commits since the restart

    // A restart within the same second: uptime didn't go down, but the accepted count did.
    const u = new LiveTracker();
    u.add({ at: 0, metrics: report({ ...before, uptime: 0 }) });
    expect(u.add({ at: 500, metrics: report(after) }).latency.count).toBe(3);
  });

  it("reports group commits and the average batch over the window", () => {
    const t = new LiveTracker(10);
    t.add({ at: 0, metrics: report({ uptime: 1, commits: [100, 100] }) });
    const p = t.add({ at: 10_000, metrics: report({ uptime: 11, commits: [150, 500] }) });
    expect(p.commitsPerSecond).toBe(5);
    expect(p.writesPerCommit).toBe(8);
  });
});
