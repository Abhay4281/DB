import { mkdir, open as openFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { CorruptionError, DatabaseClosedError, StorageError } from "./errors.js";
import { readExactly, writeAll } from "./io.js";
import { validateKey, validateValue } from "./limits.js";
import { HEADER_SIZE, RecordType, decodeHeader, encodeRecord, expectedCrc } from "./record.js";

/** The single log file. Numbered so Stage 4 can add more segment files. */
const LOG_FILE = "000001.log";

export type SyncMode = "always" | "none";

export interface KVOptions {
  /** "always" (default): fsync before each write resolves. "none": let the OS decide. */
  sync?: SyncMode;
}

/** Where a key's current value lives in the log. */
interface IndexEntry {
  valueOffset: number;
  valueSize: number;
}

function mapKey(key: Buffer): string {
  return key.toString("latin1");
}

export class KV {
  readonly #dir: string;
  readonly #file: FileHandle;
  readonly #sync: SyncMode;
  readonly #index: Map<string, IndexEntry>;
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
    index: Map<string, IndexEntry>,
    end: number,
  ) {
    this.#dir = dir;
    this.#file = file;
    this.#sync = sync;
    this.#index = index;
    this.#end = end;
  }

  /** Opens the database in `dir` (creating it if needed) and rebuilds the index from the log. */
  static async open(dir: string, options: KVOptions = {}): Promise<KV> {
    await mkdir(dir, { recursive: true });
    // "a+": we can read anywhere, and every write goes to the end. Creates the file if missing.
    const file = await openFile(path.join(dir, LOG_FILE), "a+");
    try {
      const { index, end } = await loadIndex(file);
      return new KV(dir, file, options.sync ?? "always", index, end);
    } catch (err) {
      await file.close(); // don't leak the open file if loading fails
      throw err;
    }
  }

  get dir(): string {
    return this.#dir;
  }

  async get(key: Buffer): Promise<Buffer | undefined> {
    this.#ensureOpen();
    validateKey(key);
    const entry = this.#index.get(mapKey(key));
    if (entry === undefined) return undefined;
    // A fresh Buffer nobody else holds, so no copy-out is needed any more.
    const value = Buffer.alloc(entry.valueSize);
    await readExactly(this.#file, value, entry.valueOffset);
    return value;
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

/** Reads the whole log from the start and replays every record into a new index. */
async function loadIndex(
  file: FileHandle,
): Promise<{ index: Map<string, IndexEntry>; end: number }> {
  const { size } = await file.stat();
  const index = new Map<string, IndexEntry>();
  const header = Buffer.alloc(HEADER_SIZE);
  let offset = 0;

  while (offset < size) {
    if (size - offset < HEADER_SIZE) {
      throw new CorruptionError(`truncated record header at offset ${offset}`);
    }
    await readExactly(file, header, offset);
    const { crc, type, keyLength, valueLength } = decodeHeader(header, offset);

    const recordSize = HEADER_SIZE + keyLength + valueLength;
    if (offset + recordSize > size) {
      throw new CorruptionError(`truncated record at offset ${offset}`);
    }
    const body = Buffer.alloc(keyLength + valueLength);
    await readExactly(file, body, offset + HEADER_SIZE);
    if (expectedCrc(header, body) !== crc) {
      throw new CorruptionError(`checksum mismatch at offset ${offset}`);
    }

    const k = mapKey(body.subarray(0, keyLength));
    if (type === RecordType.Set) {
      index.set(k, { valueOffset: offset + HEADER_SIZE + keyLength, valueSize: valueLength });
    } else {
      index.delete(k);
    }
    offset += recordSize;
  }
  return { index, end: size };
}
