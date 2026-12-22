/**
 * How numbers are written on the dashboard. Pure functions, so they are unit-tested
 * (test/format.test.ts) and the page, the tiles and the chart tooltips all agree.
 */

/** Shown wherever there is no value yet (no traffic in the window, server down). */
export const NO_VALUE = "—";

/** 0.4 → "0.4", 950 → "950", 18_412 → "18.4k", 2_500_000 → "2.5M". */
export function formatCount(n: number): string {
  if (!Number.isFinite(n)) return NO_VALUE;
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${trim(n / 1e9)}G`;
  if (abs >= 1e6) return `${trim(n / 1e6)}M`;
  if (abs >= 1e3) return `${trim(n / 1e3)}k`;
  if (abs >= 100 || Number.isInteger(n)) return String(Math.round(n));
  return trim(n);
}

/** Bytes in binary units, as the engine's own sizes (4 MiB batches, 64 MiB segments). */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n)) return NO_VALUE;
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = n;
  let unit = 0;
  while (Math.abs(value) >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${Math.round(value)} B` : `${trim(value)} ${units[unit]}`;
}

/** A latency in microseconds (the server's histogram unit): "830 µs", "1.25 ms", "2.1 s". */
export function formatMicros(us: number | null): string {
  if (us === null || !Number.isFinite(us)) return NO_VALUE;
  if (us < 1000) return `${Math.round(us)} µs`;
  if (us < 1e6) return `${trim(us / 1000, us < 10_000 ? 2 : 1)} ms`;
  return `${trim(us / 1e6)} s`;
}

/** Uptime, two largest units: "42s", "5m 3s", "2h 5m", "3d 4h". */
export function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return NO_VALUE;
  const s = Math.floor(seconds);
  const days = Math.floor(s / 86_400);
  const hours = Math.floor((s % 86_400) / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

/** part / whole as a whole-number percentage; NO_VALUE when whole is 0. */
export function formatPercent(part: number, whole: number): string {
  if (whole <= 0 || !Number.isFinite(part / whole)) return NO_VALUE;
  return `${Math.round((part / whole) * 100)}%`;
}

/** A clock time for chart axes and tooltips: "14:03:27". */
export function formatClock(at: number): string {
  const d = new Date(at);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

/** At most `digits` decimals, without trailing zeros: 18.40 → "18.4", 2.00 → "2". */
function trim(n: number, digits = 1): string {
  return String(Number(n.toFixed(digits)));
}
