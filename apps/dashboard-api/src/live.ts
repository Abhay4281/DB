import type { MetricsReport } from "@kvdb/server";

/**
 * One METRICS reading and when it was taken. Everything in it is a total since the server
 * started (Stage 7); this file turns consecutive readings into "what is happening now".
 */
export interface Reading {
  /** Milliseconds since the epoch, on the dashboard API's clock. */
  at: number;
  metrics: MetricsReport;
}

/** Latency of the recent window, in microseconds. */
export interface WindowLatency {
  /** Commands in the window. */
  count: number;
  p50: number | null;
  p99: number | null;
}

/** One point on the dashboard's charts: the state of the server at one moment. */
export interface LivePoint {
  at: number;
  uptimeSeconds: number;
  /** Commands per second since the previous reading, all commands together (METRICS excluded). */
  opsPerSecond: number;
  /** The same, per command. */
  opsByCommand: Record<string, number>;
  errorsPerSecond: number;
  bytesInPerSecond: number;
  bytesOutPerSecond: number;
  /** Latency over the last `windowSeconds` (METRICS excluded). */
  latency: WindowLatency;
  /** The same, per command. */
  latencyByCommand: Record<string, WindowLatency>;
  /** How many seconds `latency` actually covers (less just after start or a restart). */
  windowSeconds: number;
  connections: number;
  keys: number;
  totalBytes: number;
  liveBytes: number;
  segments: MetricsReport["engine"]["segments"];
  /** Group commits per second, and the average writes per commit, over the window. */
  commitsPerSecond: number;
  writesPerCommit: number | null;
}

/**
 * The dashboard's own METRICS calls (one a second) would show up as traffic. They are left out
 * of every total and chart, so watching doesn't change what is shown.
 */
const OWN_COMMAND = "METRICS";

/** A bucket list as the server sends it: [upper edge in µs, count], edges ascending. */
type Buckets = Array<[number, number]>;

/** `later − earlier`, bucket by bucket: the histogram of what happened between two readings. */
export function subtractBuckets(later: Buckets, earlier: Buckets | undefined): Buckets {
  const before = new Map(earlier ?? []);
  const out: Buckets = [];
  for (const [edge, count] of later) {
    const n = count - (before.get(edge) ?? 0);
    if (n > 0) out.push([edge, n]);
  }
  return out;
}

/** Adds bucket lists together (e.g. every command's), keeping edges ascending. */
export function addBuckets(lists: Buckets[]): Buckets {
  const sum = new Map<number, number>();
  for (const list of lists) for (const [edge, n] of list) sum.set(edge, (sum.get(edge) ?? 0) + n);
  return [...sum].sort(([a], [b]) => a - b);
}

/**
 * The value at percentile `p` of a bucket list: the upper edge of the bucket holding that rank,
 * as the server's own histogram does (never below the truth, at most 10% above). The last bucket
 * has no upper edge (Number.MAX_VALUE); for it, `max` (the largest value ever seen) is the best
 * honest answer.
 */
export function bucketPercentile(buckets: Buckets, p: number, max: number): number | null {
  const total = buckets.reduce((sum, [, n]) => sum + n, 0);
  if (total === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * total));
  let seen = 0;
  for (const [edge, n] of buckets) {
    seen += n;
    if (seen >= rank) return edge === Number.MAX_VALUE ? max : edge;
  }
  return max;
}

/**
 * Turns METRICS readings into chart points. Keeps the last `windowSeconds` of readings: rates
 * use the previous reading, recent latency uses the oldest one in the window.
 */
export class LiveTracker {
  readonly #windowMs: number;
  #readings: Reading[] = [];

  constructor(windowSeconds = 10) {
    this.#windowMs = windowSeconds * 1000;
  }

  /** Forget everything, e.g. after losing the connection to the server. */
  reset(): void {
    this.#readings = [];
  }

  add(reading: Reading): LivePoint {
    const previous = this.#readings[this.#readings.length - 1];
    // The server restarted: its totals began again from zero. Differences against older
    // readings would be negative, so start over from this reading.
    if (previous && restarted(previous.metrics, reading.metrics)) this.#readings = [];

    this.#readings.push(reading);
    // Keep the newest reading at least windowMs old (the window's start), drop older ones.
    while (this.#readings.length > 2 && reading.at - this.#readings[1]!.at >= this.#windowMs) {
      this.#readings.shift();
    }
    const last = this.#readings[this.#readings.length - 2]; // undefined for the first reading
    const oldest = this.#readings[0]!;
    return toPoint(reading, last, oldest === reading ? undefined : oldest);
  }
}

function restarted(before: MetricsReport, after: MetricsReport): boolean {
  if (after.uptimeSeconds < before.uptimeSeconds) return true;
  // Also catch a restart within the same second: a total that went down.
  return after.connections.accepted < before.connections.accepted;
}

function toPoint(
  now: Reading,
  previous: Reading | undefined,
  windowStart: Reading | undefined,
): LivePoint {
  const m = now.metrics;
  const seconds = previous ? (now.at - previous.at) / 1000 : 0;
  const rate = (current: number, before: number | undefined): number =>
    previous && seconds > 0 ? Math.max(0, current - (before ?? 0)) / seconds : 0;

  const opsByCommand: Record<string, number> = {};
  let ops = 0;
  let errors = 0;
  for (const [name, c] of Object.entries(m.commands)) {
    if (name === OWN_COMMAND) continue;
    const before = previous?.metrics.commands[name];
    opsByCommand[name] = rate(c.calls, before?.calls);
    ops += opsByCommand[name];
    errors += rate(c.errors, before?.errors);
  }

  // Recent latency: histogram now, minus the histogram at the start of the window.
  const latencyByCommand: Record<string, WindowLatency> = {};
  const recent: Buckets[] = [];
  let max = 0;
  for (const [name, c] of Object.entries(m.commands)) {
    if (name === OWN_COMMAND) continue;
    const diff = windowStart
      ? subtractBuckets(c.latency.buckets, windowStart.metrics.commands[name]?.latency.buckets)
      : c.latency.buckets;
    latencyByCommand[name] = windowLatency(diff, c.latency.max);
    recent.push(diff);
    max = Math.max(max, c.latency.max);
  }

  const commits = m.engine.commits;
  const startCommits = windowStart?.metrics.engine.commits ?? { batches: 0, writes: 0 };
  const batches = commits.batches - startCommits.batches;
  const writes = commits.writes - startCommits.writes;
  const windowSeconds = windowStart ? (now.at - windowStart.at) / 1000 : m.uptimeSeconds;

  return {
    at: now.at,
    uptimeSeconds: m.uptimeSeconds,
    opsPerSecond: ops,
    opsByCommand,
    errorsPerSecond: errors,
    bytesInPerSecond: rate(m.bytes.received, previous?.metrics.bytes.received),
    bytesOutPerSecond: rate(m.bytes.sent, previous?.metrics.bytes.sent),
    latency: windowLatency(addBuckets(recent), max),
    latencyByCommand,
    windowSeconds,
    connections: m.connections.open,
    keys: m.engine.keys,
    totalBytes: m.engine.totalBytes,
    liveBytes: m.engine.liveBytes,
    segments: m.engine.segments,
    commitsPerSecond: windowSeconds > 0 ? batches / windowSeconds : 0,
    writesPerCommit: batches > 0 ? writes / batches : null,
  };
}

function windowLatency(buckets: Buckets, max: number): WindowLatency {
  return {
    count: buckets.reduce((sum, [, n]) => sum + n, 0),
    p50: bucketPercentile(buckets, 50, max),
    p99: bucketPercentile(buckets, 99, max),
  };
}
