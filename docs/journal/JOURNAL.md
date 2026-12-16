---
title: kvdb — Project Journal
subtitle: Building a persistent key-value database from scratch
---

# How to read this journal

This is the running record of the project: what was planned, what was built in each stage, the
decisions made (and why), problems hit along the way, and the interview-style questions asked at
each stage together with their answers.

- **Design decisions** are summarised here and recorded in full as ADRs in `docs/adr/`.
- **Questions** are marked _Open_ until answered. An answer is written in my own words first;
  reviewer feedback follows it.
- The journal is updated at the end of every stage. The PDF is generated from
  `docs/journal/JOURNAL.md` with `pnpm journal:pdf`.

| Stage | Title                      | Status          |
| ----- | -------------------------- | --------------- |
| 0     | Planning, tooling and CI   | **Done**        |
| 1     | Engine API (in-memory)     | **Done**        |
| 2     | Append-only log            | **Done**        |
| 3     | Crash recovery             | **In progress** |
| 4     | Segments and compaction    | Not started     |
| 5     | TCP server and protocol    | Not started     |
| 6     | CLI                        | Not started     |
| 7     | Metrics and benchmarks     | Not started     |
| 8     | Dashboard                  | Not started     |
| 9     | Docker and CI hardening    | Not started     |
| E1–E6 | Extras (TTL → replication) | Not started     |

<div class="page-break"></div>

# 1. Project overview

## Aim

Understand how databases work inside by building one, and produce a high-quality project that I
can explain confidently in interviews.

## What is being built

A persistent key-value database written from scratch, with:

- a **storage engine** (no existing database or storage libraries),
- a **TCP server** with its own wire protocol,
- a **CLI** client,
- a **web dashboard** to run queries and watch the engine's internals.

## Tech stack

| Area              | Choice                                     |
| ----------------- | ------------------------------------------ |
| Engine            | TypeScript, Node.js, `fs`, `Buffer`        |
| Server            | Node's `net` module (TCP)                  |
| Dashboard backend | Fastify with WebSocket                     |
| Frontend          | Next.js, Tailwind, Recharts, Monaco editor |
| Testing           | Vitest, crash tests, benchmarks            |
| DevOps            | Docker, GitHub Actions                     |

## Working agreement

- Before each stage: concepts and trade-offs are explained, then **I** make the decision.
- **I write the core engine, crash recovery and compaction myself.** Code review gives a question
  first, then a hint, then a pointer, and a full solution only when I ask for it.
- The mentor (Claude) does more of the dashboard, tooling and setup work.
- A stage is finished only when **tests pass in CI**, an **ADR** is written, and I have answered
  the stage's **interview questions**.
- Design or code problems are called out honestly.

## Repository

- GitHub: `https://github.com/Abhay4281/DB`
- One branch per stage (`stage-1-api`, `stage-2-log`, …), merged to `main` when the stage is done.

<div class="page-break"></div>

# 2. The plan

## Two risks, named up front

1. **Breadth over depth.** The full scope is several projects' worth. In interviews, most
   questions go to the engine: durability, recovery, compaction, on-disk format. A well-tested
   simple engine with honest benchmarks beats a half-working LSM tree with pretty charts. So the
   engine is finished properly before any frontend work.
2. **Windows file durability differs from Linux.** On Windows `fsync` maps to `FlushFileBuffers`,
   directories cannot be fsynced (which matters for whether a `rename` survives a crash), and
   there is no `kill -9`. Development happens on Windows, but crash tests also run on Linux
   (Docker and GitHub Actions).

## Target architecture

```
packages/
  engine/        storage, index, recovery, compaction   (written by me)
  protocol/      wire format encode/decode
  server/        TCP server, wraps the engine
  cli/           REPL client over TCP
apps/
  dashboard-api/ Fastify + WebSocket, a client of the server
  dashboard-web/ Next.js, Monaco, Recharts
docs/adr/        one file per design decision
bench/  test/crash/
```

The engine knows nothing about the network; the dashboard is just another client.

## Core stages

| #   | Stage                   | Who         | Key concepts                                            |
| --- | ----------------------- | ----------- | ------------------------------------------------------- |
| 0   | Setup                   | Mentor      | Monorepo, strict TS, CI                                 |
| 1   | Engine API (in-memory)  | Me          | API design, Buffer keys, size limits, lifecycle         |
| 2   | Append-only log         | Me          | Record layout, fsync and durability levels, CRC32       |
| 3   | Crash recovery          | Me          | Torn writes, checksums, what "committed" means          |
| 4   | Segments and compaction | Me          | Space vs write amplification, tombstones, atomic rename |
| 5   | TCP server and protocol | Me + review | Framing (TCP is a stream), pipelining, backpressure     |
| 6   | CLI                     | Mentor      | —                                                       |
| 7   | Metrics and benchmarks  | Together    | Honest benchmarking, latency percentiles                |
| 8   | Dashboard               | Mentor      | —                                                       |
| 9   | Docker and CI hardening | Mentor      | —                                                       |

**Crash testing (stages 3–4):** a child process writes in a loop and is killed at random moments;
the test reopens the database and checks that every acknowledged write is present and nothing is
corrupt. A fuzz test truncates and flips bytes in log files at random.

## Extras, in order

1. **TTL.** Expiry stored in the record; lazy expiry on read plus active background expiry;
   compaction drops expired keys.
2. **Live internals view.** Segment map, index size, compaction events, Bloom filter hit rates,
   streamed to the dashboard.
3. **LSM tree with Bloom filters.** Write-ahead log, memtable (own skiplist), SSTable format
   (sorted blocks, sparse index, footer), size-tiered vs leveled compaction, Bloom filter maths.
   The largest extra.
4. **Transactions.** Atomic batches through the WAL, then MVCC with sequence numbers for snapshot
   isolation and write–write conflict detection.
5. **SQL-like queries.** Tokenizer, recursive-descent parser, simple planner, rows encoded as
   keys (`t/<table>/<pk>`), secondary indexes. Needs range scans, so needs the LSM tree.
6. **Replication.** Leader–follower log shipping, replication offsets, catch-up. Failover is
   discussed rather than built (no Raft unless chosen later).

## Per-stage workflow

1. Concepts and options explained.
2. I decide; the decision is recorded as an ADR.
3. I implement on a stage branch.
4. Review: question → hint → pointer → solution only on request.
5. Tests green in CI → interview questions → merge → journal updated.

<div class="page-break"></div>

# 3. Stage 0 — Planning, tooling and CI

**Status:** Done (16 Dec 2026). CI green on Linux and Windows.

## What was done

- Initialised git on `main`; removed the empty `backend/` and `frontend/` folders in favour of the
  monorepo layout.
- **pnpm workspace** with a `packages/engine` skeleton (other packages are added when their stage
  starts).
- **TypeScript 6.0, strict**, including `noUncheckedIndexedAccess` (reading `map.get(key)` or
  `buf[i]` is typed `T | undefined`, so missing cases must be handled) and
  `exactOptionalPropertyTypes`.
- **Vitest** run from the root across all packages.
- **ESLint with type-aware rules**, including `no-floating-promises`: a forgotten `await` on a
  write or fsync is a lint error. Verified with a throwaway file that the rule fires.
- **Prettier**, `.editorconfig`, `.gitattributes` (LF line endings; data files treated as binary).
- **GitHub Actions CI** running format check, lint, typecheck and tests on **Ubuntu and Windows**.
- **README** with roadmap, and **ADRs 0001–0003** plus an ADR template.
- Repository linked to the GitHub account `Abhay4281`. Commit identity is set **per repository**
  (not globally), and the remote URL includes the username so that Git Credential Manager uses the
  right account's login.

## Decisions

