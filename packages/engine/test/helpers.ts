import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Creates a new, empty folder in the OS temp directory. */
export async function makeTempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "kvdb-test-"));
}

/** Deletes a folder and everything in it. Close the database first (Windows locks open files). */
export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

export const b = (s: string): Buffer => Buffer.from(s);
