import { mkdir, open as openFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { CorruptionError, DatabaseClosedError, StorageError } from "./errors.js";
import { fsyncDirectory, readExactly, writeAll } from "./io.js";
import { type KeyDir, mapKey } from "./keydir.js";
import { validateKey, validateValue } from "./limits.js";
import { HEADER_SIZE, RecordType, decodeRecord, encodeRecord } from "./record.js";
import { replayLog } from "./recovery.js";

/** The single log file. Numbered so Stage 4 can add more segment files. */
const LOG_FILE = "000001.log";

export type SyncMode = "always" | "none";

export interface KVOptions {
  /** "always" (default): fsync before each write resolves. "none": let the OS decide. */
  sync?: SyncMode;
}

/** What `open()` had to repair after a crash. */
export interface RecoveryReport {
  /** Bytes of torn tail cut off the end of the log (0 after a clean shutdown). */
  truncatedBytes: number;
}

export class KV {
  readonly #dir: string;
  readonly #file: FileHandle;
  readonly #sync: SyncMode;
  readonly #index: KeyDir;
  readonly #recovery: RecoveryReport;
  /** Byte offset where the next record goes (= the file's size). */
  #end: number;
  /** Writes run one at a time: each one waits for this promise. */
  #queue: Promise<unknown> = Promise.resolve();
  /** Set when a write or fsync fails. After that, every write is refused. */
  #failure: StorageError | undefined;
  #closed = false;

  private constructor(
    dir: string,
    file: FileHandle,
    sync: SyncMode,
    index: KeyDir,
    end: number,
    recovery: RecoveryReport,
  ) {
    this.#dir = dir;
    this.#file = file;
    this.#sync = sync;
    this.#index = index;
    this.#end = end;
    this.#recovery = recovery;
  }

  /**
   * Opens the database in `dir` (creating it if needed), repairs a torn tail left by a crash,
   * and rebuilds the index from the log.
   */
  static async open(dir: string, options: KVOptions = {}): Promise<KV> {
    await mkdir(dir, { recursive: true });
    const logPath = path.join(dir, LOG_FILE);
    const { file, created } = await openLog(logPath);
    try {
      // A brand-new file's name lives in the directory, which needs its own fsync.
      if (created) await fsyncDirectory(dir);

      const { index, validEnd, fileSize } = await replayLog(file);
      const truncatedBytes = fileSize - validEnd;
      if (truncatedBytes > 0) {
        // Cut the torn tail off and make the cut durable BEFORE any new write is appended.
        await truncateDurably(logPath, validEnd);
      }
      return new KV(dir, file, options.sync ?? "always", index, validEnd, { truncatedBytes });
    } catch (err) {
      await file.close(); // don't leak the open file if opening fails
      throw err;
    }
  }

  get dir(): string {
    return this.#dir;
  }

  /** What `open()` repaired. */
  get recovery(): RecoveryReport {
    return { ...this.#recovery };
  }

  async get(key: Buffer): Promise<Buffer | undefined> {
    this.#ensureOpen();
    validateKey(key);
    const k = mapKey(key);
    const entry = this.#index.get(k);
    if (entry === undefined) return undefined;

    // Read the WHOLE record (not just the value) so its checksum and key can be verified.
    const recordOffset = entry.valueOffset - HEADER_SIZE - key.length;
    const record = Buffer.alloc(HEADER_SIZE + key.length + entry.valueSize);
    await readExactly(this.#file, record, recordOffset);

    const decoded = decodeRecord(record, recordOffset);
    if (decoded.type !== RecordType.Set || mapKey(decoded.key) !== k) {
      throw new CorruptionError(`index points at the wrong record at offset ${recordOffset}`);
    }
    // `value` is a view into `record`, a Buffer nobody else holds, so no copy is needed.
    return decoded.value;
  }

  async set(key: Buffer, value: Buffer): Promise<void> {
    this.#ensureOpen();
    validateKey(key);
    validateValue(value);
    // Take everything we need from the caller's Buffers NOW, before any await.
    const k = mapKey(key);
    const record = encodeRecord(RecordType.Set, key, value);
    const valueStart = HEADER_SIZE + key.length;
    const valueSize = value.length;

    await this.#enqueue(async () => {
      const offset = await this.#append(record);
      this.#index.set(k, { valueOffset: offset + valueStart, valueSize });
    });
  }

  async delete(key: Buffer): Promise<boolean> {
    this.#ensureOpen();
    validateKey(key);
    const k = mapKey(key);
    const tombstone = encodeRecord(RecordType.Delete, key, Buffer.alloc(0));

    return this.#enqueue(async () => {
      // Checked inside the queue, so any set() queued before us has already happened.
      if (!this.#index.has(k)) return false;
      await this.#append(tombstone);
      this.#index.delete(k);
      return true;
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#queue; // let writes that were already queued finish
    await this.#file.close();
  }

  #ensureOpen(): void {
    if (this.#closed) throw new DatabaseClosedError();
  }

  /** Runs `task` after every task queued before it has finished. */
  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(task);
    // The next task waits for this one whether it succeeds or fails.
    this.#queue = result.catch(() => undefined);
    return result;
  }

  /** Appends one record (and fsyncs, if configured). Returns the offset it was written at. */
  async #append(record: Buffer): Promise<number> {
    if (this.#failure) throw this.#failure;
    const offset = this.#end;
    try {
      await writeAll(this.#file, record);
      if (this.#sync === "always") await this.#file.sync();
    } catch (err) {
      // The end of the file is now unknown, and a failed fsync can't safely be retried.
      this.#failure = new StorageError("write failed; database is read-only until reopened", err);
      throw this.#failure;
    }
    this.#end += record.length;
    return offset;
  }
}

/**
 * Cuts the file at `length` and fsyncs the cut.
 * Uses its own read-write handle: on Windows, an append-mode handle may only add data at the end,
 * and truncating through it fails with EPERM.
 */
async function truncateDurably(file: string, length: number): Promise<void> {
  const handle = await openFile(file, "r+");
  try {
    await handle.truncate(length);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Opens the log for reading and appending, and reports whether this call created it.
 * "ax+" creates the file but fails if it exists, so the answer can't be wrong even if two
 * processes race (unlike checking with exists() first).
 */
async function openLog(file: string): Promise<{ file: FileHandle; created: boolean }> {
  try {
    return { file: await openFile(file, "ax+"), created: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return { file: await openFile(file, "a+"), created: false };
  }
}
