import { mkdir, open as openFile, rename, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { type CompactedFile, writeCompacted } from "./compaction.js";
import { CorruptionError, DatabaseClosedError, StorageError } from "./errors.js";
import { fsyncDirectory, readExactly, writeAll } from "./io.js";
import { type IndexEntry, type KeyDir, mapKey } from "./keydir.js";
import { validateKey, validateValue } from "./limits.js";
import { HEADER_SIZE, RecordType, decodeRecord, encodeRecord } from "./record.js";
import { replaySegment } from "./recovery.js";
import {
  COMPACTION_TEMP_FILE,
  type Segment,
  createSegment,
  listSegmentIds,
  openSegment,
  segmentFileName,
} from "./segments.js";

const DEFAULT_MAX_SEGMENT_BYTES = 64 * 1024 * 1024;
/** Group commit writes at most about this much per batch; the rest waits for the next one. */
const MAX_BATCH_BYTES = 4 * 1024 * 1024;

/** A set or delete waiting for the next group commit. */
interface PendingWrite {
  kind: "set" | "delete";
  /** The key, as an index key. */
  k: string;
  /** The encoded record: the value for a set, a tombstone for a delete. */
  record: Buffer;
  /** For a set: where the value starts inside `record`, and its size. */
  valueStart: number;
  valueSize: number;
  /** A set resolves with true; a delete with whether the key existed. */
  resolve(result: boolean): void;
  reject(error: unknown): void;
}

export type SyncMode = "always" | "none";

export interface KVOptions {
  /** "always" (default): fsync before each write resolves. "none": let the OS decide. */
  sync?: SyncMode;
  /** Start a new segment file when the active one would grow past this. Default 64 MiB. */
  maxSegmentBytes?: number;
}

/** What `open()` had to repair after a crash. */
export interface RecoveryReport {
  /** Bytes of torn tail cut off the end of the newest segment (0 after a clean shutdown). */
  truncatedBytes: number;
}

export interface SegmentStats {
  id: number;
  /** The file's size. */
  bytes: number;
  /** Bytes of records the index still points at. The rest is dead: overwritten or deleted. */
  liveBytes: number;
  /** True for the segment that writes go to. Compaction leaves it alone. */
  active: boolean;
}

export interface CommitStats {
  /** Group commits that wrote something, since open (each one write call and at most one fsync). */
  batches: number;
  /** Sets and deletes they wrote. writes / batches is the average batch size. */
  writes: number;
}

export interface KVStats {
  keys: number;
  totalBytes: number;
  liveBytes: number;
  /** Oldest first. */
  segments: SegmentStats[];
  commits: CommitStats;
}

export interface CompactionResult {
  /** How many segment files were merged (0 if there was nothing to compact). */
  segmentsCompacted: number;
  bytesBefore: number;
  bytesAfter: number;
}

export class KV {
  readonly #dir: string;
  readonly #sync: SyncMode;
  readonly #maxSegmentBytes: number;
  readonly #index: KeyDir;
  readonly #recovery: RecoveryReport;
  /** Every open segment by id, oldest first. */
  readonly #segments: Map<number, Segment>;
  /** The newest segment: the only one written to. */
  #active: Segment;
  /** Tasks that change the files (group commits, compaction swaps) run one at a time. */
  #queue: Promise<unknown> = Promise.resolve();
  /** Writes waiting for the next group commit, in call order. */
  #pending: PendingWrite[] = [];
  /** True while a group commit is queued but hasn't taken its batch yet. */
  #flushQueued = false;
  readonly #commits: CommitStats = { batches: 0, writes: 0 };
  /** Compactions run one at a time too. */
  #compaction: Promise<unknown> = Promise.resolve();
  /** Reads in progress. Compaction waits for them before it closes the files they read. */
  readonly #reads = new Set<Promise<unknown>>();
  /** Set when a write, fsync or compaction swap fails. After that, every write is refused. */
  #failure: StorageError | undefined;
  #closed = false;

  private constructor(
    dir: string,
    options: { sync: SyncMode; maxSegmentBytes: number },
    index: KeyDir,
    segments: Segment[],
    recovery: RecoveryReport,
  ) {
    this.#dir = dir;
    this.#sync = options.sync;
    this.#maxSegmentBytes = options.maxSegmentBytes;
    this.#index = index;
    this.#segments = new Map(segments.map((segment) => [segment.id, segment]));
    this.#active = segments[segments.length - 1]!; // open() always passes at least one
    this.#recovery = recovery;
  }

  /**
   * Opens the database in `dir` (creating it if needed): deletes what a crashed compaction left
   * behind, replays every segment oldest first, and repairs a torn tail on the newest one.
   */
  static async open(dir: string, options: KVOptions = {}): Promise<KV> {
    const sync = options.sync ?? "always";
    const maxSegmentBytes = options.maxSegmentBytes ?? DEFAULT_MAX_SEGMENT_BYTES;
    if (!Number.isSafeInteger(maxSegmentBytes) || maxSegmentBytes < 1) {
      throw new RangeError(`maxSegmentBytes must be a positive integer, got ${maxSegmentBytes}`);
    }

    await mkdir(dir, { recursive: true });
    // A compaction that crashed before its rename: the old segments are all still there.
    await rm(path.join(dir, COMPACTION_TEMP_FILE), { force: true });

    const ids = await listSegmentIds(dir);
    const segments: Segment[] = [];
    try {
      if (ids.length === 0) {
        segments.push(await createSegment(dir, 1));
      } else {
        const newestId = ids[ids.length - 1];
        for (const id of ids) segments.push(await openSegment(dir, id, id === newestId));
      }

      const index: KeyDir = new Map();
      let truncatedBytes = 0;
      for (const segment of segments) {
        // Oldest first, so a newer record of a key replaces an older one.
        const { validEnd, fileSize } = await replaySegment(segment.file, (record) => {
          const k = mapKey(record.key);
          if (record.type === RecordType.Set) {
            index.set(k, {
              segment: segment.id,
              valueOffset: record.valueOffset,
              valueSize: record.valueSize,
            });
          } else {
            index.delete(k);
          }
        });

        if (validEnd < fileSize) {
          // Only the newest segment can have a torn tail: a segment is fsynced before the
          // next one is created. Damage anywhere else is damage to acknowledged data.
          if (segment !== segments[segments.length - 1]) {
            throw new CorruptionError(
              `${segmentFileName(segment.id)} is damaged at offset ${validEnd}, but it is not the newest segment`,
            );
          }
          // Cut the torn tail off and make the cut durable BEFORE any new write is appended.
          await truncateDurably(path.join(dir, segmentFileName(segment.id)), validEnd);
          truncatedBytes = fileSize - validEnd;
        }
        segment.size = validEnd;
      }
      return new KV(dir, { sync, maxSegmentBytes }, index, segments, { truncatedBytes });
    } catch (err) {
      // Don't leak open files if opening fails.
      await Promise.allSettled(segments.map((segment) => segment.file.close()));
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
    const segment = this.#segments.get(entry.segment);
    if (segment === undefined) {
      throw new CorruptionError(`index points at missing segment ${entry.segment}`);
    }

    // The entry and the file are looked up together, with no await in between, and the read is
    // registered before the first await, so compaction can't close the file under it.
    const read = readValue(segment, entry, k);
    this.#reads.add(read);
    try {
      return await read;
    } finally {
      this.#reads.delete(read);
    }
  }

  async set(key: Buffer, value: Buffer): Promise<void> {
    this.#ensureOpen();
    validateKey(key);
    validateValue(value);
    // Take everything we need from the caller's Buffers NOW, before any await.
    const k = mapKey(key);
    const record = encodeRecord(RecordType.Set, key, value);
    await this.#submit("set", k, record, HEADER_SIZE + key.length, value.length);
  }

  async delete(key: Buffer): Promise<boolean> {
    this.#ensureOpen();
    validateKey(key);
    const k = mapKey(key);
    const tombstone = encodeRecord(RecordType.Delete, key, Buffer.alloc(0));
    return this.#submit("delete", k, tombstone, 0, 0);
  }

  /** How much of each segment is live. Dead bytes are what `compact()` would reclaim. */
  stats(): KVStats {
    this.#ensureOpen();
    const liveBySegment = new Map<number, number>();
    for (const [k, entry] of this.#index) {
      // k is latin1: one character per key byte, so k.length is the key's size in bytes.
      const recordSize = HEADER_SIZE + k.length + entry.valueSize;
      liveBySegment.set(entry.segment, (liveBySegment.get(entry.segment) ?? 0) + recordSize);
    }

    const segments = [...this.#segments.values()].map((segment) => ({
      id: segment.id,
      bytes: segment.size,
      liveBytes: liveBySegment.get(segment.id) ?? 0,
      active: segment === this.#active,
    }));
    return {
      keys: this.#index.size,
      totalBytes: segments.reduce((sum, s) => sum + s.bytes, 0),
      liveBytes: segments.reduce((sum, s) => sum + s.liveBytes, 0),
      segments,
      commits: { ...this.#commits },
    };
  }

  /**
   * Merges every immutable segment into one file holding only live data (ADR-0007).
   * Reads and writes keep working while it runs. Calls made during a compaction wait for it.
   */
  async compact(): Promise<CompactionResult> {
    this.#ensureOpen();
    const result = this.#compaction.then(() => this.#compactNow());
    this.#compaction = result.catch(() => undefined);
    return result;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#compaction; // let a running compaction finish
    await this.#queue; // let writes that were already queued finish
    await Promise.allSettled([...this.#segments.values()].map((segment) => segment.file.close()));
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

  /**
   * Adds a write to the next group commit (ADR-0010). Writes that arrive while a commit is
   * writing and fsyncing all wait together, and the next commit handles them with one write and
   * one fsync. Each still resolves only once its record is durable.
   */
  #submit(
    kind: PendingWrite["kind"],
    k: string,
    record: Buffer,
    valueStart: number,
    valueSize: number,
  ): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this.#pending.push({ kind, k, record, valueStart, valueSize, resolve, reject });
      if (!this.#flushQueued) {
        this.#flushQueued = true;
        // #flush settles every write itself; it never rejects.
        void this.#enqueue(() => this.#flush());
      }
    });
  }

  /** One group commit: takes the writes waiting now, writes them, fsyncs once, updates the index. */
  async #flush(): Promise<void> {
    // Take a batch of at most MAX_BATCH_BYTES (always at least one write).
    let take = 0;
    let bytes = 0;
    while (take < this.#pending.length && (take === 0 || bytes < MAX_BATCH_BYTES)) {
      bytes += this.#pending[take]!.record.length;
      take++;
    }
    const batch = this.#pending.splice(0, take);
    if (this.#pending.length > 0) {
      void this.#enqueue(() => this.#flush()); // the rest goes in the next commit
    } else {
      this.#flushQueued = false; // the next write starts a new commit
    }

    // Decide what each write does, in call order, as if they ran one after another. A delete
    // must see the sets and deletes before it in the same batch, which aren't in the index yet.
    const existsAfter = new Map<string, boolean>();
    const toWrite: PendingWrite[] = [];
    const noops: PendingWrite[] = [];
    for (const write of batch) {
      if (write.kind === "delete" && !(existsAfter.get(write.k) ?? this.#index.has(write.k))) {
        noops.push(write); // deleting a key that doesn't exist writes nothing
        continue;
      }
      existsAfter.set(write.k, write.kind === "set");
      toWrite.push(write);
    }
    for (const write of noops) write.resolve(false);

    let locations: Array<{ segment: number; offset: number }>;
    try {
      locations = await this.#appendMany(toWrite.map((write) => write.record));
    } catch (err) {
      for (const write of toWrite) write.reject(err);
      return;
    }

    if (toWrite.length > 0) {
      this.#commits.batches++;
      this.#commits.writes += toWrite.length;
    }
    // Durable now. Update the index in call order, so the last write of a key wins.
    toWrite.forEach((write, i) => {
      const { segment, offset } = locations[i]!;
      if (write.kind === "set") {
        this.#index.set(write.k, {
          segment,
          valueOffset: offset + write.valueStart,
          valueSize: write.valueSize,
        });
      } else {
        this.#index.delete(write.k);
      }
    });
    for (const write of toWrite) write.resolve(true);
  }

  /**
   * Appends records in order with as few writes as possible and one fsync (if configured).
   * Returns where each was written.
   */
  async #appendMany(records: Buffer[]): Promise<Array<{ segment: number; offset: number }>> {
    if (records.length === 0) return [];
    if (this.#failure) throw this.#failure;
    try {
      const locations: Array<{ segment: number; offset: number }> = [];
      let parts: Buffer[] = [];
      let partsBytes = 0;
      const writeParts = async (): Promise<void> => {
        if (partsBytes === 0) return;
        await writeAll(this.#active.file, parts.length === 1 ? parts[0]! : Buffer.concat(parts));
        this.#active.size += partsBytes;
        parts = [];
        partsBytes = 0;
      };

      for (const record of records) {
        const end = this.#active.size + partsBytes;
        // Never split a record across files. An empty segment takes any record, even a huge one.
        if (end > 0 && end + record.length > this.#maxSegmentBytes) {
          await writeParts();
          await this.#roll(); // fsyncs the full segment
        }
        locations.push({ segment: this.#active.id, offset: this.#active.size + partsBytes });
        parts.push(record);
        partsBytes += record.length;
      }
      await writeParts();
      if (this.#sync === "always") await this.#active.file.sync();
      return locations;
    } catch (err) {
      // The end of the file is now unknown, and a failed fsync can't safely be retried.
      this.#failure = new StorageError("write failed; database is read-only until reopened", err);
      throw this.#failure;
    }
  }

  /** Starts a new active segment. The old one stays open for reads, and is never written again. */
  async #roll(): Promise<void> {
    // fsync the full segment first, even with sync: "none" (it's once per segment). Then only
    // the newest segment can ever have a torn tail, which is what open() relies on.
    await this.#active.file.sync();
    const next = await createSegment(this.#dir, this.#active.id + 1);
    this.#segments.set(next.id, next);
    this.#active = next;
  }

  async #compactNow(): Promise<CompactionResult> {
    if (this.#failure) throw this.#failure;
    // The inputs are every segment except the active one, chosen now. Segments created by
    // writes during the compaction are newer than all of them and are left alone.
    const inputs = [...this.#segments.values()].filter((segment) => segment !== this.#active);
    const newest = inputs[inputs.length - 1];
    if (newest === undefined) return { segmentsCompacted: 0, bytesBefore: 0, bytesAfter: 0 };
    const bytesBefore = inputs.reduce((sum, segment) => sum + segment.size, 0);
    const tempPath = path.join(this.#dir, COMPACTION_TEMP_FILE);

    // Step 1: copy. Runs alongside reads and writes.
    const output = await writeCompacted(inputs, this.#index, newest.id, tempPath);

    // Steps 2 and 3 run in the write queue, so no write happens in the middle of the swap.
    await this.#enqueue(() => this.#swap(inputs, newest, output, tempPath));
    return { segmentsCompacted: inputs.length, bytesBefore, bytesAfter: output.size };
  }

  async #swap(
    inputs: Segment[],
    newest: Segment,
    output: CompactedFile,
    tempPath: string,
  ): Promise<void> {
    const file = await openFile(tempPath, "r");
    try {
      // No await from here to the end of the loop: a get() sees either the old state or the
      // new one, never a mix.
      for (const segment of inputs) {
        if (segment !== newest) this.#segments.delete(segment.id);
      }
      // Same id as the newest input: the file is about to be renamed to that name. Replacing an
      // existing key keeps its place in the Map, so the Map stays in id order (oldest first).
      this.#segments.set(newest.id, { id: newest.id, file, size: output.size });
      for (const { key, from, to } of output.moves) {
        // Compare-and-swap: only if the key was not overwritten or deleted while we copied.
        if (this.#index.get(key) === from) this.#index.set(key, to);
      }

      // Reads that started before the swap may still be using the old files. Wait for them,
      // then close the files: Windows may refuse to replace or delete a file that is open.
      await Promise.allSettled([...this.#reads]);
      await Promise.all(inputs.map((segment) => segment.file.close()));

      // Step 2: atomically replace the newest input with the new file.
      await rename(tempPath, path.join(this.#dir, segmentFileName(newest.id)));
      await fsyncDirectory(this.#dir);
      // Step 3: delete the other inputs. Thanks to the kept tombstones, a crash part-way through
      // is safe whichever files survive (ADR-0007); oldest first is simply the natural order.
      for (const segment of inputs) {
        if (segment !== newest) await unlink(path.join(this.#dir, segmentFileName(segment.id)));
      }
      await fsyncDirectory(this.#dir);
    } catch (err) {
      // Memory and disk may now disagree. Reads still work; reopening repairs the rest.
      this.#failure = new StorageError(
        "compaction failed; database is read-only until reopened",
        err,
      );
      throw this.#failure;
    }
  }
}

/** Reads a record and checks it is the one the index entry promises. Returns its value. */
async function readValue(segment: Segment, entry: IndexEntry, k: string): Promise<Buffer> {
  // k is latin1, so k.length is the key's size in bytes.
  const recordOffset = entry.valueOffset - HEADER_SIZE - k.length;
  const record = Buffer.alloc(HEADER_SIZE + k.length + entry.valueSize);
  await readExactly(segment.file, record, recordOffset);

  // Verify the WHOLE record (not just the value): its checksum and its key.
  const decoded = decodeRecord(record, recordOffset);
  if (decoded.type !== RecordType.Set || mapKey(decoded.key) !== k) {
    throw new CorruptionError(
      `index points at the wrong record in segment ${segment.id} at offset ${recordOffset}`,
    );
  }
  // `value` is a view into `record`, a Buffer nobody else holds, so no copy is needed.
  return decoded.value;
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
