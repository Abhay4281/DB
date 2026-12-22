import { type KV, KVError } from "@kvdb/engine";
import type { RespValue } from "@kvdb/protocol";

/** What a command may need besides the database. */
export interface CommandContext {
  /** The server's metrics, with the engine's stats (METRICS). */
  metrics(): unknown;
}

export interface CommandResult {
  reply: RespValue;
  /** Close the connection once the reply is sent (QUIT). */
  close?: boolean;
}

interface Command {
  /** How many arguments it takes, not counting the command name. */
  minArgs: number;
  maxArgs: number;
  run(db: KV, args: Buffer[], context: CommandContext): Promise<CommandResult>;
}

const OK: CommandResult = { reply: { kind: "simple", value: "OK" } };

const integer = (value: number): CommandResult => ({ reply: { kind: "integer", value } });
const bulk = (value: Buffer | null): CommandResult => ({ reply: { kind: "bulk", value } });
const json = (value: unknown): CommandResult => bulk(Buffer.from(JSON.stringify(value)));
const error = (message: string): CommandResult => ({ reply: { kind: "error", message } });

/** Every command the server understands (ADR-0008). Names are matched in upper case. */
const COMMANDS = new Map<string, Command>([
  [
    "PING",
    {
      minArgs: 0,
      maxArgs: 1,
      run: async (_db, args) =>
        args[0] === undefined ? { reply: { kind: "simple", value: "PONG" } } : bulk(args[0]),
    },
  ],
  [
    "GET",
    { minArgs: 1, maxArgs: 1, run: async (db, args) => bulk((await db.get(args[0]!)) ?? null) },
  ],
  [
    "SET",
    {
      minArgs: 2,
      maxArgs: 2,
      run: async (db, args) => {
        await db.set(args[0]!, args[1]!);
        return OK;
      },
    },
  ],
  [
    "DEL",
    {
      minArgs: 1,
      maxArgs: Infinity,
      run: async (db, keys) => {
        let deleted = 0;
        for (const key of keys) if (await db.delete(key)) deleted++;
        return integer(deleted);
      },
    },
  ],
  [
    "EXISTS",
    {
      minArgs: 1,
      maxArgs: Infinity,
      run: async (db, keys) => {
        // The engine has no has(), so this reads each value: fine for now.
        let found = 0;
        for (const key of keys) if ((await db.get(key)) !== undefined) found++;
        return integer(found);
      },
    },
  ],
  ["STATS", { minArgs: 0, maxArgs: 0, run: async (db) => json(db.stats()) }],
  ["COMPACT", { minArgs: 0, maxArgs: 0, run: async (db) => json(await db.compact()) }],
  [
    "METRICS",
    { minArgs: 0, maxArgs: 0, run: async (_db, _args, context) => json(context.metrics()) },
  ],
  ["QUIT", { minArgs: 0, maxArgs: 0, run: async () => ({ ...OK, close: true }) }],
]);

/** The names of every command, upper case: metrics track these one by one. */
export const COMMAND_NAMES: readonly string[] = [...COMMANDS.keys()];

/**
 * Runs one request (the command name followed by its arguments) and returns the reply.
 * Never throws: every failure becomes an error reply, and the connection stays usable.
 */
export async function execute(
  db: KV,
  request: Buffer[],
  context: CommandContext,
): Promise<CommandResult> {
  const [nameBytes, ...args] = request;
  if (nameBytes === undefined) return error("ERR empty command");
  const name = nameBytes.toString("latin1").toUpperCase();
  const command = COMMANDS.get(name);
  if (command === undefined) return error(`ERR unknown command '${name.slice(0, 64)}'`);
  if (args.length < command.minArgs || args.length > command.maxArgs) {
    return error(`ERR wrong number of arguments for '${name}'`);
  }

  try {
    return await command.run(db, args, context);
  } catch (err) {
    // Engine errors carry a stable code (INVALID_KEY, STORAGE_FAILED...): it becomes the first
    // word of the error, as in Redis, so clients can tell them apart.
    if (err instanceof KVError) return error(`${err.code} ${err.message}`);
    // Anything else is a bug in the server. Log it, but don't kill every other client.
    console.error("kvdb: command failed", err);
    return error("ERR internal error");
  }
}
