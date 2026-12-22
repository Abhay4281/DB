import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { crc32 as zlibCrc32 } from "node:zlib";
import { KVClient } from "@kvdb/client";
import { KV, type SyncMode, crc32 } from "@kvdb/engine";
import { KVServer } from "@kvdb/server";
import { type LoadResult, type Operation, runLoad, timeOnce } from "./harness.js";
import { type LatencySummary, median } from "./stats.js";

export interface BenchSettings {
  /** Measured time per run of a load scenario, ms. */
  durationMs: number;
  warmupMs: number;
  /** How many times each scenario runs. The median run is reported, with the spread. */
  runs: number;
}

/** Operations per second and latency: for scenarios that put load on the database. */
export interface LoadScenarioResult {
  kind: "load";
  name: string;
  /** Throughput of every run. */
  opsPerSecond: number[];
  /** Latency of the run with the median throughput, µs. */
  latency: LatencySummary;
}

/** One number measured several times: start-up time, checksum speed. */
export interface ValueScenarioResult {
  kind: "value";
  name: string;
  unit: string;
  values: number[];
  /** Extra facts worth printing next to the number. */
  notes: string[];
}

export type ScenarioResult = LoadScenarioResult | ValueScenarioResult;

export interface Scenario {
  name: string;
  group: string;
  run(settings: BenchSettings): Promise<ScenarioResult>;
}

const VALUE_SIZE = 100;
const KEY_COUNT = 10_000;

/** Keys made in advance, so making them isn't part of what is timed. */
const KEYS = Array.from({ length: KEY_COUNT }, (_, i) => Buffer.from(`key:${i}`));
/** A different key for each call, spread over workers. */
const keyFor = (worker: number, i: number): Buffer => KEYS[(worker * 7919 + i) % KEY_COUNT]!;

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "kvdb-bench-"));
}

async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}

async function dirBytes(dir: string): Promise<number> {
  let total = 0;
  for (const name of await readdir(dir)) total += (await stat(path.join(dir, name))).size;
  return total;
}

/** Fills a database with `count` keys of `valueSize` bytes. sync: "none", then closes it. */
async function fill(
  dir: string,
  count: number,
  valueSize: number,
  maxSegmentBytes?: number,
): Promise<void> {
  const db = await KV.open(
    dir,
    maxSegmentBytes ? { sync: "none", maxSegmentBytes } : { sync: "none" },
  );
  const value = randomBytes(valueSize);
  // 64 writes in flight at a time: fast, without holding every promise in memory.
  for (let i = 0; i < count; i += 64) {
    const batch: Promise<void>[] = [];
    for (let j = i; j < Math.min(i + 64, count); j++)
      batch.push(db.set(Buffer.from(`key:${j}`), value));
    await Promise.all(batch);
  }
  await db.close();
}

/**
 * Runs `once` `settings.runs` times; each run gets its own setup and teardown, so one run's
 * files can't speed up or slow down the next.
 */
async function loadScenario(
  name: string,
  settings: BenchSettings,
  concurrency: number,
  once: (load: (op: Operation) => Promise<LoadResult>) => Promise<LoadResult>,
): Promise<LoadScenarioResult> {
  const results: LoadResult[] = [];
  for (let r = 0; r < settings.runs; r++) {
    results.push(
      await once((op) =>
        runLoad(op, { concurrency, durationMs: settings.durationMs, warmupMs: settings.warmupMs }),
      ),
    );
  }
  const byThroughput = [...results].sort((a, b) => a.opsPerSecond - b.opsPerSecond);
  return {
    kind: "load",
    name,
    opsPerSecond: results.map((r) => r.opsPerSecond),
    latency: byThroughput[Math.floor(byThroughput.length / 2)]!.latency,
  };
}

// ---------------------------------------------------------------------------------------------
// Engine, in-process: no network.

