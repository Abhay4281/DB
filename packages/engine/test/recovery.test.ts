import { appendFile, open, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CorruptionError, KV } from "../src/index.js";
import { b, makeTempDir, removeDir } from "./helpers.js";

describe("crash recovery", () => {
  let dir: string;
  let db: KV | undefined;
  const logPath = (): string => path.join(dir, "000001.log");
  const openDb = (): Promise<KV> => KV.open(dir, { sync: "none" });

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    await db?.close();
    db = undefined;
    await removeDir(dir);
  });

  /** Writes a=1, b=2, c=3 and returns where the last record starts and where the file ends. */
  async function writeThree(): Promise<{ lastStart: number; end: number }> {
    const writer = await openDb();
    await writer.set(b("a"), b("1"));
    await writer.set(b("b"), b("2"));
    const lastStart = (await stat(logPath())).size;
    await writer.set(b("c"), b("3"));
    await writer.close();
    return { lastStart, end: (await stat(logPath())).size };
  }

  /** Flips one bit of the byte at `position` in the log file. */
  async function flipByte(position: number): Promise<void> {
    const bytes = await readFile(logPath());
    bytes[position]! ^= 0x01;
    await writeFile(logPath(), bytes);
  }

  async function expectFirstTwo(kv: KV): Promise<void> {
    expect(await kv.get(b("a"))).toEqual(b("1"));
    expect(await kv.get(b("b"))).toEqual(b("2"));
  }

  describe("torn tail: recovered", () => {
    it("reports nothing to repair after a clean shutdown", async () => {
      await writeThree();
      db = await openDb();
      expect(db.recovery.truncatedBytes).toBe(0);
      expect(await db.get(b("c"))).toEqual(b("3"));
    });

    it("recovers from a cut at every byte inside the last record", async () => {
      const { lastStart, end } = await writeThree();
      const original = await readFile(logPath());
      for (let cut = lastStart + 1; cut < end; cut++) {
        await writeFile(logPath(), original.subarray(0, cut));
        const kv = await openDb();
        try {
          expect(kv.recovery.truncatedBytes).toBe(cut - lastStart);
          await expectFirstTwo(kv);
          expect(await kv.get(b("c"))).toBeUndefined();
          expect((await stat(logPath())).size).toBe(lastStart); // really cut off on disk
        } finally {
          await kv.close();
        }
      }
    });

    it("cuts zero padding after the last record", async () => {
      await writeThree();
      await appendFile(logPath(), Buffer.alloc(4096));
      db = await openDb();
      expect(db.recovery.truncatedBytes).toBe(4096);
      await expectFirstTwo(db);
      expect(await db.get(b("c"))).toEqual(b("3"));
    });

    it("cuts a last record whose checksum is wrong", async () => {
      const { lastStart, end } = await writeThree();
      await flipByte(end - 1); // the value of c
      db = await openDb();
      expect(db.recovery.truncatedBytes).toBe(end - lastStart);
      await expectFirstTwo(db);
      expect(await db.get(b("c"))).toBeUndefined();
    });

    it("cuts a bad last record followed by zero padding", async () => {
      const { lastStart, end } = await writeThree();
      await flipByte(end - 1);
      await appendFile(logPath(), Buffer.alloc(100));
      db = await openDb();
      expect(db.recovery.truncatedBytes).toBe(end - lastStart + 100);
      await expectFirstTwo(db);
    });

    it("accepts new writes after recovery, and the next open is clean", async () => {
      const { lastStart } = await writeThree();
      const original = await readFile(logPath());
      await writeFile(logPath(), original.subarray(0, lastStart + 5));
      db = await openDb();
      await db.set(b("d"), b("4"));
      await db.close();
      db = await openDb();
      expect(db.recovery.truncatedBytes).toBe(0);
      await expectFirstTwo(db);
      expect(await db.get(b("d"))).toEqual(b("4"));
    });
  });

  describe("damage to acknowledged data: reported", () => {
    it("rejects a bad record in the middle and leaves the file untouched", async () => {
      await writeThree();
      await flipByte(11); // the key of the FIRST record
      const before = await readFile(logPath());
      await expect(openDb()).rejects.toThrow(CorruptionError);
      expect(await readFile(logPath())).toEqual(before); // nothing was cut off
    });

    it("rejects non-zero garbage after the last record", async () => {
      await writeThree();
      await appendFile(logPath(), b("this is not a record at all"));
      await expect(openDb()).rejects.toThrow(CorruptionError);
    });
  });

  describe("verified reads", () => {
    it("rejects a value damaged after open, without affecting other keys", async () => {
      await writeThree();
      db = await openDb();
      // Record a=1 is 13 bytes; record b starts at 13, its value at 13 + 11 + 1 = 25.
      const handle = await open(logPath(), "r+");
      await handle.write(b("X"), 0, 1, 25);
      await handle.close();
      await expect(db.get(b("b"))).rejects.toThrow(CorruptionError);
      expect(await db.get(b("a"))).toEqual(b("1"));
    });
  });
});
