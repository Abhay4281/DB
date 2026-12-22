import { KVClient, ServerError } from "@kvdb/client";
import { KV } from "@kvdb/engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KVServer, type MetricsReport } from "../src/index.js";
import { connectRaw, makeTempDir, removeDir, waitUntil } from "./helpers.js";

describe("METRICS", () => {
  let dir: string;
  let db: KV;
  let server: KVServer;
  let client: KVClient;

  beforeEach(async () => {
    dir = await makeTempDir();
    db = await KV.open(dir, { sync: "none" });
    server = await KVServer.start(db, { port: 0 });
    client = await KVClient.connect({ port: server.port });
  });

  afterEach(async () => {
    await client.close();
    await server.close();
    await db.close();
    await removeDir(dir);
  });

  const metrics = async (): Promise<MetricsReport> => (await client.metrics()) as MetricsReport;

  it("counts each command, its errors and its latency", async () => {
    await client.set("a", "1");
    await client.set("b", "2");
    await client.get("a");
    await client.get("").catch(() => undefined); // INVALID_KEY: an error reply

    const m = await metrics();
    expect(m.commands.SET).toMatchObject({ calls: 2, errors: 0 });
    expect(m.commands.GET).toMatchObject({ calls: 2, errors: 1 });
    expect(m.commands.GET!.latency.count).toBe(2);
    expect(m.commands.GET!.latency.p50).toBeGreaterThan(0);
    expect(m.commands.DEL).toBeUndefined(); // only commands that have run
  });

  it("counts every made-up command name as UNKNOWN", async () => {
    for (const name of ["FOO", "BAR", "BAZ"]) {
      await expect(client.command(name)).rejects.toThrow(ServerError);
    }
    const m = await metrics();
    expect(m.commands.UNKNOWN).toMatchObject({ calls: 3, errors: 3 });
    expect(Object.keys(m.commands)).not.toContain("FOO");
  });

  it("reports connections, bytes and protocol errors", async () => {
    const raw = await connectRaw(server.port);
    raw.socket.write("garbage\r\n"); // not RESP: the server replies with an error and closes
    await raw.closed;
    await waitUntil(() => server.metrics().connections.open === 1);

    const m = await metrics();
    expect(m.connections).toEqual({ open: 1, accepted: 2, rejected: 0, idleClosed: 0 });
    expect(m.protocolErrors).toBe(1);
    expect(m.bytes.received).toBeGreaterThan(0);
    expect(m.bytes.sent).toBeGreaterThan(0);
  });

  it("includes the engine's stats, with the group commit counters", async () => {
    await Promise.all([client.set("x", "1"), client.set("y", "2")]);
    const m = await metrics();
    expect(m.engine.keys).toBe(2);
    expect(m.engine.commits.writes).toBe(2);
    expect(m.uptimeSeconds).toBeGreaterThanOrEqual(0);
  });

  it("is the same data the server object reports in-process", async () => {
    await client.ping();
    const viaServer = server.metrics();
    expect(viaServer.commands.PING?.calls).toBe(1);
  });
});
