import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KV, StorageError } from "../src/index.js";
import { b, makeTempDir, removeDir } from "./helpers.js";

/** The prototype every FileHandle shares, so a spy sees the database's own file calls. */
async function fileHandlePrototype(
  dir: string,
): Promise<{ sync(): Promise<void>; write(...args: unknown[]): Promise<unknown> }> {
  const handle = await open(path.join(dir, "probe"), "w");
  await handle.close();
  return Object.getPrototypeOf(handle) as never;
}

describe("group commit", () => {
  let dir: string;
  let db: KV | undefined;

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db?.close();
    db = undefined;
    await removeDir(dir);
  });

  it("covers many concurrent writes with one write and one fsync", async () => {
    db = await KV.open(dir, { sync: "always" });
    const proto = await fileHandlePrototype(dir);
    const syncs = vi.spyOn(proto, "sync");
    const writes = vi.spyOn(proto, "write");

    await Promise.all(Array.from({ length: 50 }, (_, i) => db!.set(b(`k${i}`), b(`v${i}`))));

    expect(syncs).toHaveBeenCalledTimes(1);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(db.stats().commits).toEqual({ batches: 1, writes: 50 });
    for (let i = 0; i < 50; i++) expect((await db.get(b(`k${i}`)))?.toString()).toBe(`v${i}`);
  });

  it("batches the writes that arrive while an fsync is running", async () => {
    db = await KV.open(dir, { sync: "always" });
    const proto = await fileHandlePrototype(dir);
    const realSync = proto.sync;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    vi.spyOn(proto, "sync").mockImplementation(async function (this: unknown) {
      calls++;
      if (calls === 1) await gate; // the first commit's fsync is slow
      return realSync.call(this);
    });

    const first = db.set(b("first"), b("1"));
    await vi.waitUntil(() => calls === 1); // the first commit is in its fsync
    const later = Array.from({ length: 20 }, (_, i) => db!.set(b(`k${i}`), b("x")));
    let laterDone = false;
    void Promise.all(later).then(() => (laterDone = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(laterDone).toBe(false); // nobody hears "done" before their fsync

    release();
    await Promise.all([first, ...later]);
    expect(calls).toBe(2); // the 20 later writes shared the second fsync
  });

  it("applies a batch in call order: deletes see the sets before them", async () => {
    db = await KV.open(dir, { sync: "none" });
    const results = await Promise.all([
      db.set(b("a"), b("1")),
      db.delete(b("a")), // a exists: set just before it in the same batch
      db.delete(b("a")), // already deleted by the previous one
      db.set(b("k"), b("first")),
      db.set(b("k"), b("second")),
      db.delete(b("never")),
    ]);
    expect(results).toEqual([undefined, true, false, undefined, undefined, false]);
    expect(await db.get(b("a"))).toBeUndefined();
    expect((await db.get(b("k")))?.toString()).toBe("second");

    await db.close();
    db = await KV.open(dir); // and the log on disk says the same
    expect(await db.get(b("a"))).toBeUndefined();
    expect((await db.get(b("k")))?.toString()).toBe("second");
  });

  it("splits a batch across segments without splitting a record", async () => {
    db = await KV.open(dir, { sync: "always", maxSegmentBytes: 100 });
    const value = Buffer.alloc(30, 7); // records of 11 + 3 + 30 = 44 bytes: two per segment
    await Promise.all(Array.from({ length: 9 }, (_, i) => db!.set(b(`k${i}`), value)));
    const logs = (await readdir(dir)).filter((name) => name.endsWith(".log"));
    expect(logs.length).toBe(5);
    for (const name of logs)
      expect((await stat(path.join(dir, name))).size).toBeLessThanOrEqual(100);

    await db.close();
    db = await KV.open(dir, { maxSegmentBytes: 100 });
    for (let i = 0; i < 9; i++) expect(await db.get(b(`k${i}`))).toEqual(value);
  });

  it("fails every write of a batch when the write fails, and stays read-only", async () => {
    db = await KV.open(dir, { sync: "always" });
    await db.set(b("before"), b("ok"));
    const proto = await fileHandlePrototype(dir);
    vi.spyOn(proto, "write").mockRejectedValueOnce(new Error("disk full"));

    const results = await Promise.allSettled([db.set(b("x"), b("1")), db.set(b("y"), b("2"))]);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(StorageError);
    }
    expect(await db.get(b("x"))).toBeUndefined(); // never acknowledged, never visible
    await expect(db.set(b("z"), b("3"))).rejects.toThrow(/read-only/);
    expect((await db.get(b("before")))?.toString()).toBe("ok");
  });
});
