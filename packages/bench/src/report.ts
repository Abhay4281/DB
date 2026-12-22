import type { MachineInfo } from "./machine.js";
import type { BenchSettings, ScenarioResult } from "./scenarios.js";
import { median } from "./stats.js";

/** 12345.6 → "12,346"; small numbers keep a decimal: 3.21 → "3.2". */
export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return "–";
  return n >= 100
    ? Math.round(n).toLocaleString("en")
    : n.toLocaleString("en", { maximumFractionDigits: 1 });
}

/** "12,000 (11,800–12,300)": the median, then the spread across runs. */
function withSpread(values: readonly number[]): string {
  const mid = formatNumber(median(values));
  if (values.length < 2) return mid;
  return `${mid} (${formatNumber(Math.min(...values))}–${formatNumber(Math.max(...values))})`;
}

function table(header: string[], rows: string[][]): string {
  const line = (cells: string[]): string => `| ${cells.join(" | ")} |`;
  return [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
}

/** The whole report, as Markdown: readable in a terminal and pasteable into the docs. */
export function renderReport(
  machine: MachineInfo,
  settings: BenchSettings,
  results: readonly ScenarioResult[],
): string {
  const load = results.filter((r) => r.kind === "load");
  const values = results.filter((r) => r.kind === "value");
  const parts = [
    "## Machine",
    "",
    `${machine.cpu}, ${machine.cores} logical cores, ${machine.memoryGiB} GiB RAM; ${machine.os}; Node ${machine.node}; ${machine.date.slice(0, 10)}.`,
    "",
    `${settings.runs} run(s) per scenario; load scenarios: ${settings.warmupMs} ms warm-up, ${settings.durationMs} ms measured.`,
    "Load is closed-loop (each caller waits for its reply before sending again). 100-byte values, 10,000 keys.",
  ];
  if (load.length > 0) {
    parts.push(
      "",
      "## Throughput and latency",
      "",
      "Throughput is the median run (slowest–fastest run). Latency in µs, from the median run.",
      "",
      table(
        ["Scenario", "ops/s", "p50", "p90", "p99", "p99.9", "max"],
        load.map((r) => [
          r.name,
          withSpread(r.opsPerSecond),
          formatNumber(r.latency.p50),
          formatNumber(r.latency.p90),
          formatNumber(r.latency.p99),
          formatNumber(r.latency.p999),
          formatNumber(r.latency.max),
        ]),
      ),
    );
  }
  if (values.length > 0) {
    parts.push(
      "",
      "## Measurements",
      "",
      table(
        ["Scenario", "Result", "Notes"],
        values.map((r) => [r.name, `${withSpread(r.values)} ${r.unit}`, r.notes.join("; ")]),
      ),
    );
  }
  return parts.join("\n") + "\n";
}