| ADR  | Decision                                          | Main reason                                                                |
| ---- | ------------------------------------------------- | -------------------------------------------------------------------------- |
| 0001 | pnpm workspaces monorepo                          | Strict `node_modules` enforces package boundaries (engine can't import UI) |
| 0002 | Keys and values are `Buffer`                      | Binary-safe; on-disk length is exactly `buf.length`; like LevelDB/RocksDB  |
| 0003 | Start with append-only log + in-memory hash index | Small enough to get fully correct; its limits motivate the later LSM tree  |

## Problems hit and how they were solved

| Problem                                                                                     | Fix                                                                      |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `pnpm add typescript` installed TypeScript 7, which `typescript-eslint` doesn't support yet | Pinned TypeScript to `~6.0`                                              |
| Type-aware lint failed on `packages/engine/vitest.config.ts` (not in any tsconfig)          | Ignore pattern changed from `*.config.*` (root only) to `**/*.config.*`  |
| Global git identity belonged to a different GitHub account                                  | Repo-local `user.name`/`user.email`; username embedded in the remote URL |

## Questions and answers

**Q0.1 — Why a monorepo with pnpm instead of one package or npm workspaces?**

_Answer:_ One package can't stop the engine importing server or UI code. npm workspaces hoist
dependencies, so a package can use a dependency it never declared and still work locally.
pnpm's strict layout only lets a package import what it declares, so package boundaries are
enforced by tooling rather than convention. (ADR-0001)

**Q0.2 — Why `Buffer` and not `string` for keys and values?**

_Answer:_ A string's byte length depends on its encoding, and binary data would need base64 or
similar. With `Buffer`, what's written to disk is exactly the bytes given, and its length is
`buf.length`. The engine never deals with text encodings; clients such as the CLI convert at the
edge. Keys are compared as bytes, which matters later for sorted structures. (ADR-0002)

**Q0.3 — Why start with a log and hash index instead of an LSM tree or B-tree?**

_Answer:_ It's simple enough to get completely right, including crash recovery and compaction.
Its known limits — every key must fit in RAM, and no range scans — are accepted on purpose and
are the honest reason to move to an LSM tree later. (ADR-0003)

**Q0.4 — Why does CI run on Windows as well as Linux?**

_Answer:_ File durability behaves differently: `fsync` semantics, whether a directory can be
fsynced, and therefore whether a `rename` is durable after a crash. Crash-safety code that passes
on one OS can fail on the other.

**Q0.5 — Why make a floating promise a lint error in a database project?**

_Answer:_ If a write or `fsync` call isn't awaited, the caller can be told "success" before the
data is on disk, and any error is lost. That's a silent durability bug, so the tooling should
catch it.

**Q0.6 — (Answered)** _"Your `set()` returned success to the
client. Then the power went out. Is the data there? What exactly did your code do to guarantee
that, and what did it cost?"_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

It depends on the `sync` option.

- **`sync: "always"` (the default): yes.** `set()` resolves only after the record has been
  written (`writeAll`) **and** `fsync` has returned, so the bytes are on the storage device
  before the caller hears "success". When the power comes back, `open()` replays the log and
  finds the record.
- **`sync: "none"`: maybe not.** The record may still be in the operating system's page cache,
  which the OS flushes on its own schedule (typically within 5–30 seconds).
- **The cost, measured on this machine:** an append without `fsync` takes about 85 µs (~11,700
  writes per second); with `fsync` about 1.08 ms (~930 writes per second). Durability costs
  roughly **12×** in throughput. Group commit (Stage 7) shares one `fsync` between many writes.

**Honest gaps, to be fixed in Stage 3:**

1. When `open` creates `000001.log` for the first time, the **directory** is never fsynced. On
   Linux, the new file's directory entry can be lost in a crash, taking the whole file with it.
2. A crash in the middle of a write leaves a torn last record. Today `open()` then fails with
   `CorruptionError`, so the database won't even start, although every acknowledged write is
   intact.
3. Some disks have volatile write caches and report a flush as done before it is. We trust the
   device; enterprise drives have power-loss protection for this reason.

<div class="page-break"></div>

# 4. Stage 1 — Engine API (in-memory)

**Status:** Done (16 Dec 2026). 23 / 23 tests, `pnpm check` green. Questions answered with model answers.

## Goal

Design the public interface the rest of the system will use. Storage is just a `Map` for now, but
the API must survive Stage 2 (disk) unchanged.

## Decisions to make

1. **Sync or async?** Disk I/O in Stage 2 is async; a sync API now would break every caller later.
2. **Opening and closing.** Opening will read files and rebuild the index (async), and constructors
   can't be `async`: static factory (`await KV.open(dir)`) or constructor plus `init()`? What
   happens on `get()` after `close()`, or `close()` twice?
3. **Missing keys.** `undefined`, `null` or a thrown error? Should `delete()` report whether the
   key existed (free now, may cost a lookup later)?
4. **Buffer ownership.** If the caller mutates a Buffer after `set()`, or mutates the Buffer
   returned by `get()`, is the stored data corrupted? Copy in, copy out, both, or document it?
5. **Size limits.** Maximum key and value size; these decide the width of length fields in the
   Stage 2 record header. Is an empty key valid?
6. **Errors.** Plain `Error` or typed classes (`InvalidKeyError`, `DatabaseClosedError`, …)? The
   server will map them to protocol error codes in Stage 5.

## Tests required

Overwriting a key; deleting a missing key; Buffer mutation from both sides; keys at and over the
size limit; calls after `close()`; binary keys containing `0x00` bytes.

## Decisions made

Decided 16 Dec 2026, recorded in full in ADR-0004.

| #   | Question         | Decision                                                                                                                   |
| --- | ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 1   | Sync or async    | Async: every method returns a `Promise`                                                                                    |
| 2   | Lifecycle        | Private constructor, `await KV.open(dir)`; `close()` twice is a no-op; other calls after close throw `DatabaseClosedError` |
| 3   | Missing keys     | `get` returns `Buffer \| undefined`; `delete` returns `boolean` (existed)                                                  |
| 4   | Buffer ownership | Copy in and copy out                                                                                                       |
| 5   | Size limits      | Key 1 B – 1 KiB, value 0 B – 1 MiB; empty key rejected, empty value allowed                                                |
| 6   | Errors           | `KVError` base class with a stable `code`, plus typed subclasses                                                           |

## What was built

| File              | Purpose                                                                |
| ----------------- | ---------------------------------------------------------------------- |
| `src/errors.ts`   | `KVError` base class with a stable `code`, plus three typed subclasses |
| `src/limits.ts`   | Size limits as constants, and the validation functions                 |
| `src/kv.ts`       | The `KV` class: `open`, `get`, `set`, `delete`, `close`                |
| `src/index.ts`    | The package's public surface: what other packages may import           |
| `test/kv.test.ts` | 22 tests: the precise definition of "correct" for this stage           |

Build order: `errors.ts` → `limits.ts` → `kv.ts` → `index.ts`, because each file uses the one
before it.

<div class="page-break"></div>

## Code walkthrough

The reference code for each file, with the reasoning behind every line. I typed my own version
from this walkthrough; review findings on my version are in the next section.

### File 1: `errors.ts`

**Why we need it.** Things will go wrong (a key that's too long, a call after close), and the
caller must tell those cases apart reliably. In Stage 5 the TCP server sends errors to clients over
the network, and the dashboard shows them. Matching on message text is fragile, so every error has
a fixed **code**.

**What it does.** Defines one base class, `KVError`, and three specific errors extending it.

```ts
/** Stable, machine-readable error codes. The TCP server will send these over the wire. */
export type KVErrorCode = "INVALID_KEY" | "VALUE_TOO_LARGE" | "DB_CLOSED";

/** Base class for every error the engine throws on purpose. */
export class KVError extends Error {
  readonly code: KVErrorCode;

  constructor(code: KVErrorCode, message: string) {
    super(message); // Error's own constructor stores the message and the stack trace
    // `new.target` is the subclass actually being constructed, e.g. InvalidKeyError.
    this.name = new.target.name;
    this.code = code;
  }
}

/** The key is empty or longer than MAX_KEY_SIZE. */
export class InvalidKeyError extends KVError {
  constructor(message: string) {
    super("INVALID_KEY", message);
  }
}

/** The value is longer than MAX_VALUE_SIZE. */
export class ValueTooLargeError extends KVError {
  constructor(message: string) {
    super("VALUE_TOO_LARGE", message);
  }
}

/** A method was called after close(). */
export class DatabaseClosedError extends KVError {
  constructor() {
    super("DB_CLOSED", "Database is closed");
  }
}
```

**Line by line**

- `type KVErrorCode = "A" | "B" | "C"`: a union of exact strings. Any other string, such as the
  typo `"INVALID_KYE"`, fails to compile.
- `extends Error`: our errors are real JavaScript errors, with a stack trace; `throw` works and
  test frameworks recognise them.
- `readonly code`: set once in the constructor, never changed. An error's identity shouldn't
  change after it's created.
- `super(message)`: a subclass constructor must call its parent's constructor before using `this`.
- `this.name = new.target.name`: without it every error prints as `Error: ...` in logs.
  `new.target` is the class `new` was called on, so this one line in the base class names every
  subclass correctly.
- Each subclass fixes its own code, so you can't create an `InvalidKeyError` with code `DB_CLOSED`.
- `code` vs `message`: the message is for humans and can be reworded any time; the code is a
  contract that clients act on.
- The class hierarchy lets callers catch broadly (`instanceof KVError`, "any database error") or
  narrowly (`instanceof InvalidKeyError`).

**How it's used**

```ts
try {
  await db.set(key, value);
} catch (err) {
  if (err instanceof InvalidKeyError) {
    /* tell the user to fix their key */
  } else if (err instanceof KVError) {
    /* any other database error: use err.code */
  } else throw err; // not ours, so don't swallow it
}
```

### File 2: `limits.ts`

**Why we need it.** ADR-0004 set the limits: key 1 byte – 1 KiB, value up to 1 MiB. They must be
enforced on every method, in one place; if each method did its own checks, one day they'd
disagree. The limits also protect Stage 2: the record header stores the key length in 2 bytes, so
the engine must never accept a key it can't write.

**What it does.** Exports the two limits as constants, and two functions that throw on bad input.

```ts
import { InvalidKeyError, ValueTooLargeError } from "./errors.js";

/** Largest key in bytes. Keys live in the in-memory index, so they are kept small. */
export const MAX_KEY_SIZE = 1024;

/** Largest value in bytes (1 MiB). */
export const MAX_VALUE_SIZE = 1024 * 1024;

/**
 * Throws if `key` is not a valid key.
 * A non-Buffer argument is a programming bug, so it gets a TypeError, not a KVError.
 */
export function validateKey(key: Buffer): void {
  if (!Buffer.isBuffer(key)) {
    throw new TypeError("key must be a Buffer");
  }
  if (key.length === 0) {
    throw new InvalidKeyError("key must not be empty");
  }
  if (key.length > MAX_KEY_SIZE) {
    throw new InvalidKeyError(`key is ${key.length} bytes; the maximum is ${MAX_KEY_SIZE}`);
  }
}

/** Throws if `value` is not a valid value. Empty values are allowed. */
export function validateValue(value: Buffer): void {
  if (!Buffer.isBuffer(value)) {
    throw new TypeError("value must be a Buffer");
  }
  if (value.length > MAX_VALUE_SIZE) {
    throw new ValueTooLargeError(
      `value is ${value.length} bytes; the maximum is ${MAX_VALUE_SIZE}`,
    );
  }
}
```

**Line by line**

- `"./errors.js"` with a `.js` extension in a TypeScript file: Node runs the compiled JavaScript,
  and the `NodeNext` setting makes you write the path Node will actually load.
- `export const MAX_KEY_SIZE`: exported so tests and the server use the name, never a hard-coded
  `1024`. Change it once and everything follows.
- `Buffer.isBuffer(key)`: TypeScript types disappear at runtime. A plain JavaScript caller, or
  bytes off the network in Stage 5, could be anything. Never trust input crossing a boundary.
- `TypeError` vs `InvalidKeyError`: a wrong **type** is a bug in the calling code, so it gets the
  standard `TypeError`. A wrong **size** is bad user data, an expected situation, so it gets our
  error with a code.
- An empty key is rejected, but there is deliberately no such check for values: an empty value is
  valid ("this key exists and holds nothing").
- `>` and not `>=`: exactly 1024 bytes is allowed. Boundaries are where off-by-one bugs live,
  which is why the tests check exactly 1024 and exactly 1025.
- Messages include the actual numbers ("key is 1025 bytes; the maximum is 1024"), so you can see
  what happened without a debugger.

**How it's used.** `kv.ts` calls `validateKey(key)` at the start of `get`, `set` and `delete`, and
`validateValue(value)` in `set`. It is not exported from `index.ts`: it is an internal helper.

### File 3: `kv.ts`, the database

**Why we need it.** This is the engine. Everything else (server, CLI, dashboard) ends up calling
these methods. Today it stores data in a `Map`. In Stage 2 the **inside** of this file is rewritten
to use disk, while the method signatures stay exactly the same.

**What it does.** A class `KV` with `open`, `get`, `set`, `delete` and `close`.

```ts
import { DatabaseClosedError } from "./errors.js";
import { validateKey, validateValue } from "./limits.js";

/**
 * Turns a key into a Map-friendly string.
 *
 * A Map compares object keys by reference, so two different Buffers holding the same bytes would
 * be two different keys. "latin1" maps each byte (0-255) to exactly one character, so the string
 * is unique per byte sequence and as short as the key itself.
 */
function mapKey(key: Buffer): string {
  return key.toString("latin1");
}

/**
 * A key-value store. Stage 1 keeps everything in memory; Stage 2 moves it to disk without
 * changing this public API.
 */
export class KV {
  readonly #dir: string;
  readonly #data = new Map<string, Buffer>();
  #closed = false;

  // Private: the only way to get a KV is `await KV.open(dir)`, which always returns a ready one.
  private constructor(dir: string) {
    this.#dir = dir;
  }

  /** Opens (in later stages: creates or recovers) the database stored in `dir`. */
  static async open(dir: string): Promise<KV> {
    return new KV(dir);
  }

  /** The directory this database was opened with. */
  get dir(): string {
    return this.#dir;
  }

  /** Returns a copy of the value for `key`, or `undefined` if the key is missing. */
  async get(key: Buffer): Promise<Buffer | undefined> {
    this.#ensureOpen();
    validateKey(key);
    const stored = this.#data.get(mapKey(key));
    // Copy out, so the caller can't change our stored value through the returned Buffer.
    return stored === undefined ? undefined : Buffer.from(stored);
  }

  /** Stores a copy of `value` under `key`, replacing any existing value. */
  async set(key: Buffer, value: Buffer): Promise<void> {
    this.#ensureOpen();
    validateKey(key);
    validateValue(value);
    // Copy in, so the caller can't change our stored value by reusing their Buffer.
    this.#data.set(mapKey(key), Buffer.from(value));
  }

  /** Removes `key`. Returns true if it existed. */
  async delete(key: Buffer): Promise<boolean> {
    this.#ensureOpen();
    validateKey(key);
    return this.#data.delete(mapKey(key));
  }

  /** Closes the database. Calling it again does nothing. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#data.clear();
  }

  #ensureOpen(): void {
    if (this.#closed) throw new DatabaseClosedError();
  }
}
```

**`mapKey()`: the most important function in the file**

A `Map` compares **object** keys by **reference** ("is this the very same object in memory?"),
not by content:

```ts
const m = new Map<Buffer, string>();
m.set(Buffer.from("a"), "x");
m.get(Buffer.from("a")); // undefined: a different object with the same bytes
```

Every `get` would miss. Strings _are_ compared by content, so the key is turned into a string
first. Which encoding?

| Encoding | Verdict    | Why                                                                                    |
| -------- | ---------- | -------------------------------------------------------------------------------------- |
| `utf8`   | **Wrong**  | Invalid byte sequences (such as `0xff`) all become `U+FFFD`, so different keys collide |
| `hex`    | Correct    | But twice as long: 1 byte becomes 2 characters                                         |
| `latin1` | **Chosen** | Each of the 256 byte values maps to its own single character: lossless and same length |

**The fields**

- `#dir`, `#data`, `#closed`: the `#` makes them private **at runtime**; JavaScript itself blocks
  outside access. TypeScript's `private` keyword is only a compile-time check (anyone can bypass
  it with `(db as any).data`).
- `#data = new Map<string, Buffer>()`: the Stage 1 storage. In Stage 2 it becomes the **index**,
  mapping a key to a position in a file instead of to the value itself.
- `#closed`: remembers whether `close()` has run.

**Creating a database**

- `private constructor`: outside code can't call `new KV()`. In Stage 2, opening means reading
  files, which is async, and a constructor **cannot be async**. (The `private` keyword is used here
  because JavaScript has no `#constructor`.)
- `static async open(dir)`: the only way in, `const db = await KV.open("./data")`. You can never
  hold a half-opened database. In Stage 2 it will create the folder, read the log and rebuild the
  index **before** returning.
- `get dir()`: a read-only getter. It also keeps TypeScript from complaining that `#dir` is
  never read.

**The methods** all follow the same pattern: **check open → validate → do the work.**

- `async` everywhere, even with nothing awaited yet:
  1. The signatures won't change when the disk arrives in Stage 2.
  2. Inside an `async` function, a `throw` becomes a **rejected promise**, so callers always
     handle errors the same way (`await` plus `try`/`catch`). A function that sometimes throws
     immediately and sometimes rejects later is a well-known Node trap ("releasing Zalgo").
- `#ensureOpen()` first: if the database is closed, that's the most useful thing to tell the
  caller, more useful than "your key is invalid". A test locks this order in.
- `get`: `Buffer.from(stored)` returns a **copy**. Returning `stored` itself would let a caller's
  `result.fill(0)` wipe the value inside the database.
- `set`: `Buffer.from(value)` stores a **copy**, so a caller changing their Buffer after `set()`
  can't silently change stored data. The key is safe already: `mapKey` produces a new string.
- `delete`: `Map.delete` already returns whether the key existed, exactly the ADR decision.
- `close`: the early return makes it **idempotent** (closing twice is harmless). `clear()` frees
  the memory, which also means reopening starts empty. That is the limitation Stage 2 removes.

### File 4: `index.ts`

**Why we need it.** It is the package's front door. Other packages import `@kvdb/engine` and get
only what this file exports. Anything not listed (`validateKey`, `mapKey`) stays internal and can
change freely; anything listed is a promise to the server and the CLI.

```ts
export { KV } from "./kv.js";
export { MAX_KEY_SIZE, MAX_VALUE_SIZE } from "./limits.js";
export {
  KVError,
  InvalidKeyError,
  ValueTooLargeError,
  DatabaseClosedError,
  type KVErrorCode,
} from "./errors.js";
```

- `type KVErrorCode`: marks a type-only export, which disappears from the compiled JavaScript.
  The `verbatimModuleSyntax` setting requires saying so explicitly.

### The tests: `test/kv.test.ts`

| Group            | What it proves                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------- |
| get / set        | Basics, overwriting, missing key, a **different Buffer with the same bytes** finds the key, empty value |
| delete           | Returns `true` then `false`, and the key is really gone                                                 |
| buffer ownership | Changing Buffers after `set` or after `get` can't corrupt stored data                                   |
| binary keys      | `[0x00]` and `[0x00, 0xff]` are different keys; all 256 byte values work                                |
| limits           | Exactly at the limit works; **one byte over** fails; non-Buffer arguments throw `TypeError`             |
| errors           | `code`, `name` and `instanceof` work through the class hierarchy                                        |
| close            | Everything rejects afterwards; closing twice is fine; the closed error wins over validation             |
| async contract   | Errors always arrive as rejected promises, never thrown synchronously                                   |

Two habits worth keeping:

- `beforeEach` / `afterEach` give each test a fresh database, so tests can't affect each other.
- `await expect(promise).rejects.toThrow(Class)` is how async errors are tested. Forgetting the
  `await` makes the test pass without checking anything, and the `no-floating-promises` lint rule
  catches that.

<div class="page-break"></div>

## Code review: round 1 (my version)

Result when first submitted: the test file **could not load** (0 tests ran). After the syntax fix:
**21 / 22 passing**.

| #   | File           | Severity    | Finding                                                                                 | Status |
| --- | -------------- | ----------- | --------------------------------------------------------------------------------------- | ------ |
| 1   | `kv.ts:25`     | Blocker     | `====` is not an operator; the file didn't parse                                        | Fixed  |
| 2   | `limits.ts:14` | Bug         | Empty values are rejected, which contradicts ADR-0004; fails "stores an empty value"    | Fixed  |
| 3   | `errors.ts`    | Design      | Errors are declared as `const X = class extends KVError`                                | Fixed  |
| 4   | `kv.ts:22`     | Consistency | `get` checks `#closed` inline instead of calling `#ensureOpen()` like the other methods | Fixed  |
| 5   | all            | Style       | Files not Prettier-formatted, so `pnpm check` fails                                     | Fixed  |

All five were fixed by the mentor on request. Result after the fixes: **23 / 23 tests passing** and
`pnpm check` fully green.

### What was wrong and how it was fixed

**#1: `====` in `get` (blocker).** JavaScript has `==` and `===`, but no `====`. The file could not
be parsed, so the test file failed to load and **zero** tests ran. Fix: `===`.

**#2: empty values rejected (bug).** `validateValue` had an extra line:

```ts
if (value.length === 0) throw new ValueTooLargeError("value must be non empty");
```

Two problems in one line:

1. It breaks the ADR-0004 decision that an empty value is valid ("this key exists and holds
   nothing"). An empty _key_ is invalid; an empty _value_ is not.
2. Even if the rule were wanted, `ValueTooLargeError` would be the wrong class: an empty value is
   not too large. Error classes and codes are a contract, so a wrong class sends clients the
   wrong code (`VALUE_TOO_LARGE`).

Fix: the line was deleted. Lesson: the key and value validators look alike, and copying one into
the other brought a rule that only applies to keys.

**#3: errors declared as `const X = class extends KVError` (design).** In TypeScript,
`class X {}` creates **two** things: a value (the constructor, usable with `new` and `instanceof`)
and a **type** (usable in annotations). `const X = class {}` creates only the value. The tests
passed because they only use the errors as values, but any caller writing

```ts
function handle(e: InvalidKeyError) {}
```

gets `'InvalidKeyError' refers to a value, but is being used as a type here`. The server in
Stage 5 would hit exactly this. Fix: changed to `export class X extends KVError`. A new test,
"error classes as types", uses all three classes as types, so the typecheck fails if this pattern
ever comes back (verified by temporarily reintroducing it).

**#4: `get` checked `#closed` inline (consistency).** The behaviour was identical, but `get`
duplicated the check instead of calling `#ensureOpen()` like `set` and `delete`. If Stage 2 adds
more to `#ensureOpen()`, `get` would silently skip it. Rule: one rule, one place. Fix: `get` now
calls `this.#ensureOpen()`.

**#5: formatting.** Fixed with `pnpm format`.

### Lessons for next time

- `pnpm check` is the definition of "done", not a single test run.
- When two functions look alike, check each line still belongs after copying.
- In TypeScript, prefer `class X` declarations: they give you both a value and a type.

## Problems hit and lessons

| Problem                                                                         | Lesson                                                                                                                                                    |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The editor showed "Type 'boolean' is not assignable to type 'Buffer'" on `====` | When a type error looks nonsensical, check the **syntax** first. The parser recovered from `====` in a strange way, and the type error was a side effect. |
| "All tests pass" was reported, but the test file couldn't load                  | Vitest strips types without checking them, and an earlier passing run can be out of date. `pnpm check` (format, lint, typecheck, tests) is the real gate. |

## Questions and answers

**Q1.1 — (Answered)** _"Why is your API async when the data is in a Map? Isn't that slower?"_
Follow-up: _"Fine. What's the actual cost of an `await` on a value that's already available?"_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

The API is a contract that had to survive Stage 2, where every operation does disk I/O, and
disk I/O in Node is asynchronous. A synchronous API would have forced either a breaking change
later or blocking file calls that freeze the event loop (one slow `fsync` would stall every
client). A second benefit: inside an `async` function a `throw` becomes a rejected promise, so
errors always arrive the same way.

**The cost**, measured on this machine: awaiting an async function whose value is already
available takes about **47 ns**, against about **5 ns** for a plain function call. So roughly
40 ns extra per call: one trip through the microtask queue. A network round trip is about
100,000 ns and an `fsync` about 1,000,000 ns, so it is noise.

**Q1.2 — (Answered)** _"What happens if you store your data in a `Map<Buffer, Buffer>`? Try it:
`set` a key, then `get` it with a different Buffer containing the same bytes."_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

A `Map` compares object keys **by reference**: are these the same object in memory? Two
Buffers with the same bytes are different objects, so after `set(Buffer.from("a"), …)`,
`get(Buffer.from("a"))` misses. Every lookup with a new Buffer fails.

The fix is to turn the key into a string, because strings are compared by content:

- `"utf8"` is **wrong**: byte sequences that aren't valid UTF-8 all decode to the replacement
  character U+FFFD. `[0xff]` and `[0xfe]` both become `"\uFFFD"`, so two different keys
  collide and silently overwrite each other.
- `"hex"` is correct, but doubles the size of every key in memory.
- `"latin1"` maps each byte value 0–255 to exactly one character: lossless and the same length.
  That's why we use it.

**Q1.3 — (Answered)** _"You picked copy-in and copy-out. Show me a case where copy-in alone is not
enough, and tell me what copy-out costs per call."_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

Copy-in only protects against the caller changing what they **passed to** `set()`. If `get()`
returned the stored Buffer itself:

```ts
const v = await db.get(k);
v.fill(0); // wipes the value INSIDE the database
await db.get(k); // now returns zeros
```

Copy-out prevents this by returning a new Buffer each time.

**The cost** is one allocation plus a memory copy per `get`, proportional to the value size.
Measured on this machine: about **0.12 µs** for 100 bytes, **2 µs** for 4 KiB, and **313 µs** for
1 MiB. Small for typical values, noticeable for large ones. In Stage 2 the cost disappears: see
Q1.4.

**Q1.4 — (Answered)** _"Bonus: `get` copies the value out today. In Stage 2, values come from disk. Which copy becomes unnecessary, and why?"_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

**Copy-out disappears completely.** `get` now allocates a brand-new Buffer and reads the value
from disk into it. Nothing else holds a reference to that Buffer, so the caller can do anything
with it without affecting the database.

**Copy-in becomes part of encoding.** `encodeRecord` copies the key and value bytes into the
record Buffer synchronously, before any `await`, so a caller changing their Buffers afterwards
can't affect what's written. The bytes are still copied once, but as part of building the
record, not as a separate defensive step.

<div class="page-break"></div>

# 5. Stage 2 — Append-only log

**Status:** Done (16 Dec 2026). 52 / 52 tests, `pnpm check` green. Questions answered with model
answers.

## Goal

Make the data survive a restart. `set` and `delete` write to a file on disk; `open` reads the file
back and rebuilds the index. The public API from Stage 1 does not change, and all 23 Stage 1 tests
must still pass.

## Concepts

### 1. The append-only log

Every `set` and `delete` **adds a record to the end of one file**. Nothing is ever overwritten.
If a key is set three times, the file holds three records; the **last one wins**.

```
offset 0   [SET  "user:1" = "Ann"]
offset 27  [SET  "user:2" = "Bob"]
offset 54  [SET  "user:1" = "Anna"]    <- the current value of user:1
offset 82  [DEL  "user:2"]              <- user:2 no longer exists
```

**Why append-only?**

- **Speed.** Writing at the end of a file is the fastest thing a disk can do: no seeking, and the
  operating system can batch the writes.
- **Crash safety.** An overwrite that's interrupted leaves a record half old, half new: garbage
  with no way to tell. An interrupted append can only damage the **last** record, which is easy to
  detect (Stage 3).
- **Simplicity.** One write path, no free-space management.

**The cost:** the file grows forever, even if you keep overwriting one key. Reclaiming that space
is **compaction**, which is Stage 4.

### 2. The index (Bitcask calls it the "keydir")

Scanning the whole file on every `get` would be hopeless. So memory holds a hash map:

```
key  ->  { offset, valueSize }
"user:1" -> { offset: 54, valueSize: 4 }
```

- `get` = one hash lookup + **one positioned disk read** of exactly `valueSize` bytes.
- `set` = append the record, then point the index at the new offset.
- `delete` = append a tombstone (below), then remove the key from the index.
- `open` = **read the whole file from the start** and replay every record into the index. The
  file is the truth; the index is a cache rebuilt from it.

This is why ADR-0003 says every key must fit in RAM: the index holds every key.

### 3. Deletes are tombstones

You can't remove something from an append-only file, so a delete **appends a record that says
"this key is deleted"**: a tombstone. When `open` replays the file and meets a tombstone, it
removes the key from the index.

**A trap from our own Stage 1 decision:** empty values are allowed. So "value length 0" can't mean
"deleted", or `set(k, empty)` would turn into a delete after a restart. A tombstone needs its own
marker.

### 4. Binary record format

Each record is a fixed-size **header** followed by the key and value bytes:

```
| crc32 | type | keyLen | valLen | key bytes | value bytes |
|  4 B  |  1 B |  2 B   |  4 B   |  keyLen   |   valLen    |
```

- `type`: 1 = SET, 2 = DELETE (the tombstone marker).
- `keyLen` as `u16` (max 65,535) covers the 1 KiB key limit; `valLen` as `u32` covers 1 MiB.
- **Endianness:** multi-byte numbers can be stored lowest byte first (little-endian) or highest
  byte first (big-endian). Either works if you are consistent; little-endian matches x86 and ARM.
  `Buffer` has `writeUInt32LE`, `readUInt16LE`, and so on.
- **Why binary, not JSON lines?** Values are arbitrary bytes (ADR-0002), so text would need
  escaping or base64. Fixed-width lengths also mean you know exactly how many bytes to read next.

### 5. Checksums (CRC32)

A **CRC32** is a 4-byte fingerprint of the record's bytes. When reading, recompute it and compare:
if it differs, the record is damaged (a torn write from a crash, or a flipped bit on disk).

- The CRC covers **everything after the CRC field**: type, lengths, key and value.
- Stage 2 uses it to **detect** damage; Stage 3 decides what to do about it.
- Known answer for testing: the CRC32 of the ASCII text `123456789` is `cbf43926`. Every correct
  implementation must produce it.

### 6. Durability: `write` is not `fsync`

When `write()` returns, the data is usually only in the **operating system's memory** (the page
cache). If the power fails now, it is lost. `fsync()` forces it onto the physical device, and
only then is the write **durable**.

| Policy            | What happens                             | Cost                        | Data lost on power failure |
| ----------------- | ---------------------------------------- | --------------------------- | -------------------------- |
| fsync every write | `set` returns only after `fsync`         | Slow: ~0.1–10 ms per write  | Nothing acknowledged       |
| Group commit      | Collect writes for a few ms, one `fsync` | Fast and safe, more complex | Nothing acknowledged       |
| Never fsync       | Let the OS flush when it likes           | Fastest                     | Up to ~30 s of writes      |

This is the heart of interview question Q0.6.

### 7. Concurrency in Node

Node runs your JavaScript on one thread, but I/O is asynchronous. Two `set()` calls can both be
"in flight" at once:

```ts
db.set(a, x); // both start before either finishes
db.set(b, y);
```

If both read "end of file = 100" and write there, one record overwrites the other. Writes must get
their offsets **in order**: through a write queue, or by reserving the offset synchronously
before any `await`.

### 8. What happens to the copies from Stage 1

`get` will read the value from disk into a **fresh** Buffer. Nobody else holds a reference to it,
so the copy-out from Stage 1 becomes unnecessary (the answer to the Stage 1 bonus question).
Copy-in is also unnecessary once the bytes are written to the file.

## Decisions made

Decided 16 Dec 2026, recorded in full in ADR-0005.

| #   | Question       | Decision                                                                     |
| --- | -------------- | ---------------------------------------------------------------------------- |
| 1   | Record header  | crc32 (4 B), type (1 B), keyLen (u16), valLen (u32): 11 bytes, little-endian |
| 2   | Tombstones     | Type byte: 1 = SET, 2 = DELETE                                               |
| 3   | Checksum       | Own table-based CRC32, tested against `zlib.crc32` and `cbf43926`            |
| 4   | Durability     | Option `sync`: `"always"` (default) or `"none"`; group commit in Stage 7     |
| 5   | Write ordering | Promise-chain write queue                                                    |
| 6   | Index contents | `key -> { valueOffset, valueSize }`; values stay on disk                     |

Mentor defaults for the smaller choices: one file `000001.log` opened in append mode; any damage
found by `open` rejects with `CorruptionError` (Stage 3 replaces this with recovery); a failed
write or `fsync` makes the database refuse further writes with `StorageError`.

## Code walkthrough

The reference code for every file, with the reasoning behind it. Build order: `errors.ts` →
`crc32.ts` → `record.ts` → `io.ts` → `kv.ts` → `index.ts`, because each file uses the ones before
it. `limits.ts` does not change.

| File            | New or changed | Purpose                                                     |
| --------------- | -------------- | ----------------------------------------------------------- |
| `src/errors.ts` | Changed        | Two new errors: `CorruptionError`, `StorageError`           |
| `src/crc32.ts`  | New            | Our own CRC-32 checksum                                     |
| `src/record.ts` | New            | The on-disk record format: encode a record, decode a header |
| `src/io.ts`     | New            | Read and write helpers that handle partial reads and writes |
| `src/kv.ts`     | Rewritten      | The engine, now backed by the log file                      |
| `src/index.ts`  | Changed        | Exports the new errors and the `KVOptions` type             |

### File 1: `errors.ts` (changed)

**Why.** Stage 2 adds two new ways to fail: the file on disk is damaged, or the disk itself
refuses a write. Both need their own class and code, so the server can report them precisely.

```ts
export type KVErrorCode =
  "INVALID_KEY" | "VALUE_TOO_LARGE" | "DB_CLOSED" | "CORRUPTED" | "STORAGE_FAILED";

export class KVError extends Error {
  readonly code: KVErrorCode;
  constructor(code: KVErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

export class InvalidKeyError extends KVError {
  constructor(message: string) {
    super("INVALID_KEY", message);
  }
}

export class ValueTooLargeError extends KVError {
  constructor(message: string) {
    super("VALUE_TOO_LARGE", message);
  }
}

export class DatabaseClosedError extends KVError {
  constructor() {
    super("DB_CLOSED", "Database is closed");
  }
}

/** The log file contains bytes that are not a valid record. */
export class CorruptionError extends KVError {
  constructor(message: string) {
    super("CORRUPTED", message);
  }
}

/** A write or fsync failed. The database refuses further writes; `cause` holds the OS error. */
export class StorageError extends KVError {
  constructor(message: string, cause: unknown) {
    super("STORAGE_FAILED", message, { cause });
  }
}
```

**What changed**

- Two new codes in the union: `"CORRUPTED"` and `"STORAGE_FAILED"`.
- `KVError` takes an optional third argument, `options?: ErrorOptions`, and passes it to `Error`.
  This is how JavaScript attaches a **cause**: the original error that led to this one.
- `CorruptionError`: the log contains bytes that aren't a valid record (bad checksum, impossible
  length, cut-off record). In Stage 2, `open` rejects with it; Stage 3 will recover instead.
