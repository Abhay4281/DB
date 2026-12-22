import { TokenizeError, formatHuman, tokenize } from "@kvdb/cli";
import { ConnectionError, KVClient, ServerError } from "@kvdb/client";
import type { RespValue } from "@kvdb/protocol";

/** A reply, ready for the page: how to show it, and the raw bytes of a value. */
export interface ConsoleReply {
  kind: RespValue["kind"];
  /** As kvdb-cli shows it at a terminal: labelled, with non-printable bytes escaped. */
  display: string;
  /** For a value: its exact bytes, base64-encoded (for copying or downloading). */
  base64?: string;
}

export type ConsoleResult =
  | { ok: true; command: string; reply: ConsoleReply }
  /** `sent`: whether the command may have reached the server (see Stage 6, Q6.3). */
  | { ok: false; error: string; sent: "no" | "maybe"; status: 400 | 502 };

/** Commands the console refuses, and why. */
const REFUSED: Readonly<Record<string, string>> = {
  QUIT: "QUIT would only close the dashboard's own connection to the server",
};

/**
 * Runs commands typed in the dashboard's console, over its own connection to the database
 * server. Separate from the metrics poller's connection, so a slow command (COMPACT on a big
 * database) can't delay the charts: replies on one connection come back in order.
 */
export class ConsoleRunner {
  readonly #host: string;
  readonly #port: number;
  #client: KVClient | undefined;
  /** A connection being opened: commands arriving meanwhile share it instead of opening more. */
  #connecting: Promise<KVClient> | undefined;

  constructor(host: string, port: number) {
    this.#host = host;
    this.#port = port;
  }

  /** Runs one line, typed with the CLI's quoting rules (Stage 6). */
  async run(line: string): Promise<ConsoleResult> {
    let args: Buffer[];
    try {
      args = tokenize(line);
    } catch (err) {
      if (!(err instanceof TokenizeError)) throw err;
      return { ok: false, error: err.message, sent: "no", status: 400 };
    }
    if (args.length === 0) return { ok: false, error: "empty command", sent: "no", status: 400 };
    const name = args[0]!.toString("utf8").toUpperCase();
    const refused = REFUSED[name];
    if (refused) return { ok: false, error: refused, sent: "no", status: 400 };

    let client: KVClient;
    try {
      client = await this.#connected();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: `could not connect to ${this.#host}:${this.#port}: ${reason}; the command was not sent`,
        sent: "no",
        status: 502,
      };
    }

    let reply: RespValue;
    try {
      reply = await client.command(...args);
    } catch (err) {
      if (err instanceof ServerError) {
        reply = { kind: "error", message: err.message };
      } else if (err instanceof ConnectionError) {
        return {
          ok: false,
          error: `connection lost: ${err.message}. The command may or may not have run`,
          sent: "maybe",
          status: 502,
        };
      } else {
        throw err;
      }
    }
    return { ok: true, command: name, reply: toConsoleReply(reply, name) };
  }

  /** The open connection, opening one if needed (reconnects after the server restarts). */
  async #connected(): Promise<KVClient> {
    if (this.#client?.isOpen) return this.#client;
    if (this.#connecting === undefined) {
      this.#connecting = KVClient.connect({ host: this.#host, port: this.#port });
      this.#connecting
        .then((client) => (this.#client = client))
        .catch(() => undefined)
        .finally(() => (this.#connecting = undefined));
    }
    return this.#connecting;
  }

  async close(): Promise<void> {
    await this.#client?.close().catch(() => undefined);
    this.#client = undefined;
  }
}

export function toConsoleReply(reply: RespValue, command: string): ConsoleReply {
  const out: ConsoleReply = { kind: reply.kind, display: formatHuman(reply, command) };
  if (reply.kind === "bulk" && reply.value !== null) out.base64 = reply.value.toString("base64");
  return out;
}
