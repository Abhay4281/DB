import type { Socket } from "node:net";
import { performance } from "node:perf_hooks";
import type { KV } from "@kvdb/engine";
import { ProtocolError, RespDecoder, type RespValue, encode } from "@kvdb/protocol";
import { type CommandContext, type CommandResult, execute } from "./commands.js";
import type { ServerMetrics } from "./metrics.js";

export interface ConnectionLimits {
  maxBulkLength: number;
  maxArrayLength: number;
  /** Stop reading a client's commands while this many of them are waiting or running. */
  maxPending: number;
  /** Close the connection after this long with no traffic and no command running. 0: never. */
  idleTimeoutMs: number;
}

/** A snapshot of one connection, for tests and (later) the dashboard. */
export interface ConnectionInfo {
  id: number;
  remoteAddress: string;
  /** Commands finished so far. */
  commands: number;
  /** Commands received and not finished yet. */
  pending: number;
  /** True while the server has stopped reading from this client (backpressure). */
  paused: boolean;
  /** Reply bytes written but not yet handed to the OS: what a slow reader costs us. */
  bufferedBytes: number;
}

/** How long a closing connection may take before it's cut off. */
const SHUTDOWN_TIMEOUT_MS = 5000;

/**
 * One client. Commands run one at a time in the order they arrived, so replies go out in
 * that order too, and a command always sees the effects of the ones before it.
 */
export class Connection {
  readonly id: number;
  readonly #socket: Socket;
  readonly #db: KV;
  readonly #decoder: RespDecoder;
  readonly #maxPending: number;
  readonly #metrics: ServerMetrics;
  readonly #context: CommandContext;
  /** Resolves when the socket is fully closed. */
  readonly closed: Promise<void>;
  /** Each command waits for this promise: the previous command. */
  #queue: Promise<void> = Promise.resolve();
  #pending = 0;
  #commands = 0;
  /** No new commands are taken (protocol error, QUIT, or the server is shutting down). */
  #stopped = false;
  /** A reply asked to close the connection: commands still queued are skipped. */
  #closing = false;
  /** The client has finished sending (half-close). Its commands still get their replies. */
  #inputEnded = false;