- `StorageError`: a write or `fsync` failed (disk full, disk removed, permissions). It keeps the
  operating system's error as `cause`, so `err.cause.code` still says, for example, `"ENOSPC"`
  (no space left).

### File 2: `crc32.ts` (new)

**Why.** Every record carries a checksum. When reading a record back, we recompute it: if it
doesn't match, the record was damaged by a crash mid-write or by the disk. You chose to write it
yourself (ADR-0005).

```ts
/**
 * CRC-32 (the IEEE variant used by zip, gzip and PNG).
 *
 * The slow way processes one bit at a time. The table stores the result of those 8 bit-steps for
 * every possible byte value, so the main loop needs only one table lookup per byte.
 */
const POLYNOMIAL = 0xedb88320; // the standard 0x04C11DB7 with its bits reversed

const TABLE = buildTable();

function buildTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let bit = 0; bit < 8; bit++) {
      c = c & 1 ? POLYNOMIAL ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
}

/**
 * Returns the CRC-32 of `data`.
 * To checksum several buffers as if they were one, pass the previous result:
 * crc32(b, crc32(a)) === crc32(a followed by b).
 */
export function crc32(data: Uint8Array, previous = 0): number {
  let crc = (previous ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i++) {
    crc = TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
```

**How CRC-32 works, in plain words**