function engineSet(sync: SyncMode, concurrency: number): Scenario {
  const name = `engine set, sync ${sync}, ${concurrency} caller${concurrency > 1 ? "s" : ""}`;
  return {
    name,
    group: "engine",
    run: (settings) =>
      loadScenario(name, settings, concurrency, async (load) => {
        const dir = await tempDir();
        const db = await KV.open(dir, { sync });
        const value = randomBytes(VALUE_SIZE);
        try {
          return await load((worker, i) => db.set(keyFor(worker, i), value));
        } finally {
          await db.close();
          await removeDir(dir);
        }
      }),
  };
}

function engineGet(concurrency: number): Scenario {
  const name = `engine get, ${concurrency} caller${concurrency > 1 ? "s" : ""}`;
  return {
    name,
    group: "engine",
    run: (settings) =>
      loadScenario(name, settings, concurrency, async (load) => {
        const dir = await tempDir();
        await fill(dir, KEY_COUNT, VALUE_SIZE);
        const db = await KV.open(dir);
        try {
          return await load(async (worker, i) => {
            if ((await db.get(keyFor(worker, i))) === undefined) throw new Error("missing key");
          });
        } finally {
          await db.close();
          await removeDir(dir);
        }
      }),
  };
}

// ---------------------------------------------------------------------------------------------
// Server over TCP on 127.0.0.1: the engine plus protocol, sockets and the event loop.

function tcp(command: "SET" | "GET" | "PING", sync: SyncMode, clients: number): Scenario {
  const name = `tcp ${command}${command === "SET" ? `, sync ${sync}` : ""}, ${clients} client${clients > 1 ? "s" : ""}`;
  return {
    name,
    group: "server",
    run: (settings) =>
      loadScenario(name, settings, clients, async (load) => {
        const dir = await tempDir();
        if (command === "GET") await fill(dir, KEY_COUNT, VALUE_SIZE);
        const db = await KV.open(dir, { sync });
        const server = await KVServer.start(db, { port: 0 });
        // One connection per caller, like separate application servers.
        const conns = await Promise.all(
          Array.from({ length: clients }, () => KVClient.connect({ port: server.port })),
        );
        const value = randomBytes(VALUE_SIZE);
        try {
          return await load(async (worker, i) => {
            const client = conns[worker]!;
            if (command === "SET") await client.set(keyFor(worker, i), value);
            else if (command === "GET") await client.get(keyFor(worker, i));
            else await client.ping();
          });
        } finally {
          await Promise.all(conns.map((c) => c.close()));
          await server.close();
          await db.close();
          await removeDir(dir);
        }
      }),
  };
}

// ---------------------------------------------------------------------------------------------
// Start-up: how long open() takes to rebuild the index from the log (hint files, ADR-0007).

/** Bytes a hint file would hold per key: key, key length, segment offset and size, CRC. */
const HINT_OVERHEAD = 2 + 4 + 4 + 4;

function startup(keys: number, valueSize: number): Scenario {
  const name = `open(): ${keys.toLocaleString("en")} keys × ${valueSize.toLocaleString("en")} B`;
  return {
    name,
    group: "startup",
    async run(settings) {
      const dir = await tempDir();
      try {
        await fill(dir, keys, valueSize);
        const bytes = await dirBytes(dir);
        const times: number[] = [];
        for (let r = 0; r < settings.runs; r++) {
          let db: KV | undefined;
          times.push(await timeOnce(async () => (db = await KV.open(dir))));
          await db!.close();
        }
        let keyBytes = 0;
        for (let j = 0; j < keys; j++) keyBytes += `key:${j}`.length; // the keys fill() wrote
        const hintBytes = keyBytes + keys * HINT_OVERHEAD;
        const mib = (n: number): string => `${(n / 2 ** 20).toFixed(1)} MiB`;
        return {
          kind: "value",
          name,
          unit: "ms",
          values: times,
          notes: [
            `log size ${mib(bytes)}, read at ${(bytes / 2 ** 20 / (median(times) / 1000)).toFixed(0)} MiB/s`,
            `a hint file would be about ${mib(hintBytes)} (${((hintBytes / bytes) * 100).toFixed(0)}% of the log)`,
          ],
        };
      } finally {
        await removeDir(dir);
      }
    },
  };
}

