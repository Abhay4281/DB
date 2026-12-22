import type { FileHandle } from "node:fs/promises";
import { CorruptionError } from "./errors.js";
import { SequentialReader, isZeroRange } from "./io.js";
import { HEADER_SIZE, type RecordType, decodeHeader, expectedCrc } from "./record.js";

/** One valid record found while replaying a segment. */
export interface LogRecord {
  type: RecordType;
  /** A view into a shared read buffer (SequentialReader). Copy it if you keep it. */
  key: Buffer;
  /** Where the record starts. */
  offset: number;
  valueOffset: number;
  valueSize: number;
  /** The whole record, header included. */
  size: number;
}

export interface ReplayResult {
  /** Where the last good record ends. Everything from here on must be cut off. */
  validEnd: number;
  /** The file's size before recovery. */
  fileSize: number;
}

/** What was found at one offset of the log. */
type Step =
  { kind: "record"; record: LogRecord } | { kind: "damaged"; reason: string; restStartsAt: number };

/**
 * Reads one segment from start to end and calls `onRecord` for every valid record, in order
 * (ADR-0006). A damaged record at the end of the file is a torn write from a crash: replay
 * stops there and reports `validEnd`, so the caller can truncate. A damaged record followed by
 * real data means acknowledged data was damaged: that is reported as CorruptionError.
 */
export async function replaySegment(
  file: FileHandle,
  onRecord: (record: LogRecord) => void,
): Promise<ReplayResult> {
  const { size } = await file.stat();
  // Reads 1 MiB at a time: one system call per record made opening a large log very slow.
  const reader = new SequentialReader(file, size);
  let offset = 0;

  while (offset < size) {
    const step = await readStep(reader, offset, size);

    if (step.kind === "damaged") {
      // Torn tail only if nothing but zero bytes (or nothing at all) follows the damage.
      if (await isZeroRange(file, step.restStartsAt, size)) {
        return { validEnd: offset, fileSize: size };
      }
      throw new CorruptionError(`${step.reason} at offset ${offset}, followed by more data`);
    }

    onRecord(step.record);
    offset += step.record.size;
  }
  return { validEnd: size, fileSize: size };
}

/** Reads the record at `offset`, or describes how it is damaged. */
async function readStep(reader: SequentialReader, offset: number, size: number): Promise<Step> {
  if (size - offset < HEADER_SIZE) {
    return { kind: "damaged", reason: "truncated header", restStartsAt: size };
  }
  const header = await reader.read(offset, HEADER_SIZE);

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

  const body = await reader.read(offset + HEADER_SIZE, keyLength + valueLength);
  if (expectedCrc(header, body) !== crc) {
    return { kind: "damaged", reason: "checksum mismatch", restStartsAt: offset + recordSize };
  }

  return {
    kind: "record",
    record: {
      type,
      key: body.subarray(0, keyLength),
      offset,
      valueOffset: offset + HEADER_SIZE + keyLength,
      valueSize: valueLength,
      size: recordSize,
    },
  };
}
