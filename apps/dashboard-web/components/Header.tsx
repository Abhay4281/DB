import type { LivePoint, ServerStatus } from "@kvdb/dashboard-api";
import { formatUptime } from "../lib/format";
import type { Link } from "../lib/live";
import { StatusBadge } from "./StatusBadge";

/**
 * Two links can fail, and the header says which: page → dashboard API (the WebSocket), and
 * dashboard API → database server (`status`, from the poller).
 */
export function Header(props: {
  link: Link;
  status: ServerStatus | null;
  latest: LivePoint | undefined;
}) {
  const { link, status, latest } = props;
  let badge;
  if (link !== "open" || status === null) {
    badge =
      link === "closed" ? (
        <StatusBadge state="critical" label="Dashboard API unreachable, retrying" />
      ) : (
        <StatusBadge state="pending" label="Connecting to the dashboard API" />
      );
  } else if (status.connected) {
    badge = <StatusBadge state="good" label={`Connected to ${status.address}`} />;
  } else {
    badge = <StatusBadge state="critical" label={`${status.address} down: ${status.error}`} />;
  }

  return (
    <header className="flex flex-wrap items-baseline justify-between gap-3">
      <h1 className="text-xl font-semibold">kvdb</h1>
      <div className="flex flex-wrap items-baseline gap-4">
        {badge}
        {status?.connected === true && latest !== undefined && (
          <span className="text-sm text-ink-2">up {formatUptime(latest.uptimeSeconds)}</span>
        )}
      </div>
    </header>
  );
}
