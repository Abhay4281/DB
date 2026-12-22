/**
 * A state shown as icon + label, never colour alone: the icon's shape differs per state
 * (filled dot, hollow ring, cross), so the badge reads the same without colour vision.
 */
export type State = "good" | "pending" | "critical";

const ICON: Record<State, { glyph: string; color: string }> = {
  good: { glyph: "●", color: "text-good" },
  pending: { glyph: "○", color: "text-warning" },
  critical: { glyph: "✕", color: "text-critical" },
};

export function StatusBadge(props: { state: State; label: string }) {
  const icon = ICON[props.state];
  return (
    <span className="inline-flex items-center gap-1.5 text-sm">
      <span aria-hidden className={icon.color}>
        {icon.glyph}
      </span>
      <span>{props.label}</span>
    </span>
  );
}
