import { randomBytes } from "node:crypto";
import { appendFile, open, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CorruptionError, KV, MAX_VALUE_SIZE } from "../src/index.js";
import { BufferedWriter, CHUNK_SIZE, SequentialReader } from "../src/io.js";
import { b, makeTempDir, removeDir } from "./helpers.js";

describe("SequentialReader and BufferedWriter", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    await removeDir(dir);
  });

  it("hands out any range, including ones that cross chunk boundaries", async () => {
    const data = randomBytes(CHUNK_SIZE * 2 + 1234);
    const file = path.join(dir, "data");
    await writeFile(file, data);
    const handle = await open(file, "r");
    try {
      const reader = new SequentialReader(handle, data.length);
      // Pieces of awkward sizes, front to back, some straddling a chunk edge, one skip forward.
      const pieces: Array<[number, number]> = [
        [0, 11],
        [11, 100],
        [CHUNK_SIZE - 5, 10],
        [CHUNK_SIZE + 5, CHUNK_SIZE + 100], // bigger than a chunk
        [data.length - 7, 7],
      ];
      for (const [offset, length] of pieces) {
        expect(await reader.read(offset, length)).toEqual(data.subarray(offset, offset + length));
      }
      await expect(reader.read(data.length - 1, 2)).rejects.toThrow(RangeError);
    } finally {
      await handle.close();
    }
  });

  it("reads each chunk once when going front to back", async () => {
    const data = randomBytes(CHUNK_SIZE * 3);
    const file = path.join(dir, "data");
    await writeFile(file, data);
    const handle = await open(file, "r");
    const spy = vi.spyOn(handle, "read");
    try {
      const reader = new SequentialReader(handle, data.length);
      for (let offset = 0; offset + 120 <= data.length; offset += 120)
        await reader.read(offset, 120);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(4); // 3 chunks (+1 for a straddle)
    } finally {
      await handle.close();
    }
  });

  it("writes small pieces in large chunks, and everything after flush", async () => {
    const file = path.join(dir, "out");
    const handle = await open(file, "w");
    const spy = vi.spyOn(handle, "write");
    const pieces = Array.from({ length: 30_000 }, (_, i) => Buffer.from(`piece ${i};`));
    try {
      const writer = new BufferedWriter(handle);
      for (const piece of pieces) await writer.write(piece);
      await writer.flush();
      expect(spy.mock.calls.length).toBeLessThan(5);
    } finally {
      await handle.close();
    }
    expect(await readFile(file)).toEqual(Buffer.concat(pieces));
  });
});

// Several MiB of data per test: slow when every package's tests run at once, or on CI.
describe("recovery of a log bigger than one chunk", { timeout: 30_000 }, () => {
  let dir: string;
  let db: KV | undefined;
  const logPath = (): string => path.join(dir, "000001.log");

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    await db?.close();
    db = undefined;
    await removeDir(dir);
  });

  /** About 3 MiB of records of many sizes (some bigger than a chunk), so they cross chunk edges. */
  async function writeMany(): Promise<Map<string, Buffer>> {
    const expected = new Map<string, Buffer>();
    const writer = await KV.open(dir, { sync: "none" });
    // Not awaited one by one: group commit writes them in a few large batches, in this order.
    const writes: Promise<void>[] = [];
    for (let i = 0; i < 400; i++) {
      const value = randomBytes((i * 7919) % 20_000);
      expected.set(`k${i}`, value);
      writes.push(writer.set(b(`k${i}`), value));
    }
    const huge = randomBytes(MAX_VALUE_SIZE); // its record is bigger than one chunk
    expected.set("huge", huge);
    writes.push(writer.set(b("huge"), huge));
    for (let i = 400; i < 500; i++) {
      expected.set(`k${i}`, randomBytes(i));
      writes.push(writer.set(b(`k${i}`), expected.get(`k${i}`)!));
    }
    await Promise.all(writes);
    await writer.close();
    expect((await stat(logPath())).size).toBeGreaterThan(3 * CHUNK_SIZE);
    return expected;
  }

  it("finds every record", async () => {
    const expected = await writeMany();
    db = await KV.open(dir);
    expect(db.recovery.truncatedBytes).toBe(0);
    for (const [key, value] of expected) expect(await db.get(b(key))).toEqual(value);
  });

  it("still cuts a torn tail", async () => {
    const expected = await writeMany();
    const sizeBefore = (await stat(logPath())).size;
    await appendFile(logPath(), Buffer.from([1, 2, 3, 4, 5, 6, 7])); // half a header
    db = await KV.open(dir);
    expect(db.recovery.truncatedBytes).toBe(7);
    expect((await stat(logPath())).size).toBe(sizeBefore);
    expect(await db.get(b("k499"))).toEqual(expected.get("k499"));
  });

  it("still refuses damage in the middle, in a later chunk", async () => {
    await writeMany();
    const handle = await open(logPath(), "r+");
    await handle.write(Buffer.from([0xff]), 0, 1, CHUNK_SIZE + 12_345);
    await handle.close();
    await expect(KV.open(dir)).rejects.toThrow(CorruptionError);
  });
});
