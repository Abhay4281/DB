import { type AddressInfo, type Server, type Socket, createServer } from "node:net";
import { type KV, type KVStats, MAX_VALUE_SIZE } from "@kvdb/engine";
import { COMMAND_NAMES, type CommandContext } from "./commands.js";
import { Connection, type ConnectionInfo, type ConnectionLimits } from "./connection.js";
import { ServerMetrics, type ServerMetricsSnapshot } from "./metrics.js";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 7379;

export interface ServerOptions {
  /** Default 127.0.0.1: only programs on this machine can connect. */
  host?: string;
  /** Default 7379. 0 picks a free port (tests). */
  port?: number;
  /** Default 1,000. */
  maxPendingPerConnection?: number;
}

/** What METRICS returns: the server's metrics and the engine's stats, in one JSON object. */
export interface MetricsReport extends ServerMetricsSnapshot {
  engine: KVStats;
}

/** A TCP server that gives clients access to one open database (ADR-0008). */
export class KVServer {
  readonly #db: KV;
  readonly #limits: ConnectionLimits;
  readonly #server: Server;
  readonly #connections = new Set<Connection>();
  readonly #metrics = new ServerMetrics(COMMAND_NAMES);
  readonly #context: CommandContext = { metrics: () => this.metrics() };
  #nextId = 1;

  private constructor(db: KV, limits: ConnectionLimits) {
    this.#db = db;
    this.#limits = limits;
    // allowHalfOpen: when a client finishes sending, keep our side open until its replies are
    // sent. Otherwise `printf "..." | nc` style clients would lose their last replies.
    this.#server = createServer({ allowHalfOpen: true }, (socket) => this.#accept(socket));
  }

  /** Starts listening. The database stays owned by the caller: close it after `close()`. */
  static async start(db: KV, options: ServerOptions = {}): Promise<KVServer> {
    const server = new KVServer(db, {
      maxBulkLength: MAX_VALUE_SIZE,
      maxArrayLength: 1024,
      maxPending: options.maxPendingPerConnection ?? 1000,
    });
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
    // Send small replies at once instead of waiting to batch them (Nagle's algorithm).
    socket.setNoDelay(true);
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
