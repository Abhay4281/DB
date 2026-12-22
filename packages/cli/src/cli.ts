import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { ConnectionError, KVClient, ServerError } from "@kvdb/client";
import type { RespValue } from "@kvdb/protocol";
import { formatHuman, formatRaw } from "./format.js";
import { complete, helpText } from "./help.js";
import { TokenizeError, tokenize } from "./tokenize.js";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 7379;

/** Exit codes, the way shells read them: 0 success, 1 a command failed, 2 bad usage. */
export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

/** Where the CLI reads and writes. The real program passes process.stdin/stdout/stderr. */
export interface CliIO {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  /** A person is typing at a terminal: show a prompt and keep going after errors. */
  stdinIsTTY: boolean;
  /** Output goes to a terminal: show replies for people, unless --raw says otherwise. */
  stdoutIsTTY: boolean;
}

export interface CliOptions {
  host: string;
  port: number;
  /** Print values as bare bytes (for scripts) instead of quoted and labelled. */
  raw: boolean;
  help: boolean;
  /** A command given on the command line: run it once and exit. Empty: read from stdin. */
  command: string[];
}

/** The command line itself is wrong, e.g. an unknown option. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export const USAGE = `Usage: kvdb-cli [options] [command [arg ...]]

With a command, runs it and exits. Without one, reads commands from stdin:
interactively with a prompt at a terminal, or one per line from a pipe.

Options:
  --host <host>   Server host (default ${DEFAULT_HOST})
  --port <port>   Server port (default ${DEFAULT_PORT})
  --raw           Print bare values (default when output is not a terminal)
  --no-raw        Print quoted, labelled values (default at a terminal)
  --help          Show this help

Examples:
  kvdb-cli SET greeting "hello world"
  kvdb-cli --raw GET photo > photo.jpg
  printf 'SET a 1\\nGET a\\n' | kvdb-cli`;

/**
 * Reads options up to the first word that isn't one: that word and everything after it are
 * the command, untouched, so `kvdb-cli SET k --raw` stores the value "--raw".
 */
export function parseCliArgs(argv: readonly string[], stdoutIsTTY: boolean): CliOptions {
  const options: CliOptions = {
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    raw: !stdoutIsTTY,
    help: false,
    command: [],
  };
  let i = 0;
  const valueOf = (name: string, inline: string | undefined): string => {
    if (inline !== undefined) return inline;
    const next = argv[++i];
    if (next === undefined) throw new UsageError(`${name} needs a value`);
    return next;
  };

  for (; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      i++;
      break;
    }
    if (!arg.startsWith("--")) break;
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);

    if (name === "--host") {
      options.host = valueOf(name, inline);
    } else if (name === "--port") {
      const text = valueOf(name, inline);
      const port = /^\d+$/.test(text) ? Number(text) : Number.NaN;
      if (!(port >= 1 && port <= 65535)) {
        throw new UsageError(`--port must be a number from 1 to 65535, got "${text}"`);
      }
      options.port = port;
    } else if (name === "--raw" || name === "--no-raw" || name === "--help") {
      if (inline !== undefined) throw new UsageError(`${name} takes no value`);
      if (name === "--help") options.help = true;
      else options.raw = name === "--raw";
    } else {
      throw new UsageError(`unknown option ${name}`);
    }
  }

  options.command = argv.slice(i);
  return options;
}

/** The command was never sent: connecting failed, or the connection was already gone. */
class NotSent extends Error {}

/**
 * The connection to the server. With `reconnect` (the REPL), a lost connection is opened again
 * by the next command, so a server restart doesn't end the session. Without it (scripts), a
 * lost connection is an error: a script shouldn't carry on as if nothing happened.
 * It never resends a command: one in flight when the connection dropped may already have run.
 */
class Session {
  #client: KVClient | undefined;

  constructor(
    readonly host: string,
    readonly port: number,
    readonly reconnect: boolean,
  ) {}

  get connected(): boolean {
    return this.#client?.isOpen === true;
  }

  async connect(): Promise<void> {
    try {
      this.#client = await KVClient.connect({ host: this.host, port: this.port });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new NotSent(`could not connect to ${this.host}:${this.port}: ${reason}`, {
        cause: err,
      });
    }
  }

  /** Sends a command. An error reply is returned, not thrown: it's a normal thing to print. */
  async send(args: Buffer[]): Promise<RespValue> {
    if (!this.connected) {
      if (this.#client !== undefined && !this.reconnect) {
        throw new NotSent(`the connection to ${this.host}:${this.port} was lost`);
      }
      await this.connect();
    }
    try {
      return await this.#client!.command(...args);
    } catch (err) {
      if (err instanceof ServerError) return { kind: "error", message: err.message };
      throw err;
    }
  }

  async close(): Promise<void> {
    await this.#client?.close();
    this.#client = undefined;
  }
}

/** What one command led to. `fatal`: stop reading more (only outside the REPL). */
type Outcome = "ok" | "failed" | "exit" | "fatal";

class Runner {
  readonly #session: Session;

  constructor(
    readonly io: CliIO,
    readonly options: CliOptions,
    /** A person is at the prompt: errors are shown and the CLI carries on. */
    readonly interactive: boolean,
  ) {
    this.#session = new Session(options.host, options.port, interactive);
  }

