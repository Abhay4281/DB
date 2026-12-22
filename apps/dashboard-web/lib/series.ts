import type { LivePoint } from "@kvdb/dashboard-api";

/**
 * Turns the live points into the rows the charts draw. Pure functions: tested in
 * test/series.test.ts.
 */

/**
 * The command series on the ops/s chart. Each command keeps its colour for good (colour follows
 * the entity, never its rank), so the three that carry the data have their own line and every
 * other command (PING, EXISTS, STATS, COMPACT, unknown names) is folded into "Other".
 */
export const COMMAND_SERIES = ["GET", "SET", "DEL", "Other"] as const;
export type CommandSeries = (typeof COMMAND_SERIES)[number];

export type OpsRow = { at: number } & Record<CommandSeries, number>;

export function opsRows(points: readonly LivePoint[]): OpsRow[] {
  return points.map((point) => {
    const row: OpsRow = { at: point.at, GET: 0, SET: 0, DEL: 0, Other: 0 };
    for (const [command, rate] of Object.entries(point.opsByCommand)) {
      const series: CommandSeries =
        command === "GET" || command === "SET" || command === "DEL" ? command : "Other";
      row[series] += rate;
    }
    return row;
  });
}

/** Types, not interfaces: a chart takes any row of numbers, which only a type alias satisfies. */

/** Latency in µs; null where the window had no commands (drawn as a gap, not as zero). */
export type LatencyRow = {
  at: number;
  p50: number | null;
  p99: number | null;
};

export function latencyRows(points: readonly LivePoint[]): LatencyRow[] {
  return points.map((point) => ({ at: point.at, p50: point.latency.p50, p99: point.latency.p99 }));
}

export type TrafficRow = {
  at: number;
  in: number;
  out: number;
};

export function trafficRows(points: readonly LivePoint[]): TrafficRow[] {
  return points.map((point) => ({
    at: point.at,
    in: point.bytesInPerSecond,
    out: point.bytesOutPerSecond,
  }));
}
