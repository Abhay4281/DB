import { type AddressInfo, type Server, type Socket, createServer } from "node:net";
import { type KV, type KVStats, MAX_VALUE_SIZE } from "@kvdb/engine";
import { COMMAND_NAMES, type CommandContext } from "./commands.js";
import { Connection, type ConnectionInfo, type ConnectionLimits } from "./connection.js";
import { encode } from "@kvdb/protocol";
import { ServerMetrics, type ServerMetricsSnapshot } from "./metrics.js";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 7379;
/** ADR-0012. */
export const DEFAULT_MAX_CONNECTIONS = 1000;
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
/** How long a silent peer goes before TCP starts probing whether it still exists. */
const KEEPALIVE_DELAY_MS = 60 * 1000;

export interface ServerOptions {
  /** Default 127.0.0.1: only programs on this machine can connect. */
  host?: string;
  /** Default 7379. 0 picks a free port (tests). */
  port?: number;
  /** Default 1,000. */
  maxPendingPerConnection?: number;
  /**
   * Connections open at once. One more is accepted, told `ERR max number of clients reached`,
   * and closed. Default 1,000.
   */
  maxConnections?: number;
  /**
   * Close a connection that has sent nothing and has no command running for this long, in ms.
   * 0 turns it off. Default 5 minutes.
   */
  idleTimeoutMs?: number;
}

/** What METRICS returns: the server's metrics and the engine's stats, in one JSON object. */
export interface MetricsReport extends ServerMetricsSnapshot {
  engine: KVStats;
}

/** A TCP server that gives clients access to one open database (ADR-0008). */
export class KVServer {
  readonly #db: KV;
  readonly #limits: ConnectionLimits;
  readonly #maxConnections: number;
  readonly #server: Server;
  readonly #connections = new Set<Connection>();
  readonly #metrics = new ServerMetrics(COMMAND_NAMES);
  readonly #context: CommandContext = { metrics: () => this.metrics() };
  #nextId = 1;

  private constructor(db: KV, limits: ConnectionLimits, maxConnections: number) {
    this.#db = db;
    this.#limits = limits;
    this.#maxConnections = maxConnections;
    // allowHalfOpen: when a client finishes sending, keep our side open until its replies are
    // sent. Otherwise `printf "..." | nc` style clients would lose their last replies.
    this.#server = createServer({ allowHalfOpen: true }, (socket) => this.#accept(socket));
  }

  /** Starts listening. The database stays owned by the caller: close it after `close()`. */
  static async start(db: KV, options: ServerOptions = {}): Promise<KVServer> {
    const server = new KVServer(
      db,
      {
        maxBulkLength: MAX_VALUE_SIZE,
        maxArrayLength: 1024,
        maxPending: options.maxPendingPerConnection ?? 1000,
        idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      },
      options.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
    );
    await server.#listen(options.port ?? DEFAULT_PORT, options.host ?? DEFAULT_HOST);
    return server;
  }

  /** The port it listens on (useful with port 0). */
  get port(): number {
    return (this.#server.address() as AddressInfo).port;
  }

  connections(): ConnectionInfo[] {
    return [...this.#connections].map((connection) => connection.info());
  }

  /** The live metrics (ADR-0010), also available to clients as the METRICS command. */
  metrics(): MetricsReport {
    return { ...this.#metrics.snapshot(this.#connections.size), engine: this.#db.stats() };
  }

  /**
   * Graceful shutdown: stop accepting connections, let every client's received commands
   * finish and get their replies, then close the connections.
   */
  async close(): Promise<void> {
    const stopped = new Promise<void>((resolve) => this.#server.close(() => resolve()));
    await Promise.all([...this.#connections].map((connection) => connection.shutdown()));
    await stopped;
  }

  #listen(port: number, host: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#server.once("error", reject); // e.g. EADDRINUSE: the port is taken
      this.#server.listen(port, host, () => {
        this.#server.off("error", reject);
        resolve();
      });
    });
  }

  #accept(socket: Socket): void {
    if (this.#connections.size >= this.#maxConnections) {
      // Full. Accept, explain, close: the client gets a clear error instead of a hang (Redis
      // does the same). Its file descriptor is released as soon as the reply is sent.
      this.#metrics.connectionRejected();
      socket.on("error", () => undefined);
      socket.end(encode({ kind: "error", message: "ERR max number of clients reached" }));
      return;
    }
    // Send small replies at once instead of waiting to batch them (Nagle's algorithm).
    socket.setNoDelay(true);
    // TCP keep-alive: if the peer vanishes (laptop closed, cable pulled) the OS finds out by
    // probing, and the socket closes instead of staying open forever.
    socket.setKeepAlive(true, KEEPALIVE_DELAY_MS);
    this.#metrics.connectionAccepted();
    const connection = new Connection(
      this.#nextId++,
      socket,
      this.#db,
      this.#limits,
      this.#metrics,
      this.#context,
    );
    this.#connections.add(connection);
    void connection.closed.then(() => this.#connections.delete(connection));
  }
}
