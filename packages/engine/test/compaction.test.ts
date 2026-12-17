import { readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseClosedError, KV, type KVOptions } from "../src/index.js";
import { b, makeTempDir, removeDir } from "./helpers.js";

/** Every file in `dir`, by name. */
async function snapshot(dir: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  for (const name of await readdir(dir)) files.set(name, await readFile(path.join(dir, name)));
  return files;
}

/** Makes `dir` hold exactly `files`. */
async function restore(dir: string, files: Map<string, Buffer>): Promise<void> {
  for (const name of await readdir(dir)) await unlink(path.join(dir, name));
  for (const [name, bytes] of files) await writeFile(path.join(dir, name), bytes);
}

describe("compaction", () => {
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

  /** Checks that the database holds exactly what `model` says (for keys k0..k{n-1}). */
  async function expectModel(kv: KV, model: Map<string, string>, n: number): Promise<void> {
    for (let i = 0; i < n; i++) {
      const expected = model.get(`k${i}`);
      expect(await kv.get(b(`k${i}`)), `k${i}`).toEqual(
        expected === undefined ? undefined : b(expected),
      );
    }
  }

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    await db?.close();
    db = undefined;
    await removeDir(dir);
  });

  describe("what it does", () => {
    it("merges the immutable segments into one file of live data", async () => {
      const kv = await openDb({ maxSegmentBytes: 100 });
      const model = new Map<string, string>();
      for (let i = 0; i < 200; i++) {
        await kv.set(b(`k${i % 10}`), b(`v${i}`)); // each key overwritten 20 times
        model.set(`k${i % 10}`, `v${i}`);
      }
      const before = kv.stats();
      const result = await kv.compact();

      expect(result.segmentsCompacted).toBe(before.segments.length - 1);
      expect(result.bytesAfter).toBeLessThan(result.bytesBefore);
      const after = kv.stats();
      expect(after.segments).toHaveLength(2); // the merged file + the active one
      expect(after.segments[0]!.bytes).toBe(after.segments[0]!.liveBytes); // nothing dead left
      expect(after.liveBytes).toBe(before.liveBytes);
      expect(await logFiles()).toHaveLength(2);
      await expectModel(kv, model, 10);
      await expectModel(await reopen(), model, 10);
    });

    it("gives the merged file the id of the newest input", async () => {
      const kv = await openDb({ maxSegmentBytes: 1 });
      for (let i = 0; i < 5; i++) await kv.set(b(`k${i}`), b("v")); // segments 1..5
      await kv.compact();
      expect(await logFiles()).toEqual(["000004.log", "000005.log"]);
    });

    it("does nothing when there is only the active segment", async () => {
      const kv = await openDb();
      await kv.set(b("a"), b("1"));
      expect(await kv.compact()).toEqual({ segmentsCompacted: 0, bytesBefore: 0, bytesAfter: 0 });
      expect(await logFiles()).toEqual(["000001.log"]);
    });

    it("drops a tombstone that has nothing left to hide", async () => {
      const kv = await openDb({ maxSegmentBytes: 30 });
      await kv.set(b("x"), b("1")); // segment 1
      await kv.delete(b("x")); // segment 1 (25 bytes)
      await kv.set(b("y"), b("2")); // segment 2
      expect((await kv.compact()).bytesAfter).toBe(0);
      expect(await (await reopen()).get(b("x"))).toBeUndefined();
    });

    it("can run again and again", async () => {
      const kv = await openDb({ maxSegmentBytes: 64 });
      const model = new Map<string, string>();
      for (let round = 0; round < 5; round++) {
        for (let i = 0; i < 30; i++) {
          const key = `k${(i * 3 + round) % 12}`;
          if (i % 4 === 3) {
            await kv.delete(b(key));
            model.delete(key);
          } else {
            await kv.set(b(key), b(`${round}.${i}`));
            model.set(key, `${round}.${i}`);
          }
        }
        await kv.compact();
        await expectModel(kv, model, 12);
      }
      await expectModel(await reopen({ maxSegmentBytes: 64 }), model, 12);
    });

    it("keeps segments in id order across compactions", async () => {
      const kv = await openDb({ maxSegmentBytes: 26 });
      await kv.set(b("x"), b("1")); // segment 1
      await kv.set(b("p"), b("1")); // segment 1 (26 bytes: full)
      await kv.delete(b("x")); // segment 2
      await kv.set(b("q"), b("1")); // segment 2
      await kv.set(b("y"), b("1")); // segment 3 (active)
      await kv.compact(); // merges 1 and 2 into a new 2, which keeps x's tombstone
      await kv.set(b("x"), b("2")); // segment 3: newer than the merged file
      await kv.set(b("z"), b("1")); // segment 4 (active)
      expect(kv.stats().segments.map((s) => s.id)).toEqual([2, 3, 4]);

      await kv.compact(); // merges 2 and 3: segment 3 is the newest input, not 2
      expect(kv.stats().segments.map((s) => s.id)).toEqual([3, 4]);
      const check = async (db: KV): Promise<void> => {
        expect(await db.get(b("x"))).toEqual(b("2"));
        for (const key of ["p", "q", "y", "z"]) expect(await db.get(b(key))).toEqual(b("1"));
      };
      await check(kv);
      await check(await reopen());
    });

    it("runs compactions one at a time", async () => {
      const kv = await openDb({ maxSegmentBytes: 40 });
      for (let i = 0; i < 30; i++) await kv.set(b(`k${i % 5}`), b(`v${i}`));
      const [first, second] = await Promise.all([kv.compact(), kv.compact()]);
      expect(first.segmentsCompacted).toBeGreaterThan(1);
      expect(second.segmentsCompacted).toBe(1); // only the file the first one made
      for (let i = 25; i < 30; i++) expect(await kv.get(b(`k${i % 5}`))).toEqual(b(`v${i}`));
    });
  });

  describe("alongside reads and writes", () => {
    it("never loses a write made while it runs", async () => {
      let kv = await openDb({ maxSegmentBytes: 1024 });
      for (let i = 0; i < 600; i++) await kv.set(b(`k${i % 200}`), b(`old${i}`));
      // fsync every write from now on: the writes below become slower than the copy.
      kv = await reopen({ sync: "always", maxSegmentBytes: 1024 });

      const compaction = kv.compact();
      // Queued now, so all of them run BEFORE the swap (which is queued when the copy is done).
      // Keys the copy takes before their write lands must keep the newer value at the swap:
      // that is compare-and-swap's job.
      const writes = Array.from({ length: 200 }, (_, i) =>
        i % 5 === 0 ? kv.delete(b(`k${i}`)) : kv.set(b(`k${i}`), b(`new${i}`)),
      );
      await Promise.all([compaction, ...writes]);

      const model = new Map<string, string>();
      for (let i = 0; i < 200; i++) if (i % 5 !== 0) model.set(`k${i}`, `new${i}`);
      await expectModel(kv, model, 200);
      await expectModel(await reopen(), model, 200);
    });

    it("keeps reads working while files are swapped and closed", async () => {
      const kv = await openDb({ maxSegmentBytes: 128 });
      for (let i = 0; i < 200; i++) await kv.set(b(`k${i % 50}`), b(`v${i}`));

      let compacting = true;
      const compaction = kv.compact().finally(() => (compacting = false));
      let reads = 0;
      while (compacting) {
        // Many reads at once, so some are still in flight when the swap happens.
        const values = await Promise.all(Array.from({ length: 50 }, (_, i) => kv.get(b(`k${i}`))));
        values.forEach((value, i) => expect(value).toEqual(b(`v${150 + i}`)));
        reads += values.length;
      }
      await compaction;
      expect(reads).toBeGreaterThan(0);
    });

    it("is waited for by close()", async () => {
      const kv = await openDb({ maxSegmentBytes: 64 });
      for (let i = 0; i < 50; i++) await kv.set(b(`k${i % 5}`), b(`v${i}`));
      const compaction = kv.compact();
      await kv.close();
      await expect(compaction).resolves.toMatchObject({ segmentsCompacted: expect.any(Number) });
      for (let i = 45; i < 50; i++)
        expect(await (await reopen()).get(b(`k${i % 5}`))).toEqual(b(`v${i}`));
    });

    it("is refused after close()", async () => {
      const kv = await openDb();
      await kv.close();
      await expect(kv.compact()).rejects.toThrow(DatabaseClosedError);
    });
  });

  describe("crash safety (ADR-0007)", () => {
    /*
     * Every record gets a segment of its own (maxSegmentBytes: 1):
     *   1: set x=1   2: set y=1   3: set y=2   4: set z=1   5: delete x   6: set w=1 (active)
     * Compaction merges 1..5 into a new 000005.log: y=2, z=1 and the tombstone of x.
     * x's tombstone must be kept: x=1 is in segment 1, which a crash may leave behind.
     */
    const expected = new Map([
      ["x", undefined],
      ["y", "2"],
      ["z", "1"],
      ["w", "1"],
    ]);

    async function expectFinalState(): Promise<void> {
      const kv = await openDb();
      for (const [key, value] of expected) {
        expect(await kv.get(b(key)), key).toEqual(value === undefined ? undefined : b(value));
      }
      await kv.close();
      db = undefined;
    }

    async function writeScenario(): Promise<void> {
      const kv = await openDb({ maxSegmentBytes: 1 });
      await kv.set(b("x"), b("1"));
      await kv.set(b("y"), b("1"));
      await kv.set(b("y"), b("2"));
      await kv.set(b("z"), b("1"));
      await kv.delete(b("x"));
      await kv.set(b("w"), b("1"));
      await kv.close();
      db = undefined;
    }

    /** Returns the files before compaction and the merged file it produces. */
    async function compactOnce(): Promise<{ before: Map<string, Buffer>; merged: Buffer }> {
      await writeScenario();
      const before = await snapshot(dir);
      await (await openDb()).compact();
      await db?.close();
      db = undefined;
      return { before, merged: await readFile(path.join(dir, "000005.log")) };
    }

    it("recovers from a crash while copying (a partial temp file is left)", async () => {
      await writeScenario();
      await writeFile(path.join(dir, "compact.tmp"), Buffer.from("half a record"));
      await expectFinalState();
      expect(await readdir(dir)).not.toContain("compact.tmp");
    });

    it("recovers from a crash at every point after the rename", async () => {
      const { before, merged } = await compactOnce();
      expect(merged.length).toBe(13 + 13 + 12); // y=2, z=1 and x's tombstone

      // After the rename, old segments 1..4 are deleted one by one. Deleting oldest first, a
      // crash leaves 1..4, 2..4, 3..4, 4 or nothing behind. Test every one of the 16 subsets:
      // with the tombstone rule, ANY set of survivors must give the same result.
      for (let survivors = 0; survivors < 16; survivors++) {
        const files = new Map(before);
        files.set("000005.log", merged);
        for (let id = 1; id <= 4; id++) {
          if ((survivors & (1 << (id - 1))) === 0) files.delete(`00000${id}.log`);
        }
        await restore(dir, files);
        await expectFinalState();
      }
    });

    it("drops the kept tombstone in a later compaction", async () => {
      await compactOnce();
      const kv = await openDb({ maxSegmentBytes: 1 });
      await kv.set(b("v"), b("1")); // rolls: segment 6 is no longer the active one
      await kv.compact(); // merges 5 and 6: nothing older than x's tombstone is left
      // The new 000006.log holds y=2, z=1 and w=1 only: x's tombstone is gone.
      expect((await stat(path.join(dir, "000006.log"))).size).toBe(3 * 13);
      await kv.close();
      db = undefined;
      await expectFinalState();
    });
  });
});
