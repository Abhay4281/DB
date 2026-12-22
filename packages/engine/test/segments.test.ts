import { appendFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CorruptionError, KV, type KVOptions } from "../src/index.js";
import { b, makeTempDir, removeDir } from "./helpers.js";

describe("segments", () => {
  let dir: string;
  let db: KV | undefined;

  const openDb = async (options: KVOptions = {}): Promise<KV> => {
    db = await KV.open(dir, { sync: "none", ...options });
    return db;
  };
  const reopen = async (options: KVOptions = {}): Promise<KV> => {
    await db?.close();
    return openDb(options);
  };
  const logFiles = async (): Promise<string[]> =>
    (await readdir(dir)).filter((name) => name.endsWith(".log")).sort();
  const sizeOf = async (name: string): Promise<number> => (await stat(path.join(dir, name))).size;

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    await db?.close();
    db = undefined;
    await removeDir(dir);
  });

  describe("rolling", () => {
    it("starts a new segment when the next record would not fit", async () => {
      const kv = await openDb({ maxSegmentBytes: 30 });
      await kv.set(b("a"), b("1")); // 13 bytes
      await kv.set(b("b"), b("2")); // 26 bytes: still fits
      expect(await logFiles()).toEqual(["000001.log"]);
      await kv.set(b("c"), b("3")); // 39 > 30: goes to a new file
      expect(await logFiles()).toEqual(["000001.log", "000002.log"]);
      expect(await sizeOf("000001.log")).toBe(26);
      expect(await sizeOf("000002.log")).toBe(13);
    });

    it("puts a record bigger than the limit in a segment of its own", async () => {
      const kv = await openDb({ maxSegmentBytes: 1 });
      await kv.set(b("a"), b("1"));
      await kv.set(b("b"), b("2"));
      await kv.delete(b("a"));
      expect(await logFiles()).toEqual(["000001.log", "000002.log", "000003.log"]);
    });

    it("reads values from every segment", async () => {
      const kv = await openDb({ maxSegmentBytes: 40 });
      for (let i = 0; i < 20; i++) await kv.set(b(`k${i}`), b(`v${i}`));
      expect((await logFiles()).length).toBeGreaterThan(5);
      for (let i = 0; i < 20; i++) expect(await kv.get(b(`k${i}`))).toEqual(b(`v${i}`));
    });

    it("rejects a maxSegmentBytes that is not a positive integer", async () => {
      for (const maxSegmentBytes of [0, -1, 1.5, Number.NaN]) {
        await expect(KV.open(dir, { maxSegmentBytes })).rejects.toThrow(RangeError);
      }
    });
  });

  describe("reopening", () => {
    it("replays segments oldest first, so the newest record of a key wins", async () => {
      const kv = await openDb({ maxSegmentBytes: 1 });
      await kv.set(b("a"), b("old")); // segment 1
      await kv.set(b("a"), b("new")); // segment 2
      await kv.set(b("gone"), b("x")); // segment 3
      await kv.delete(b("gone")); // segment 4
      const reopened = await reopen();
      expect(await reopened.get(b("a"))).toEqual(b("new"));
      expect(await reopened.get(b("gone"))).toBeUndefined();
    });

    it("keeps everything across reopens, with any segment size", async () => {
      const model = new Map<string, string>();
      let kv = await openDb({ maxSegmentBytes: 64 });
      for (let round = 0; round < 3; round++) {
        for (let i = 0; i < 40; i++) {
          const key = `k${(i * 7 + round) % 25}`;
          if (i % 5 === 4) {
            await kv.delete(b(key));
            model.delete(key);
          } else {
            await kv.set(b(key), b(`${round}-${i}`));
            model.set(key, `${round}-${i}`);
          }
        }
        kv = await reopen({ maxSegmentBytes: 64 * (round + 2) });
        for (let i = 0; i < 25; i++) {
          const expected = model.get(`k${i}`);
          expect(await kv.get(b(`k${i}`))).toEqual(
            expected === undefined ? undefined : b(expected),
          );
        }
      }
    });

    it("appends to the newest segment after reopening", async () => {
      const kv = await openDb({ maxSegmentBytes: 30 });
      await kv.set(b("a"), b("1"));
      await kv.set(b("b"), b("2"));
      await kv.set(b("c"), b("3")); // segment 2
      const reopened = await reopen({ maxSegmentBytes: 30 });
      await reopened.set(b("d"), b("4")); // 13 + 13 = 26: still fits in segment 2
      expect(await logFiles()).toEqual(["000001.log", "000002.log"]);
      expect(await sizeOf("000002.log")).toBe(26);
    });

    it("ignores files that are not segments", async () => {
      await writeFile(path.join(dir, "notes.txt"), "hello");
      const kv = await openDb();
      await kv.set(b("a"), b("1"));
      expect(await (await reopen()).get(b("a"))).toEqual(b("1"));
    });
  });

  describe("damage", () => {
    async function twoSegments(): Promise<void> {
      const kv = await openDb({ maxSegmentBytes: 1 });
      await kv.set(b("a"), b("1"));
      await kv.set(b("b"), b("2"));
      await kv.close();
      db = undefined;
    }

    it("repairs a torn tail on the newest segment", async () => {
      await twoSegments();
      await appendFile(path.join(dir, "000002.log"), Buffer.from([7, 7, 7, 7, 7]));
      const kv = await openDb();
      expect(kv.recovery.truncatedBytes).toBe(5);
      expect(await kv.get(b("b"))).toEqual(b("2"));
    });

    it("reports a torn tail on an older segment as corruption", async () => {
      await twoSegments();
      // Only the newest segment can be torn by a crash: segments are fsynced before rolling.
      await appendFile(path.join(dir, "000001.log"), Buffer.from([7, 7, 7, 7, 7]));
      await expect(openDb()).rejects.toThrow(CorruptionError);
    });
  });

  describe("stats()", () => {
    it("counts live and dead bytes per segment", async () => {
      const kv = await openDb({ maxSegmentBytes: 30 });
      await kv.set(b("a"), b("1")); // segment 1
      await kv.set(b("a"), b("2")); // segment 1: makes the first record dead
      await kv.set(b("b"), b("3")); // segment 2
      expect(kv.stats()).toEqual({
        keys: 2,
        totalBytes: 39,
        liveBytes: 26,
        segments: [
          { id: 1, bytes: 26, liveBytes: 13, active: false },
          { id: 2, bytes: 13, liveBytes: 13, active: true },
        ],
        commits: { batches: 3, writes: 3 }, // each set was awaited: one commit each
      });
    });

    it("counts a deleted key's records as dead", async () => {
      const kv = await openDb();
      await kv.set(b("a"), b("1"));
      await kv.delete(b("a"));
      expect(kv.stats()).toMatchObject({ keys: 0, totalBytes: 25, liveBytes: 0 });
    });
  });
});
