#!/usr/bin/env node
// Runs the server: node packages/server/dist/main.js --dir ./data --port 7379
import path from "node:path";
import { parseArgs } from "node:util";
import { KV } from "@kvdb/engine";
import { DEFAULT_HOST, DEFAULT_PORT, KVServer } from "./server.js";

const { values } = parseArgs({
  options: {
    dir: { type: "string", default: "./data" },
    host: { type: "string", default: DEFAULT_HOST },
    port: { type: "string", default: String(DEFAULT_PORT) },
  },
});

const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error(`--port must be a number from 0 to 65535, got "${values.port}"`);
}

const db = await KV.open(values.dir);
if (db.recovery.truncatedBytes > 0) {
  console.log(`recovered from a crash: cut ${db.recovery.truncatedBytes} bytes of torn tail`);
}
const server = await KVServer.start(db, { host: values.host, port });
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
