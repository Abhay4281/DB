import { describe, expect, it } from "vitest";
import {
  NO_VALUE,
  formatBytes,
  formatClock,
  formatCount,
  formatMicros,
  formatPercent,
  formatUptime,
} from "../lib/format";

describe("formatCount", () => {
  it("keeps small numbers, trims decimals, and abbreviates large ones", () => {
    expect(formatCount(0)).toBe("0");
    expect(formatCount(0.4)).toBe("0.4");
    expect(formatCount(12.345)).toBe("12.3");
    expect(formatCount(950.6)).toBe("951");
    expect(formatCount(1000)).toBe("1k");
    expect(formatCount(18_412)).toBe("18.4k");
    expect(formatCount(2_500_000)).toBe("2.5M");
    expect(formatCount(3e9)).toBe("3G");
  });
  it("shows no value for NaN and infinity", () => {
    expect(formatCount(Number.NaN)).toBe(NO_VALUE);
    expect(formatCount(Infinity)).toBe(NO_VALUE);
  });
});

describe("formatBytes", () => {
  it("uses binary units", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1 KiB");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(4 * 1024 * 1024)).toBe("4 MiB");
    expect(formatBytes(64.25 * 1024 ** 3)).toBe("64.3 GiB");
  });
});

describe("formatMicros", () => {
  it("picks µs, ms or s", () => {
    expect(formatMicros(830.4)).toBe("830 µs");
    expect(formatMicros(1250)).toBe("1.25 ms");
    expect(formatMicros(13_400)).toBe("13.4 ms");
    expect(formatMicros(2_100_000)).toBe("2.1 s");
  });
  it("shows no value when the window was empty", () => {
    expect(formatMicros(null)).toBe(NO_VALUE);
  });
});

describe("formatUptime", () => {
  it("shows the two largest units", () => {
    expect(formatUptime(42.9)).toBe("42s");
    expect(formatUptime(303)).toBe("5m 3s");
    expect(formatUptime(2 * 3600 + 5 * 60 + 9)).toBe("2h 5m");
    expect(formatUptime(3 * 86_400 + 4 * 3600)).toBe("3d 4h");
    expect(formatUptime(-1)).toBe(NO_VALUE);
  });
});

describe("formatPercent and formatClock", () => {
  it("rounds, and has no value for an empty whole", () => {
    expect(formatPercent(1, 3)).toBe("33%");
    expect(formatPercent(5, 0)).toBe(NO_VALUE);
  });
  it("pads the clock", () => {
    expect(formatClock(new Date(2026, 0, 1, 4, 3, 7).getTime())).toBe("04:03:07");
  });
});
