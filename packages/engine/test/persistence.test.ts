import { readFile, stat, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CorruptionError, KV, MAX_VALUE_SIZE } from "../src/index.js";
import { b, makeTempDir, removeDir } from "./helpers.js";

const LOG = "000001.log";

describe("persistence", () => {
  let dir: string;
  let db: KV;

  /** Closes the database and opens it again from the same folder. */
  async function reopen(): Promise<void> {
    await db.close();
    db = await KV.open(dir, { sync: "none" });
  }

  beforeEach(async () => {
    dir = await makeTempDir();
    db = await KV.open(dir, { sync: "none" });
  });

  afterEach(async () => {
    await db.close();
    await removeDir(dir);
  });

  describe("survives a restart", () => {
    it("keeps a value", async () => {
      await db.set(b("a"), b("1"));
      await reopen();
      expect(await db.get(b("a"))).toEqual(b("1"));
    });

    it("keeps only the latest value of an overwritten key", async () => {
      await db.set(b("a"), b("1"));
      await db.set(b("a"), b("2"));
      await reopen();
      expect(await db.get(b("a"))).toEqual(b("2"));
    });

    it("keeps a delete", async () => {
      await db.set(b("a"), b("1"));
      await db.delete(b("a"));
      await reopen();
      expect(await db.get(b("a"))).toBeUndefined();
    });

    it("keeps an empty value as a value, not a delete", async () => {
      await db.set(b("empty"), Buffer.alloc(0));
      await reopen();
      expect(await db.get(b("empty"))).toEqual(Buffer.alloc(0));
    });

    it("keeps binary keys and values exactly", async () => {
      const key = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
      const value = Buffer.from(Array.from({ length: 256 }, (_, i) => 255 - i));
      await db.set(key, value);
      await reopen();
      expect(await db.get(key)).toEqual(value);
    });

    it("keeps a 1 MiB value", async () => {
      const value = Buffer.alloc(MAX_VALUE_SIZE, 7);
      await db.set(b("big"), value);
      await reopen();
      expect(await db.get(b("big"))).toEqual(value);
    });

    it("keeps 1000 keys", async () => {
      for (let i = 0; i < 1000; i++) await db.set(b(`k${i}`), b(`v${i}`));
      await reopen();
      for (let i = 0; i < 1000; i++) expect(await db.get(b(`k${i}`))).toEqual(b(`v${i}`));
    });

    it("works with sync: 'always' (fsync on every write)", async () => {
      await db.close();
      db = await KV.open(dir); // default is "always"
      await db.set(b("a"), b("1"));
      await reopen();
      expect(await db.get(b("a"))).toEqual(b("1"));
    });

    it("can be reopened with nothing written", async () => {
      await reopen();
      expect(await db.get(b("a"))).toBeUndefined();
    });
  });

  describe("the log file", () => {
    it("grows by exactly one record per write", async () => {
      await db.set(b("a"), b("1")); // 11-byte header + 1 + 1
      expect((await stat(path.join(dir, LOG))).size).toBe(13);
      await db.delete(b("a")); // 11-byte header + 1
      expect((await stat(path.join(dir, LOG))).size).toBe(25);
    });

    it("is not written to when deleting a missing key", async () => {
      expect(await db.delete(b("nope"))).toBe(false);
      expect((await stat(path.join(dir, LOG))).size).toBe(0);
    });
  });

  describe("concurrent calls without await", () => {
    it("keeps every write when many sets run at once", async () => {
      await Promise.all(Array.from({ length: 200 }, (_, i) => db.set(b(`k${i}`), b(`v${i}`))));
      await reopen();
      for (let i = 0; i < 200; i++) expect(await db.get(b(`k${i}`))).toEqual(b(`v${i}`));
    });

    it("applies writes to the same key in call order", async () => {
      await Promise.all([db.set(b("k"), b("1")), db.set(b("k"), b("2"))]);
      expect(await db.get(b("k"))).toEqual(b("2"));
      await reopen();
      expect(await db.get(b("k"))).toEqual(b("2"));
    });

    it("sees an earlier un-awaited set when deleting", async () => {
      const [, existed] = await Promise.all([db.set(b("k"), b("1")), db.delete(b("k"))]);
      expect(existed).toBe(true);
      expect(await db.get(b("k"))).toBeUndefined();
    });

    it("is not affected by changing the Buffers before set() finishes", async () => {
      const key = b("k");
      const value = b("hello");
      const pending = db.set(key, value);
      key.fill(0x7a);
      value.fill(0);
      await pending;
      expect(await db.get(b("k"))).toEqual(b("hello"));
    });

    it("lets close() finish writes that were already queued", async () => {
      const pending = db.set(b("a"), b("1"));
      await db.close();
      await pending;
      db = await KV.open(dir, { sync: "none" });
      expect(await db.get(b("a"))).toEqual(b("1"));
    });
  });

  describe("damaged log file", () => {
    async function writeOneRecordThen(damage: (file: string) => Promise<void>): Promise<void> {
      await db.set(b("key"), b("value"));
      await db.close();
      await damage(path.join(dir, LOG));
    }

    it("rejects a flipped bit with CorruptionError", async () => {
      await writeOneRecordThen(async (file) => {
        const bytes = await readFile(file);
        bytes[13]! ^= 0x01; // inside the key
        await writeFile(file, bytes);
      });
      await expect(KV.open(dir, { sync: "none" })).rejects.toThrow(CorruptionError);
      db = await openEmptyAfterCleanup();
    });

    it("rejects a truncated record with CorruptionError", async () => {
      await writeOneRecordThen(async (file) => truncate(file, 15));
      await expect(KV.open(dir, { sync: "none" })).rejects.toThrow(CorruptionError);
      db = await openEmptyAfterCleanup();
    });

    it("rejects a truncated header with CorruptionError", async () => {
      await writeOneRecordThen(async (file) => truncate(file, 5));
      await expect(KV.open(dir, { sync: "none" })).rejects.toThrow(CorruptionError);
      db = await openEmptyAfterCleanup();
    });

    /** Gives afterEach an open database to close, in a fresh folder. */
    async function openEmptyAfterCleanup(): Promise<KV> {
      await removeDir(dir);
      dir = await makeTempDir();
      return KV.open(dir, { sync: "none" });
    }
  });
});
