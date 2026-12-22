/** Each bucket is this much wider than the one before: percentiles are within 10%. */
const GROWTH = 1.1;
const LOG_GROWTH = Math.log(GROWTH);
/** Buckets 1..N-1 cover 1 µs up to about 66 seconds; bucket N takes anything bigger. */
const BUCKETS = 190;

export interface HistogramSnapshot {
  count: number;
  /** Microseconds. Exact: computed from the sum, not from the buckets. */
  mean: number;
  /** Percentiles, in microseconds: the upper edge of the bucket holding that rank. */
  p50: number;
  p90: number;
  p99: number;
  p999: number;
  /** The largest value recorded, exact. */
  max: number;
  /**
   * The non-empty buckets as [upper edge in µs, count]; the last bucket's edge is
   * Number.MAX_VALUE, meaning "anything bigger". Counts only grow, so the difference
   * between two snapshots is the histogram of what happened in between (Stage 8 uses this for
   * "the last few seconds", the same way a rate is computed from two readings of a counter).
   */
  buckets: Array<[number, number]>;
}

/**
 * A latency histogram with logarithmic buckets (concept 3). Memory is fixed, however many values
 * are recorded: a server can keep one per command for months.
 *
 * Bucket 0 holds values below 1 µs. Bucket i (1 ≤ i ≤ BUCKETS) holds values from GROWTH^(i-1)
 * up to GROWTH^i µs. The last bucket also takes anything bigger.
 */
export class Histogram {
  // Float64, not Uint32: counts stay exact up to 2^53, far beyond 4 billion.
  readonly #counts = new Float64Array(BUCKETS + 1);
  #count = 0;
  #sum = 0;
  #max = 0;

  record(micros: number): void {
    if (!(micros >= 0)) return; // ignore NaN and negatives (a clock glitch)
    this.#counts[bucketOf(micros)]!++;
    this.#count++;
    this.#sum += micros;
    if (micros > this.#max) this.#max = micros;
  }

  get count(): number {
    return this.#count;
  }

  /**
   * The value at percentile `p` (0–100): the upper edge of the bucket that holds that rank, but
   * never more than the true maximum. Erring upwards means it never makes latency look better
   * than it was.
   */
  percentile(p: number): number {
    if (this.#count === 0) return Number.NaN;
    const rank = Math.max(1, Math.ceil((p / 100) * this.#count));
    let seen = 0;
    for (let i = 0; i < this.#counts.length; i++) {
      seen += this.#counts[i]!;
      if (seen >= rank) return Math.min(upperEdge(i), this.#max);
    }
    return this.#max;
  }

  snapshot(): HistogramSnapshot {
    const buckets: Array<[number, number]> = [];
    this.#counts.forEach((n, i) => {
      if (n > 0) buckets.push([round(upperEdge(i)), n]);
    });
    return {
      count: this.#count,
      mean: this.#count === 0 ? Number.NaN : round(this.#sum / this.#count),
      p50: round(this.percentile(50)),
      p90: round(this.percentile(90)),
      p99: round(this.percentile(99)),
      p999: round(this.percentile(99.9)),
      max: round(this.#max),
      buckets,
    };
  }
}

function bucketOf(micros: number): number {
  if (micros < 1) return 0;
  // A value exactly on an edge (GROWTH^k) belongs to bucket k, whose upper edge it is.
  return Math.min(BUCKETS, Math.max(1, Math.ceil(Math.log(micros) / LOG_GROWTH)));
}

/**
 * The highest value a bucket can hold. The last bucket also takes everything bigger, so it has
 * no real upper edge: Number.MAX_VALUE stands for "unbounded" (JSON can't hold Infinity), and
 * percentile() then falls back to the true maximum instead of reporting about 66 s.
 */
function upperEdge(bucket: number): number {
  if (bucket === 0) return 1;
  if (bucket === BUCKETS) return Number.MAX_VALUE;
  return GROWTH ** bucket;
}

/** Two decimals: enough for microseconds, and keeps the JSON short. */
function round(n: number): number {
  return Math.round(n * 100) / 100;
}
