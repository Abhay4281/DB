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

/** How much a SequentialReader or BufferedWriter moves per system call. */
export const CHUNK_SIZE = 1024 * 1024;

/**
 * Reads a file front to back in large chunks, handing out small pieces from memory.
 *
 * Every `file.read` is a round trip through Node's thread pool, roughly 10–20 µs whatever its
 * size. Reading a 120-byte record with two reads (header, then body) made opening 200,000 small
 * records take 7 seconds (Stage 7 benchmarks); one read per 1 MiB makes it a fraction of that.
 */
export class SequentialReader {
  readonly #file: FileHandle;
  readonly #fileSize: number;
  /** The bytes currently held, and the file offset of their first byte. */
  #chunk = Buffer.alloc(0);
  #chunkStart = 0;

  constructor(file: FileHandle, fileSize: number) {
    this.#file = file;
    this.#fileSize = fileSize;
  }

  /**
   * Returns `length` bytes starting at `offset`, which must lie inside the file. Offsets may skip
   * forward but should not go back (going back works, but rereads).
   *
   * The result is a view into a chunk that later calls stop using but never overwrite, so it
   * stays valid; copy what you keep, or the whole 1 MiB chunk stays in memory with it.
   */
  async read(offset: number, length: number): Promise<Buffer> {
    if (offset < 0 || offset + length > this.#fileSize) {
      throw new RangeError(`read of ${length} bytes at ${offset} is outside the file`);
    }
    const start = offset - this.#chunkStart;
    if (start >= 0 && start + length <= this.#chunk.length) {
      return this.#chunk.subarray(start, start + length);
    }
    // A new chunk from `offset`: at least CHUNK_SIZE (or the whole record if it is bigger), but
    // never past the end of the file.
    const size = Math.min(Math.max(CHUNK_SIZE, length), this.#fileSize - offset);
    const chunk = Buffer.allocUnsafe(size); // every byte is filled by readExactly
    await readExactly(this.#file, chunk, offset);
    this.#chunk = chunk;
    this.#chunkStart = offset;
    return chunk.subarray(0, length);
  }
}

/**
 * Collects small writes in memory and writes them to the end of `file` in large chunks. Call
 * `flush()` before relying on the data (or before fsync).
 */
export class BufferedWriter {
  readonly #file: FileHandle;
  #parts: Buffer[] = [];
  #buffered = 0;

  constructor(file: FileHandle) {
    this.#file = file;
  }

  async write(data: Buffer): Promise<void> {
    this.#parts.push(data);
    this.#buffered += data.length;
    if (this.#buffered >= CHUNK_SIZE) await this.flush();
  }

  async flush(): Promise<void> {
    if (this.#buffered === 0) return;
    const data = this.#parts.length === 1 ? this.#parts[0]! : Buffer.concat(this.#parts);
    this.#parts = [];
    this.#buffered = 0;
    await writeAll(this.#file, data);
  }
}