  constructor(
    id: number,
    socket: Socket,
    db: KV,
    limits: ConnectionLimits,
    metrics: ServerMetrics,
    context: CommandContext,
  ) {
    this.id = id;
    this.#socket = socket;
    this.#db = db;
    this.#metrics = metrics;
    this.#context = context;
    this.#decoder = new RespDecoder(limits);
    this.#maxPending = limits.maxPending;
    this.closed = new Promise((resolve) => socket.once("close", () => resolve()));

    if (limits.idleTimeoutMs > 0) {
      // Node restarts this timer on every byte read or written, so "timeout" means: nothing
      // in either direction for idleTimeoutMs.
      socket.setTimeout(limits.idleTimeoutMs);
      socket.on("timeout", () => {
        // A long command (COMPACT on a big database) is not idleness: its reply will be
        // written when it finishes, and that write restarts the timer.
        if (this.#pending > 0 || this.#stopped) return;
        this.#metrics.connectionIdleClosed();
        void this.shutdown();
      });
    }

    socket.on("data", (chunk: Buffer) => {
      this.#metrics.bytesReceived(chunk.length);
      if (this.#stopped) return; // ignore anything sent after QUIT or a protocol error
      this.#decoder.push(chunk);
      this.#readCommands();
    });
    socket.on("end", () => {
      this.#inputEnded = true;
      this.#readCommands();
      this.#maybeEnd();
    });
    socket.on("drain", () => this.#updateFlow());
    // Without an "error" listener, one client's ECONNRESET would crash the whole server.
    // Node destroys the socket after the error; "close" follows.
    socket.on("error", () => undefined);
  }

  info(): ConnectionInfo {
    return {
      id: this.id,
      remoteAddress: `${this.#socket.remoteAddress}:${this.#socket.remotePort}`,
      commands: this.#commands,
      pending: this.#pending,
      paused: this.#socket.isPaused(),
      bufferedBytes: this.#socket.writableLength,
    };
  }

  /** Graceful close: finish the commands already received, send their replies, then close. */
  async shutdown(): Promise<void> {
    this.#stopped = true;
    this.#maybeEnd();
    const timer = setTimeout(() => this.#socket.destroy(), SHUTDOWN_TIMEOUT_MS);
    await this.closed;
    clearTimeout(timer);
  }

  /** Takes complete commands from the decoder, as long as there is room in the queue. */
  #readCommands(): void {
    while (!this.#stopped && this.#pending < this.#maxPending) {
      let request: Buffer[];
      try {
        const value = this.#decoder.next();
        if (value === undefined) break; // need more bytes
        request = toRequest(value);
      } catch (err) {
        if (!(err instanceof ProtocolError)) throw err;
        this.#metrics.protocolError();
        // We no longer know where the next command starts: reply (after the replies already
        // owed), then close.
        this.#stopped = true;
        const reply: RespValue = { kind: "error", message: `ERR protocol error: ${err.message}` };
        this.#enqueue(async () => ({ reply, close: true }));
        break;
      }
      this.#enqueue(() => this.#run(request));
    }
    this.#updateFlow();
  }

  /** Runs one command and records it in the metrics: its time in the server, and the outcome. */
  async #run(request: Buffer[]): Promise<CommandResult> {
    const start = performance.now();
    const result = await execute(this.#db, request, this.#context);
    const name = request[0]?.toString("latin1").toUpperCase() ?? "";
    this.#metrics.commandRan(
      name,
      (performance.now() - start) * 1000,
      result.reply.kind === "error",
    );
    return result;
  }

  #enqueue(run: () => Promise<CommandResult>): void {
    this.#pending++;
    this.#queue = this.#queue
      .then(async () => {
        // Commands already received would keep producing replies even while the socket is
        // paused. So don't start the next one while the client is behind on reading.
        await this.#repliesFlushed();
        if (this.#closing) return;
        const { reply, close } = await run();
        this.#commands++;
        if (this.#socket.writable) {
          const bytes = encode(reply);
          this.#metrics.bytesSent(bytes.length);
          this.#socket.write(bytes);
        }
        if (close) {
          this.#closing = true;
          this.#stopped = true;
        }
      })
      .catch((err: unknown) => {
        // execute() never throws, so this is a bug: drop the client rather than the server.
        console.error("kvdb: connection failed", err);
        this.#socket.destroy();
      })
      .finally(() => {
        this.#pending--;
        this.#readCommands(); // there is room in the queue again
        this.#maybeEnd();
      });
  }

  /** Resolves when the replies sent so far are flushed to the OS (or the socket is closed). */
  #repliesFlushed(): Promise<void> {
    const socket = this.#socket;
    if (!socket.writableNeedDrain || socket.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        socket.off("drain", done);
        socket.off("close", done);
        resolve();
      };
      socket.on("drain", done);
      socket.on("close", done);
    });
  }

  /** Pauses reading while the client is ahead of us; resumes when it isn't any more. */
  #updateFlow(): void {
    if (this.#socket.destroyed) return;
    // writableNeedDrain: write() returned false and "drain" hasn't fired yet, so the client is
    // not reading its replies fast enough.
    const busy = this.#pending >= this.#maxPending || this.#socket.writableNeedDrain;
    if (busy) this.#socket.pause();
    else if (this.#socket.isPaused()) this.#socket.resume();
  }

  /** Ends our side of the connection once nothing is left to do. */
  #maybeEnd(): void {
    if (this.#pending > 0 || this.#socket.writableEnded) return;
    if (this.#stopped || this.#inputEnded) this.#socket.end();
  }
}

/** A request must be an array of bulk strings: the command name, then its arguments. */
function toRequest(value: RespValue): Buffer[] {
  if (value.kind !== "array" || value.items === null) {
    throw new ProtocolError("a request must be an array of bulk strings");
  }
  return value.items.map((item) => {
    if (item.kind !== "bulk" || item.value === null) {
      throw new ProtocolError("a request must be an array of bulk strings");
    }
    return item.value;
  });
}