  /**
   * Runs one command. `exactValue`: print a value with no newline after it (one-shot raw
   * output to a file or pipe, so `> photo.jpg` gets exactly the value's bytes).
   */
  async run(args: Buffer[], exactValue = false): Promise<Outcome> {
    if (args.length === 0) return "ok";
    const name = args[0]!.toString("utf8").toUpperCase();

    // Handled here, never sent. QUIT too: the server would only close the connection.
    if (name === "EXIT" || name === "QUIT") return "exit";
    if (name === "HELP") {
      this.#out(`${helpText(args[1]?.toString("utf8"))}\n`);
      return "ok";
    }

    let reply: RespValue;
    try {
      reply = await this.#session.send(args);
    } catch (err) {
      if (err instanceof NotSent) {
        this.#err(`${err.message}; the command was not sent\n`);
      } else if (err instanceof ConnectionError) {
        this.#err(
          `connection lost: ${err.message}. The command may or may not have run; ` +
            `check before running it again.\n`,
        );
      } else {
        throw err;
      }
      return this.interactive ? "failed" : "fatal";
    }

    this.#printReply(reply, name, exactValue);
    return reply.kind === "error" ? "failed" : "ok";
  }

  /** The REPL and pipe modes: one command per line until EOF, `exit` or a fatal error. */
  async runLines(): Promise<number> {
    const { io, interactive } = this;
    // Connect before reading any input. Lines typed meanwhile wait in stdin; readline would
    // read them at once and emit them before the loop below is listening, losing them.
    if (interactive) {
      try {
        await this.#session.connect();
      } catch (err) {
        this.#err(`${(err as Error).message}\ncommands will try again; type help for help\n`);
      }
    }
    // readline's line editing and history need a real terminal (one with raw mode). A test
    // can be "interactive" with plain streams: then it gets prompts, without line editing.
    const terminal = interactive && "setRawMode" in io.stdin;
    const rl = createInterface({
      input: io.stdin,
      output: interactive ? io.stdout : undefined,
      terminal,
      historySize: 1000,
      ...(terminal ? { completer: complete } : {}),
    });
    // Ctrl+C at the prompt leaves, like Ctrl+D. (In a terminal readline catches it, so it
    // never becomes a SIGINT signal for the process.)
    rl.on("SIGINT", () => rl.close());

    const prompt = (): void => {
      if (!interactive) return;
      rl.setPrompt(this.#session.connected ? `${this.#address()}> ` : "not connected> ");
      rl.prompt();
    };

    let anyFailed = false;
    prompt();
    // `for await` takes one line at a time, so a pasted block runs in order, each command
    // after the previous one's reply.
    for await (const line of rl) {
      let args: Buffer[];
      try {
        args = tokenize(line);
      } catch (err) {
        if (!(err instanceof TokenizeError)) throw err;
        this.#err(`(error) ${err.message}\n`);
        anyFailed = true;
        prompt();
        continue;
      }
      const outcome = await this.run(args);
      if (outcome === "exit" || outcome === "fatal") {
        if (outcome === "fatal") anyFailed = true;
        break;
      }
      if (outcome === "failed") anyFailed = true;
      prompt();
    }
    rl.close();
    await this.#session.close();
    if (interactive) return EXIT_OK; // a person saw each error as it happened
    return anyFailed ? EXIT_FAILED : EXIT_OK;
  }

  /** One-shot mode: the command from the command line, then exit. */
  async runOnce(command: string[]): Promise<number> {
    // The shell already did the quoting, so the arguments are used as they are (as UTF-8).
    const args = command.map((word) => Buffer.from(word, "utf8"));
    const outcome = await this.run(args, this.options.raw && !this.io.stdoutIsTTY);
    await this.#session.close();
    return outcome === "ok" || outcome === "exit" ? EXIT_OK : EXIT_FAILED;
  }

  #printReply(reply: RespValue, name: string, exactValue: boolean): void {
    // Error replies go to stderr for scripts, so stdout holds only real values.
    const toErr = reply.kind === "error" && !this.interactive;
    const body = this.options.raw ? formatRaw(reply) : Buffer.from(formatHuman(reply, name));
    // Only a value is left bare: OK, numbers and errors are lines like any other.
    const newline = !(exactValue && reply.kind === "bulk");
    const bytes = newline ? Buffer.concat([body, Buffer.from("\n")]) : body;
    (toErr ? this.io.stderr : this.io.stdout).write(bytes);
  }

  #address(): string {
    return `${this.options.host}:${this.options.port}`;
  }

  #out(text: string): void {
    this.io.stdout.write(text);
  }

  #err(text: string): void {
    this.io.stderr.write(text);
  }
}

/** The whole CLI. Returns the exit code instead of exiting, so tests can run it in-process. */
export async function runCli(argv: readonly string[], io: CliIO): Promise<number> {
  let options: CliOptions;
  try {
    options = parseCliArgs(argv, io.stdoutIsTTY);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    io.stderr.write(`kvdb-cli: ${err.message}\n\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  if (options.help) {
    io.stdout.write(`${USAGE}\n`);
    return EXIT_OK;
  }

  if (options.command.length > 0) {
    return new Runner(io, options, false).runOnce(options.command);
  }
  return new Runner(io, options, io.stdinIsTTY).runLines();
}
