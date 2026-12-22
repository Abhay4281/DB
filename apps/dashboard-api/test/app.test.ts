import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { KV } from "@kvdb/engine";
import { KVServer } from "@kvdb/server";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import type { LivePoint } from "../src/live.js";

const ORIGIN = "http://127.0.0.1:7380";
/** The headers a browser on the dashboard's own page sends. */
const OWN = { host: "127.0.0.1:7380", origin: ORIGIN };

describe("dashboard API", () => {
  let dir: string;
  let db: KV;
  let server: KVServer;
  let app: FastifyInstance;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "kvdb-dashboard-test-"));
    db = await KV.open(dir, { sync: "none" });
    server = await KVServer.start(db, { port: 0 });
    app = await buildApp({
      serverHost: "127.0.0.1",
      serverPort: server.port,
      allowedOrigins: [ORIGIN],
      pollIntervalMs: 20,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await server.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const command = (line: string, headers: Record<string, string> = OWN) =>
    app.inject({ method: "POST", url: "/api/command", headers, payload: { line } });

  describe("console", () => {
    it("runs commands with the CLI's quoting and display rules", async () => {
      const set = await command('SET greeting "hello world"');
      expect(set.statusCode).toBe(200);
      expect(set.json()).toMatchObject({ ok: true, command: "SET", reply: { display: "OK" } });

      const get = await command("GET greeting");
      expect(get.json().reply).toEqual({
        kind: "bulk",
        display: '"hello world"',
        base64: Buffer.from("hello world").toString("base64"),
      });
      expect((await command("GET nothing")).json().reply.display).toBe("(nil)");
      expect((await command("EXISTS greeting")).json().reply.display).toBe("(integer) 1");
    });

    it("shows binary values escaped, with the exact bytes alongside", async () => {
      await command('SET bin "\\x00\\xff\\x1b"');
      const reply = (await command("GET bin")).json().reply;
      expect(reply.display).toBe('"\\x00\\xff\\x1b"');
      expect(Buffer.from(reply.base64, "base64")).toEqual(Buffer.from([0, 0xff, 0x1b]));
    });

    it("returns error replies as replies, and bad input as 400", async () => {
      expect((await command('GET ""')).json().reply.display).toMatch(/^\(error\) INVALID_KEY/);
      const bad = await command('SET k "open');
      expect(bad.statusCode).toBe(400);
      expect(bad.json()).toMatchObject({ ok: false, sent: "no", error: 'unclosed " quote' });
      expect((await command("   ")).statusCode).toBe(400);
      expect((await command("quit")).json().error).toMatch(/QUIT/);
    });

    it("pretty-prints METRICS and STATS", async () => {
      expect((await command("STATS")).json().reply.display).toMatch(/^\{\n {2}"keys"/);
    });

    it("rejects a malformed body", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/command",
        headers: OWN,
        payload: { line: 5 },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe("defences (concept 4)", () => {
    it("refuses a request from another origin before running it", async () => {
      const res = await command("SET hacked 1", { host: OWN.host, origin: "https://evil.example" });
      expect(res.statusCode).toBe(403);
      expect(await db.get(Buffer.from("hacked"))).toBeUndefined();
    });

    it("refuses text/plain bodies, the kind a cross-site form can send without asking", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/command",
        headers: { ...OWN, "content-type": "text/plain" },
        payload: '{"line":"SET hacked 1"}',
      });
      expect(res.statusCode).toBe(415);
      expect(await db.get(Buffer.from("hacked"))).toBeUndefined();
    });

    it("refuses an unknown Host (DNS rebinding), even with no Origin", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/live",
        headers: { host: "evil.example:7380" },
      });
      expect(res.statusCode).toBe(403);
    });

    it("lets non-browser clients (no Origin header) in", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/health",
        headers: { host: OWN.host },
      });
      expect(res.statusCode).toBe(200);
    });

    it("refuses a WebSocket from another origin", async () => {
      await expect(
        app.injectWS("/api/live/ws", {
          headers: { host: OWN.host, origin: "https://evil.example" },
        }),
      ).rejects.toThrow();
    });
  });

  describe("live data", () => {
    it("reports the server as connected, with a growing history", async () => {
      await vi.waitUntil(async () => {
        const res = await app.inject({ method: "GET", url: "/api/live", headers: OWN });
        return res.json().history.length >= 3;
      });
      const live = (await app.inject({ method: "GET", url: "/api/live", headers: OWN })).json();
      expect(live.status).toEqual({ connected: true, address: `127.0.0.1:${server.port}` });
      expect(live.history.at(-1)).toMatchObject({ keys: 0, connections: 1 }); // the poller itself
    });

    it("pushes points over the WebSocket, starting with the history", async () => {
      const ws = await app.injectWS("/api/live/ws", { headers: OWN });
      const messages: Array<{ type: string; point?: LivePoint }> = [];
      ws.on("message", (data: Buffer) => messages.push(JSON.parse(data.toString())));
      await command("SET a 1");
      await vi.waitUntil(() => messages.some((m) => m.type === "point" && m.point!.keys === 1));
      ws.terminate();
    });

    it("reports a server that is down, then recovers when it is back", async () => {
      const port = server.port;
      await server.close();
      await vi.waitUntil(async () => {
        const res = await app.inject({ method: "GET", url: "/api/health", headers: OWN });
        return res.json().server.connected === false;
      });
      const down = (await command("PING")).json();
      expect(down).toMatchObject({ ok: false, sent: "no" });

      server = await KVServer.start(db, { port });
      await vi.waitUntil(async () => {
        const res = await app.inject({ method: "GET", url: "/api/health", headers: OWN });
        return res.json().server.connected === true;
      });
      expect((await command("PING")).json().reply.display).toBe("PONG");
    });
  });
});
