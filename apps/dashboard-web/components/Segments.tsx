"use client";

import { useState } from "react";
import type { LivePoint } from "@kvdb/dashboard-api";
import { runCommand } from "../lib/api";
import { formatBytes, formatPercent } from "../lib/format";
import { Card } from "./Card";

type Outcome = { state: "idle" } | { state: "running" } | { state: "done"; text: string };

/** The result COMPACT sends back (Stage 4), shown after the button is pressed. */
interface CompactionResult {
  segmentsCompacted: number;
  bytesBefore: number;
  bytesAfter: number;
}

/**
 * The engine's segment files: size, and how much of each is still live (dead bytes are
 * overwritten or deleted records that compaction would reclaim). The Compact button runs COMPACT
 * through the same console endpoint as a typed command.
 */
export function Segments(props: { latest: LivePoint | undefined }) {
  const [outcome, setOutcome] = useState<Outcome>({ state: "idle" });
  const segments = props.latest?.segments ?? [];
  const largest = Math.max(1, ...segments.map((s) => s.bytes));

  async function compact() {
    setOutcome({ state: "running" });
    const result = await runCommand("COMPACT");
    if (!result.ok) {
      setOutcome({ state: "done", text: `Failed: ${result.error}` });
    } else if (result.reply.kind === "error") {
      setOutcome({ state: "done", text: result.reply.display });
    } else {
      const r = JSON.parse(result.reply.display) as CompactionResult;
      setOutcome({
        state: "done",
        text:
          r.segmentsCompacted === 0
            ? "Nothing to compact: only the active segment exists."
            : `Compacted ${r.segmentsCompacted} segment(s): ${formatBytes(r.bytesBefore)} → ${formatBytes(r.bytesAfter)}`,
      });
    }
  }

  return (
    <Card
      title="Segments"
      aside={
        <button
          type="button"
          onClick={() => void compact()}
          disabled={outcome.state === "running" || props.latest === undefined}
          className="rounded-md border border-line px-3 py-1 text-xs font-medium text-ink hover:bg-grid disabled:opacity-50"
        >
          {outcome.state === "running" ? "Compacting…" : "Compact"}
        </button>
      }
    >
      <div className="mb-2 flex gap-4 text-xs text-ink-2">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-sm bg-series-1" />
          Live
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-sm bg-dead" />
          Dead
        </span>
      </div>
      <table className="w-full text-sm tabular-nums">
        <thead className="text-xs text-ink-2">
          <tr>
            <th className="text-left font-normal">Segment</th>
            <th className="text-right font-normal">Size</th>
            <th className="text-right font-normal">Live</th>
            <th className="w-1/2 font-normal" />
          </tr>
        </thead>
        <tbody>
          {segments.map((s) => {
            const live = (s.liveBytes / largest) * 100;
            const dead = ((s.bytes - s.liveBytes) / largest) * 100;
            return (
              <tr key={s.id}>
                <td className="py-1">
                  {s.id}
                  {s.active && <span className="ml-2 text-xs text-ink-2">active</span>}
                </td>
                <td className="text-right">{formatBytes(s.bytes)}</td>
                <td className="text-right">{formatPercent(s.liveBytes, s.bytes)}</td>
                <td className="pl-4">
                  {/* Live then dead, scaled to the largest segment, with a 2 px gap between. */}
                  <div className="flex h-2.5 gap-0.5" title={`${formatBytes(s.liveBytes)} live`}>
                    {live > 0 && (
                      <div className="rounded-sm bg-series-1" style={{ width: `${live}%` }} />
                    )}
                    {dead > 0 && (
                      <div className="rounded-sm bg-dead" style={{ width: `${dead}%` }} />
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {segments.length === 0 && <p className="text-sm text-ink-2">No data yet.</p>}
      {outcome.state === "done" && <p className="mt-3 text-xs text-ink-2">{outcome.text}</p>}
    </Card>
  );
}
