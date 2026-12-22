import type { LivePoint } from "@kvdb/dashboard-api";
import { NO_VALUE, formatBytes, formatCount, formatMicros, formatPercent } from "../lib/format";

/** A headline number: label, value, and one line of context. */
function Tile(props: { label: string; value: string; detail: string }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <div className="text-xs text-ink-2">{props.label}</div>
      <div className="mt-1 text-2xl font-semibold">{props.value}</div>
      <div className="mt-1 text-xs text-ink-2">{props.detail}</div>
    </div>
  );
}

/** The KPI row: what is happening right now, one number each. */
export function Tiles(props: { latest: LivePoint | undefined }) {
  const p = props.latest;
  const window = p === undefined ? "" : `last ${Math.round(p.windowSeconds)} s`;
  return (
    <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
      <Tile
        label="Commands / s"
        value={p ? formatCount(p.opsPerSecond) : NO_VALUE}
        detail={p ? `${formatCount(p.errorsPerSecond)} errors / s` : NO_VALUE}
      />
      <Tile
        label="p99 latency"
        value={p ? formatMicros(p.latency.p99) : NO_VALUE}
        detail={p ? `p50 ${formatMicros(p.latency.p50)}, ${window}` : NO_VALUE}
      />
      <Tile
        label="Connections"
        value={p ? formatCount(p.connections) : NO_VALUE}
        detail="open now"
      />
      <Tile label="Keys" value={p ? formatCount(p.keys) : NO_VALUE} detail="live in the index" />
      <Tile
        label="On disk"
        value={p ? formatBytes(p.totalBytes) : NO_VALUE}
        detail={p ? `${formatPercent(p.liveBytes, p.totalBytes)} live` : NO_VALUE}
      />
      <Tile
        label="Writes per commit"
        value={p?.writesPerCommit != null ? p.writesPerCommit.toFixed(1) : NO_VALUE}
        detail={p ? `${formatCount(p.commitsPerSecond)} commits / s, ${window}` : NO_VALUE}
      />
    </div>
  );
}
