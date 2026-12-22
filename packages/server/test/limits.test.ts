import { ConnectionError, KVClient } from "@kvdb/client";
import { KV } from "@kvdb/engine";
import { encodeCommand } from "@kvdb/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KVServer, type ServerOptions } from "../src/index.js";
import { connectRaw, makeTempDir, removeDir, waitUntil } from "./helpers.js";

/** The connection cap and idle timeouts (ADR-0012, journal Stage 9 concept 5). */
describe("server limits", () => {
  let dir: string | undefined;
  let db: KV | undefined;
  let server: KVServer | undefined;
  const clients: KVClient[] = [];

  async function start(options: ServerOptions) {
    dir = await makeTempDir();
    db = await KV.open(dir, { sync: "none" });
    server = await KVServer.start(db, { port: 0, ...options });
    return server;
  }

  async function client(): Promise<KVClient> {
    const c = await KVClient.connect({ port: server!.port });
    clients.push(c);
    return c;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.allSettled(clients.splice(0).map((c) => c.close()));
    await server?.close();
    await db?.close();
    if (dir) await removeDir(dir);
    server = db = dir = undefined;
  });

  describe("maxConnections", () => {
    it("refuses one connection too many with an error, then closes it", async () => {
      await start({ maxConnections: 2 });
      const a = await client();
      const b = await client();

      const raw = await connectRaw(server!.port);
      await raw.closed; // the server closes it straight away...
      expect(raw.replies).toEqual([
        { kind: "error", message: "ERR max number of clients reached" }, // ...after saying why
      ]);

      // The two that got in are unaffected.
      expect(await a.ping()).toBe("PONG");
      expect(await b.ping()).toBe("PONG");
      const m = server!.metrics();
      expect(m.connections).toMatchObject({ open: 2, accepted: 2, rejected: 1 });
    });

    it("lets the client library report the reason", async () => {
      await start({ maxConnections: 1 });
      await client();
      const refused = await client();
      await waitUntil(() => !refused.isOpen);
      await expect(refused.ping()).rejects.toThrow(
        new ConnectionError("server closed the connection: ERR max number of clients reached"),
      );
    });

    it("makes room again when a connection closes", async () => {
      await start({ maxConnections: 1 });
      const first = await client();
      await first.close();
      await waitUntil(() => server!.metrics().connections.open === 0);
      expect(await (await client()).ping()).toBe("PONG");
    });
  });

  describe("idle timeout", () => {
    it("closes a connection that sends nothing", async () => {
      await start({ idleTimeoutMs: 100 });
      const raw = await connectRaw(server!.port);
      const started = Date.now();
      await raw.closed;
      expect(Date.now() - started).toBeGreaterThanOrEqual(90);
      expect(raw.replies).toEqual([]); // closed silently, as Redis does
      await waitUntil(() => server!.metrics().connections.open === 0);
      expect(server!.metrics().connections).toMatchObject({ open: 0, idleClosed: 1 });
    });

    it("keeps a connection that keeps talking", async () => {
      await start({ idleTimeoutMs: 150 });
      const c = await client();
      for (let i = 0; i < 6; i++) {
        await new Promise((resolve) => setTimeout(resolve, 60)); // 360 ms in all
        expect(await c.ping()).toBe("PONG");
      }
      expect(server!.metrics().connections.idleClosed).toBe(0);
    });

    it("doesn't count a long-running command as idle", async () => {
      await start({ idleTimeoutMs: 100 });
      // A GET that takes 300 ms, three idle periods, with nothing on the wire meanwhile.
      const realGet = db!.get.bind(db!);
      vi.spyOn(db!, "get").mockImplementation(async (key) => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return realGet(key);
      });
      const raw = await connectRaw(server!.port);
      raw.socket.write(encodeCommand(["GET", "k"]));
      await raw.waitForReplies(1);
      expect(raw.replies[0]).toEqual({ kind: "bulk", value: null });
      // Still a working connection: the next command is answered, not ignored.
      raw.socket.write(encodeCommand(["PING"]));
      await raw.waitForReplies(2);
      expect(raw.replies[1]).toEqual({ kind: "simple", value: "PONG" });
      // Once nothing more comes, the connection is idle and is closed.
      await raw.closed;
      expect(server!.metrics().connections.idleClosed).toBe(1);
    });

    it("can be turned off with 0", async () => {
      await start({ idleTimeoutMs: 0 });
      const raw = await connectRaw(server!.port);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(raw.socket.destroyed).toBe(false);
      raw.socket.end();
      await raw.closed;
    });
  });
});
