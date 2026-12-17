import { CorruptionError } from "./errors.js";
import { open, type FileHandle } from "node:fs/promises";

/** Fills `target` with bytes from `file`, starting at `position`. Keeps reading until full. */

export async function readExactly(
  file: FileHandle,
  target: Buffer,
  position: number,
): Promise<void> {
  let done = 0;
  while (done < target.length) {
    const { bytesRead } = await file.read(target, done, target.length - done, position + done);
    if (bytesRead === 0) {
      throw new CorruptionError(`unexpected end of file at offset ${position + done}`);
    }
    done += bytesRead;
  }
}
/** Writes all of `data` to the end of `file` (opened in append mode). Keeps writing until done. */
export async function writeAll(file: FileHandle, data: Buffer): Promise<void> {
  let done = 0;
  while (done < data.length) {
    const { bytesWritten } = await file.write(data, done, data.length - done);
    done += bytesWritten;
  }
}

/** True if every byte of `file` from `start` up to `end` is zero (also true when start >= end). */
export async function isZeroRange(file: FileHandle, start: number, end: number): Promise<boolean> {
  const chunk = Buffer.alloc(64 * 1024);
  for (let position = start; position < end; position += chunk.length) {
    const length = Math.min(chunk.length, end - position);
    const view = chunk.subarray(0, length);
    await readExactly(file, view, position);
    if (view.some((byte) => byte !== 0)) return false;
  }
  return true;
}

/**
 * Makes a newly created file's name durable by fsyncing its directory.
 * Windows can't open a directory for fsync (and NTFS journals file creation), so skip it there.
 */
export async function fsyncDirectory(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
