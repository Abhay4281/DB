"use client";

import type { LivePoint } from "@kvdb/dashboard-api";
import { formatBytes, formatCount, formatMicros } from "../lib/format";
import { latencyRows, opsRows, trafficRows } from "../lib/series";
import { TimeChart } from "./TimeChart";

/**
 * The three charts over the last 5 minutes. Each has one y axis: ops, latency and bytes are
 * different units, so they are three charts, never one chart with two scales.
 */
export function Charts(props: { points: readonly LivePoint[] }) {
  const { points } = props;
  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <TimeChart
        title="Commands per second"
        aside="by command, METRICS excluded"
        rows={opsRows(points)}
        series={[
          { key: "GET", label: "GET", color: "var(--series-1)" },
          { key: "SET", label: "SET", color: "var(--series-2)" },
          { key: "DEL", label: "DEL", color: "var(--series-3)" },
          { key: "Other", label: "Other", color: "var(--series-4)" },
        ]}
        format={formatCount}
      />
      <TimeChart
        title="Latency"
        aside="over the last 10 s"
        rows={latencyRows(points)}
        series={[
          { key: "p50", label: "p50", color: "var(--series-1)" },
          { key: "p99", label: "p99", color: "var(--series-2)" },
        ]}
        format={formatMicros}
      />
      <TimeChart
        title="Network"
        aside="bytes per second"
        rows={trafficRows(points)}
        series={[
          { key: "in", label: "In", color: "var(--series-1)" },
          { key: "out", label: "Out", color: "var(--series-2)" },
        ]}
        format={formatBytes}
      />
    </div>
  );
}