- Think of the data as one enormous binary number. CRC divides it by a fixed number (the
  **polynomial**) using a special kind of arithmetic where adding and subtracting are both XOR
  (`^`), so there are no carries. The **remainder** of that division is the checksum.
- Any small change to the data (one flipped bit, a few bytes cut off) changes the remainder.
  That's why it's good at catching damage. It is **not** a security hash: anyone can craft data
  with a chosen CRC.

**Line by line**

- `POLYNOMIAL = 0xedb88320`: the standard CRC-32 divisor `0x04C11DB7`, written with its bits in
  reverse order because this version processes the lowest bit of each byte first.
- `buildTable()`: the slow method handles one **bit** per step: if the lowest bit is 1, shift right
  and XOR with the polynomial; otherwise just shift. The table stores the result of 8 such steps
  for each of the 256 possible byte values, computed once when the module loads. Afterwards each
  byte costs **one table lookup** instead of 8 steps.
- `Uint32Array`: a typed array of unsigned 32-bit numbers. Compact and fast.
- `>>>` vs `>>`: JavaScript's bit operators work on **signed** 32-bit numbers. `>>` copies the sign
  bit in from the left; `>>>` fills with zeros, which is what CRC needs. `x >>> 0` is the idiom to
  turn a result back into an unsigned number (otherwise values above `0x7fffffff` come out
  negative).
