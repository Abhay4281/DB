export {
  KV,
  type CommitStats,
  type CompactionResult,
  type KVOptions,
  type KVStats,
  type RecoveryReport,
  type SegmentStats,
  type SyncMode,
} from "./kv.js";
export { MAX_KEY_SIZE, MAX_VALUE_SIZE } from "./limits.js";
export {
  KVError,
  InvalidKeyError,
  ValueTooLargeError,
  DatabaseClosedError,
  CorruptionError,
  StorageError,
  type KVErrorCode,
} from "./errors.js";

/** Our CRC32, exported for the benchmarks (Stage 7) to compare against zlib.crc32. */
export { crc32 } from "./crc32.js";
