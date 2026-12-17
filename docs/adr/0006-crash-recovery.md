# ADR-0006: Crash recovery

- **Status:** Accepted
- **Date:** 2026-12-16
- **Stage:** 3

## Context

In Stage 2, any damage in the log makes `open()` reject with `CorruptionError`. But an ordinary
crash during a write leaves a damaged **last** record, so the database would refuse to start after
every crash, although all acknowledged writes are intact. We also never fsync the directory after
creating the log file, and `get` doesn't verify checksums (Q2.4).

## Decisions

### 1. Recovery policy: cut a torn tail, report damage in the middle

While replaying the log, `open()` may find a **bad record** at offset `X`: a header cut off by the
end of the file, a header with an impossible type or length, a body cut off by the end of the file,
or a CRC mismatch. It then decides:

| Situation at offset `X`                                                      | Verdict        |
| ---------------------------------------------------------------------------- | -------------- |
| Fewer than 11 bytes left (header cut off)                                    | Torn tail      |
| Valid header, but the record runs past the end of the file                   | Torn tail      |
| Complete record, CRC mismatch, and **only zero bytes (or nothing)** after it | Torn tail      |
| Impossible header, and **only zero bytes** from `X` to the end               | Torn tail      |
| Anything else (bad record followed by non-zero data)                         | **Corruption** |

- **Torn tail:** truncate the file to `X`, fsync it, then open normally. These bytes belong to a
  write that was never acknowledged.
- **Corruption:** reject with `CorruptionError`. Data written and acknowledged after the damage is
  at stake, so a human must decide.
- **Why:** this matches RocksDB's "tolerate corrupted tail records" mode: an ordinary crash never
  stops the database, and damage to acknowledged data is never hidden.
- **Rejected:** point-in-time recovery (silently drops acknowledged data after mid-file damage);
  absolute consistency (the database can't start after an ordinary crash).

### 2. Truncate and fsync before any new write

The truncation is made durable with `fsync` inside `open()`, before the database accepts writes.
Otherwise new records would be appended after the garbage, and the next `open()` would see the
garbage in the middle of the file as corruption.

### 3. Verify every read

`get` reads the whole record (header, key and value), checks the CRC and checks that the stored
key equals the requested key. A mismatch rejects with `CorruptionError`.

- **Why:** wrong data must never be returned silently (Q2.4). Checking the key also catches bugs
  where the index points at the wrong record.
- **Cost:** re-reading at most 1 KiB of header and key per `get`, plus computing the CRC. Stage 7
  measures it.

### 4. Fsync the directory when the log file is created

If `open()` creates the log file, it then fsyncs the directory, so the new file's name is durable.
On Windows, opening a directory for fsync isn't supported, and NTFS journals file creation, so the
step is skipped there.

### 5. Crash tests: kill tests plus fault injection

- **Kill tests:** a child process writes in a loop, reporting each acknowledged write, and is
  killed at a random moment. After reopening, every acknowledged write must be present.
- **Fault injection:** damage a valid log on purpose: cut it at every byte offset inside the last
  record, append zeros, append garbage, flip bits in the middle. Each case has one correct outcome
  (recovered, or `CorruptionError`).
- Both run in CI on Linux and Windows.
- **Known limit:** killing a process doesn't lose the OS page cache, so it can't simulate power
  loss. Fault injection covers what power loss leaves behind; true power-loss testing (a VM or
  Linux `dm-flakey`) is out of scope.

## Smaller choices (mentor defaults)

- `open()` exposes what recovery did, through a read-only `recovery` property:
  `{ truncatedBytes: number }`. The Stage 8 dashboard can show it.
- The kill-test child process runs the **built** engine (`dist/`), so `pnpm build` runs before
  the crash tests.

## Found during implementation

- **Windows can't truncate through an append-mode handle** (`EPERM`): append mode grants only
  the right to add data at the end. Recovery therefore truncates and fsyncs through a separate
  `"r+"` handle. Linux allows it either way, so this was only caught because the tests run on
  Windows.

## Consequences

- An ordinary crash never prevents the database from starting.
- Damage to acknowledged data is always reported, never hidden.
- Every `get` costs a little more I/O and a CRC.
- A damaged tail that happens to be followed by non-zero garbage is reported as corruption: we
  err on the side of not deleting data.