- `crc = (previous ^ 0xffffffff)` at the start and `^ 0xffffffff` at the end: the standard defines
  this "invert in and out" step. Without it, leading zero bytes wouldn't change the checksum.
- `TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)`: mix the next byte into the low 8 bits, look up
  the table, and combine with the remaining bits. The `!` tells TypeScript the index is in range
  (`noUncheckedIndexedAccess` would otherwise type it as `number | undefined`).
- The `previous` parameter: lets us checksum the header and the body **separately**, as if they
  were one buffer, without copying them together. `record.ts` uses this.

**How it's tested:** the standard check value `crc32("123456789") = 0xCBF43926`; agreement with
Node's built-in `zlib.crc32` on 200 random inputs; continuing across buffers; one flipped bit
changes the result.

### File 3: `record.ts` (new)

**Why.** This file **is** the file format. Everything that turns bytes into records or records
into bytes lives here, in one place. If the format changes later (for example to add TTL), this
is the only file that needs to know.

```ts
import { crc32 } from "./crc32.js";
import { CorruptionError } from "./errors.js";
import { MAX_KEY_SIZE, MAX_VALUE_SIZE } from "./limits.js";

/*
 * On-disk record layout (numbers are little-endian), see ADR-0005:
 *
 * | crc32 | type | keyLen | valLen | key bytes | value bytes |
 * |  4 B  |  1 B |  u16   |  u32   |  keyLen   |   valLen    |
 *
 * The CRC covers every byte after the CRC field.
 */
const CRC_OFFSET = 0;
const TYPE_OFFSET = 4;
const KEY_LENGTH_OFFSET = 5;
const VALUE_LENGTH_OFFSET = 7;
export const HEADER_SIZE = 11;

export const RecordType = {
  Set: 1,
  Delete: 2,
} as const;
export type RecordType = (typeof RecordType)[keyof typeof RecordType];

export interface RecordHeader {
  crc: number;
  type: RecordType;
  keyLength: number;
  valueLength: number;
}

/** Builds one complete record, ready to append to the log. */
export function encodeRecord(type: RecordType, key: Buffer, value: Buffer): Buffer {
  // allocUnsafe skips zero-filling the memory. Safe here: every byte is written below.
  const record = Buffer.allocUnsafe(HEADER_SIZE + key.length + value.length);
  record.writeUInt8(type, TYPE_OFFSET);
  record.writeUInt16LE(key.length, KEY_LENGTH_OFFSET);
  record.writeUInt32LE(value.length, VALUE_LENGTH_OFFSET);
  key.copy(record, HEADER_SIZE);
  value.copy(record, HEADER_SIZE + key.length);
  // Last: the CRC of everything after the CRC field.
  record.writeUInt32LE(crc32(record.subarray(TYPE_OFFSET)), CRC_OFFSET);
  return record;
}

/**
 * Reads a header and checks that it makes sense. `position` is only for error messages.
 * A damaged length field could make us allocate gigabytes, so lengths are checked against the
 * limits before anything else is read.
 */
export function decodeHeader(header: Buffer, position: number): RecordHeader {
  const crc = header.readUInt32LE(CRC_OFFSET);
  const type = header.readUInt8(TYPE_OFFSET);
  const keyLength = header.readUInt16LE(KEY_LENGTH_OFFSET);
  const valueLength = header.readUInt32LE(VALUE_LENGTH_OFFSET);

  if (type !== RecordType.Set && type !== RecordType.Delete) {
    throw new CorruptionError(`unknown record type ${type} at offset ${position}`);
  }
  if (keyLength === 0 || keyLength > MAX_KEY_SIZE) {
    throw new CorruptionError(`impossible key length ${keyLength} at offset ${position}`);
  }
  if (valueLength > MAX_VALUE_SIZE || (type === RecordType.Delete && valueLength !== 0)) {
    throw new CorruptionError(`impossible value length ${valueLength} at offset ${position}`);
  }
  return { crc, type, keyLength, valueLength };
}

/** The CRC that a record with this header and body (key + value bytes) should have. */
export function expectedCrc(header: Buffer, body: Buffer): number {
  return crc32(body, crc32(header.subarray(TYPE_OFFSET, HEADER_SIZE)));
}
```

