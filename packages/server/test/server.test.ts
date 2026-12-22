import { KVClient, ServerError } from "@kvdb/client";
import { KV, type KVOptions, MAX_VALUE_SIZE } from "@kvdb/engine";
import { encodeCommand } from "@kvdb/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { KVServer, type ServerOptions } from "../src/index.js";
import { bulk, connectRaw, makeTempDir, ok, removeDir, waitUntil } from "./helpers.js";

describe("KVServer", () => {
  let dir: string | undefined;
  let db: KV | undefined;
  let server: KVServer | undefined;
  const clients: KVClient[] = [];

  async function start(options: ServerOptions = {}, dbOptions: KVOptions = { sync: "none" }) {
    dir = await makeTempDir();
    db = await KV.open(dir, dbOptions);
    server = await KVServer.start(db, { port: 0, ...options });
    return { db, server, port: server.port };
  }

  async function client(): Promise<KVClient> {
    const c = await KVClient.connect({ port: server!.port });
    clients.push(c);
    return c;
  }

  afterEach(async () => {
    await Promise.allSettled(clients.splice(0).map((c) => c.close()));
    await server?.close();
    await db?.close();
    if (dir) await removeDir(dir);
    server = db = dir = undefined;
  });

  describe("commands", () => {
    it("answers PING", async () => {
      await start();
      const c = await client();
      expect(await c.ping()).toBe("PONG");
      expect(await c.command("PING", "hello")).toEqual(bulk("hello"));
    });

    it("sets and gets values", async () => {
      await start();
      const c = await client();
      await c.set("name", "kvdb");
      expect(await c.get("name")).toEqual(Buffer.from("kvdb"));
      expect(await c.get("missing")).toBeUndefined();
    });

    it("keeps keys and values binary-safe", async () => {
      await start();
      const c = await client();
      const key = Buffer.from([0, 13, 10, 255]);
      const value = Buffer.from("line 1\r\nline 2\r\n$5\r\n");
      await c.set(key, value);
      expect(await c.get(key)).toEqual(value);
    });

    it("counts deleted and existing keys", async () => {
      await start();
      const c = await client();
      await c.set("a", "1");
      await c.set("b", "2");
      expect(await c.exists("a", "b", "nope", "a")).toBe(3);
      expect(await c.delete("a", "nope", "a")).toBe(1);
      expect(await c.exists("a", "b")).toBe(1);
    });

    it("returns stats and runs compaction", async () => {
      await start();
      const c = await client();
      await c.set("a", "1");
      expect(await c.stats()).toMatchObject({ keys: 1, totalBytes: 13 });
      expect(await c.compact()).toEqual({ segmentsCompacted: 0, bytesBefore: 0, bytesAfter: 0 });
    });

    it("accepts command names in any case", async () => {
      await start();
      const c = await client();
      expect(await c.command("set", "k", "v")).toEqual(ok);
      expect(await c.command("gEt", "k")).toEqual(bulk("v"));
    });

    it("answers bad commands with an error, and stays usable", async () => {
      await start();
      const c = await client();
      await expect(c.command("FLY")).rejects.toThrow("ERR unknown command 'FLY'");
      await expect(c.command("GET")).rejects.toThrow("ERR wrong number of arguments for 'GET'");
      await expect(c.command("GET", "a", "b")).rejects.toThrow(/wrong number/);
      expect(await c.ping()).toBe("PONG");
    });

    it("passes engine errors on with their code", async () => {
      await start();
      const c = await client();
      const error = await c.set("", "v").catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ServerError);
      expect((error as ServerError).code).toBe("INVALID_KEY");
      await expect(c.set("k".repeat(1025), "v")).rejects.toThrow(/^INVALID_KEY/);
      expect(await c.ping()).toBe("PONG");
    });

    it("accepts a value of the maximum size, and closes on a bigger one", async () => {
      await start();
      const c = await client();
      await c.set("big", Buffer.alloc(MAX_VALUE_SIZE, 1));
      expect((await c.get("big"))?.length).toBe(MAX_VALUE_SIZE);

      // One byte too many is a protocol error: the server can't skip it, so it closes.
      await expect(c.set("big", Buffer.alloc(MAX_VALUE_SIZE + 1))).rejects.toThrow(
        /protocol error/,
      );
      await expect(c.ping()).rejects.toThrow(/connection closed/);
    });

    it("writes to the database, so data outlives the server", async () => {
      const { port } = await start();
      const c = await KVClient.connect({ port });
      await c.set("kept", "yes");
      await c.close();
      await server!.close();
      await db!.close();

      db = await KV.open(dir!);
      expect(await db.get(Buffer.from("kept"))).toEqual(Buffer.from("yes"));
    });
  });

  describe("the byte stream", () => {
    it("handles a command that arrives in two pieces", async () => {
      const { port } = await start();
      const raw = await connectRaw(port);
      const wire = encodeCommand(["SET", "k", "hello"]);
      raw.socket.write(wire.subarray(0, 9));
      await new Promise((resolve) => setTimeout(resolve, 50)); // a separate TCP packet
      expect(raw.replies).toEqual([]);
      raw.socket.write(wire.subarray(9));
      expect(await raw.waitForReplies(1)).toEqual([ok]);
    });

    it("answers pipelined commands in order", async () => {
      const { port } = await start();
      const raw = await connectRaw(port);
      const commands = [];
      for (let i = 0; i < 100; i++) commands.push(encodeCommand(["SET", `k${i}`, `v${i}`]));
      for (let i = 0; i < 100; i++) commands.push(encodeCommand(["GET", `k${i}`]));
      raw.socket.write(Buffer.concat(commands)); // all 200 in one write

      const replies = await raw.waitForReplies(200);
      for (let i = 0; i < 100; i++) expect(replies[i]).toEqual(ok);
      for (let i = 0; i < 100; i++) expect(replies[100 + i]).toEqual(bulk(`v${i}`));
    });

    it("runs a connection's commands one at a time: a GET sees the SET before it", async () => {
      // fsync on every write: the SET is slow, and a GET started at the same time would
      // read the index before the SET had updated it.
      const { port } = await start({}, { sync: "always" });
      const raw = await connectRaw(port);
      raw.socket.write(
        Buffer.concat([encodeCommand(["SET", "k", "new"]), encodeCommand(["GET", "k"])]),
      );
      expect(await raw.waitForReplies(2)).toEqual([ok, bulk("new")]);
    });

    it("still answers everything when the client stops sending (half-close)", async () => {
      const { port } = await start();
      const raw = await connectRaw(port);
      const commands = Array.from({ length: 50 }, (_, i) => encodeCommand(["SET", `k${i}`, "v"]));
      raw.socket.end(Buffer.concat(commands)); // send, then close our sending side at once
      await raw.closed;
      expect(raw.replies).toHaveLength(50);
    });

    it("answers what came before a protocol error, then closes", async () => {
      const { port } = await start();
      const raw = await connectRaw(port);
      raw.socket.write(Buffer.concat([encodeCommand(["PING"]), Buffer.from("hello\r\n")]));
      await raw.closed;
      expect(raw.replies[0]).toEqual({ kind: "simple", value: "PONG" });
      expect(raw.replies[1]).toMatchObject({
        kind: "error",
        message: expect.stringMatching(/^ERR protocol error/),
      });
      expect(raw.replies).toHaveLength(2);
    });

    it("treats a request that is not an array of bulk strings as a protocol error", async () => {
      const { port } = await start();
      const raw = await connectRaw(port);
      raw.socket.write("+PING\r\n");
      await raw.closed;
      expect(raw.replies).toEqual([
        {
          kind: "error",
          message: "ERR protocol error: a request must be an array of bulk strings",
        },
      ]);
    });

    it("closes after QUIT, without running the commands sent after it", async () => {
      const { port, db } = await start();
      const raw = await connectRaw(port);
      raw.socket.write(
        Buffer.concat([encodeCommand(["QUIT"]), encodeCommand(["SET", "after", "quit"])]),
      );
      await raw.closed;
      expect(raw.replies).toEqual([ok]);
      expect(await db.get(Buffer.from("after"))).toBeUndefined();
    });
  });

  describe("backpressure", () => {
    it("stops reading from a client that doesn't read its replies", async () => {
      const { port, db, server } = await start();
      await db.set(Buffer.from("big"), Buffer.alloc(32 * 1024, 1));
      const raw = await connectRaw(port);
      raw.socket.pause(); // a client that never reads

      const total = 2000; // 2,000 replies of 32 KiB: 64 MiB if the server buffered them all
      raw.socket.write(
        Buffer.concat(Array.from({ length: total }, () => encodeCommand(["GET", "big"]))),
      );

      // Wait until the server has made no progress for 100 ms.
      let last = -1;
      let still = 0;
      await waitUntil(() => {
        const done = server.connections()[0]?.commands ?? 0;
        still = done === last && done > 0 ? still + 1 : 0;
        last = done;
        return still >= 20;
      });
      const info = server.connections()[0]!;
      expect(info.paused).toBe(true);
      expect(info.commands).toBeLessThan(total);
      // The point of it all: the server holds at most about one reply, not megabytes.
      expect(info.bufferedBytes).toBeLessThan(256 * 1024);

      raw.socket.resume(); // the client reads again: everything arrives
      expect(await raw.waitForReplies(total)).toHaveLength(total);
    }, 30_000);

    it("never has more than maxPendingPerConnection commands waiting", async () => {
      const { port, server } = await start({ maxPendingPerConnection: 3 }, { sync: "always" });
      const raw = await connectRaw(port);
      let maxSeen = 0;
      const timer = setInterval(() => {
        maxSeen = Math.max(maxSeen, server.connections()[0]?.pending ?? 0);
      }, 1);
      try {
        raw.socket.write(
          Buffer.concat(Array.from({ length: 50 }, (_, i) => encodeCommand(["SET", `k${i}`, "v"]))),
        );
        await raw.waitForReplies(50);
      } finally {
        clearInterval(timer);
      }
      expect(maxSeen).toBeGreaterThan(0);
      expect(maxSeen).toBeLessThanOrEqual(3);
    });
  });

  describe("close()", () => {
    it("finishes the commands already received before closing", async () => {
      const { port, db, server } = await start({}, { sync: "always" });
      const raw = await connectRaw(port);
      const n = 200;
      raw.socket.write(
        Buffer.concat(Array.from({ length: n }, (_, i) => encodeCommand(["SET", `k${i}`, "v"]))),
      );
      // The first reply proves the server has received the batch; most of it is still queued.
      // (Polling for `pending > 0` could miss the moment on a fast disk: all of it can finish
      // between two polls, and the wait then times out.)
      await raw.waitForReplies(1);
      await server.close();

      await raw.closed;
      expect(raw.replies).toHaveLength(n);
      for (let i = 0; i < n; i++)
        expect(await db.get(Buffer.from(`k${i}`))).toEqual(Buffer.from("v"));
    });

    it("refuses new connections afterwards", async () => {
      const { port, server } = await start();
      await server.close();
      await expect(KVClient.connect({ port })).rejects.toThrow(/ECONNREFUSED/);
    });
  });
});
