import { KVClient } from "@kvdb/client";
import type { MetricsReport } from "@kvdb/server";
import { type LivePoint, LiveTracker } from "./live.js";

/** Whether the dashboard can reach the database server right now. */
export type ServerStatus =
  { connected: true; address: string } | { connected: false; address: string; error: string };

/** What the poller tells its subscribers (and the WebSocket sends to pages). */
export type LiveEvent =
  | { type: "point"; point: LivePoint; status: ServerStatus }
  | { type: "status"; status: ServerStatus };

export interface PollerOptions {
  host: string;
  port: number;
  /** How often to read METRICS. Default 1000 ms. */
  intervalMs?: number;
  /** Points kept for pages that connect later: default 300 (5 minutes at 1 per second). */
  historySize?: number;
}

/**
 * Reads METRICS from the database server on a timer, turns the readings into points
 * (LiveTracker), keeps a bounded history, and tells every subscriber. However many pages are
 * open, the database gets one request per interval (fan-out, concept 1).
 */
export class MetricsPoller {
  readonly #host: string;
  readonly #port: number;
  readonly #intervalMs: number;
  readonly #historySize: number;
  readonly #tracker = new LiveTracker();
  readonly #listeners = new Set<(event: LiveEvent) => void>();
  #history: LivePoint[] = [];
  #client: KVClient | undefined;
  #status: ServerStatus;
  #timer: NodeJS.Timeout | undefined;
  #running = false;
  /** The tick in progress, so stop() can wait for it. */
  #tick: Promise<void> = Promise.resolve();

  constructor(options: PollerOptions) {
    this.#host = options.host;
    this.#port = options.port;
    this.#intervalMs = options.intervalMs ?? 1000;
    this.#historySize = options.historySize ?? 300;
    this.#status = { connected: false, address: this.#address(), error: "not started" };
  }

  get status(): ServerStatus {
    return this.#status;
  }

  /** The most recent points, oldest first. */
  get history(): readonly LivePoint[] {
    return this.#history;
  }

  /** Calls `listener` for every new point and status change. Returns the unsubscribe function. */
  subscribe(listener: (event: LiveEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#schedule(0);
  }

  async stop(): Promise<void> {
    this.#running = false;
    clearTimeout(this.#timer);
    await this.#tick;
    await this.#client?.close().catch(() => undefined);
    this.#client = undefined;
  }

  /**
   * The next tick starts `delay` ms after the previous one FINISHED (setTimeout, not
   * setInterval), so a slow server can never pile up overlapping requests.
   */
  #schedule(delay: number): void {
    this.#timer = setTimeout(() => {
      this.#tick = this.#poll().finally(() => {
        if (this.#running) this.#schedule(this.#intervalMs);
      });
    }, delay);
  }

  async #poll(): Promise<void> {
    try {
      if (!this.#client?.isOpen) {
        this.#client = await KVClient.connect({ host: this.#host, port: this.#port });
      }
      const metrics = checkMetrics(await this.#client.metrics());
      const point = this.#tracker.add({ at: Date.now(), metrics });
      this.#history.push(point);
      if (this.#history.length > this.#historySize) this.#history.shift();
      this.#setStatus({ connected: true, address: this.#address() }, false);
      this.#emit({ type: "point", point, status: this.#status });
    } catch (err) {
      // Lost or never had the server: rates across the gap would be meaningless.
      this.#tracker.reset();
      const error = err instanceof Error ? err.message : String(err);
      this.#setStatus({ connected: false, address: this.#address(), error }, true);
    }
  }

  #setStatus(status: ServerStatus, announce: boolean): void {
    const changed =
      status.connected !== this.#status.connected ||
      (!status.connected && !this.#status.connected && status.error !== this.#status.error);
    this.#status = status;
    if (changed && announce) this.#emit({ type: "status", status });
  }

  #emit(event: LiveEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // One broken subscriber must not stop the others.
      }
    }
  }

  #address(): string {
    return `${this.#host}:${this.#port}`;
  }
}

/**
 * METRICS is JSON from the network: check the fields the dashboard relies on before trusting
 * it, so a wrong server (or a future format change) gives a clear error, not a crash later.
 */
export function checkMetrics(value: unknown): MetricsReport {
  const m = value as Partial<MetricsReport> | null;
  const ok =
    typeof m === "object" &&
    m !== null &&
    typeof m.uptimeSeconds === "number" &&
    typeof m.commands === "object" &&
    m.commands !== null &&
    typeof m.connections?.open === "number" &&
    typeof m.bytes?.received === "number" &&
    typeof m.engine?.keys === "number" &&
    Array.isArray(m.engine.segments) &&
    typeof m.engine.commits?.batches === "number";
  if (!ok) throw new Error("METRICS reply is not in the expected format");
  return m as MetricsReport;
}
