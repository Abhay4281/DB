import { performance } from "node:perf_hooks";
import { type LatencySummary, summarize } from "./stats.js";

/** One operation. `worker` is which of the concurrent callers runs it; `i` counts its calls. */
export type Operation = (worker: number, i: number) => Promise<void>;

export interface LoadOptions {
  /** How many callers run operations at the same time. Each waits for its previous one. */
  concurrency: number;
  /** Measured time, in milliseconds. */
  durationMs: number;
  /** Time run first and thrown away (JIT warm-up, caches), in milliseconds. */
  warmupMs: number;
}

export interface LoadResult {
  operations: number;
  seconds: number;
  opsPerSecond: number;
  /** Microseconds, from every operation in the measured period. */
  latency: LatencySummary;
}

/** Grows like an array, but stores plain doubles: millions of samples without boxing. */
class Samples {
  #data = new Float64Array(1 << 16);
  #length = 0;

  push(value: number): void {
    if (this.#length === this.#data.length) {
      const bigger = new Float64Array(this.#data.length * 2);
      bigger.set(this.#data);
      this.#data = bigger;
    }
    this.#data[this.#length++] = value;
  }

  values(): Float64Array {
    return this.#data.subarray(0, this.#length);
  }
}

/**
 * A CLOSED-LOOP load generator: `concurrency` callers, each starting its next operation only when
 * the previous one has finished. Simple and common, but it under-reports stalls: while the system
 * is stuck, the callers stop sending (coordinated omission, journal Stage 7 concept 5). Results
 * should be read as "latency seen by N busy callers", not "latency at a given request rate".
 */
export async function runLoad(op: Operation, options: LoadOptions): Promise<LoadResult> {
  const { concurrency, durationMs, warmupMs } = options;
  if (!(concurrency >= 1)) throw new RangeError("concurrency must be at least 1");

  // Warm-up: same work, results discarded.
  await runWorkers(op, concurrency, performance.now() + warmupMs, undefined);

  const samples = new Samples();
  const start = performance.now();
  const operations = await runWorkers(op, concurrency, start + durationMs, samples);
  const seconds = (performance.now() - start) / 1000;

  return {
    operations,
    seconds,
    opsPerSecond: operations / seconds,
    latency: summarize(samples.values()),
  };
}

async function runWorkers(
  op: Operation,
  concurrency: number,
  deadline: number,
  samples: Samples | undefined,
): Promise<number> {
  let operations = 0;
  const counters = new Array<number>(concurrency).fill(0);
  const worker = async (id: number): Promise<void> => {
    // Every caller finishes the operation it started, so the run ends slightly after deadline.
    while (performance.now() < deadline) {
      const i = counters[id]!++;
      const t0 = performance.now();
      await op(id, i);
      samples?.push((performance.now() - t0) * 1000); // ms → µs
      operations++;
    }
  };
  await Promise.all(Array.from({ length: concurrency }, (_, id) => worker(id)));
  return operations;
}

/** Times `fn` once, in milliseconds. For things that happen once, like opening a database. */
export async function timeOnce(fn: () => Promise<unknown>): Promise<number> {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
}
