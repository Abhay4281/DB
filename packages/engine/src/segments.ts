import { open as openFile, readdir, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { fsyncDirectory } from "./io.js";

/** One log file. Only the newest (the "active" segment) is ever appended to. */
export interface Segment {
  readonly id: number;
  readonly file: FileHandle;
  /** Bytes of valid records in the file; for the active segment, where the next one goes. */
  size: number;
}

/** The file compaction writes before renaming it into place. `open()` deletes leftovers. */
export const COMPACTION_TEMP_FILE = "compact.tmp";

const SEGMENT_FILE = /^(\d+)\.log$/;

/** 1 -> "000001.log". Padded so the files also sort by id in a directory listing. */
export function segmentFileName(id: number): string {
  return `${String(id).padStart(6, "0")}.log`;
}

/** The ids of every segment file in `dir`, oldest first. Other files are ignored. */
export async function listSegmentIds(dir: string): Promise<number[]> {
  const ids: number[] = [];
  for (const name of await readdir(dir)) {
    const match = SEGMENT_FILE.exec(name);
    if (match?.[1] !== undefined) ids.push(Number(match[1]));
  }
  // Sort numerically: readdir() promises no order, and "1000000" < "999999" as strings.
  return ids.sort((a, b) => a - b);
}

/**
 * Creates a new, empty segment for appending and makes its name durable.
 * "ax+" fails if the file already exists, so an existing segment is never reused by mistake.
 */
export async function createSegment(dir: string, id: number): Promise<Segment> {
  const file = await openFile(path.join(dir, segmentFileName(id)), "ax+");
  try {
    await fsyncDirectory(dir);
  } catch (err) {
    await file.close();
    throw err;
  }
  return { id, file, size: 0 };
}

/** Opens an existing segment: for appending if it is the active one, otherwise read-only. */
export async function openSegment(dir: string, id: number, active: boolean): Promise<Segment> {
  const file = await openFile(path.join(dir, segmentFileName(id)), active ? "a+" : "r");
  return { id, file, size: 0 }; // the size is set once replay knows where the valid data ends
}
