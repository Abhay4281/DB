# ADR-0005: Append-only log: record format, durability and write ordering

- **Status:** Accepted
- **Date:** 2026-12-16
- **Stage:** 2

## Context

Stage 2 makes data survive restarts using the log + hash index design chosen in ADR-0003. We need
an on-disk record format, a way to mark deletes, a checksum, a durability policy, a way to keep
concurrent writes in order, and a definition of what the in-memory index holds.

## Decisions

### 1. Record format: 11-byte header, little-endian

```
| crc32 | type | keyLen | valLen | key bytes | value bytes |
|  4 B  |  1 B |  u16   |  u32   |  keyLen   |   valLen    |
```

- **Why:** minimal overhead per record; fixed-width lengths tell the reader exactly how many bytes
  come next. `u16` covers the 1 KiB key limit and `u32` the 1 MiB value limit (ADR-0004).
- **Rejected:** an 8-byte timestamp (TTL needs an expiry time, not a write time) and a version byte
  (a new record type can mark a new format when TTL arrives).

### 2. Tombstones: a type byte (1 = SET, 2 = DELETE)

- **Why:** empty values are valid (ADR-0004), so "value length 0" cannot mean deleted. A sentinel
  length such as `0xFFFFFFFF` would give one field two meanings. An explicit type is clear and
  extensible.

### 3. Checksum: our own table-based CRC32

- Covers every byte after the CRC field: type, lengths, key and value.
- Tested against Node's built-in `zlib.crc32` and the standard check value
  `crc32("123456789") = 0xCBF43926`.
- **Why:** understanding it is part of the point of the project. If Stage 7 benchmarks show it is a
  bottleneck, switching to `zlib.crc32` is a one-line change.

### 4. Durability: `sync: "always" | "none"`, default `"always"`

- `"always"`: `set`/`delete` resolve only after `fsync`, so nothing acknowledged is lost on power
  failure.
- `"none"`: the OS flushes when it chooses. For tests and benchmarks.
- **Deferred:** group commit, to Stage 7, where its benefit can be measured.

### 5. Write ordering: a promise-chain write queue

- Every write (and the existence check inside `delete`) runs in call order, one at a time.
- **Why:** simple to reason about; offsets can never collide; a `delete` called after a `set` is
  always applied after it, even when the caller doesn't await in between.
- **Cost:** one `fsync` per write in `"always"` mode limits throughput. Group commit (Stage 7)
  addresses this.

### 6. Index: `key -> { valueOffset, valueSize }`

- Values stay on disk; memory holds keys plus two numbers each.
- `get` is one hash lookup plus one positioned read of exactly the value bytes.
- **Known gap:** `get` reads only the value, so it does not re-check the CRC. Damage that happens
  after startup is not detected on read. Revisit in Stage 3.

## Smaller choices (mentor defaults)

- One log file, `000001.log`, inside the database directory. Numbered so Stage 4 can add more
  segments without renaming anything. `open` creates the directory if needed.
- The file is opened in append mode (`"a+"`), so the OS guarantees every write lands at the end.
- Any damage found while loading (bad CRC, unknown type, impossible length, truncated record) makes
  `open` reject with `CorruptionError`. **Stage 3 replaces this** with recovery of the torn tail.
- If a write or `fsync` fails, the database refuses all further writes with `StorageError`. After a
  failed write the file's end is unknown, and after a failed `fsync` the OS may already have
  dropped the dirty data (the 2018 PostgreSQL "fsyncgate" lesson), so retrying is unsafe.

## Consequences

- Data survives restarts; all Stage 1 behaviour is preserved.
- `open` reads the entire file, so start-up time grows with the file size (Q2.2). Hint files and
  compaction (Stage 4) reduce it.
- The file grows forever until compaction (Stage 4).