**Line by line**

- **The offset constants** (`CRC_OFFSET = 0`, `TYPE_OFFSET = 4`, …): named positions instead of
  magic numbers scattered through the code. `HEADER_SIZE = 11` is exported because `kv.ts` needs
  it to work out where a value starts.
- **`RecordType` as a `const` object** instead of a TypeScript `enum`: `as const` makes the values
  exactly `1` and `2`. The line `type RecordType = (typeof RecordType)[keyof typeof RecordType]`
  creates a type that is `1 | 2`. Using the same name for the value and the type is a common
  pattern. Plain objects work everywhere, including tools that strip types without compiling them.
- **`encodeRecord`**
  - `Buffer.allocUnsafe(size)`: allocates memory **without** zero-filling it, so it may contain old
    data from elsewhere in the process. It's faster, and safe **only** because every single byte
    is written below. If any byte were skipped, old memory could leak into the file.
  - `writeUInt8` / `writeUInt16LE` / `writeUInt32LE`: write a number of 1, 2 or 4 bytes at a given
    position. `LE` = little-endian (lowest byte first), as decided in ADR-0005.
  - `key.copy(record, HEADER_SIZE)`: copies the key bytes into the record. **This is now our
    copy-in**: once the record is built, the caller's Buffers no longer matter.
  - The CRC is written **last**, because it covers all the other bytes:
    `record.subarray(TYPE_OFFSET)` is a view of everything after the CRC field (no copy).
- **`decodeHeader`**
  - Reads the four fields back with the matching `read…LE` methods.
  - **Checks them before trusting them.** If a crash or the disk damaged a length field, it could
    say "this value is 4 GiB", and we would try to allocate 4 GiB. So: the type must be 1 or 2,
    the key length must be 1–1024, the value length at most 1 MiB, and a tombstone must have no
    value. Anything else is a `CorruptionError`.
  - `position` is only used in messages ("checksum mismatch at offset 4096"), which makes damaged
    files much easier to debug.
- **`expectedCrc`**: computes the checksum the record **should** have: the CRC of the header after
  the CRC field, continued over the body. `loadIndex` compares it with the stored one.

### File 4: `io.ts` (new)

**Why.** Node's `read` and `write` are allowed to do **less** than you asked: read 100 bytes and
you might get 60. It's rare with local files, but when it happens, code that ignores it reads
half a record or writes half a record, and the file is silently broken. These two helpers loop
until the job is fully done.

```ts
import type { FileHandle } from "node:fs/promises";
import { CorruptionError } from "./errors.js";

/**
 * Fills `target` with bytes from `file`, starting at `position`.
 * One read may return fewer bytes than asked for, so keep reading until `target` is full.
 */
export async function readExactly(
  file: FileHandle,
  target: Buffer,
  position: number,
): Promise<void> {
  let done = 0;
  while (done < target.length) {
    const { bytesRead } = await file.read(target, done, target.length - done, position + done);
    if (bytesRead === 0) {
      throw new CorruptionError(`unexpected end of file at offset ${position + done}`);
    }
    done += bytesRead;
  }
}

/**
 * Writes all of `data` to the end of `file` (which is opened in append mode).
 * One write may write fewer bytes than asked for, so keep writing until everything is written.
 */
export async function writeAll(file: FileHandle, data: Buffer): Promise<void> {
  let done = 0;
  while (done < data.length) {
    const { bytesWritten } = await file.write(data, done, data.length - done);
    done += bytesWritten;
  }
}
```

**Line by line**

- `import type { FileHandle }`: imports only the type (it disappears from the compiled code). A
  `FileHandle` is Node's object for an open file, from `fs/promises`.
- `readExactly(file, target, position)`
  - `file.read(buffer, offsetInBuffer, length, positionInFile)`: a **positioned** read (`pread` in
    C). It reads from a given place in the file without moving any shared "current position", so
    several reads can happen at once safely.
  - Each loop continues where the last read stopped: `done` bytes into `target`, at
    `position + done` in the file.
  - `bytesRead === 0` means the end of the file came first: the file is shorter than the index
    believes. That's a `CorruptionError`; without this check the loop would spin forever.
- `writeAll(file, data)`
  - `file.write(buffer, offset, length)` with **no position**: in append mode (`"a+"`), the
    operating system always writes at the end of the file.
  - Loops until every byte is written, for the same reason as above.

### File 5: `kv.ts` (rewritten)

**Why.** Same public API as Stage 1, but now every change is written to the log first, and the
index points into the file.