/**
 * Compaction of a log where every key was written twice: half the records are dead. Small
 * segments, so there are many files to merge.
 */
function compaction(keys: number): Scenario {
  const name = `compact(): ${keys.toLocaleString("en")} keys written twice × ${VALUE_SIZE} B`;
  return {
    name,
    group: "startup",
    async run(settings) {
      const times: number[] = [];
      let before = 0;
      let after = 0;
      for (let r = 0; r < settings.runs; r++) {
        const dir = await tempDir();
        try {
          await fill(dir, keys, VALUE_SIZE, 4 * 2 ** 20);
          await fill(dir, keys, VALUE_SIZE, 4 * 2 ** 20); // overwrite every key
          const db = await KV.open(dir, { maxSegmentBytes: 4 * 2 ** 20 });
          times.push(
            await timeOnce(
              async () => ({ bytesBefore: before, bytesAfter: after } = await db.compact()),
            ),
          );
          await db.close();
        } finally {
          await removeDir(dir);
        }
      }
      const mib = (n: number): string => `${(n / 2 ** 20).toFixed(1)} MiB`;
      return {
        kind: "value",
        name,
        unit: "ms",
        values: times,
        notes: [`${mib(before)} → ${mib(after)}`],
      };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Checksums: our table-based CRC32 against Node's built-in one (zlib, native code).

/** Where checksum results go, so the work that produced them can't be optimised away. */
export let blackhole = 0;

function checksum(which: "ours" | "zlib", size: number): Scenario {
  const label = size >= 2 ** 20 ? `${size / 2 ** 20} MiB` : `${size} B`;
  const name = `crc32 ${which}, ${label} buffers`;
  const fn = which === "ours" ? (b: Buffer) => crc32(b) : (b: Buffer) => zlibCrc32(b);
  return {
    name,
    group: "checksum",
    async run(settings) {
      const data = randomBytes(size);
      const values: number[] = [];
      let sink = 0;
      for (let r = 0; r < settings.runs; r++) {
        const warmEnd = performance.now() + Math.min(settings.warmupMs, 200);
        while (performance.now() < warmEnd) sink ^= fn(data);
        const end = performance.now() + Math.min(settings.durationMs, 1000);
        const t0 = performance.now();
        let calls = 0;
        while (performance.now() < end) {
          for (let k = 0; k < 100; k++) sink ^= fn(data);
          calls += 100;
        }
        const seconds = (performance.now() - t0) / 1000;
        values.push((calls * size) / 2 ** 20 / seconds);
      }
      blackhole ^= sink; // the results escape, so the compiler can't skip the calls
      const nsPerBuffer = (size / (median(values) * 2 ** 20)) * 1e9;
      return {
        kind: "value",
        name,
        unit: "MiB/s",
        values,
        notes: [`${Math.round(nsPerBuffer).toLocaleString("en")} ns per buffer`],
      };
    },
  };
}

/** Every scenario, in the order they run and are printed. */
export const SCENARIOS: readonly Scenario[] = [
  engineSet("none", 1),
  engineSet("always", 1),
  engineSet("always", 16),
  engineSet("always", 64),
  engineGet(1),
  engineGet(16),
  tcp("PING", "none", 1),
  tcp("SET", "none", 1),
  tcp("SET", "none", 16),
  tcp("GET", "none", 16),
  tcp("SET", "always", 16),
  startup(200_000, 100),
  startup(5_000, 10_240),
  compaction(200_000),
  checksum("ours", 128),
  checksum("zlib", 128),
  checksum("ours", 2 ** 20),
  checksum("zlib", 2 ** 20),
];
