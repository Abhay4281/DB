import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { type AddressInfo, type Server, type Socket, connect, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { KV } from "@kvdb/engine";
import { KVServer } from "@kvdb/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, parseCliArgs, runCli } from "../src/cli.js";

const B = (text: string): Buffer => Buffer.from(text);

/** Streams for one CLI run. Output is collected as bytes, so binary values can be checked. */
function makeIO(options: { stdinIsTTY?: boolean; stdoutIsTTY?: boolean } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  stdout.on("data", (c: Buffer) => outChunks.push(c));
  stderr.on("data", (c: Buffer) => errChunks.push(c));
  return {
    io: {
      stdin,
      stdout,
      stderr,
      stdinIsTTY: options.stdinIsTTY ?? false,
      stdoutIsTTY: options.stdoutIsTTY ?? false,
    },
    stdin,
    out: () => Buffer.concat(outChunks),
    text: () => Buffer.concat(outChunks).toString("utf8"),
    errText: () => Buffer.concat(errChunks).toString("utf8"),
  };
}

/** Passes bytes between the CLI and the server; `cut()` drops every connection, like a network
 * failure or server restart, while still accepting new ones. */
async function startProxy(targetPort: number) {
  const pairs = new Set<[Socket, Socket]>();
  const proxy = createServer((client) => {
    const upstream = connect({ host: "127.0.0.1", port: targetPort });
    const pair: [Socket, Socket] = [client, upstream];
    pairs.add(pair);
    client.pipe(upstream).pipe(client);
    for (const s of pair) {
      s.on("error", () => undefined);
      s.on("close", () => {
        pairs.delete(pair);
        client.destroy();
        upstream.destroy();
      });
    }
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  return {
    port: (proxy.address() as AddressInfo).port,
    connections: () => pairs.size,
    cut: () => {
      for (const [a, b] of pairs) {
        a.destroy();
        b.destroy();
      }
    },
    close: () => new Promise<void>((resolve) => proxy.close(() => resolve())),
  };
}

/** Waits until `pattern` has appeared in the output at least `times` times. */
async function waitForText(read: () => string, pattern: RegExp, times = 1): Promise<void> {
  await vi.waitUntil(() => (read().match(new RegExp(pattern, "g")) ?? []).length >= times, {
    timeout: 5000,
  });
}

describe("parseCliArgs", () => {
  it("reads options up to the command, and leaves the command untouched", () => {
    expect(parseCliArgs(["--host", "h", "--port=99", "SET", "k", "--raw"], true)).toEqual({
      host: "h",
      port: 99,
      raw: false,
      help: false,
      command: ["SET", "k", "--raw"],
    });
  });

  it("defaults to raw output when stdout isn't a terminal", () => {
    expect(parseCliArgs([], false).raw).toBe(true);
    expect(parseCliArgs(["--no-raw"], false).raw).toBe(false);
    expect(parseCliArgs(["--raw"], true).raw).toBe(true);
  });

  it("treats everything after -- as the command", () => {
    expect(parseCliArgs(["--", "--help"], true).command).toEqual(["--help"]);
  });

  it.each([
    [["--port", "0"], /--port must be/],
    [["--port", "12x"], /--port must be/],
    [["--port"], /needs a value/],
    [["--raw=1"], /takes no value/],
    [["--bogus"], /unknown option --bogus/],
  ])("rejects %j", (argv, message) => {
    expect(() => parseCliArgs(argv, true)).toThrow(message);
  });
});

describe("kvdb-cli against a real server", () => {
  let dir: string;
  let db: KV;
  let server: KVServer;
  let port: number;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "kvdb-cli-test-"));
    db = await KV.open(dir);
    server = await KVServer.start(db, { port: 0 });
    port = server.port;
  });

  afterEach(async () => {
    await server.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const opts = (): string[] => ["--port", String(port)];

  describe("one-shot mode", () => {
    it("runs the command from the arguments and exits 0", async () => {
      const { io, text } = makeIO({ stdoutIsTTY: true });
      expect(await runCli([...opts(), "SET", "greeting", "hello world"], io)).toBe(EXIT_OK);
      expect(text()).toBe("OK\n");
      expect((await db.get(B("greeting")))?.toString()).toBe("hello world");
    });

    it("labels replies at a terminal", async () => {
      await db.set(B("k"), B("1"));
      const run = async (...command: string[]) => {
        const t = makeIO({ stdoutIsTTY: true });
        await runCli([...opts(), ...command], t.io);
        return t.text();
      };
      expect(await run("GET", "k")).toBe('"1"\n');
      expect(await run("GET", "missing")).toBe("(nil)\n");
      expect(await run("EXISTS", "k")).toBe("(integer) 1\n");
      expect(await run("STATS")).toMatch(/^\{\n {2}"/); // pretty JSON
    });

    it("prints exact bytes with --raw to a pipe: nothing added", async () => {
      const value = Buffer.from([0x00, 0xff, 0x0a, 0x1b]);
      await db.set(B("bin"), value);
      const { io, out } = makeIO({ stdoutIsTTY: false });
      expect(await runCli([...opts(), "GET", "bin"], io)).toBe(EXIT_OK);
      expect(out()).toEqual(value);
    });

    it("leaves only values bare in raw output: OK and errors still end with a newline", async () => {
      const set = makeIO({ stdoutIsTTY: false });
      await runCli([...opts(), "SET", "k", "v"], set.io);
      expect(set.text()).toBe("OK\n");
      const bad = makeIO({ stdoutIsTTY: false });
      await runCli([...opts(), "GET", ""], bad.io);
      expect(bad.errText()).toMatch(/^INVALID_KEY .*\n$/);
    });

    it("sends an error reply to stderr and exits 1", async () => {
      const { io, text, errText } = makeIO({ stdoutIsTTY: true });
      expect(await runCli([...opts(), "GET", ""], io)).toBe(EXIT_FAILED);
      expect(text()).toBe("");
      expect(errText()).toMatch(/^\(error\) INVALID_KEY/);
    });

    it("exits 1 when it can't connect", async () => {
      const unused = await new Promise<number>((resolve) => {
        const s: Server = createServer().listen(0, "127.0.0.1", () => {
          const p = (s.address() as AddressInfo).port;
          s.close(() => resolve(p));
        });
      });
      const { io, errText } = makeIO();
      expect(await runCli(["--port", String(unused), "PING"], io)).toBe(EXIT_FAILED);
      expect(errText()).toMatch(/could not connect to 127\.0\.0\.1:\d+: .*ECONNREFUSED/);
    });

    it("exits 2 on a bad option, and 0 for --help", async () => {
      const bad = makeIO();
      expect(await runCli(["--nope"], bad.io)).toBe(EXIT_USAGE);
      expect(bad.errText()).toMatch(/unknown option --nope[\s\S]*Usage:/);
      const help = makeIO();
      expect(await runCli(["--help"], help.io)).toBe(EXIT_OK);
      expect(help.text()).toMatch(/^Usage: kvdb-cli/);
    });
  });

  describe("pipe mode", () => {
    it("runs one command per line, in order, with no prompt", async () => {
      const { io, stdin, text } = makeIO({ stdoutIsTTY: false });
      stdin.end('SET a 1\nGET a\n\nSET b "x y"\nGET b\nGET missing\nDEL a b\n');
      expect(await runCli(opts(), io)).toBe(EXIT_OK);
      expect(text()).toBe("OK\n1\nOK\nx y\n\n2\n");
    });

    it("keeps going after an error but exits 1", async () => {
      const { io, stdin, text, errText } = makeIO({ stdoutIsTTY: false });
      stdin.end('GET ""\nSET k "open\nSET k v\n');
      expect(await runCli(opts(), io)).toBe(EXIT_FAILED);
      expect(text()).toBe("OK\n");
      expect(errText()).toMatch(/INVALID_KEY[\s\S]*unclosed " quote/);
      expect((await db.get(B("k")))?.toString()).toBe("v");
    });

    it("stops at exit, running nothing after it", async () => {
      const { io, stdin } = makeIO();
      stdin.end("SET a 1\nexit\nSET b 2\n");
      expect(await runCli(opts(), io)).toBe(EXIT_OK);
      expect(await db.get(B("b"))).toBeUndefined();
    });

    it("stops with exit 1 when the connection is lost", async () => {
      const proxy = await startProxy(port);
      try {
        const { io, stdin, errText } = makeIO();
        const done = runCli(["--port", String(proxy.port)], io);
        stdin.write("SET a 1\n");
        await vi.waitUntil(async () => (await db.get(B("a"))) !== undefined);
        proxy.cut();
        await vi.waitUntil(() => proxy.connections() === 0);
        stdin.end("SET b 2\n");
        expect(await done).toBe(EXIT_FAILED);
        expect(errText()).toMatch(/connection to .* was lost; the command was not sent/);
        expect(await db.get(B("b"))).toBeUndefined(); // not silently reconnected and run
      } finally {
        await proxy.close();
      }
    });
  });

  describe("interactive mode", () => {
    it("shows a prompt with the address and labelled replies", async () => {
      const { io, stdin, text } = makeIO({ stdinIsTTY: true, stdoutIsTTY: true });
      const done = runCli(opts(), io);
      const prompt = `127.0.0.1:${port}> `;
      await waitForText(text, new RegExp(prompt));
      stdin.write("set k v\n");
      await waitForText(text, new RegExp(prompt), 2);
      stdin.write("get k\n");
      await waitForText(text, new RegExp(prompt), 3);
      stdin.write("quit\n"); // handled by the CLI: leaves
      expect(await done).toBe(EXIT_OK);
      expect(text()).toBe(`${prompt}OK\n${prompt}"v"\n${prompt}`);
    });

    it("prints help, and errors without leaving", async () => {
      const { io, stdin, text, errText } = makeIO({ stdinIsTTY: true, stdoutIsTTY: true });
      const done = runCli(opts(), io);
      stdin.write('help set\nGET ""\nSET k "open\nPING\n');
      await waitForText(text, /PONG/);
      stdin.end();
      expect(await done).toBe(EXIT_OK);
      expect(text()).toMatch(/SET key value\n {2}Set a key to a value\./);
      expect(text()).toMatch(/\(error\) INVALID_KEY/); // error replies: stdout, in the REPL
      expect(errText()).toMatch(/unclosed " quote/);
    });

    it("starts not connected when the server is down, then connects when it's back", async () => {
      const proxy = await startProxy(port);
      const proxyPort = proxy.port;
      await proxy.close(); // nothing listening on proxyPort now
      const { io, stdin, text, errText } = makeIO({ stdinIsTTY: true, stdoutIsTTY: true });
      const done = runCli(["--port", String(proxyPort)], io);
      await waitForText(text, /not connected> /);
      expect(errText()).toMatch(/could not connect/);

      stdin.write("PING\n"); // still down: an error, and the CLI carries on
      await waitForText(text, /not connected> /, 2);

      // The server comes back on the same port.
      const back = createServer((c) => {
        const up = connect({ host: "127.0.0.1", port });
        c.pipe(up).pipe(c);
        c.on("error", () => undefined);
        up.on("error", () => undefined);
      });
      back.listen(proxyPort, "127.0.0.1");
      await once(back, "listening");
      try {
        stdin.write("PING\n");
        await waitForText(text, /PONG/);
        await waitForText(text, new RegExp(`127\\.0\\.0\\.1:${proxyPort}> `));
        stdin.end();
        expect(await done).toBe(EXIT_OK);
      } finally {
        back.close();
      }
    });

    it("reconnects after the connection drops, without resending anything", async () => {
      const proxy = await startProxy(port);
      try {
        const { io, stdin, text } = makeIO({ stdinIsTTY: true, stdoutIsTTY: true });
        const done = runCli(["--port", String(proxy.port)], io);
        await waitForText(text, /> /);
        stdin.write("SET a 1\n");
        await waitForText(text, /OK/);
        proxy.cut();
        await vi.waitUntil(() => proxy.connections() === 0);
        stdin.write("GET a\n"); // the CLI notices the old connection is gone and opens a new one
        await waitForText(text, /"1"/);
        stdin.end();
        expect(await done).toBe(EXIT_OK);
      } finally {
        await proxy.close();
      }
    });
  });
});

describe("a command in flight when the connection drops", () => {
  it("is reported as maybe run, and not retried", async () => {
    let received = 0;
    // A server that reads the command, then dies before replying.
    const fake = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.on("data", () => {
        received++;
        socket.destroy();
      });
    });
    fake.listen(0, "127.0.0.1");
    await once(fake, "listening");
    try {
      const { io, stdin, text, errText } = makeIO({ stdinIsTTY: true, stdoutIsTTY: true });
      const done = runCli(["--port", String((fake.address() as AddressInfo).port)], io);
      await waitForText(text, /> /);
      stdin.write("SET k v\n");
      await waitForText(errText, /connection lost/);
      expect(errText()).toMatch(/may or may not have run/);
      stdin.end();
      expect(await done).toBe(EXIT_OK);
      expect(received).toBe(1); // sent once, never again
    } finally {
      fake.close();
    }
  });
});