```ts
import { mkdir, open as openFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { CorruptionError, DatabaseClosedError, StorageError } from "./errors.js";
import { readExactly, writeAll } from "./io.js";
import { validateKey, validateValue } from "./limits.js";
import { HEADER_SIZE, RecordType, decodeHeader, encodeRecord, expectedCrc } from "./record.js";

/** The single log file. Numbered so Stage 4 can add more segment files. */
const LOG_FILE = "000001.log";

export type SyncMode = "always" | "none";

export interface KVOptions {
  /** "always" (default): fsync before each write resolves. "none": let the OS decide. */
  sync?: SyncMode;
}

/** Where a key's current value lives in the log. */
interface IndexEntry {
  valueOffset: number;
  valueSize: number;
}

function mapKey(key: Buffer): string {
  return key.toString("latin1");
}

/**
 * A key-value store backed by an append-only log file (ADR-0003, ADR-0005).
 * The log is the truth; the in-memory index is rebuilt from it by `open`.
 */
export class KV {
  readonly #dir: string;
  readonly #file: FileHandle;
  readonly #sync: SyncMode;
  readonly #index: Map<string, IndexEntry>;
  /** Byte offset where the next record goes (= the file's size). */
  #end: number;
  /** Writes run one at a time: each one waits for this promise. */
  #queue: Promise<unknown> = Promise.resolve();
  /** Set when a write or fsync fails. After that, every write is refused. */
  #failure: StorageError | undefined;
  #closed = false;

  private constructor(
    dir: string,
    file: FileHandle,
    sync: SyncMode,
    index: Map<string, IndexEntry>,
    end: number,
  ) {
    this.#dir = dir;
    this.#file = file;
    this.#sync = sync;
    this.#index = index;
    this.#end = end;
  }

  /** Opens the database in `dir` (creating it if needed) and rebuilds the index from the log. */
  static async open(dir: string, options: KVOptions = {}): Promise<KV> {
    await mkdir(dir, { recursive: true });
    // "a+": we can read anywhere, and every write goes to the end. Creates the file if missing.
    const file = await openFile(path.join(dir, LOG_FILE), "a+");
    try {
      const { index, end } = await loadIndex(file);
      return new KV(dir, file, options.sync ?? "always", index, end);
    } catch (err) {
      await file.close(); // don't leak the open file if loading fails
      throw err;
    }
  }

  get dir(): string {
    return this.#dir;
  }

  async get(key: Buffer): Promise<Buffer | undefined> {
    this.#ensureOpen();
    validateKey(key);
    const entry = this.#index.get(mapKey(key));
    if (entry === undefined) return undefined;
    // A fresh Buffer nobody else holds, so no copy-out is needed any more.
    const value = Buffer.alloc(entry.valueSize);
    await readExactly(this.#file, value, entry.valueOffset);
    return value;
  }

  async set(key: Buffer, value: Buffer): Promise<void> {
    this.#ensureOpen();
    validateKey(key);
    validateValue(value);
    // Take everything we need from the caller's Buffers NOW, before any await.
    // If they change their Buffers later, it can't affect what we store.
    const k = mapKey(key);
    const record = encodeRecord(RecordType.Set, key, value);
    const valueStart = HEADER_SIZE + key.length;
    const valueSize = value.length;

    await this.#enqueue(async () => {
      const offset = await this.#append(record);
      this.#index.set(k, { valueOffset: offset + valueStart, valueSize });
    });
  }

  async delete(key: Buffer): Promise<boolean> {
    this.#ensureOpen();
    validateKey(key);
    const k = mapKey(key);
    const tombstone = encodeRecord(RecordType.Delete, key, Buffer.alloc(0));

    return this.#enqueue(async () => {
      // Checked inside the queue, so any set() queued before us has already happened.
      if (!this.#index.has(k)) return false;
      await this.#append(tombstone);
      this.#index.delete(k);
      return true;
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#queue; // let writes that were already queued finish
    await this.#file.close();
  }

  #ensureOpen(): void {
    if (this.#closed) throw new DatabaseClosedError();
  }

  /** Runs `task` after every task queued before it has finished. */
  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(task);
    // The next task waits for this one whether it succeeds or fails.
    this.#queue = result.catch(() => undefined);
    return result;
  }

  /** Appends one record (and fsyncs, if configured). Returns the offset it was written at. */
  async #append(record: Buffer): Promise<number> {
    if (this.#failure) throw this.#failure;
    const offset = this.#end;
    try {
      await writeAll(this.#file, record);
      if (this.#sync === "always") await this.#file.sync();
    } catch (err) {
      // The end of the file is now unknown, and a failed fsync can't safely be retried.
      this.#failure = new StorageError("write failed; database is read-only until reopened", err);
      throw this.#failure;
    }
    this.#end += record.length;
    return offset;
  }
}

/** Reads the whole log from the start and replays every record into a new index. */
async function loadIndex(
  file: FileHandle,
): Promise<{ index: Map<string, IndexEntry>; end: number }> {
  const { size } = await file.stat();
  const index = new Map<string, IndexEntry>();
  const header = Buffer.alloc(HEADER_SIZE);
  let offset = 0;

  while (offset < size) {
    if (size - offset < HEADER_SIZE) {
      throw new CorruptionError(`truncated record header at offset ${offset}`);
    }
    await readExactly(file, header, offset);
    const { crc, type, keyLength, valueLength } = decodeHeader(header, offset);

    const recordSize = HEADER_SIZE + keyLength + valueLength;
    if (offset + recordSize > size) {
      throw new CorruptionError(`truncated record at offset ${offset}`);
    }
    const body = Buffer.alloc(keyLength + valueLength);
    await readExactly(file, body, offset + HEADER_SIZE);
    if (expectedCrc(header, body) !== crc) {
      throw new CorruptionError(`checksum mismatch at offset ${offset}`);
    }

    const k = mapKey(body.subarray(0, keyLength));
    if (type === RecordType.Set) {
      index.set(k, { valueOffset: offset + HEADER_SIZE + keyLength, valueSize: valueLength });
    } else {
      index.delete(k);
    }
    offset += recordSize;
  }
  return { index, end: size };
}
```

**The new fields**

| Field      | What it holds                                                                      |
| ---------- | ---------------------------------------------------------------------------------- |
| `#file`    | The open log file                                                                  |
| `#sync`    | `"always"` or `"none"`: whether each write waits for `fsync`                       |
| `#index`   | `key -> { valueOffset, valueSize }`. Replaces Stage 1's `#data` map of values      |
| `#end`     | Where the next record will start (the file size). Tells each record its own offset |
| `#queue`   | The promise every new write waits for: the write queue (ADR-0005)                  |
| `#failure` | Set after a failed write or `fsync`; from then on every write is refused           |

**`open(dir, options)`**

1. `mkdir(dir, { recursive: true })`: creates the folder, and does nothing if it already exists.
2. `openFile(path, "a+")`: `a` = **append**: the OS puts every write at the end of the file, even
   if our own offset tracking were wrong. `+` = we can also read. The file is created if missing.
3. `loadIndex(file)` replays the log (below).
4. `try / catch` with `file.close()`: if loading fails (a damaged file), close the file before
   passing the error on. Otherwise every failed `open` would leak an open file, and on Windows the
   file stays locked.
5. `options.sync ?? "always"`: `??` uses the right side only when the left is `undefined` or
   `null`. The safe mode is the default; you have to ask for the fast one.

**`get(key)`**

- Looks up the index. Missing → `undefined`, without touching the disk.
- Otherwise allocates a Buffer of exactly `valueSize` bytes and reads them from `valueOffset`.
- **No copy-out any more:** this Buffer is brand new, and nothing else refers to it. The caller can
  do anything with it.
- Reads don't go through the queue: they don't change anything, so they can run at the same time
  as each other and as writes. A `get` sees the last write that **finished**.

**`set(key, value)`**: two halves, before and inside the queue

- **Before the queue** (runs immediately, before any `await`):
  - validation, so bad input fails at once;
  - `const k = mapKey(key)` and `encodeRecord(...)`: everything needed from the caller's Buffers is
    taken **now**. If we waited until our turn in the queue, the caller might have changed their
    Buffers in the meantime. (A test does exactly that.)
  - `valueStart = HEADER_SIZE + key.length`: where the value will sit inside the record.
