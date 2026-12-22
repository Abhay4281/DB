#!/usr/bin/env node
// Runs the server: node packages/server/dist/main.js [--dir ./data] [--port 7379] [--help]
// Every option is also an environment variable (KVDB_PORT=7379): flags win (ADR-0012).
import path from "node:path";
import { ConfigError, type Spec, formatHelp, loadConfig } from "@kvdb/config";
import { KV } from "@kvdb/engine";
import {
  DEFAULT_HOST,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_PORT,
  KVServer,
} from "./server.js";

const spec = {
  dir: { type: "string", env: "KVDB_DIR", default: "./data", help: "Data directory." },
  host: {
    type: "string",
    env: "KVDB_HOST",
    default: DEFAULT_HOST,
    help: "Address to listen on. 0.0.0.0 accepts connections from other machines.",
  },
  port: {
    type: "integer",
    env: "KVDB_PORT",
    default: DEFAULT_PORT,
    min: 0,
    max: 65535,
    help: "Port to listen on (0: any free port).",
  },
  sync: {
    type: "choice",
    env: "KVDB_SYNC",
    default: "always",
    choices: ["always", "none"],
    help: "always: fsync before replying OK. none: faster, recent writes can be lost in a crash.",
  },
  "max-connections": {
    type: "integer",
    env: "KVDB_MAX_CONNECTIONS",
    default: DEFAULT_MAX_CONNECTIONS,
    min: 1,
    max: 1_000_000,
    help: "Connections open at once; more are refused with an error.",
  },
  "idle-timeout": {
    type: "integer",
    env: "KVDB_IDLE_TIMEOUT",
    default: DEFAULT_IDLE_TIMEOUT_MS / 1000,
    min: 0,
    max: 7 * 24 * 3600,
    help: "Seconds before a silent connection is closed (0: never).",
  },
} satisfies Spec;

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(formatHelp("usage: kvdb-server [options]", spec));
  process.exit(0);
}
let values;
try {
  values = loadConfig(spec, { argv });
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(`kvdb-server: ${err.message} (see --help)`);
  process.exit(2);
}

const db = await KV.open(values.dir, { sync: values.sync === "none" ? "none" : "always" });
if (db.recovery.truncatedBytes > 0) {
  console.log(`recovered from a crash: cut ${db.recovery.truncatedBytes} bytes of torn tail`);
}
const server = await KVServer.start(db, {
  host: values.host,
  port: values.port,
  maxConnections: values["max-connections"],
  idleTimeoutMs: values["idle-timeout"] * 1000,
});
console.log(`kvdb listening on ${values.host}:${server.port}, data in ${path.resolve(values.dir)}`);

let stopping = false;

async function shutdown(signal: string): Promise<void> {
  if (stopping) {
    console.log("second signal: exiting now");
    process.exit(1);
  }
  stopping = true;
  console.log(`${signal}: finishing requests, then closing`);
  await server.close(); // replies to everything already received
  await db.close(); // queued writes reach the disk
  console.log("closed");
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    shutdown(signal).catch((err: unknown) => {
      console.error("shutdown failed", err);
      process.exit(1);
    });
  });
}
