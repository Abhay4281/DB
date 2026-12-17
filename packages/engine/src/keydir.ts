//where a keys current value lived in the log
export interface IndexEntry {
  valueOffset: number;
  valueSize: number;
}

// the in memory index keydir mapped key -> where its value is
export type KeyDir = Map<string, IndexEntry>;

//turns a kkey into a map friendly string one character per byte lossless
export function mapKey(key: Buffer): string {
  return key.toString("latin1");
}
