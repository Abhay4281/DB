import { once } from "node:events";
import { type AddressInfo, type Server, type Socket, createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionError, KVClient, ServerError } from "../src/index.js";

/**
 * A fake server: `onData` decides what to send back. Testing the client against it, not the
 * real server, checks the client on its own, including replies a real server would never send.
 */
async function fakeServer(onData: (socket: Socket, data: Buffer) => void): Promise<Server> {
  const server = createServer((socket) => {
    socket.on("data", (data: Buffer) => onData(socket, data));
    socket.on("error", () => undefined);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

const portOf = (server: Server): number => (server.address() as AddressInfo).port;

describe("KVClient", () => {
  let server: Server | undefined;
  let client: KVClient | undefined;

  afterEach(async () => {
    await client?.close().catch(() => undefined);
    server?.close();
    client = server = undefined;
  });

  it("fails to connect when nothing is listening", async () => {
    server = await fakeServer(() => undefined);
    const port = portOf(server);
    await new Promise((resolve) => server!.close(resolve));
    server = undefined;
    await expect(KVClient.connect({ port })).rejects.toThrow(/ECONNREFUSED/);
  });

  it("matches pipelined replies to commands in order", async () => {
    server = await fakeServer((socket) => socket.write("$1\r\na\r\n$1\r\nb\r\n$-1\r\n"));
    client = await KVClient.connect({ port: portOf(server) });
    // Sent together; the fake server answers all three at once, after the first chunk.
    const [a, b, c] = await Promise.all([client.get("1"), client.get("2"), client.get("3")]);
    expect([a?.toString(), b?.toString(), c]).toEqual(["a", "b", undefined]);
  });

  it("puts a reply back together when it arrives in pieces", async () => {
    server = await fakeServer((socket) => {
      socket.write("$11\r\nhello");
      setTimeout(() => socket.write(" world\r\n"), 20);
    });
    client = await KVClient.connect({ port: portOf(server) });
    expect((await client.get("k"))?.toString()).toBe("hello world");
  });

  it("rejects an error reply with a ServerError that has the code", async () => {
    server = await fakeServer((socket) => socket.write("-INVALID_KEY key is empty\r\n"));
    client = await KVClient.connect({ port: portOf(server) });
    const error = await client.get("").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ code: "INVALID_KEY", message: "INVALID_KEY key is empty" });
  });

  it("fails every waiting command when the server closes the connection", async () => {
    server = await fakeServer((socket) => socket.destroy());
    client = await KVClient.connect({ port: portOf(server) });
    const results = await Promise.allSettled([client.get("a"), client.get("b")]);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(ConnectionError);
    }
    await expect(client.ping()).rejects.toThrow(ConnectionError); // and every later one
  });

  it("reports isOpen false once the server has closed the connection", async () => {
    let serverSide: Socket | undefined;
    server = await fakeServer(() => undefined);
    server.on("connection", (socket: Socket) => (serverSide = socket));
    client = await KVClient.connect({ port: portOf(server) });
    expect(client.isOpen).toBe(true);
    await vi.waitUntil(() => serverSide !== undefined);
    serverSide!.destroy();
    await vi.waitUntil(() => !client!.isOpen); // noticed without sending anything
  });

  it("gives up on a server that sends garbage", async () => {
    server = await fakeServer((socket) => socket.write("garbage\r\n"));
    client = await KVClient.connect({ port: portOf(server) });
    await expect(client.ping()).rejects.toThrow(/bad reply from server/);
  });

  it("parses the METRICS reply as JSON", async () => {
    const body = JSON.stringify({ uptimeSeconds: 5 });
    server = await fakeServer((socket) => socket.write(`$${body.length}\r\n${body}\r\n`));
    client = await KVClient.connect({ port: portOf(server) });
    expect(await client.metrics()).toEqual({ uptimeSeconds: 5 });
  });

  it("rejects a reply of the wrong kind", async () => {
    server = await fakeServer((socket) => socket.write(":1\r\n"));
    client = await KVClient.connect({ port: portOf(server) });
    await expect(client.get("k")).rejects.toThrow(/unexpected integer reply/);
  });
});
