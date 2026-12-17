import type { FileHandle } from "node:fs/promises";
import { CorruptionError } from "./errors.js";
import { isZeroRange, readExactly } from "./io.js";
import { type KeyDir, mapKey } from "./keydir.js";
import { HEADER_SIZE, RecordType, decodeHeader, expectedCrc } from "./record.js";

export interface ReplayResult {
  /** The rebuilt index. */
  index: KeyDir;
  /** Where the last good record ends. Everything from here on must be cut off. */
  validEnd: number;
  /** The file's size before recovery. */
  fileSize: number;
}

/** What was found at one offset of the log. */
type Step =
  | {
      kind: "record";
      type: RecordType;
      key: Buffer;
      valueOffset: number;
      valueSize: number;
      size: number;
    }
  | { kind: "damaged"; reason: string; restStartsAt: number };

/**
 * Reads the whole log and rebuilds the index (ADR-0006).
 * A damaged record at the end of the file is a torn write from a crash: replay stops there and
 * reports `validEnd`, so the caller can truncate. A damaged record followed by real data means
 * acknowledged data was damaged: that is reported as CorruptionError.
 */
export async function replayLog(file: FileHandle): Promise<ReplayResult> {
  const { size } = await file.stat();
  const index: KeyDir = new Map();
  const header = Buffer.alloc(HEADER_SIZE);
  let offset = 0;

  while (offset < size) {
    const step = await readStep(file, offset, size, header);

    if (step.kind === "damaged") {
      // Torn tail only if nothing but zero bytes (or nothing at all) follows the damage.
      if (await isZeroRange(file, step.restStartsAt, size)) {
        return { index, validEnd: offset, fileSize: size };
      }
      throw new CorruptionError(`${step.reason} at offset ${offset}, followed by more data`);
    }

    const k = mapKey(step.key);
    if (step.type === RecordType.Set) {
      index.set(k, { valueOffset: step.valueOffset, valueSize: step.valueSize });
    } else {
      index.delete(k);
    }
    offset += step.size;
  }
  return { index, validEnd: size, fileSize: size };
}

/** Reads the record at `offset`, or describes how it is damaged. */
async function readStep(
  file: FileHandle,
  offset: number,
  size: number,
  header: Buffer,
): Promise<Step> {
  if (size - offset < HEADER_SIZE) {
    return { kind: "damaged", reason: "truncated header", restStartsAt: size };
  }
  await readExactly(file, header, offset);

  let decoded;
  try {
    decoded = decodeHeader(header, offset);
  } catch (err) {
    if (!(err instanceof CorruptionError)) throw err;
    // The header itself is garbage, so we can't know where this record ends:
    // the whole rest of the file, from this offset, must be zeros.
    return { kind: "damaged", reason: "impossible header", restStartsAt: offset };
  }

  const { crc, type, keyLength, valueLength } = decoded;
  const recordSize = HEADER_SIZE + keyLength + valueLength;
  if (offset + recordSize > size) {
    return { kind: "damaged", reason: "truncated record", restStartsAt: size };
  }

  const body = Buffer.alloc(keyLength + valueLength);
  await readExactly(file, body, offset + HEADER_SIZE);
  if (expectedCrc(header, body) !== crc) {
    return { kind: "damaged", reason: "checksum mismatch", restStartsAt: offset + recordSize };
  }

  return {
    kind: "record",
    type,
    key: body.subarray(0, keyLength),
    valueOffset: offset + HEADER_SIZE + keyLength,
    valueSize: valueLength,
    size: recordSize,
  };
}
