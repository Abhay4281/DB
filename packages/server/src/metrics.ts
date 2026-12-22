import { Histogram, type HistogramSnapshot } from "./histogram.js";

export interface CommandMetrics {
  /** How many times it ran. */
  calls: number;
  /** How many of those got an error reply. */
  errors: number;
  /** Time spent running it in the server, µs (not network or queueing time). */
  latency: HistogramSnapshot;
}

/** Everything METRICS returns, apart from the engine's stats. */
export interface ServerMetricsSnapshot {
  uptimeSeconds: number;
  connections: {
    /** Open right now (a gauge). */
    open: number;
    /** Accepted since start (a counter). */
    accepted: number;
    /** Refused since start because the server was full (a counter, ADR-0012). */
    rejected: number;
    /** Closed since start for being idle too long (a counter, ADR-0012). */
    idleClosed: number;
  };
  /** Counters since start. */
  bytes: { received: number; sent: number };
  /** Connections closed for sending something that isn't valid RESP. */
  protocolErrors: number;
  /** Per command, for the commands that have run at least once. */
  commands: Record<string, CommandMetrics>;
}

/**
 * The server's live metrics (concept 7): counters, gauges and latency histograms. Everything is
 * a total since start; whoever reads it computes rates from the difference between two reads.
 */
export class ServerMetrics {
  readonly #startedAt = Date.now();
  readonly #known: ReadonlySet<string>;
  readonly #commands = new Map<string, { calls: number; errors: number; latency: Histogram }>();
  #accepted = 0;
  #rejected = 0;
  #idleClosed = 0;
  #received = 0;
  #sent = 0;
  #protocolErrors = 0;

  /** `known`: the command names to track one by one. */
  constructor(known: Iterable<string>) {
    this.#known = new Set(known);
  }

  connectionAccepted(): void {
    this.#accepted++;
  }

  connectionRejected(): void {
    this.#rejected++;
  }

  connectionIdleClosed(): void {
    this.#idleClosed++;
  }

  bytesReceived(n: number): void {
    this.#received += n;
  }

  bytesSent(n: number): void {
    this.#sent += n;
  }

  protocolError(): void {
    this.#protocolErrors++;
  }

  /**
   * Records one command. Names the server doesn't know are all counted as "UNKNOWN": a client
   * sending millions of made-up names must not make this map grow without limit.
   */
  commandRan(name: string, micros: number, failed: boolean): void {
    const key = this.#known.has(name) ? name : "UNKNOWN";
    let entry = this.#commands.get(key);
    if (entry === undefined) {
      entry = { calls: 0, errors: 0, latency: new Histogram() };
      this.#commands.set(key, entry);
    }
    entry.calls++;
    if (failed) entry.errors++;
    entry.latency.record(micros);
  }

  snapshot(openConnections: number): ServerMetricsSnapshot {
    const commands: Record<string, CommandMetrics> = {};
    for (const [name, entry] of [...this.#commands].sort(([a], [b]) => a.localeCompare(b))) {
      commands[name] = {
        calls: entry.calls,
        errors: entry.errors,
        latency: entry.latency.snapshot(),
      };
    }
    return {
      uptimeSeconds: Math.round((Date.now() - this.#startedAt) / 1000),
      connections: {
        open: openConnections,
        accepted: this.#accepted,
        rejected: this.#rejected,
        idleClosed: this.#idleClosed,
      },
      bytes: { received: this.#received, sent: this.#sent },
      protocolErrors: this.#protocolErrors,
      commands,
    };
  }
}
