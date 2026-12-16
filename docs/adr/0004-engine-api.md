# ADR-0004: Engine public API

- **Status:** Accepted
- **Date:** 2026-12-16
- **Stage:** 1

## Context

Stage 1 stores data in memory, but Stage 2 moves it to disk. The public API must be designed so
that callers (tests, the TCP server, the CLI) don't change when storage does.

## Decisions

### 1. Async API

Every method returns a `Promise`.

- **Why:** Stage 2 does disk I/O. A sync API would either break every caller later or force sync
  file calls that block Node's event loop, so one slow `fsync` would stall every connected client.
- **Cost:** one microtask per call while the data is in memory. Measurable in a microbenchmark,
  negligible next to network or disk latency.

### 2. Lifecycle: `await KV.open(dir)` and `close()`

The constructor is private; the static `open()` returns a ready instance.

- **Why:** it is impossible to hold a half-initialised database. With `new` + `init()`, every
  method would need an "initialised yet?" check.
- `close()` called twice is a no-op. Any other call after `close()` throws `DatabaseClosedError`.

### 3. Missing keys

- `get(key)` returns `Buffer | undefined`. A missing key is a normal outcome, not an exception.
- `delete(key)` returns `true` if the key existed, `false` otherwise.
- **Known cost:** answering "did it exist?" is free with an in-memory hash index, but in an LSM
  tree (extra 3) it may require a disk read. Revisit then.

### 4. Buffer ownership: copy in, copy out

`set()` stores a copy of the key and value; `get()` returns a fresh copy.

- **Why:** callers mutating a Buffer they passed in, or one they got back, must never be able to
  corrupt stored data. The cost is one memory copy per call. In Stage 2, values are read from disk
  into fresh Buffers anyway, so the copy-out cost disappears.

### 5. Size limits

| Item  | Limit           |
| ----- | --------------- |
| Key   | 1 byte – 1 KiB  |
| Value | 0 bytes – 1 MiB |

- An empty key is rejected; an empty value is allowed.
- **Why:** with a log + hash index every key stays in RAM, so small keys keep the index small.
- The Stage 2 record header will use a `u16` key length and `u32` value length. The limits above
  are policy; the field widths leave room to raise them without changing the file format.

### 6. Errors: typed classes with a stable `code`

A base `KVError` class with a `code` string, and subclasses such as `InvalidKeyError`,
`ValueTooLargeError` and `DatabaseClosedError`.

- **Why:** tests can assert on the class; the TCP server can map `code` straight to a protocol
  error code; and callers never match on message text, which may change.

## Consequences

- Callers are insulated from the Stage 2 storage change.
- Every `get`/`set` pays for a copy and a microtask, and the trade-off is accepted for safety.
- `delete()` returning a boolean must be revisited when moving to an LSM tree.
