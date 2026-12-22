import type { LivePoint, ServerStatus } from "@kvdb/dashboard-api";
import { formatUptime } from "../lib/format";
import type { Link } from "../lib/live";
import { StatusBadge } from "./StatusBadge";

/**
 * Two links can fail, and the header says which: page → dashboard API (the WebSocket), and
 * dashboard API → database server (`status`, from the poller). On the left, the button that
 * opens the guide.
 */
export function Header(props: {
  link: Link;
  status: ServerStatus | null;
  latest: LivePoint | undefined;
  guideOpen: boolean;
  onGuide: () => void;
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
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={props.onGuide}
          aria-expanded={props.guideOpen}
          aria-controls="kvdb-guide"
          className="flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1 text-sm hover:bg-grid"
        >
          <BookIcon />
          {props.guideOpen ? "Close guide" : "Guide"}
        </button>
        <h1 className="text-xl font-semibold">kvdb</h1>
      </div>
      <div className="flex flex-wrap items-baseline gap-4">
        {badge}
        {status?.connected === true && latest !== undefined && (
          <span className="text-sm text-ink-2">up {formatUptime(latest.uptimeSeconds)}</span>
        )}
      </div>
    </header>
  );
}

function BookIcon() {
  return (
    <svg
      aria-hidden
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2 4h6a4 4 0 0 1 4 4v12a3 3 0 0 0-3-3H2z" />
      <path d="M22 4h-6a4 4 0 0 0-4 4v12a3 3 0 0 1 3-3h7z" />
    </svg>
  );
}
