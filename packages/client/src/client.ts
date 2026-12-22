import { type Socket, connect } from "node:net";
import { ProtocolError, RespDecoder, type RespValue, encodeCommand } from "@kvdb/protocol";

/** The server answered with an error reply. `code` is its first word, e.g. INVALID_KEY. */
export class ServerError extends Error {
  readonly code: string;
  constructor(message: string) {
    super(message);
    this.name = "ServerError";
    this.code = message.split(" ", 1)[0] ?? "ERR";
  }
}

/** The connection failed or was closed: the command may or may not have been run. */
export class ConnectionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConnectionError";
  }
}

export interface ClientOptions {
  /** Default 127.0.0.1. */
  host?: string;
  /** Default 7379. */
  port?: number;
}

/** A command sent and waiting for its reply. */
interface Waiting {
  resolve(value: RespValue): void;
  reject(error: Error): void;
}

type Key = string | Buffer;

/**
 * A client for the kvdb server. Commands may be sent without waiting for earlier ones
 * (pipelining): replies come back in order, and each is matched to the oldest waiting command.
 */
export class KVClient {
  readonly #socket: Socket;
  readonly #decoder = new RespDecoder();
  /** Commands sent, oldest first, waiting for their replies. */
  readonly #waiting: Waiting[] = [];
  readonly #closed: Promise<void>;
  /** Set once the connection is unusable: every later command fails with it. */
  #failure: ConnectionError | undefined;

  private constructor(socket: Socket) {
    this.#socket = socket;
    this.#closed = new Promise((resolve) => socket.once("close", () => resolve()));
    socket.on("data", (chunk: Buffer) => this.#onData(chunk));
    socket.on("error", (err) => this.#fail(new ConnectionError(err.message, { cause: err })));
    socket.on("close", () => this.#fail(new ConnectionError("connection closed")));
  }

  static connect(options: ClientOptions = {}): Promise<KVClient> {
    return new Promise((resolve, reject) => {
      const socket = connect({
        host: options.host ?? "127.0.0.1",
        port: options.port ?? 7379,
        noDelay: true,
      });
      socket.once("error", reject); // e.g. ECONNREFUSED: no server on that port
      socket.once("connect", () => {
        socket.off("error", reject);
        resolve(new KVClient(socket));
      });
    });
  }

  /**
   * False once the connection has failed or closed: every command will then fail with
   * ConnectionError, and the caller needs a new client.
   */
  get isOpen(): boolean {
    return this.#failure === undefined;
  }

  /** Sends any command. Resolves with the reply; an error reply rejects with ServerError. */
  command(...args: Key[]): Promise<RespValue> {
    if (this.#failure) return Promise.reject(this.#failure);
    return new Promise((resolve, reject) => {
      this.#waiting.push({ resolve, reject });
      this.#socket.write(encodeCommand(args));
    });
  }

  async ping(): Promise<string> {
    const reply = await this.command("PING");
    return reply.kind === "simple" ? reply.value : unexpected(reply);
  }

  async get(key: Key): Promise<Buffer | undefined> {
    const reply = await this.command("GET", key);
    return reply.kind === "bulk" ? (reply.value ?? undefined) : unexpected(reply);
  }

  async set(key: Key, value: Key): Promise<void> {
    const reply = await this.command("SET", key, value);
    if (reply.kind !== "simple") unexpected(reply);
  }

  /** Deletes keys. Returns how many existed. */
  async delete(...keys: Key[]): Promise<number> {
    return integerReply(await this.command("DEL", ...keys));
  }

  /** Returns how many of the keys exist. */
  async exists(...keys: Key[]): Promise<number> {
    return integerReply(await this.command("EXISTS", ...keys));
  }

  /** The server's `db.stats()`. Untrusted JSON from the network: check it before relying on it. */
  async stats(): Promise<unknown> {
    return jsonReply(await this.command("STATS"));
  }

  /** The server's live metrics and engine stats (Stage 7). Untrusted JSON, like stats(). */
  async metrics(): Promise<unknown> {
    return jsonReply(await this.command("METRICS"));
  }

  /** Runs `db.compact()` on the server and returns its result. */
  async compact(): Promise<unknown> {
    return jsonReply(await this.command("COMPACT"));
  }

  /** Waits for the replies already owed, then closes the connection. */
  async close(): Promise<void> {
    this.#socket.end();
    await this.#closed;
  }

  #onData(chunk: Buffer): void {
    this.#decoder.push(chunk);
    for (;;) {
      let reply: RespValue | undefined;
      try {
        reply = this.#decoder.next();
      } catch (err) {
        if (!(err instanceof ProtocolError)) throw err;
        this.#fail(new ConnectionError(`bad reply from server: ${err.message}`, { cause: err }));
        this.#socket.destroy();
        return;
      }
      if (reply === undefined) return;

      const waiting = this.#waiting.shift();
      if (waiting === undefined) {
        // An error nobody asked for is the server explaining why it is closing the connection
        // (e.g. "ERR max number of clients reached"): keep its words for every later command.
        const reason =
          reply.kind === "error"
            ? `server closed the connection: ${reply.message}`
            : "reply received for no command";
        this.#fail(new ConnectionError(reason));
        this.#socket.destroy();
        return;
      }
      if (reply.kind === "error") waiting.reject(new ServerError(reply.message));
      else waiting.resolve(reply);
    }
  }

  /** Marks the connection unusable and rejects every command still waiting. */
  #fail(error: ConnectionError): void {
    this.#failure ??= error;
    for (const waiting of this.#waiting.splice(0)) waiting.reject(this.#failure);
  }
}

function integerReply(reply: RespValue): number {
  return reply.kind === "integer" ? reply.value : unexpected(reply);
}

function jsonReply(reply: RespValue): unknown {
  return reply.kind === "bulk" && reply.value !== null
    ? JSON.parse(reply.value.toString("utf8"))
    : unexpected(reply);
}

function unexpected(reply: RespValue): never {
  throw new ProtocolError(`unexpected ${reply.kind} reply`);
}