- **Inside the queue** (when it's our turn):
  - `#append(record)` writes the record and returns the offset it was written at.
  - **Only then** is the index updated, to `offset + valueStart`. If the write fails, the index is
    never changed, so it never points at data that isn't there.

**`delete(key)`**

- The tombstone is built before the queue, for the same reason as in `set`.
- The **existence check is inside the queue**. If `set(k)` was called just before, without being
  awaited, it is ahead of us in the queue, so by our turn the key exists, and the delete correctly
  returns `true`. Checking before the queue would wrongly answer `false`.
- A missing key returns `false` **without writing anything**: a tombstone for a key that doesn't
  exist would just waste space.

**`close()`**

- Marks the database closed first, so new calls are rejected.
- `await this.#queue`: writes that were **already queued** still finish. A caller who started a
  `set` and then closed doesn't lose it.
- Then closes the file.

**`#enqueue(task)`: the write queue in four lines**

- `this.#queue.then(task)`: `task` starts only when everything queued before it has finished.
- `this.#queue = result.catch(() => undefined)`: the next task waits for **this** one. The
  `.catch` matters: if this task fails, the queue must keep going. Without it, one failed write
  would make every later write fail with the same error.
- `return result`: the caller still gets **their own** result or error. The `.catch` only protects
  the queue.

**`#append(record)`**

- `if (this.#failure) throw this.#failure`: after one failed write, refuse all writes.
- `offset = this.#end`: the record's position, known before writing.
- `writeAll`, then `file.sync()` if `sync` is `"always"`. `sync()` is `fsync`: the promise
  resolves only once the data is on the physical device.
- **On failure**, record a `StorageError` and stop accepting writes. Why not retry?
  - After a failed **write**, part of the record may be in the file. We no longer know where the
    file ends, so `#end` and every future offset could be wrong.
  - After a failed **`fsync`**, Linux may already have thrown away the data it couldn't write, and
    a second `fsync` can then report success without it ever reaching disk. PostgreSQL lost data
    this way for years until it was found in 2018 ("fsyncgate").
  - The safe response is to stop. Reopening replays the file from disk, which is the truth.
- Only after success: `#end += record.length`.

**`loadIndex(file)`: rebuilding the index on `open`**

- `file.stat()` gives the file size. The loop walks from offset 0 to the end, one record at a time:
  1. Fewer than 11 bytes left → the header itself was cut off: `CorruptionError`.
  2. Read the header; `decodeHeader` checks it.
  3. The record would extend past the end of the file → cut off: `CorruptionError`.
  4. Read the body (key + value) and compare checksums. Mismatch → `CorruptionError`.
  5. SET → point the index at this value. DELETE → remove the key. Later records overwrite earlier
     ones, so after the loop the index holds each key's **latest** state.
- `body.subarray(0, keyLength)`: a view of the key bytes inside `body`, without copying.
- **Cost:** `open` reads the entire file, values included, just to check their CRCs. With 10 GB of
  data, opening takes as long as reading 10 GB (Q2.2). Stage 4 (compaction and hint files) fixes
  this.
- Every damage case is an error **for now**. Stage 3 changes this: a damaged **last** record is
  what a crash during a write leaves behind, and it can be cut off safely.

### File 6: `index.ts` (changed)

```ts
export { KV, type KVOptions, type SyncMode } from "./kv.js";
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
```

- Exports the two new errors so callers can catch them.
- `type KVOptions, type SyncMode`: type-only exports, so callers can write
  `const opts: KVOptions = { sync: "none" }`.
- Still **not** exported: `crc32`, `encodeRecord`, `readExactly`. They are internal details, free
  to change.

### The tests

| File                       | Tests | What it proves                                                                           |
| -------------------------- | ----- | ---------------------------------------------------------------------------------------- |
| `test/helpers.ts`          | —     | Temporary folders for each test, and the `b()` shortcut                                  |
| `test/kv.test.ts`          | 23    | All of Stage 1 still holds (now using a real folder)                                     |
| `test/crc32.test.ts`       | 5     | Standard check value, agreement with `zlib.crc32`, continuation, bit-flip detection      |
| `test/record.test.ts`      | 5     | The exact bytes of a record, tombstone layout, decoding, rejecting bad types and lengths |
| `test/persistence.test.ts` | 19    | Data survives `close` + `open`; file size per write; concurrent calls; damaged files     |

Two tests were checked by deliberately breaking the code:

- Removing the write queue makes "applies writes to the same key in call order" and "sees an
  earlier un-awaited set when deleting" fail.
- Reading the key **after** the `await` in `set` makes "is not affected by changing the Buffers
  before set() finishes" fail.

A test that still passes when the code is broken proves nothing, so this is worth doing for
important tests.

**Not tested yet:** the `StorageError` path (it needs a way to make the disk fail on purpose).
Stage 3's crash tests cover it.

## Code review: round 1 (my version)

Result when first submitted: **29 tests failing** and **11 typecheck errors**. `kv.ts` matched the
reference exactly; every problem was in the smaller files.

| #   | File           | Severity | Finding                                                                        | Status |
| --- | -------------- | -------- | ------------------------------------------------------------------------------ | ------ |
| 1   | `io.ts:17`     | Blocker  | Function named `writeall`; `kv.ts` imports `writeAll`, so every write fails    | Fixed  |
| 2   | `io.ts:9`      | Bug      | `byteRead` instead of `bytesRead`: the read loop silently stops after one read | Fixed  |
| 3   | `errors.ts:31` | Design   | `CorruptionError` requires a `cause` it never has (7 typecheck errors)         | Fixed  |
| 4   | `record.ts:11` | Blocker  | Constant spelled `TYPE_OFFSER`; line 66 uses `TYPE_OFFSET`                     | Fixed  |
| 5   | `io.ts:2`      | Lint     | `StorageError` imported but never used                                         | Fixed  |
| 6   | `index.ts:1`   | API      | `KVOptions` and `SyncMode` types are not exported                              | Fixed  |
| 7   | `record.ts:53` | Nit      | Message says "at position"; all others say "at offset"                         | Fixed  |
| 8   | 5 files        | Style    | Not Prettier-formatted                                                         | Fixed  |

All eight were fixed by the mentor on request: the typos renamed (`writeAll`, `bytesRead`,
`TYPE_OFFSET`), the required `cause` removed from `CorruptionError`, the unused import removed,
the option types exported, the message made consistent, and the files formatted. Result:
**52 / 52 tests passing**, `pnpm check` and the build green.

**Why #1 was interesting.** The missing function threw inside `#append`'s `try` block, so the
database caught it, recorded a `StorageError` and refused further writes: exactly the designed
response to a failing disk. The typo accidentally tested the failure path, and it worked.

**Why #2 is the most dangerous.** Destructuring a property that doesn't exist gives `undefined`.
`undefined === 0` is false, so no end-of-file error; `done += undefined` makes `done` equal `NaN`;
`NaN < target.length` is false, so the loop exits after one read. Because one read usually fills
the buffer, this would often appear to work, and occasionally return half a value with no error.
TypeScript caught it; plain JavaScript would not have.

**Hint for #3.** A "cause" is an _underlying_ error, like the OS error inside a `StorageError`.
When `loadIndex` finds a bad checksum, is there an underlying error? This is the second
copy-from-a-neighbour mistake (Stage 1: the empty-key check copied into `validateValue`).

**What was right:** `kv.ts` in full, including the subtle parts (`mapKey` before the `await` in
`set`; the existence check inside the queue in `delete`), `crc32.ts`, and the logic of `record.ts`.
Writing `0` into the CRC field before computing it (line 34) is unnecessary but harmless.

**Lesson.** All 11 typecheck errors were visible as red underlines in the editor before anything
ran. Keep `pnpm test:watch` running while typing, and treat `pnpm check` as the definition of done.

## Questions and answers

**Q2.1 — (Answered)** _"Why does the log only ever append? What would go wrong if `set` overwrote the
old record in place?"_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

**Speed:** appending is a sequential write, the fastest pattern for both hard disks and SSDs.
No seeking, and no need to manage free space inside the file.

**Crash safety:** an overwrite that is interrupted by a crash leaves a record that is part old,
part new. The old value is destroyed, the new one is incomplete, and there's no way to tell which
bytes are which. With append-only, an interrupted write can only damage the **last** record: every
older record, including the previous value of that key, is untouched, and the CRC detects the
torn tail.

**Practicality:** overwriting in place only works if the new value is exactly the same size as
the old one. Otherwise you need free-space management, like a B-tree's pages.

**The cost:** the file grows with every write, even when the same key is overwritten again and
again. Reclaiming that space is compaction (Stage 4).

**Q2.2 — (Answered)** _"Your database has 10 million keys. How long does `open()` take, and what
could you do about it?"_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

`open()` reads the **entire** log, values included, and replays every record. So start-up time
is roughly the log size divided by read speed, plus a cost per record.

- With 10 million keys and ~100-byte values, the log is at least ~1.2 GB, and more if keys were
  overwritten, since old versions are still in the file.
- Reading 1.2 GB at ~1 GB/s is a couple of seconds of raw I/O. But our loop does **two awaited
  reads per record**: over 20 million async reads, each costing tens of microseconds. That could
  mean **minutes**.

What to do about it:

1. **Read in large chunks** (e.g. 1 MiB at a time) and parse records from memory: far fewer
   system calls.
2. **Hint files** (Bitcask's answer): next to each data file, a small file holding only key,
   offset and size, so start-up never reads values.
3. **Compaction** (Stage 4): shrink the log to live data only.
4. **Snapshot the index** to disk periodically and replay only the records written after it.

**Q2.3 — (Answered)** _"Why can't a tombstone just be a record with an empty value?"_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

Because an empty value is **valid data** (ADR-0004): `set(k, empty)` means "k exists and holds
nothing", which is different from "k doesn't exist". If an empty value meant "deleted", the key
would be there before a restart and **gone after it**: `loadIndex` would treat the record as a
delete. The data would silently change just by reopening. (The test "keeps an empty value as a
value, not a delete" catches this.) So a tombstone has its own explicit type byte, 2 = DELETE,
covered by the CRC like every other field.

**Q2.4 — (Answered)** _"Your `get` reads only the value bytes, so it never re-checks the CRC. A bit
flips on disk after startup. What does the caller get?"_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

**Wrong data, silently.** `get` reads `valueSize` bytes at `valueOffset` and returns them
without checking anything. The CRC is only verified during `open()`. So the caller receives
corrupted bytes and no error.

Options:

1. **Verify on every read:** read the whole record (header, key and value) in `get` and check
   the CRC. The extra cost is reading the key bytes again plus computing the CRC, both small next
   to the disk read itself. RocksDB verifies checksums on reads by default.
2. **Background scrubbing:** periodically re-read and verify the whole file, and report damage
   before anyone reads it.
3. **Replication** (extra E6): keep copies elsewhere, so a damaged value can be repaired, not just
   detected.

This is part of Stage 3's design discussion.
