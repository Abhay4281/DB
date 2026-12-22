import { open as openFile, rm } from "node:fs/promises";
import { CorruptionError } from "./errors.js";
import { BufferedWriter, SequentialReader } from "./io.js";
import { type IndexEntry, type KeyDir, mapKey } from "./keydir.js";
import { RecordType, decodeRecord } from "./record.js";
import { replaySegment } from "./recovery.js";
import type { Segment } from "./segments.js";

/** The last record of one key found in the input segments. */
interface Latest {
  segment: Segment;
  type: RecordType;
  offset: number;
  size: number;
  valueOffset: number;
  /** True if an input segment OLDER than this record's segment also holds the key. */
  olderCopy: boolean;
}

/** A value that compaction copied: the index entry it replaces, and the entry replacing it. */
export interface Move {
  key: string;
  from: IndexEntry;
  to: IndexEntry;
}

export interface CompactedFile {
  /** The entries to swap into the index, if their keys did not change meanwhile. */
  moves: Move[];
  /** The size of the new file. */
  size: number;
}

/**
 * Step 1 of compaction (ADR-0007): copies what must survive from `inputs` (immutable segments,
 * oldest first) into a new file at `tempPath`, and fsyncs it. The new file will be renamed over
 * the newest input, so it gets that input's id, `outputId`.
 *
 * It runs alongside reads and writes: it only reads immutable files, and it never changes the
 * index. It returns the index changes for the swap to apply later.
 */
export async function writeCompacted(
  inputs: readonly Segment[],
  index: KeyDir,
  outputId: number,
  tempPath: string,
): Promise<CompactedFile> {
  const latest = await findLatestRecords(inputs);
  // Copy in file order: the input files are read front to back, and the output keeps that order.
  const records = [...latest].sort(
    ([, a], [, b]) => a.segment.id - b.segment.id || a.offset - b.offset,
  );

  const output = await openFile(tempPath, "w");
  try {
    // Records are visited in file order, so each input can be read front to back in large
    // chunks, and the output written in large chunks: two system calls per MiB, not per record.
    const readers = new Map(inputs.map((s) => [s.id, new SequentialReader(s.file, s.size)]));
    const writer = new BufferedWriter(output);
    const moves: Move[] = [];
    let size = 0;
    for (const [key, record] of records) {
      let move: Move | undefined;
      if (record.type === RecordType.Set) {
        const entry = index.get(key);
        // Overwritten or deleted since (by a write to a newer segment): no need to copy it.
        if (entry?.segment !== record.segment.id || entry.valueOffset !== record.valueOffset) {
          continue;
        }
        const to = {
          segment: outputId,
          valueOffset: size + (record.valueOffset - record.offset),
          valueSize: entry.valueSize,
        };
        move = { key, from: entry, to };
      } else if (!record.olderCopy) {
        // A tombstone with no older copy of its key left to hide: drop it.
        continue;
      }
      // Otherwise keep the tombstone. Its key has an older copy in an input that may survive
      // a crash during step 3, and without the tombstone, the deleted key would come back.

      const bytes = await readers.get(record.segment.id)!.read(record.offset, record.size);
      decodeRecord(bytes, record.offset); // verify the checksum: never copy damaged data
      await writer.write(bytes);
      if (move) moves.push(move);
      size += record.size;
    }
    await writer.flush();
    await output.sync(); // the new file must be durable BEFORE it replaces anything
    await output.close();
    return { moves, size };
  } catch (err) {
    await output.close().catch(() => undefined);
    await rm(tempPath, { force: true });
    throw err;
  }
}

/** Reads every input and finds the last record of each key. */
async function findLatestRecords(inputs: readonly Segment[]): Promise<Map<string, Latest>> {
  const latest = new Map<string, Latest>();
  for (const segment of inputs) {
    const { validEnd, fileSize } = await replaySegment(segment.file, (record) => {
      const key = mapKey(record.key); // a string copy: don't keep the record's Buffer alive
      const previous = latest.get(key);
      latest.set(key, {
        segment,
        type: record.type,
        offset: record.offset,
        size: record.size,
        valueOffset: record.valueOffset,
        olderCopy:
          previous !== undefined && (previous.segment.id < segment.id || previous.olderCopy),
      });
    });
    if (validEnd !== fileSize) {
      throw new CorruptionError(`segment ${segment.id} is damaged at offset ${validEnd}`);
    }
  }
  return latest;
}
