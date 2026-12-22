#!/usr/bin/env node
// Runs the benchmarks: pnpm bench [--quick] [--only engine,tcp] [--runs 3] [--duration 2000]
//   [--json results.json] [--markdown results.md]
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { describeMachine } from "./machine.js";
import { renderReport } from "./report.js";
import { type BenchSettings, SCENARIOS, type ScenarioResult } from "./scenarios.js";

// `pnpm bench -- --quick` passes the "--" on: skip it.
const argv = process.argv.slice(2);
if (argv[0] === "--") argv.shift();

const { values } = parseArgs({
  args: argv,
  options: {
    quick: { type: "boolean", default: false },
    only: { type: "string" },
    runs: { type: "string" },
    duration: { type: "string" },
    json: { type: "string" },
    markdown: { type: "string" },
  },
});

const positiveInt = (name: string, text: string | undefined, fallback: number): number => {
  if (text === undefined) return fallback;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer`);
  return n;
};

const settings: BenchSettings = {
  runs: positiveInt("runs", values.runs, values.quick ? 1 : 3),
  durationMs: positiveInt("duration", values.duration, values.quick ? 500 : 2000),
  warmupMs: values.quick ? 200 : 500,
};

// --only engine,tcp: scenarios whose name or group contains any of the words.
const filters = values.only?.split(",").map((f) => f.trim().toLowerCase()) ?? [];
const chosen = SCENARIOS.filter(
  (s) => filters.length === 0 || filters.some((f) => s.name.includes(f) || s.group.includes(f)),
);
if (chosen.length === 0) throw new Error(`no scenario matches --only ${values.only}`);

const machine = describeMachine();
const results: ScenarioResult[] = [];
for (const scenario of chosen) {
  process.stderr.write(`running: ${scenario.name}\n`);
  results.push(await scenario.run(settings));
}

const report = renderReport(machine, settings, results);
process.stdout.write(`\n${report}`);
if (values.markdown) await writeFile(values.markdown, report);
if (values.json) {
  await writeFile(values.json, `${JSON.stringify({ machine, settings, results }, null, 2)}\n`);
}
