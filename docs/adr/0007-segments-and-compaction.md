# ADR-0007: Segments and compaction

- **Status:** Accepted
- **Date:** 2026-12-17
- **Stage:** 4

## Context

The single log file grows forever: every overwrite and delete leaves dead records behind, which
waste disk space and slow down `open()`. We need to reclaim that space without losing data, even
if the process crashes during the process, and without stopping the database.

## Decisions

### 1. Segments, rolled by size: `maxSegmentBytes` (default 64 MiB)

- The log is a series of files `000001.log`, `000002.log`, …. Only the newest, the **active**
  segment, is written; older segments are **immutable**.
- Before appending, if the record would push the active segment past `maxSegmentBytes`, a new
  segment is started (a record is never split across files). A record larger than the limit gets
  a segment of its own.
- The index entry gains the segment id: `key -> { segment, valueOffset, valueSize }`.
- `open()` replays segments in id order, so later records still win. Torn-tail recovery
  (ADR-0006) applies to the **last** segment only; damage in any earlier segment is corruption.
- Tests use tiny limits (a few hundred bytes) to get many segments quickly.

### 2. Trigger: an explicit `db.compact()`, plus `db.stats()`

- `stats()` reports, per segment, its size and how many of its bytes are still live, so a caller
  (or the Stage 8 dashboard) can decide when compaction is worth it.
- **Why manual:** deterministic and easy to test. An automatic policy (e.g. "compact when half of
  the immutable bytes are dead") can be layered on top later.

### 3. Crash-safe swap: rename over the newest input, delete the rest oldest-first

`compact()` always compacts **all** immutable segments `1..M` (the active segment is `M+1` or
later):

1. Copy every **live** record of segments `1..M`, plus the tombstones that must be kept (below),
   into a temporary file `compact.tmp`; `fsync` it.
2. `rename("compact.tmp", segment M's name)`: atomic. `fsync` the directory.
3. Delete segments `1..M-1`, **oldest first**. `fsync` the directory.

**Which tombstones are kept:** a tombstone is copied only if an input segment _older than its own_
also holds its key. Every other tombstone is dropped: all of its key's records are in its own
segment, before it, so nothing is left for it to hide.

**Why every crash point is safe:**

| Crash point   | What `open()` finds                         | Why the result is correct                                      |
| ------------- | ------------------------------------------- | -------------------------------------------------------------- |
| During step 1 | Old segments + a partial `compact.tmp`      | The temporary file is deleted; nothing else changed            |
| After step 2  | Old `1..M-1` + new `M` + newer segments     | New `M` replays after the old ones and holds their final state |
| During step 3 | Some of old `1..M-1` + new `M` + newer ones | Same reason: see below                                         |

Take any old segment that survives a crash and any key in it. New `M` replays after it, and:

- if the key is live, new `M` holds its newest value, which wins;
- if the key was deleted and an older input also held it, new `M` holds the tombstone, which wins;
- otherwise every record of the key is in the tombstone's own segment, which ends with the
  tombstone: if that segment survives, the key still replays as deleted.

So **any** set of surviving old segments gives the right result. Step 3 still deletes oldest first,
which costs nothing and keeps the order a reader expects.

- **Rejected:** a manifest file (a second file format with its own recovery), and generation
  numbers in file names (subtle naming rules).

### Found during implementation

The first version of this ADR dropped **every** tombstone and relied on deleting oldest-first. That
has a hole: a tombstone in the **newest input** `M` is destroyed by the rename in step 2, not by a
delete in step 3. Example: `x=1` in segment 1, `delete x` in segment 5, compacting `1..5`. A crash
after the rename but before segment 1 is deleted leaves `x=1` with nothing newer to hide it: the
deleted key comes back. The test "recovers from a crash at every point after the rename" catches
this.

### 4. Concurrency: copy freely, swap inside the write queue

- **Copying** (step 1) reads only immutable segments, so it runs alongside reads and writes.
- **The swap** runs inside the write queue (ADR-0005), so no write happens during it. For each
  copied record, the index is updated **only if it still points at the old location**
  (compare-and-swap). If the key was overwritten or deleted while copying, its newer state wins.
- **Old files are closed and deleted only after in-flight reads have finished.** A `get` that
  looked up the old location before the swap must still be able to read it. Windows can refuse to
  rename or delete a file that is still open, so the old handles are closed first. (Node's
  `FileHandle.close()` also waits for operations already running on the handle; the engine tracks
  its reads anyway, so it doesn't depend on that.)
- Index entries are never changed in place, only replaced. So "still the same entry object" is
  the compare-and-swap test.
- Only one compaction runs at a time; a second `compact()` call waits for the first.

### 5. Hint files: deferred to Stage 7

Bitcask's hint files (key, offset and size without values, so `open()` never reads values) are
deferred to Stage 7, where benchmarks can measure start-up time before and after.

## Consequences

- Disk usage and start-up time are bounded by live data plus the dead data accumulated since the
  last compaction.
- Compaction rewrites all live data each time (write amplification). Fine at this scale; an LSM
  tree (extra E3) compacts incrementally.
- A crash at any point during compaction leaves files that replay to the correct state.
