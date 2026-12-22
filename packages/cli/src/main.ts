#!/usr/bin/env node
// The kvdb-cli program: node packages/cli/dist/main.js [options] [command [arg ...]]
import { runCli } from "./cli.js";

// `kvdb-cli ... | head -1` closes the pipe early: stop quietly instead of crashing with EPIPE.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(process.exitCode ?? 0);
  throw err;
});

// exitCode, not process.exit(): output still being written to a pipe is flushed first.
process.exitCode = await runCli(process.argv.slice(2), {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  stdinIsTTY: process.stdin.isTTY === true,
  stdoutIsTTY: process.stdout.isTTY === true,
});
