import type { LivePoint } from "@kvdb/dashboard-api";
import { describe, expect, it } from "vitest";
import { applyMessage, HISTORY_SIZE, type LiveState } from "../lib/live";
import { History, commandLines } from "../lib/commands";
import { latencyRows, opsRows, trafficRows } from "../lib/series";

function point(at: number, overrides: Partial<LivePoint> = {}): LivePoint {
  return {
    at,
    uptimeSeconds: 10,
    opsPerSecond: 0,
    opsByCommand: {},
    errorsPerSecond: 0,
    bytesInPerSecond: 0,
    bytesOutPerSecond: 0,
    latency: { count: 0, p50: null, p99: null },
    latencyByCommand: {},
    windowSeconds: 10,
    connections: 1,
    keys: 0,
    totalBytes: 0,
    liveBytes: 0,
    segments: [],
    commitsPerSecond: 0,
    writesPerCommit: null,
    ...overrides,
  };
}

describe("chart rows", () => {
  it("keeps GET, SET and DEL and folds every other command into Other", () => {
    const rows = opsRows([
      point(1, { opsByCommand: { GET: 10, SET: 5, PING: 2, EXISTS: 1, UNKNOWN: 0.5 } }),
    ]);
    expect(rows).toEqual([{ at: 1, GET: 10, SET: 5, DEL: 0, Other: 3.5 }]);
  });

  it("keeps an empty latency window as null (a gap, not a zero)", () => {
    const rows = latencyRows([point(1), point(2, { latency: { count: 5, p50: 100, p99: 900 } })]);
    expect(rows).toEqual([
      { at: 1, p50: null, p99: null },
      { at: 2, p50: 100, p99: 900 },
    ]);
  });

  it("maps traffic in and out", () => {
    expect(trafficRows([point(1, { bytesInPerSecond: 7, bytesOutPerSecond: 9 })])).toEqual([
      { at: 1, in: 7, out: 9 },
    ]);
  });
});

describe("applyMessage", () => {
  const empty: LiveState = { link: "open", status: null, points: [] };
  const status = { connected: true as const, address: "127.0.0.1:7379" };

  it("hello replaces the points; point appends; status only changes the status", () => {
    let state = applyMessage(empty, { type: "hello", status, history: [point(1), point(2)] });
    expect(state.points.map((p) => p.at)).toEqual([1, 2]);
    state = applyMessage(state, { type: "point", point: point(3), status });
    expect(state.points.map((p) => p.at)).toEqual([1, 2, 3]);
    const down = { connected: false as const, address: "127.0.0.1:7379", error: "ECONNREFUSED" };
    state = applyMessage(state, { type: "status", status: down });
    expect(state.status).toEqual(down);
    expect(state.points).toHaveLength(3);
    // A reconnect's hello brings the history back instead of adding to the old points.
    state = applyMessage(state, { type: "hello", status, history: [point(9)] });
    expect(state.points.map((p) => p.at)).toEqual([9]);
  });

  it("keeps at most HISTORY_SIZE points", () => {
    let state = applyMessage(empty, {
      type: "hello",
      status,
      history: Array.from({ length: HISTORY_SIZE }, (_, i) => point(i)),
    });
    state = applyMessage(state, { type: "point", point: point(HISTORY_SIZE), status });
    expect(state.points).toHaveLength(HISTORY_SIZE);
    expect(state.points[0]?.at).toBe(1);
    expect(state.points.at(-1)?.at).toBe(HISTORY_SIZE);
  });
});

describe("console helpers", () => {
  it("splits typed text into command lines", () => {
    expect(commandLines("SET a 1\r\n\n  GET a  \n")).toEqual(["SET a 1", "GET a"]);
    expect(commandLines("   \n")).toEqual([]);
  });

  it("walks history back and forward, restoring the draft", () => {
    const history = new History();
    history.add("SET a 1");
    history.add("GET a");
    history.add("GET a"); // a repeat is kept once
    expect(history.forward()).toBeUndefined(); // not browsing yet
    expect(history.back("DE")).toBe("GET a");
    expect(history.back("GET a")).toBe("SET a 1");
    expect(history.back("SET a 1")).toBeUndefined(); // at the oldest
    expect(history.forward()).toBe("GET a");
    expect(history.forward()).toBe("DE"); // the draft comes back
    expect(history.forward()).toBeUndefined();
  });

  it("drops the oldest entries past the limit", () => {
    const history = new History(2);
    history.add("a");
    history.add("b");
    history.add("c");
    expect(history.back("")).toBe("c");
    expect(history.back("")).toBe("b");
    expect(history.back("")).toBeUndefined();
  });
});
