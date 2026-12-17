/** Where a key's current value lives: which segment file, and where in it. */
export interface IndexEntry {
  /** The id of the segment file (1 for 000001.log). */
  segment: number;
  valueOffset: number;
  valueSize: number;
}

/**
 * The in-memory index ("keydir"): key -> where its value is.
 * Entries are never changed in place, only replaced with a new object. Compaction relies on
 * that: "is this still the same entry object?" tells it whether a key changed while it copied.
 */
export type KeyDir = Map<string, IndexEntry>;

/** Turns a key into a Map-friendly string: one character per byte, lossless. */
export function mapKey(key: Buffer): string {
  return key.toString("latin1");
}
