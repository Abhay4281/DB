import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { KV } from "../../src/index.js";
import { b, makeTempDir, removeDir } from "../helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, "../..");
const writerScript = path.join(here, "writer.mjs");

beforeAll(() => {
  // The child process runs the compiled engine in dist/, so compile it first.
  const require = createRequire(import.meta.url);
  const tsc = path.join(path.dirname(require.resolve("typescript/package.json")), "bin", "tsc");
  execFileSync(process.execPath, [tsc, "-p", path.join(packageRoot, "tsconfig.build.json")]);
}, 120_000);

/**
 * Starts the writer, waits for its first acknowledged write, then kills it at a random moment.
 * Returns the numbers of every write it acknowledged before dying.
 */
async function runAndKill(dir: string, round: number): Promise<number[]> {
  const child = spawn(process.execPath, [writerScript, dir, String(round)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const acked: number[] = [];
  let partialLine = "";
  // "close" fires after the process exited AND its output was fully read.
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));

  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      const lines = (partialLine + chunk.toString()).split("\n");
      partialLine = lines.pop() ?? "";
      for (const line of lines) acked.push(Number(line));
      if (acked.length > 0) resolve();
    });
    child.once("exit", (code) => reject(new Error(`writer exited on its own (code ${code})`)));
  });

  await sleep(20 + Math.random() * 150);
  child.kill("SIGKILL"); // no cleanup, no close(): like pulling the plug on the process
  await closed;
  return acked;
}

describe("crash test: killing a writer process", () => {
  it("keeps every acknowledged write across 5 kills", async () => {
    const dir = await makeTempDir();
    try {
      const ackedByRound = new Map<number, number[]>();
      for (let round = 0; round < 5; round++) {
        // Each round reopens the same folder, so it also recovers from the previous kill.
        ackedByRound.set(round, await runAndKill(dir, round));
      }

      const db = await KV.open(dir, { sync: "none" });
      try {
        for (const [round, acked] of ackedByRound) {
          for (const i of acked) {
            expect(await db.get(b(`r${round}-k${i}`))).toEqual(b(`value-${round}-${i}`));
          }
          // The counter may be one ahead (written, but killed before the ack was printed).
          const counter = Number((await db.get(b(`counter-r${round}`)))?.toString());
          expect(counter).toBeGreaterThanOrEqual(Math.max(...acked));
        }
      } finally {
        await db.close();
      }
    } finally {
      await removeDir(dir);
    }
  }, 120_000);
});
