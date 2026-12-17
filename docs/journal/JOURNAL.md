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

| Stage | Title                      | Status      |
| ----- | -------------------------- | ----------- |
| 0     | Planning, tooling and CI   | **Done**    |
| 1     | Engine API (in-memory)     | **Done**    |
| 2     | Append-only log            | **Done**    |
| 3     | Crash recovery             | **Done**    |
| 4     | Segments and compaction    | **Done**    |
| 5     | TCP server and protocol    | Not started |
| 6     | CLI                        | Not started |
| 7     | Metrics and benchmarks     | Not started |
| 8     | Dashboard                  | Not started |
| 9     | Docker and CI hardening    | Not started |
| E1–E6 | Extras (TTL → replication) | Not started |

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

<div class="page-break"></div>

# 6. Stage 3 — Crash recovery

**Status:** Done (17 Dec 2026). 59 / 59 tests, `pnpm check` green. Questions answered with model
answers.

## Goal

After a crash, `open()` must succeed, every acknowledged write must still be there, and the log
must be clean again before new writes are appended. Real damage must still be reported, never
silently hidden. And we prove all of this with crash tests.

## Concepts

### 1. What a crash actually leaves behind

Because the log is append-only, a crash can only interrupt the **last** write. What's left at the
end of the file depends on how far that write got:

| What the tail looks like                         | How it happens                                                           |
| ------------------------------------------------ | ------------------------------------------------------------------------ |
| Clean: the last record is complete               | The crash came between writes                                            |
| **Torn record**: header or body cut off          | Power failed part-way through writing the record                         |
| **Complete length, wrong bytes**: CRC mismatch   | The OS wrote the record's disk blocks out of order, then lost power      |
| **Zeros**: the file is longer, but the end is 0s | The file size was updated before the data blocks were (some filesystems) |

Today, every one of these makes `open()` throw `CorruptionError`: the database refuses to start,
even though every **acknowledged** write is intact. That's the problem Stage 3 solves.

### 2. Torn tail vs real corruption

The key question when `open()` finds a bad record: **is it the tail of an interrupted write, or
damage in the middle of good data?**

- **Torn tail:** the damage reaches the end of the file, and nothing valid follows it. This is a
  write that was never acknowledged (with `sync: "always"`, `set()` hadn't returned yet). Cutting
  it off loses nothing anyone was promised.
- **Real corruption:** a bad record **followed by valid records**. That's a flipped bit or a
  failing disk in data that was acknowledged long ago. Cutting from there to the end would
  **silently delete acknowledged data**. It must be reported.

RocksDB lets users choose how strict to be, with four "WAL recovery modes": tolerate a corrupted
tail, absolute consistency (any damage is an error), point-in-time recovery (stop at the first bad
record, drop everything after), and skip any corrupted record.

### 3. Truncate, then fsync, before writing

Once a torn tail is found, the file must be **cut back** (truncated) to the end of the last good
record, and that cut must be made durable with `fsync`, **before** any new record is appended.
Otherwise new records land after the garbage, and the next `open()` meets the garbage in the
**middle** of the file, which now looks like real corruption.

### 4. The directory needs fsync too

A file's name lives in its **directory**, which is a separate thing on disk. `fsync(file)` makes
the file's contents durable, but on Linux a newly **created** file can vanish after a crash unless
the directory is fsynced too. The fix: after creating the log file, open the directory and fsync
it. Windows doesn't allow opening a directory this way (NTFS handles it differently), so this
step is skipped there.

### 5. Verifying reads

Today `get` reads only the value bytes and trusts them (Q2.4). Reading the **whole** record and
checking its CRC on every `get` detects damage that happened after start-up. It also checks that
the key stored in the record is the key asked for, which catches index bugs. The extra cost is
reading the header and key again (at most ~1 KiB) and computing the CRC.

### 6. Crash testing: what a killed process can and can't simulate

- **Killing the process** (`SIGKILL` on Linux, `TerminateProcess` on Windows) stops it instantly,
  mid-loop. But the operating system is still running, so everything already handed to it with
  `write()` survives in the page cache. It tests "every acknowledged write is there after a
  restart", but it rarely produces a torn record.
- **Power loss** is what tears records. Simulating it for real needs a virtual machine or special
  kernel tools (like Linux's `dm-flakey`).
- **Fault injection** is the practical middle ground: take a good log and **damage it on
  purpose**: cut it at every possible byte inside the last record, append zeros, append random
  garbage, flip bits in the middle. Each case has a known correct outcome.

Using both (kill tests plus fault injection) and being honest about what neither covers is a
strong interview answer.

## Decisions made

Decided 16 Dec 2026, recorded in full in ADR-0006.

| #   | Question        | Decision                                                                    |
| --- | --------------- | --------------------------------------------------------------------------- |
| 1   | Recovery policy | Truncate a torn tail; `CorruptionError` for damage followed by real data    |
| 2   | Verify reads    | Every `get` reads the whole record and checks the CRC and the key           |
| 3   | Directory fsync | Fsync the directory after creating the log file; skipped on Windows         |
| 4   | Crash tests     | Kill tests (child process) plus fault injection, in CI on Linux and Windows |

**The torn-tail rule.** A bad record at offset X is a torn tail if: fewer than 11 bytes are left;
or its header is valid but the record runs past the end of the file; or the record is complete
but its CRC is wrong and only zero bytes (or nothing) follow it; or its header is impossible and
everything from X to the end is zero. Anything else is corruption.

Mentor defaults: `open()` reports what it did through a read-only `recovery` property
(`{ truncatedBytes }`); the kill-test child process runs the built engine from `dist/`.

## Code walkthrough

The reference code for every file, with the reasoning behind it. Build order: `io.ts` →
`keydir.ts` → `record.ts` → `recovery.ts` → `kv.ts` → `index.ts`. `errors.ts`, `crc32.ts` and
`limits.ts` don't change.

| File              | New or changed | Purpose                                                           |
| ----------------- | -------------- | ----------------------------------------------------------------- |
| `src/io.ts`       | Changed        | Two new helpers: `isZeroRange`, `fsyncDirectory`                  |
| `src/keydir.ts`   | New            | The index types and `mapKey`, shared by `kv.ts` and `recovery.ts` |
| `src/record.ts`   | Changed        | New `decodeRecord`: verifies a whole record, used by `get`        |
| `src/recovery.ts` | New            | Replays the log and applies the torn-tail rule (ADR-0006)         |
| `src/kv.ts`       | Changed        | `open` repairs a torn tail; `get` verifies; directory fsync       |
| `src/index.ts`    | Changed        | Exports the `RecoveryReport` type                                 |

### File 1: `io.ts` (changed)

**Why.** Recovery needs two new low-level operations: "is the rest of the file all zeros?" (the
torn-tail rule) and "make a new file's name durable" (directory fsync). Like `readExactly` and
`writeAll`, they belong with the other raw file operations.

```ts
import { open, type FileHandle } from "node:fs/promises";
import { CorruptionError } from "./errors.js";

/** Fills `target` with bytes from `file`, starting at `position`. Keeps reading until full. */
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

/** Writes all of `data` to the end of `file` (opened in append mode). Keeps writing until done. */
export async function writeAll(file: FileHandle, data: Buffer): Promise<void> {
  let done = 0;
  while (done < data.length) {
    const { bytesWritten } = await file.write(data, done, data.length - done);
    done += bytesWritten;
  }
}

/** True if every byte of `file` from `start` up to `end` is zero (also true when start >= end). */
export async function isZeroRange(file: FileHandle, start: number, end: number): Promise<boolean> {
  const chunk = Buffer.alloc(64 * 1024);
  for (let position = start; position < end; position += chunk.length) {
    const length = Math.min(chunk.length, end - position);
    const view = chunk.subarray(0, length);
    await readExactly(file, view, position);
    if (view.some((byte) => byte !== 0)) return false;
  }
  return true;
}

/**
 * Makes a newly created file's name durable by fsyncing its directory.
 * Windows can't open a directory for fsync (and NTFS journals file creation), so skip it there.
 */
export async function fsyncDirectory(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
```

**What's new**

- `import { open, type FileHandle }`: `open` is now needed as a value (to open the directory), so
  the import is no longer type-only.
- **`isZeroRange(file, start, end)`**
  - Reads the range in chunks of 64 KiB, so a gigabyte of zero padding never has to fit in
    memory at once.
  - `chunk.subarray(0, length)`: the last chunk is usually shorter; `subarray` gives a view of
    just the bytes we need, without allocating a new Buffer.
  - `view.some((byte) => byte !== 0)`: stops at the first non-zero byte.
  - An empty range (`start >= end`) returns `true` because the loop never runs. That's what lets
    "the record is cut off and nothing follows" count as a torn tail.
- **`fsyncDirectory(dir)`**
  - On Linux and macOS, a directory can be opened like a file (`"r"` = read-only) and fsynced. That
    makes its list of names, including our newly created log file, durable.
  - `process.platform === "win32"`: Windows refuses to open a directory this way, and NTFS
    already journals file creation, so we skip it.
  - `try / finally`: the directory handle is closed whether `sync()` works or throws.

### File 2: `keydir.ts` (new)

**Why.** Both `kv.ts` and the new `recovery.ts` need the index entry type and `mapKey`. Keeping
them in `kv.ts` would force `recovery.ts` to import from `kv.ts`, while `kv.ts` imports from
`recovery.ts`: a circular dependency. Shared pieces go into their own small module.

```ts
/** Where a key's current value lives in the log. */
export interface IndexEntry {
  valueOffset: number;
  valueSize: number;
}

/** The in-memory index ("keydir"): mapped key -> where its value is. */
export type KeyDir = Map<string, IndexEntry>;

/** Turns a key into a Map-friendly string: one character per byte, lossless. */
export function mapKey(key: Buffer): string {
  return key.toString("latin1");
}
```

- `KeyDir` is a **type alias**: a new name for `Map<string, IndexEntry>`. It documents intent
  ("this map is the index") and gives one place to change if the index structure changes.
- "Keydir" is the name Bitcask, the design we follow, gives its in-memory index.

### File 3: `record.ts` (changed)

**Why.** `get` now verifies every record it reads (ADR-0006). The checking logic belongs with the
file format, next to `encodeRecord` and `decodeHeader`, not in `kv.ts`.

```ts
import { crc32 } from "./crc32.js";
import { CorruptionError } from "./errors.js";
import { MAX_KEY_SIZE, MAX_VALUE_SIZE } from "./limits.js";

/*
 * | crc32 | type | keyLen | valLen | key bytes | value bytes |
 * |  4 B  |  1 B |  u16   |  u32   |  keyLen   |   valLen    |
 * The CRC covers every byte after the CRC field. Numbers are little-endian.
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

// builds one complete record ready to append the log
export function encodeRecord(type: RecordType, key: Buffer, value: Buffer): Buffer {
  //allocUnsafe skips zero filling the memory safe here every byte is written below
  const record = Buffer.allocUnsafe(HEADER_SIZE + key.length + value.length);
  record.writeUInt32LE(0, CRC_OFFSET);
  record.writeUInt8(type, TYPE_OFFSET);
  record.writeUInt16LE(key.length, KEY_LENGTH_OFFSET);
  record.writeUInt32LE(value.length, VALUE_LENGTH_OFFSET);
  key.copy(record, HEADER_SIZE);
  value.copy(record, HEADER_SIZE + key.length);
  const crc = crc32(record.subarray(TYPE_OFFSET));
  record.writeUInt32LE(crc, CRC_OFFSET);
  return record;
}

//reads a header and checks that it makes sense position is only for error message
export function decodeHeader(header: Buffer, position: number): RecordHeader {
  const crc = header.readUInt32LE(CRC_OFFSET);
  const type = header.readUInt8(TYPE_OFFSET);
  const keyLength = header.readUInt16LE(KEY_LENGTH_OFFSET);
  const valueLength = header.readUInt32LE(VALUE_LENGTH_OFFSET);

  if (type !== RecordType.Set && type !== RecordType.Delete) {
    throw new CorruptionError(`invalid record type ${type} at offset ${position}`);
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

export interface DecodedRecord {
  type: RecordType;
  key: Buffer;
  value: Buffer;
}

/**
 * Checks and decodes one complete record (header + key + value) read from `position`.
 * Throws CorruptionError if anything doesn't add up.
 */
export function decodeRecord(record: Buffer, position: number): DecodedRecord {
  const header = record.subarray(0, HEADER_SIZE);
  const { crc, type, keyLength, valueLength } = decodeHeader(header, position);
  if (record.length !== HEADER_SIZE + keyLength + valueLength) {
    throw new CorruptionError(`record size does not match its header at offset ${position}`);
  }
  const body = record.subarray(HEADER_SIZE);
  if (expectedCrc(header, body) !== crc) {
    throw new CorruptionError(`checksum mismatch at offset ${position}`);
  }
  return { type, key: body.subarray(0, keyLength), value: body.subarray(keyLength) };
}
```

**What's new: `decodeRecord(record, position)`**

1. `decodeHeader` checks the header's type and lengths, as before.
2. `record.length !== HEADER_SIZE + keyLength + valueLength`: the header must agree with the number
   of bytes we read. If the index's idea of the size and the header's disagree, something is
   wrong.
3. The CRC is checked over the header fields and the body.
4. The result's `key` and `value` are `subarray` **views** into `record`: no copying.

`DecodedRecord` is an interface for the result, so callers get named fields instead of a tuple.

### File 4: `recovery.ts` (new)

**Why.** This is the heart of Stage 3. Replaying the log moved out of `kv.ts` into its own file
because it now has real decisions to make (the torn-tail rule), and keeping it separate keeps
`kv.ts` about reading and writing.

```ts
import type { FileHandle } from "node:fs/promises";
import { CorruptionError } from "./errors.js";
import { isZeroRange, readExactly } from "./io.js";
import { type KeyDir, mapKey } from "./keydir.js";
import { HEADER_SIZE, RecordType, decodeHeader, expectedCrc } from "./record.js";

export interface ReplayResult {
  /** The rebuilt index. */
  index: KeyDir;
  /** Where the last good record ends. Everything from here on must be cut off. */
  validEnd: number;
  /** The file's size before recovery. */
  fileSize: number;
}

/** What was found at one offset of the log. */
type Step =
  | {
      kind: "record";
      type: RecordType;
      key: Buffer;
      valueOffset: number;
      valueSize: number;
      size: number;
    }
  | { kind: "damaged"; reason: string; restStartsAt: number };

/**
 * Reads the whole log and rebuilds the index (ADR-0006).
 * A damaged record at the end of the file is a torn write from a crash: replay stops there and
 * reports `validEnd`, so the caller can truncate. A damaged record followed by real data means
 * acknowledged data was damaged: that is reported as CorruptionError.
 */
export async function replayLog(file: FileHandle): Promise<ReplayResult> {
  const { size } = await file.stat();
  const index: KeyDir = new Map();
  const header = Buffer.alloc(HEADER_SIZE);
  let offset = 0;

  while (offset < size) {
    const step = await readStep(file, offset, size, header);

    if (step.kind === "damaged") {
      // Torn tail only if nothing but zero bytes (or nothing at all) follows the damage.
      if (await isZeroRange(file, step.restStartsAt, size)) {
        return { index, validEnd: offset, fileSize: size };
      }
      throw new CorruptionError(`${step.reason} at offset ${offset}, followed by more data`);
    }

    const k = mapKey(step.key);
    if (step.type === RecordType.Set) {
      index.set(k, { valueOffset: step.valueOffset, valueSize: step.valueSize });
    } else {
      index.delete(k);
    }
    offset += step.size;
  }
  return { index, validEnd: size, fileSize: size };
}

/** Reads the record at `offset`, or describes how it is damaged. */
async function readStep(
  file: FileHandle,
  offset: number,
  size: number,
  header: Buffer,
): Promise<Step> {
  if (size - offset < HEADER_SIZE) {
    return { kind: "damaged", reason: "truncated header", restStartsAt: size };
  }
  await readExactly(file, header, offset);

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

  const body = Buffer.alloc(keyLength + valueLength);
  await readExactly(file, body, offset + HEADER_SIZE);
  if (expectedCrc(header, body) !== crc) {
    return { kind: "damaged", reason: "checksum mismatch", restStartsAt: offset + recordSize };
  }

  return {
    kind: "record",
    type,
    key: body.subarray(0, keyLength),
    valueOffset: offset + HEADER_SIZE + keyLength,
    valueSize: valueLength,
    size: recordSize,
  };
}
```

**The two result types**

- `ReplayResult`: the rebuilt index, plus two offsets. `validEnd` is where the last good record
  ends; `fileSize` is the size before recovery. If they differ, the difference is the torn tail.
- `Step` is a **discriminated union**: an object that is **either** a good record **or** a
  description of damage, told apart by its `kind` field. After `if (step.kind === "damaged")`,
  TypeScript knows exactly which fields exist. It's a clean way to return "one of several
  outcomes" without throwing.

**`readStep`: what is at this offset?** It checks in the order the bytes appear:

| Check                                     | Result                       | `restStartsAt`              |
| ----------------------------------------- | ---------------------------- | --------------------------- |
| Fewer than 11 bytes left                  | `damaged: truncated header`  | end of file (nothing after) |
| `decodeHeader` rejects the header         | `damaged: impossible header` | **this offset**             |
| Record would run past the end of the file | `damaged: truncated record`  | end of file                 |
| CRC mismatch                              | `damaged: checksum mismatch` | end of this record          |
| All fine                                  | `record`                     | —                           |

`restStartsAt` answers: **from where must everything be zeros for this to count as a torn tail?**

- A **cut-off** header or record reaches the end of the file by definition, so nothing has to be
  checked (`size`).
- For an **impossible header**, we can't trust its lengths, so we don't know where this record
  would end. The only safe test is that **everything from this offset** is zero, which also
  covers a tail of pure zero padding, since a zero header has type 0 and is impossible.
- For a **checksum mismatch**, the lengths were plausible, so we know where the record ends; what
  follows it must be zero.

`try / catch` around `decodeHeader`: only a `CorruptionError` means "bad header". Any other error
(a real I/O error, a bug) is re-thrown, never mistaken for damage.

**`replayLog`: the loop**

- A good record is applied to the index exactly as in Stage 2.
- A damaged record: if `isZeroRange(restStartsAt, size)` is true, it's a **torn tail**: stop and
  return `validEnd: offset`, the start of the damaged record. Otherwise throw `CorruptionError`,
  saying what was wrong, where, and that more data follows.
- `replayLog` **never modifies the file**. It only reports. Deciding to cut is `open`'s job, which
  keeps this function easy to test and safe to call.

### File 5: `kv.ts` (changed)

**Why.** `open` now repairs a torn tail and fsyncs the directory of a new log; `get` verifies
every read; and the database reports what recovery did.

```ts
import { mkdir, open as openFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { CorruptionError, DatabaseClosedError, StorageError } from "./errors.js";
import { fsyncDirectory, readExactly, writeAll } from "./io.js";
import { type KeyDir, mapKey } from "./keydir.js";
import { validateKey, validateValue } from "./limits.js";
import { HEADER_SIZE, RecordType, decodeRecord, encodeRecord } from "./record.js";
import { replayLog } from "./recovery.js";

/** The single log file. Numbered so Stage 4 can add more segment files. */
const LOG_FILE = "000001.log";

export type SyncMode = "always" | "none";

export interface KVOptions {
  /** "always" (default): fsync before each write resolves. "none": let the OS decide. */
  sync?: SyncMode;
}

/** What `open()` had to repair after a crash. */
export interface RecoveryReport {
  /** Bytes of torn tail cut off the end of the log (0 after a clean shutdown). */
  truncatedBytes: number;
}

export class KV {
  readonly #dir: string;
  readonly #file: FileHandle;
  readonly #sync: SyncMode;
  readonly #index: KeyDir;
  readonly #recovery: RecoveryReport;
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
    index: KeyDir,
    end: number,
    recovery: RecoveryReport,
  ) {
    this.#dir = dir;
    this.#file = file;
    this.#sync = sync;
    this.#index = index;
    this.#end = end;
    this.#recovery = recovery;
  }

  /**
   * Opens the database in `dir` (creating it if needed), repairs a torn tail left by a crash,
   * and rebuilds the index from the log.
   */
  static async open(dir: string, options: KVOptions = {}): Promise<KV> {
    await mkdir(dir, { recursive: true });
    const logPath = path.join(dir, LOG_FILE);
    const { file, created } = await openLog(logPath);
    try {
      // A brand-new file's name lives in the directory, which needs its own fsync.
      if (created) await fsyncDirectory(dir);

      const { index, validEnd, fileSize } = await replayLog(file);
      const truncatedBytes = fileSize - validEnd;
      if (truncatedBytes > 0) {
        // Cut the torn tail off and make the cut durable BEFORE any new write is appended.
        await truncateDurably(logPath, validEnd);
      }
      return new KV(dir, file, options.sync ?? "always", index, validEnd, { truncatedBytes });
    } catch (err) {
      await file.close(); // don't leak the open file if opening fails
      throw err;
    }
  }

  get dir(): string {
    return this.#dir;
  }

  /** What `open()` repaired. */
  get recovery(): RecoveryReport {
    return { ...this.#recovery };
  }

  async get(key: Buffer): Promise<Buffer | undefined> {
    this.#ensureOpen();
    validateKey(key);
    const k = mapKey(key);
    const entry = this.#index.get(k);
    if (entry === undefined) return undefined;

    // Read the WHOLE record (not just the value) so its checksum and key can be verified.
    const recordOffset = entry.valueOffset - HEADER_SIZE - key.length;
    const record = Buffer.alloc(HEADER_SIZE + key.length + entry.valueSize);
    await readExactly(this.#file, record, recordOffset);

    const decoded = decodeRecord(record, recordOffset);
    if (decoded.type !== RecordType.Set || mapKey(decoded.key) !== k) {
      throw new CorruptionError(`index points at the wrong record at offset ${recordOffset}`);
    }
    // `value` is a view into `record`, a Buffer nobody else holds, so no copy is needed.
    return decoded.value;
  }

  async set(key: Buffer, value: Buffer): Promise<void> {
    this.#ensureOpen();
    validateKey(key);
    validateValue(value);
    // Take everything we need from the caller's Buffers NOW, before any await.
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

/**
 * Cuts the file at `length` and fsyncs the cut.
 * Uses its own read-write handle: on Windows, an append-mode handle may only add data at the end,
 * and truncating through it fails with EPERM.
 */
async function truncateDurably(file: string, length: number): Promise<void> {
  const handle = await openFile(file, "r+");
  try {
    await handle.truncate(length);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Opens the log for reading and appending, and reports whether this call created it.
 * "ax+" creates the file but fails if it exists, so the answer can't be wrong even if two
 * processes race (unlike checking with exists() first).
 */
async function openLog(file: string): Promise<{ file: FileHandle; created: boolean }> {
  try {
    return { file: await openFile(file, "ax+"), created: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return { file: await openFile(file, "a+"), created: false };
  }
}
```

**What changed, from top to bottom**

- `IndexEntry` and `mapKey` moved to `keydir.ts`; `loadIndex` became `replayLog` in `recovery.ts`.
- **`RecoveryReport` and the `recovery` getter.** After `open`, `db.recovery.truncatedBytes` says
  how many bytes of torn tail were cut off (0 after a clean shutdown). The getter returns a
  **copy** (`{ ...this.#recovery }`), so callers can't modify the database's own record. The
  dashboard in Stage 8 can show it.
- **`open`, step by step**
  1. `openLog` opens the log **and** reports whether it was just created.
  2. If created: `fsyncDirectory(dir)`, so the new file's name survives a power cut.
  3. `replayLog(file)` rebuilds the index and finds `validEnd`.
  4. If `fileSize - validEnd > 0`: `truncateDurably(logPath, validEnd)` cuts the tail off **and
     fsyncs the cut**, before the database is returned, so before any new write can be appended
     after the garbage.
  5. `#end` starts at `validEnd`, the true end of the good data.
  6. On any failure, the file is closed before the error is passed on, as in Stage 2.
- **`get`, now verified**
  - The index stores where the **value** starts. The record starts `HEADER_SIZE + key.length`
    bytes earlier, since we know the key's length from the key we were given.
  - One read of the whole record, then `decodeRecord` checks the header, size and CRC.
  - Two more checks: the record must be a **SET** (the index should never point at a tombstone),
    and its key must be **the key we asked for**. If either fails, the index is pointing at the
    wrong place: a bug or damage, reported as `CorruptionError`.
  - It compares `mapKey(decoded.key) !== k`, using `k` computed **before** the `await`. If it
    used `key` again after the read, a caller changing their Buffer meanwhile would cause a false
    corruption error.
  - It returns `decoded.value`, a view into `record`. `record` is a fresh Buffer only `get` ever
    held, so the caller owns it: still no copy needed.
- **`truncateDurably(file, length)`**: opens its **own** handle in `"r+"` (read and write, no
  append), truncates, fsyncs, closes.
  - **Why a separate handle?** Found by the tests on Windows: truncating through the log's
    append-mode handle fails with `EPERM`. On Windows, append mode grants only the permission to
    **add** data at the end, not the general write permission that truncation needs. Linux
    allows it, so code tested only on Linux would have broken on Windows. This is exactly why CI
    runs on both.
- **`openLog(file)`**
  - First tries `"ax+"`: `a` append, `x` **exclusive** (fail if the file exists), `+` read. If it
    succeeds, we created the file.
  - If it fails with `EEXIST`, the file already existed: open it normally with `"a+"`.
  - **Why not `exists()` then `open()`?** Between the check and the open, another process could
    create the file: a "time-of-check to time-of-use" race. Asking the OS to create-or-fail in one
    step can't be wrong.
  - `(err as NodeJS.ErrnoException).code`: Node's file errors carry a `code` like `"EEXIST"` or
    `"ENOENT"`. Any other error is re-thrown.

### File 6: `index.ts` (changed)

```ts
export { KV, type KVOptions, type RecoveryReport, type SyncMode } from "./kv.js";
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

- Adds `type RecoveryReport`, so callers can type the result of `db.recovery`.

### The tests

| File                       | Tests | What it proves                                                                                                                                                                                               |
| -------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `test/recovery.test.ts`    | 9     | Torn tails are cut (every byte cut of the last record, zero padding, bad CRC); new writes after recovery; middle damage and garbage are reported with the file untouched; damaged values are caught by `get` |
| `test/crash/crash.test.ts` | 1     | Kills a writer process 5 times at random moments; every acknowledged write survives                                                                                                                          |
| `test/persistence.test.ts` | 16    | The Stage 2 "damaged log file" tests were **removed**: they required `open` to fail on a torn record, the exact rule Stage 3 changes                                                                         |

**The crash test's writer** (`test/crash/writer.mjs`) runs in a separate process:

```js
// Child process for the crash test. Writes forever, printing the number of each acknowledged
// write, until the parent kills it. It uses the compiled engine (dist/), so build first.
import { KV } from "../../dist/index.js";

const [dir, round] = process.argv.slice(2);
const db = await KV.open(dir, { sync: "always" });

for (let i = 0; ; i++) {
  await db.set(Buffer.from(`r${round}-k${i}`), Buffer.from(`value-${round}-${i}`));
  await db.set(Buffer.from(`counter-r${round}`), Buffer.from(String(i)));
  // Both writes have resolved: they are acknowledged, so report them.
  process.stdout.write(`${i}\n`);
}
```

- It imports the **compiled** engine from `dist/`, because a plain Node process can't run our
  TypeScript sources directly. The crash test builds the engine first.
- Each loop sets a unique key and overwrites a counter, then prints the loop number. A number is
  printed only after **both** `set`s resolved, so "printed" means "acknowledged".

**The crash test** (`test/crash/crash.test.ts`):

```ts
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { KV } from "../../src/index.js";
import { b, makeTempDir, removeDir } from "../helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, "../..");
const writerScript = path.join(here, "writer.mjs");

beforeAll(() => {
  // The child process runs the compiled engine in dist/, so compile it first.
  const require = createRequire(import.meta.url);
  const tsc = path.join(path.dirname(require.resolve("typescript/package.json")), "bin", "tsc");
  execFileSync(process.execPath, [tsc, "-p", path.join(packageRoot, "tsconfig.build.json")]);
}, 120_000);

/**
 * Starts the writer, waits for its first acknowledged write, then kills it at a random moment.
 * Returns the numbers of every write it acknowledged before dying.
 */
async function runAndKill(dir: string, round: number): Promise<number[]> {
  const child = spawn(process.execPath, [writerScript, dir, String(round)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const acked: number[] = [];
  let partialLine = "";
  // "close" fires after the process exited AND its output was fully read.
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));

  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      const lines = (partialLine + chunk.toString()).split("\n");
      partialLine = lines.pop() ?? "";
      for (const line of lines) acked.push(Number(line));
      if (acked.length > 0) resolve();
    });
    child.once("exit", (code) => reject(new Error(`writer exited on its own (code ${code})`)));
  });

  await sleep(20 + Math.random() * 150);
  child.kill("SIGKILL"); // no cleanup, no close(): like pulling the plug on the process
  await closed;
  return acked;
}

describe("crash test: killing a writer process", () => {
  it("keeps every acknowledged write across 5 kills", async () => {
    const dir = await makeTempDir();
    try {
      const ackedByRound = new Map<number, number[]>();
      for (let round = 0; round < 5; round++) {
        // Each round reopens the same folder, so it also recovers from the previous kill.
        ackedByRound.set(round, await runAndKill(dir, round));
      }

      const db = await KV.open(dir, { sync: "none" });
      try {
        for (const [round, acked] of ackedByRound) {
          for (const i of acked) {
            expect(await db.get(b(`r${round}-k${i}`))).toEqual(b(`value-${round}-${i}`));
          }
          // The counter may be one ahead (written, but killed before the ack was printed).
          const counter = Number((await db.get(b(`counter-r${round}`)))?.toString());
          expect(counter).toBeGreaterThanOrEqual(Math.max(...acked));
        }
      } finally {
        await db.close();
      }
    } finally {
      await removeDir(dir);
    }
  }, 120_000);
});
```

- `beforeAll` compiles the engine by running TypeScript's own compiler with the current Node
  (`process.execPath`), which works the same on Windows and Linux without a shell.
- `runAndKill` starts the writer, collects the numbers it prints, waits for at least one, waits a
  random 20–170 ms, then `kill("SIGKILL")`: the process dies instantly with no cleanup. On
  Windows, Node translates this to `TerminateProcess`.
  - Output arrives in chunks that don't respect line boundaries, so an incomplete last line is
    kept in `partialLine` until the rest arrives.
  - It waits for `"close"`, not `"exit"`: `close` fires only after all the output has been read,
    so no acknowledged numbers are lost.
- Five rounds use the **same** folder, so every round after the first also has to recover from
  the previous kill.
- Then every acknowledged key must have its exact value, and each counter must be at least the
  last acknowledged number. It may be one higher: written, but killed before the number was
  printed.

**Checked by breaking the code on purpose:**

| Deliberate bug                            | Tests that caught it                                       |
| ----------------------------------------- | ---------------------------------------------------------- |
| Treat **all** damage as a torn tail       | Middle damage and garbage are no longer reported (2 tests) |
| Find the torn tail but don't cut it off   | Every-byte cut test; new writes after recovery (2 tests)   |
| `get` returns the value without verifying | The damaged-value test                                     |

**An honest observation:** the kill test passes even against the Stage 2 code, which has no
recovery at all. Killing a process almost never tears a record (the OS still holds everything that
was written), so the crash test checks "acknowledged writes survive a process crash", and the
fault-injection tests check the tail repair. Neither simulates a real power cut.

## Code review: round 1 (my version)

Result when first submitted: **4 of 6 test files could not load**; only the 10 tests in the other
two ran, so the summary line "10 passed" hid 49 tests that never ran. 79 typecheck errors and 9
lint errors, all from one cause.

| #   | File           | Severity | Finding                                                                          | Status |
| --- | -------------- | -------- | -------------------------------------------------------------------------------- | ------ |
| 1   | `kv.ts:110`    | Blocker  | `set`, `delete`, `close`, `#ensureOpen`, `#enqueue`, `#append` missing           | Fixed  |
| 2   | `record.ts:82` | Nit      | Size-mismatch message says "truncated record"; the bytes may be too many as well | Fixed  |
| 3   | 5 files        | Style    | Not Prettier-formatted                                                           | Fixed  |

All three were fixed by the mentor on request. The six members were restored **exactly as
committed in Stage 2**, copied from git (`git show HEAD:packages/engine/src/kv.ts`), not
retyped; the message became "record size does not match its header"; the files were
formatted. Result: **59 / 59 tests passing in all 6 test files**, `pnpm check` green.

**Finding 1, and whose fault it was.** The mentor's walkthrough showed `kv.ts` with the six
unchanged members replaced by a comment, `// set, delete, close, #ensureOpen, #enqueue and
#append: UNCHANGED from Stage 2.`, and that comment was copied as the code. That was a
presentation mistake by the mentor: walkthroughs now always show complete files. Every error came
from it: `get` calls the missing `#ensureOpen` (so the file can't load), the tests call the
missing methods, and the fields and imports those methods used became "unused".

**Hint given:** don't retype. The Stage 2 code is committed, so
`git show HEAD:packages/engine/src/kv.ts` prints it, and the six members can be copied back.
Git is the backup.

**What was right:** `recovery.ts` in full (the hardest file of the stage: `restStartsAt`,
re-throwing non-corruption errors, the torn-tail check); `io.ts` (`isZeroRange`,
`fsyncDirectory` with `finally`); `keydir.ts`; and everything present in `kv.ts` (repair
before any write, verified `get` comparing against `k`, `truncateDurably`, `openLog`).

**Lesson.** Read the **Test Files** line, not just the **Tests** line: "10 passed" with "4 failed"
files means most tests never ran.

## Questions and answers

**Q3.1 — (Answered)** _"After a crash, `open()` finds a record whose checksum is wrong. How do you
decide whether it's safe to drop it?"_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

**By where it is, not by what it is.** A bad checksum looks the same whether it came from a crash
or from a failing disk, so the CRC alone can't tell. Its position can:

- In an append-only log, a crash can only interrupt the **last** write. With `sync: "always"`,
  `set()` resolves only after `fsync`, so the record being written at the moment of the crash was
  **never acknowledged**. Dropping it breaks no promise.
- So: a bad record is a **torn tail** if nothing but zero bytes (or nothing at all) follows it.
  Then truncating it is safe.
- If **real data follows** the bad record, later writes were appended after it, so it was once
  complete, and probably acknowledged long ago. Something damaged it afterwards (bit rot, a bad
  sector). Dropping it, or everything after it, would silently lose acknowledged data, so we
  report `CorruptionError` and let a human decide.
- We deliberately err on the safe side: a torn tail followed by non-zero garbage is also reported
  as corruption, because we can't prove it's harmless.

**Q3.2 — (Answered)** _"Why must recovery truncate and fsync the file before accepting new writes?"_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

**Truncate first,** or new records are appended **after** the garbage. The next `open()` then finds
damage followed by valid data, which by our own rule is corruption, so the database refuses to
start, even though nothing acknowledged was ever damaged. (With a looser policy it would be worse:
cutting at the garbage would delete the new, acknowledged writes.) Our `#end` offset must also
match the real end of the file, or every new index entry would point to the wrong place.

**Fsync the cut,** because truncation is just another change in the OS's memory until it's flushed.
If the machine crashed right after `open()` without that `fsync`, the new records we appended (and
fsynced) could survive while the truncation is lost, bringing the garbage back, now in the middle
of the file. Making the cut durable **before** accepting writes means the file on disk is always in
a state recovery understands.

**Q3.3 — (Answered)** _"Your crash test kills the process with SIGKILL. What does that prove, and what
doesn't it prove?"_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

**What it proves:**

- Every write acknowledged before the process died is there after reopening, at five random kill
  points.
- Reopening after an abrupt kill works, repeatedly, on the same folder.
- We never acknowledge a write before it has at least been handed to the operating system.

**What it does not prove:**

- **Power loss or an OS crash.** A killed process doesn't take the OS page cache with it: data
  handed over with `write()` survives even if it was never fsynced. So the test would pass with
  `sync: "none"` too, and it passed against the Stage 2 code, which had no recovery at all. **It
  doesn't test that `fsync` is called.**
- **Torn records.** A process kill almost never tears a record, so the tail-repair code is rarely
  exercised. The fault-injection tests (every-byte cuts, zero padding, bit flips) cover that.
- **Disk errors** (the `StorageError` path) and **lying disks** that acknowledge a flush early.

**How to go further:** a virtual machine whose power is cut, Linux's `dm-flakey` (a disk that
drops writes on demand), or research tools such as ALICE and CrashMonkey that replay every possible
crash state of a file system.

<div class="page-break"></div>

# 7. Stage 4 — Segments and compaction

**Status:** Done (17 Dec 2026). 85 / 85 tests, `pnpm check` green. Questions answered with model
answers.

## Goal

Stop the log from growing forever. Split it into **segments**, and **compact** old segments by
copying only the live data into new files and deleting the old ones, while reads and writes carry
on, and without ever losing data, even if the process crashes in the middle of compaction.

## Concepts

### 1. The problem: dead data

Every overwrite and every delete leaves the previous record in the file, unreachable. Set one key
a million times and the log holds a million records, of which one is **live**. Three costs grow
with the dead data:

- **Disk space** ("space amplification": bytes on disk ÷ bytes of live data).
- **Start-up time:** `open()` replays every record, dead or alive (Q2.2).
- **Recovery work** for anything that scans the log.

### 2. Segments

Instead of one endless file, the log is a series of numbered files:

```
000001.log   000002.log   000003.log   000004.log  <- active: new records go here
[ immutable, never written again ]
```

- Only the **active** segment is written. When it reaches a size limit, it is closed for writing
  and a new active segment starts. This is called **rolling** the segment.
- Older segments are **immutable**: never changed again. That's what makes compaction safe to run
  alongside writes: nobody else is touching those files.
- The index entry gains a **segment id**: `key -> { segment, valueOffset, valueSize }`.
- `open()` replays the segments **in order**, oldest first, so later records still win.

### 3. Compaction (Bitcask calls it "merge")

1. Pick immutable segments to compact.
2. Read every record in them. Keep a record only if it is **live**: the index still points at
   exactly that record. Everything else is dead (overwritten later, or deleted).
3. Write the live records into a new segment file.
4. Switch the index to point at the new file, then delete the old files.

**Tombstones need care.** A tombstone hides older values of its key. It may be dropped only when
**no older copy of the key can come back**: if compaction drops the tombstone but an older segment
holding the key's value survives, the deleted key **reappears**. This "resurrection" bug is a
classic.

### 4. Crash safety: the swap must be atomic

A crash can happen at any point of compaction. The rules that make this safe:

- Write the new file under a **temporary name**, `fsync` it, and only then give it its real name
  with `rename()`. On every major OS, renaming over an existing file is **atomic**: other
  processes see the old file or the new file, never half of each. Then `fsync` the directory so
  the rename itself is durable (Linux).
- **Leftover temporary files** after a crash are simply deleted by `open()`.
- **Surviving old files must not change the answer.** After the swap, the old segments are
  deleted. If a crash stops the deletion half-way, the surviving old files plus the new one must
  still replay to the right answer, including deleted keys staying deleted. ("What building it
  taught us" below shows the first plan for this had a hole.)

### 5. Compaction while the database is in use

- **Writes** keep going to the active segment, which compaction never touches.
- But a key can be **overwritten while compaction is copying it**. When compaction finishes, it must
  update the index **only if the entry still points at the old location** ("compare and swap").
  Otherwise the newer value would be replaced by the stale copy.
- **Reads** may be in the middle of reading an old segment when compaction wants to delete it. On
  Linux, deleting an open file is fine: the data stays readable until the last handle closes. On
  **Windows, deleting a file that is open fails** unless it was opened with special flags. So old
  files may only be closed and deleted after in-flight reads have finished.

### 6. Hint files (Bitcask)

When compaction writes a new segment, it can also write a small **hint file** next to it: for
each record, just the key, the offset and the size, without the value. On start-up, `open()`
reads the hint file instead of the segment, so it never reads values at all. This is Bitcask's
answer to Q2.2's slow start-up.

## Decisions made

Decided 17 Dec 2026, recorded in full in ADR-0007.

| #   | Question        | Decision                                                                                                       |
| --- | --------------- | -------------------------------------------------------------------------------------------------------------- |
| 1   | Segment size    | Option `maxSegmentBytes`, default 64 MiB; a record never straddles two segments                                |
| 2   | Trigger         | Explicit `db.compact()`, plus `db.stats()` showing live and dead bytes per segment                             |
| 3   | Crash-safe swap | Compact all immutable segments into a temp file, rename it over the newest input, delete the rest oldest-first |
| 4   | Concurrency     | Copy alongside reads and writes; swap inside the write queue with compare-and-swap                             |
| 5   | Hint files      | Deferred to Stage 7, to be measured with benchmarks                                                            |

**Correction found while building it.** The first plan dropped every tombstone and relied on
deleting old files oldest-first. That misses a tombstone in the **newest** input, which the
rename destroys. The fix: keep a tombstone when an older input still holds its key. With that,
any set of surviving old files gives the right answer. See "What building it taught us" below and
ADR-0007.

## Code walkthrough

The reference code for every file, with the reasoning behind it. Build order: `keydir.ts` →
`segments.ts` → `recovery.ts` → `compaction.ts` → `kv.ts` → `index.ts`. `errors.ts`, `crc32.ts`,
`limits.ts`, `record.ts` and `io.ts` don't change.

| File                | New or changed | Purpose                                                                 |
| ------------------- | -------------- | ----------------------------------------------------------------------- |
| `src/keydir.ts`     | Changed        | Index entries gain a `segment` id; entries are never changed in place   |
| `src/segments.ts`   | New            | The `Segment` type, file names, listing, creating and opening segments  |
| `src/recovery.ts`   | Changed        | `replaySegment` reports each record to a callback instead of an index   |
| `src/compaction.ts` | New            | Step 1 of compaction: find what must survive and copy it to a temp file |
| `src/kv.ts`         | Changed        | Many segments, rolling, `stats()`, `compact()` and the swap             |
| `src/index.ts`      | Changed        | Exports the new types                                                   |

### File 1: `keydir.ts` (changed)

**Why.** With many files, "where is the value" needs one more coordinate: which file.

```ts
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
```

**What changed**

- `IndexEntry` gains `segment`, the id of the file (1 for `000001.log`). An entry is now a full
  address: file, offset, size.
- **The comment on `KeyDir` is a rule the whole stage relies on.** Entries are **replaced**
  (`index.set(k, newEntry)`), never edited (`entry.valueOffset = ...`). So if compaction remembers
  the entry object it saw and later finds the _same object_ (`===`) in the index, the key has not
  changed in between. That object identity is the compare-and-swap test in `kv.ts`. If any code
  ever edited an entry in place, that test would silently stop working.

### File 2: `segments.ts` (new)

**Why.** Everything about "a log file with an id" in one place: what it's called, how to find
them all, and how to open or create one. `kv.ts` and `compaction.ts` both use it.

```ts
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
```

**Line by line**

- **`Segment`**: an open file plus what we know about it. `id` and `file` never change
  (`readonly`). `size` changes: the active segment grows with every write.
- **`COMPACTION_TEMP_FILE`**: one fixed name, because only one compaction runs at a time. A fixed
  name also makes leftovers easy to find: `open()` deletes it.
- **`segmentFileName(id)`**: `padStart(6, "0")` makes `1` into `000001`. Stage 1's file was
  already called `000001.log`, so an existing database is simply a database with one segment.
  Nothing needs migrating.
- **`listSegmentIds(dir)`**:
  - `readdir` lists names; a **regular expression** `^(\d+)\.log$` keeps only segment files.
    `^` and `$` anchor it to the whole name, so `notes.log.bak` or `x000001.log` don't match.
    `\d+` (not exactly 6 digits) so that id 1,000,000 still works.
  - `match?.[1] !== undefined`: `exec` returns `null` for no match; `[1]` is the first group in
    parentheses, the digits. The check is also what `noUncheckedIndexedAccess` needs.
  - **Sort numerically** with `(a, b) => a - b`. Two traps avoided: `readdir` promises **no
    order**, and the default `sort()` compares as strings, where `"1000000" < "999999"`.
- **`createSegment(dir, id)`**:
  - `"ax+"` = create, fail if it exists, read and append. A new segment must never reuse an old
    file by mistake: that would mix two segments' records.
  - `fsyncDirectory`: a new file's **name** lives in the directory, which needs its own fsync
    (ADR-0006). If that fails, the file handle is closed before rethrowing, so nothing leaks.
- **`openSegment(dir, id, active)`**: the active segment is opened `"a+"` (read and append). Every
  other segment is opened `"r"`, **read-only**: the OS itself then guarantees we never write to an
  immutable segment. `size` starts at 0 and is set by `open()` after replay, once it knows where
  the valid data ends.

### File 3: `recovery.ts` (changed)

**Why.** Stage 3's `replayLog` built the index itself. Now two different callers need to walk
through a segment: `open()` builds the index from it, and compaction needs "the last record of
each key", **including tombstones**, which an index doesn't keep. So replay now just **reports**
each record to a callback, and each caller decides what to do with it.

```ts
import type { FileHandle } from "node:fs/promises";
import { CorruptionError } from "./errors.js";
import { isZeroRange, readExactly } from "./io.js";
import { HEADER_SIZE, type RecordType, decodeHeader, expectedCrc } from "./record.js";

/** One valid record found while replaying a segment. */
export interface LogRecord {
  type: RecordType;
  /** A view into a Buffer made for this record only. Copy it if you keep it. */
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
  const header = Buffer.alloc(HEADER_SIZE);
  let offset = 0;

  while (offset < size) {
    const step = await readStep(file, offset, size, header);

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
async function readStep(
  file: FileHandle,
  offset: number,
  size: number,
  header: Buffer,
): Promise<Step> {
  if (size - offset < HEADER_SIZE) {
    return { kind: "damaged", reason: "truncated header", restStartsAt: size };
  }
  await readExactly(file, header, offset);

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

  const body = Buffer.alloc(keyLength + valueLength);
  await readExactly(file, body, offset + HEADER_SIZE);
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
```

**What changed**

- `replayLog(file)` became **`replaySegment(file, onRecord)`**: the caller passes a function, and
  replay calls it once per valid record, in file order. Replay no longer knows what an index is.
  Passing behaviour in as a function like this is the **callback** (or "visitor") pattern.
- **`LogRecord`** is a named type for what a record is: type, key, where it starts (`offset`, new:
  compaction copies whole records), where its value starts, and its size.
- `ReplayResult` lost its `index` field; it only reports `validEnd` and `fileSize`.
- `Step`'s `"record"` case now carries a `LogRecord`, instead of repeating its fields.
- The torn-tail rule itself (`readStep`, `restStartsAt`) is **unchanged**. Which segment is allowed
  to have a torn tail is decided by the caller, `open()`: only the newest one.
- **The `key` is a view** (`subarray`) into `body`, which also holds the value. The comment warns:
  if a caller keeps that Buffer, it keeps the **whole value** in memory too. `compaction.ts` turns
  it into a string right away for this reason.

### File 4: `compaction.ts` (new)

**Why.** Step 1 of ADR-0007, the long part: read every immutable segment, decide what must
survive, copy it into `compact.tmp`, fsync. It runs **alongside** reads and writes, so it is
written to never change anything shared: it only reads the index, and returns the changes for
`kv.ts` to apply later, inside the write queue.

```ts
import { open as openFile, rm } from "node:fs/promises";
import { CorruptionError } from "./errors.js";
import { readExactly, writeAll } from "./io.js";
import { type IndexEntry, type KeyDir, mapKey } from "./keydir.js";
import { RecordType, decodeRecord } from "./record.js";
import { replaySegment } from "./recovery.js";
import type { Segment } from "./segments.js";

/** The last record of one key found in the input segments. */
interface Latest {
  segment: Segment;
  type: RecordType;
  offset: number;
  size: number;
  valueOffset: number;
  /** True if an input segment OLDER than this record's segment also holds the key. */
  olderCopy: boolean;
}

/** A value that compaction copied: the index entry it replaces, and the entry replacing it. */
export interface Move {
  key: string;
  from: IndexEntry;
  to: IndexEntry;
}

export interface CompactedFile {
  /** The entries to swap into the index, if their keys did not change meanwhile. */
  moves: Move[];
  /** The size of the new file. */
  size: number;
}

/**
 * Step 1 of compaction (ADR-0007): copies what must survive from `inputs` (immutable segments,
 * oldest first) into a new file at `tempPath`, and fsyncs it. The new file will be renamed over
 * the newest input, so it gets that input's id, `outputId`.
 *
 * It runs alongside reads and writes: it only reads immutable files, and it never changes the
 * index. It returns the index changes for the swap to apply later.
 */
export async function writeCompacted(
  inputs: readonly Segment[],
  index: KeyDir,
  outputId: number,
  tempPath: string,
): Promise<CompactedFile> {
  const latest = await findLatestRecords(inputs);
  // Copy in file order: the input files are read front to back, and the output keeps that order.
  const records = [...latest].sort(
    ([, a], [, b]) => a.segment.id - b.segment.id || a.offset - b.offset,
  );

  const output = await openFile(tempPath, "w");
  try {
    const moves: Move[] = [];
    let size = 0;
    for (const [key, record] of records) {
      let move: Move | undefined;
      if (record.type === RecordType.Set) {
        const entry = index.get(key);
        // Overwritten or deleted since (by a write to a newer segment): no need to copy it.
        if (entry?.segment !== record.segment.id || entry.valueOffset !== record.valueOffset) {
          continue;
        }
        const to = {
          segment: outputId,
          valueOffset: size + (record.valueOffset - record.offset),
          valueSize: entry.valueSize,
        };
        move = { key, from: entry, to };
      } else if (!record.olderCopy) {
        // A tombstone with no older copy of its key left to hide: drop it.
        continue;
      }
      // Otherwise keep the tombstone. Its key has an older copy in an input that may survive
      // a crash during step 3, and without the tombstone, the deleted key would come back.

      const bytes = Buffer.alloc(record.size);
      await readExactly(record.segment.file, bytes, record.offset);
      decodeRecord(bytes, record.offset); // verify the checksum: never copy damaged data
      await writeAll(output, bytes);
      if (move) moves.push(move);
      size += record.size;
    }
    await output.sync(); // the new file must be durable BEFORE it replaces anything
    await output.close();
    return { moves, size };
  } catch (err) {
    await output.close().catch(() => undefined);
    await rm(tempPath, { force: true });
    throw err;
  }
}

/** Reads every input and finds the last record of each key. */
async function findLatestRecords(inputs: readonly Segment[]): Promise<Map<string, Latest>> {
  const latest = new Map<string, Latest>();
  for (const segment of inputs) {
    const { validEnd, fileSize } = await replaySegment(segment.file, (record) => {
      const key = mapKey(record.key); // a string copy: don't keep the record's Buffer alive
      const previous = latest.get(key);
      latest.set(key, {
        segment,
        type: record.type,
        offset: record.offset,
        size: record.size,
        valueOffset: record.valueOffset,
        olderCopy:
          previous !== undefined && (previous.segment.id < segment.id || previous.olderCopy),
      });
    });
    if (validEnd !== fileSize) {
      throw new CorruptionError(`segment ${segment.id} is damaged at offset ${validEnd}`);
    }
  }
  return latest;
}
```

**Part 1: `findLatestRecords(inputs)`**

- Replays every input, oldest first, into a `Map` of key → **the last record seen**. Later
  records overwrite earlier ones, so at the end each key maps to its newest record in the inputs.
  Unlike the index, this map also keeps keys whose last record is a **tombstone**.
- `olderCopy`: "does an input older than this record's segment also hold this key?" It is true if
  there was a previous record **in an older segment**, or if the previous record already had an
  older copy itself (the fact carries forward). Two records of a key in the **same** segment don't
  count: they live and die together.
- `mapKey(record.key)` makes a string copy, so the map doesn't keep each record's Buffer (and its
  value) alive. Only small numbers are kept per key.
- `validEnd !== fileSize` → `CorruptionError`. Inputs are immutable and were checked by `open()`,
  so damage here means the disk changed under us. Never copy around damage.

**Part 2: deciding what to copy**

- Records are sorted by **(segment, offset)**: the inputs are read front to back (friendly to the
  disk), and the output keeps the original order.
- **A `Set` record** is copied only if the **index still points at it**. If the key was
  overwritten or deleted since (by a write to a newer segment), the index points elsewhere or
  nowhere, and copying would only produce dead data. If it is copied, a `Move` is recorded:
  - `from`: the index entry object we saw (for the compare-and-swap later).
  - `to`: the same value in the new file. `size` is where the record will start in the new file;
    `record.valueOffset - record.offset` is how far into the record the value starts
    (header + key). Their sum is the new `valueOffset`.
- **A tombstone** is kept only if `olderCopy` is true. This is the rule ADR-0007's "Found during
  implementation" section explains: a tombstone in the **newest** input is destroyed by the
  rename, while an older input holding the key may survive a crash. Keeping the tombstone in the
  new file means it still replays **after** any survivor, and the key stays deleted.
  A tombstone whose key appears only in its own segment hides nothing outside that segment, so it
  is dropped.

**Part 3: copying**

- The record's **raw bytes** are copied, with their CRC; nothing is re-encoded.
- `decodeRecord(bytes, ...)` re-verifies the checksum first: data damaged on disk since `open()`
  must not be laundered into a new file with a valid layout.
- `"w"` creates or empties `compact.tmp`. `writeAll` appends at the file's position.
- **`output.sync()` before returning**: the new file must be durable **before** it replaces
  anything. Otherwise, after a power cut, the rename could survive while the data didn't, and both
  old and new data would be lost.
- On any error, the half-written temp file is closed and deleted, and the error is rethrown.
  `.catch(() => undefined)` on `close()` makes sure the cleanup itself can't hide the real error.

**Known cost:** one `write` call per record. Copying through a larger buffer would be faster; the
Stage 7 benchmarks will show whether it matters.

### File 5: `kv.ts` (changed)

**Why.** The engine now manages many files. Five changes: `open()` replays every segment; writes
roll to a new segment when the active one is full; `get()` reads from the right file and registers
its read; `stats()`; and `compact()` with the swap.

```ts
import { mkdir, open as openFile, rename, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { type CompactedFile, writeCompacted } from "./compaction.js";
import { CorruptionError, DatabaseClosedError, StorageError } from "./errors.js";
import { fsyncDirectory, readExactly, writeAll } from "./io.js";
import { type IndexEntry, type KeyDir, mapKey } from "./keydir.js";
import { validateKey, validateValue } from "./limits.js";
import { HEADER_SIZE, RecordType, decodeRecord, encodeRecord } from "./record.js";
import { replaySegment } from "./recovery.js";
import {
  COMPACTION_TEMP_FILE,
  type Segment,
  createSegment,
  listSegmentIds,
  openSegment,
  segmentFileName,
} from "./segments.js";

const DEFAULT_MAX_SEGMENT_BYTES = 64 * 1024 * 1024;

export type SyncMode = "always" | "none";

export interface KVOptions {
  /** "always" (default): fsync before each write resolves. "none": let the OS decide. */
  sync?: SyncMode;
  /** Start a new segment file when the active one would grow past this. Default 64 MiB. */
  maxSegmentBytes?: number;
}

/** What `open()` had to repair after a crash. */
export interface RecoveryReport {
  /** Bytes of torn tail cut off the end of the newest segment (0 after a clean shutdown). */
  truncatedBytes: number;
}

export interface SegmentStats {
  id: number;
  /** The file's size. */
  bytes: number;
  /** Bytes of records the index still points at. The rest is dead: overwritten or deleted. */
  liveBytes: number;
  /** True for the segment that writes go to. Compaction leaves it alone. */
  active: boolean;
}

export interface KVStats {
  keys: number;
  totalBytes: number;
  liveBytes: number;
  /** Oldest first. */
  segments: SegmentStats[];
}

export interface CompactionResult {
  /** How many segment files were merged (0 if there was nothing to compact). */
  segmentsCompacted: number;
  bytesBefore: number;
  bytesAfter: number;
}

export class KV {
  readonly #dir: string;
  readonly #sync: SyncMode;
  readonly #maxSegmentBytes: number;
  readonly #index: KeyDir;
  readonly #recovery: RecoveryReport;
  /** Every open segment by id, oldest first. */
  readonly #segments: Map<number, Segment>;
  /** The newest segment: the only one written to. */
  #active: Segment;
  /** Writes run one at a time: each one waits for this promise. */
  #queue: Promise<unknown> = Promise.resolve();
  /** Compactions run one at a time too. */
  #compaction: Promise<unknown> = Promise.resolve();
  /** Reads in progress. Compaction waits for them before it closes the files they read. */
  readonly #reads = new Set<Promise<unknown>>();
  /** Set when a write, fsync or compaction swap fails. After that, every write is refused. */
  #failure: StorageError | undefined;
  #closed = false;

  private constructor(
    dir: string,
    options: { sync: SyncMode; maxSegmentBytes: number },
    index: KeyDir,
    segments: Segment[],
    recovery: RecoveryReport,
  ) {
    this.#dir = dir;
    this.#sync = options.sync;
    this.#maxSegmentBytes = options.maxSegmentBytes;
    this.#index = index;
    this.#segments = new Map(segments.map((segment) => [segment.id, segment]));
    this.#active = segments[segments.length - 1]!; // open() always passes at least one
    this.#recovery = recovery;
  }

  /**
   * Opens the database in `dir` (creating it if needed): deletes what a crashed compaction left
   * behind, replays every segment oldest first, and repairs a torn tail on the newest one.
   */
  static async open(dir: string, options: KVOptions = {}): Promise<KV> {
    const sync = options.sync ?? "always";
    const maxSegmentBytes = options.maxSegmentBytes ?? DEFAULT_MAX_SEGMENT_BYTES;
    if (!Number.isSafeInteger(maxSegmentBytes) || maxSegmentBytes < 1) {
      throw new RangeError(`maxSegmentBytes must be a positive integer, got ${maxSegmentBytes}`);
    }

    await mkdir(dir, { recursive: true });
    // A compaction that crashed before its rename: the old segments are all still there.
    await rm(path.join(dir, COMPACTION_TEMP_FILE), { force: true });

    const ids = await listSegmentIds(dir);
    const segments: Segment[] = [];
    try {
      if (ids.length === 0) {
        segments.push(await createSegment(dir, 1));
      } else {
        const newestId = ids[ids.length - 1];
        for (const id of ids) segments.push(await openSegment(dir, id, id === newestId));
      }

      const index: KeyDir = new Map();
      let truncatedBytes = 0;
      for (const segment of segments) {
        // Oldest first, so a newer record of a key replaces an older one.
        const { validEnd, fileSize } = await replaySegment(segment.file, (record) => {
          const k = mapKey(record.key);
          if (record.type === RecordType.Set) {
            index.set(k, {
              segment: segment.id,
              valueOffset: record.valueOffset,
              valueSize: record.valueSize,
            });
          } else {
            index.delete(k);
          }
        });

        if (validEnd < fileSize) {
          // Only the newest segment can have a torn tail: a segment is fsynced before the
          // next one is created. Damage anywhere else is damage to acknowledged data.
          if (segment !== segments[segments.length - 1]) {
            throw new CorruptionError(
              `${segmentFileName(segment.id)} is damaged at offset ${validEnd}, but it is not the newest segment`,
            );
          }
          // Cut the torn tail off and make the cut durable BEFORE any new write is appended.
          await truncateDurably(path.join(dir, segmentFileName(segment.id)), validEnd);
          truncatedBytes = fileSize - validEnd;
        }
        segment.size = validEnd;
      }
      return new KV(dir, { sync, maxSegmentBytes }, index, segments, { truncatedBytes });
    } catch (err) {
      // Don't leak open files if opening fails.
      await Promise.allSettled(segments.map((segment) => segment.file.close()));
      throw err;
    }
  }

  get dir(): string {
    return this.#dir;
  }

  /** What `open()` repaired. */
  get recovery(): RecoveryReport {
    return { ...this.#recovery };
  }

  async get(key: Buffer): Promise<Buffer | undefined> {
    this.#ensureOpen();
    validateKey(key);
    const k = mapKey(key);
    const entry = this.#index.get(k);
    if (entry === undefined) return undefined;
    const segment = this.#segments.get(entry.segment);
    if (segment === undefined) {
      throw new CorruptionError(`index points at missing segment ${entry.segment}`);
    }

    // The entry and the file are looked up together, with no await in between, and the read is
    // registered before the first await, so compaction can't close the file under it.
    const read = readValue(segment, entry, k);
    this.#reads.add(read);
    try {
      return await read;
    } finally {
      this.#reads.delete(read);
    }
  }

  async set(key: Buffer, value: Buffer): Promise<void> {
    this.#ensureOpen();
    validateKey(key);
    validateValue(value);
    // Take everything we need from the caller's Buffers NOW, before any await.
    const k = mapKey(key);
    const record = encodeRecord(RecordType.Set, key, value);
    const valueStart = HEADER_SIZE + key.length;
    const valueSize = value.length;

    await this.#enqueue(async () => {
      const { segment, offset } = await this.#append(record);
      this.#index.set(k, { segment, valueOffset: offset + valueStart, valueSize });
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

  /** How much of each segment is live. Dead bytes are what `compact()` would reclaim. */
  stats(): KVStats {
    this.#ensureOpen();
    const liveBySegment = new Map<number, number>();
    for (const [k, entry] of this.#index) {
      // k is latin1: one character per key byte, so k.length is the key's size in bytes.
      const recordSize = HEADER_SIZE + k.length + entry.valueSize;
      liveBySegment.set(entry.segment, (liveBySegment.get(entry.segment) ?? 0) + recordSize);
    }

    const segments = [...this.#segments.values()].map((segment) => ({
      id: segment.id,
      bytes: segment.size,
      liveBytes: liveBySegment.get(segment.id) ?? 0,
      active: segment === this.#active,
    }));
    return {
      keys: this.#index.size,
      totalBytes: segments.reduce((sum, s) => sum + s.bytes, 0),
      liveBytes: segments.reduce((sum, s) => sum + s.liveBytes, 0),
      segments,
    };
  }

  /**
   * Merges every immutable segment into one file holding only live data (ADR-0007).
   * Reads and writes keep working while it runs. Calls made during a compaction wait for it.
   */
  async compact(): Promise<CompactionResult> {
    this.#ensureOpen();
    const result = this.#compaction.then(() => this.#compactNow());
    this.#compaction = result.catch(() => undefined);
    return result;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#compaction; // let a running compaction finish
    await this.#queue; // let writes that were already queued finish
    await Promise.allSettled([...this.#segments.values()].map((segment) => segment.file.close()));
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

  /** Appends one record (and fsyncs, if configured). Returns where it was written. */
  async #append(record: Buffer): Promise<{ segment: number; offset: number }> {
    if (this.#failure) throw this.#failure;
    try {
      // Never split a record across files. An empty segment takes any record, even a huge one.
      if (this.#active.size > 0 && this.#active.size + record.length > this.#maxSegmentBytes) {
        await this.#roll();
      }
      const active = this.#active;
      const offset = active.size;
      await writeAll(active.file, record);
      if (this.#sync === "always") await active.file.sync();
      active.size += record.length;
      return { segment: active.id, offset };
    } catch (err) {
      // The end of the file is now unknown, and a failed fsync can't safely be retried.
      this.#failure = new StorageError("write failed; database is read-only until reopened", err);
      throw this.#failure;
    }
  }

  /** Starts a new active segment. The old one stays open for reads, and is never written again. */
  async #roll(): Promise<void> {
    // fsync the full segment first, even with sync: "none" (it's once per segment). Then only
    // the newest segment can ever have a torn tail, which is what open() relies on.
    await this.#active.file.sync();
    const next = await createSegment(this.#dir, this.#active.id + 1);
    this.#segments.set(next.id, next);
    this.#active = next;
  }

  async #compactNow(): Promise<CompactionResult> {
    if (this.#failure) throw this.#failure;
    // The inputs are every segment except the active one, chosen now. Segments created by
    // writes during the compaction are newer than all of them and are left alone.
    const inputs = [...this.#segments.values()].filter((segment) => segment !== this.#active);
    const newest = inputs[inputs.length - 1];
    if (newest === undefined) return { segmentsCompacted: 0, bytesBefore: 0, bytesAfter: 0 };
    const bytesBefore = inputs.reduce((sum, segment) => sum + segment.size, 0);
    const tempPath = path.join(this.#dir, COMPACTION_TEMP_FILE);

    // Step 1: copy. Runs alongside reads and writes.
    const output = await writeCompacted(inputs, this.#index, newest.id, tempPath);

    // Steps 2 and 3 run in the write queue, so no write happens in the middle of the swap.
    await this.#enqueue(() => this.#swap(inputs, newest, output, tempPath));
    return { segmentsCompacted: inputs.length, bytesBefore, bytesAfter: output.size };
  }

  async #swap(
    inputs: Segment[],
    newest: Segment,
    output: CompactedFile,
    tempPath: string,
  ): Promise<void> {
    const file = await openFile(tempPath, "r");
    try {
      // No await from here to the end of the loop: a get() sees either the old state or the
      // new one, never a mix.
      for (const segment of inputs) {
        if (segment !== newest) this.#segments.delete(segment.id);
      }
      // Same id as the newest input: the file is about to be renamed to that name. Replacing an
      // existing key keeps its place in the Map, so the Map stays in id order (oldest first).
      this.#segments.set(newest.id, { id: newest.id, file, size: output.size });
      for (const { key, from, to } of output.moves) {
        // Compare-and-swap: only if the key was not overwritten or deleted while we copied.
        if (this.#index.get(key) === from) this.#index.set(key, to);
      }

      // Reads that started before the swap may still be using the old files. Wait for them,
      // then close the files: Windows may refuse to replace or delete a file that is open.
      await Promise.allSettled([...this.#reads]);
      await Promise.all(inputs.map((segment) => segment.file.close()));

      // Step 2: atomically replace the newest input with the new file.
      await rename(tempPath, path.join(this.#dir, segmentFileName(newest.id)));
      await fsyncDirectory(this.#dir);
      // Step 3: delete the other inputs. Thanks to the kept tombstones, a crash part-way through
      // is safe whichever files survive (ADR-0007); oldest first is simply the natural order.
      for (const segment of inputs) {
        if (segment !== newest) await unlink(path.join(this.#dir, segmentFileName(segment.id)));
      }
      await fsyncDirectory(this.#dir);
    } catch (err) {
      // Memory and disk may now disagree. Reads still work; reopening repairs the rest.
      this.#failure = new StorageError(
        "compaction failed; database is read-only until reopened",
        err,
      );
      throw this.#failure;
    }
  }
}

/** Reads a record and checks it is the one the index entry promises. Returns its value. */
async function readValue(segment: Segment, entry: IndexEntry, k: string): Promise<Buffer> {
  // k is latin1, so k.length is the key's size in bytes.
  const recordOffset = entry.valueOffset - HEADER_SIZE - k.length;
  const record = Buffer.alloc(HEADER_SIZE + k.length + entry.valueSize);
  await readExactly(segment.file, record, recordOffset);

  // Verify the WHOLE record (not just the value): its checksum and its key.
  const decoded = decodeRecord(record, recordOffset);
  if (decoded.type !== RecordType.Set || mapKey(decoded.key) !== k) {
    throw new CorruptionError(
      `index points at the wrong record in segment ${segment.id} at offset ${recordOffset}`,
    );
  }
  // `value` is a view into `record`, a Buffer nobody else holds, so no copy is needed.
  return decoded.value;
}

/**
 * Cuts the file at `length` and fsyncs the cut.
 * Uses its own read-write handle: on Windows, an append-mode handle may only add data at the end,
 * and truncating through it fails with EPERM.
 */
async function truncateDurably(file: string, length: number): Promise<void> {
  const handle = await openFile(file, "r+");
  try {
    await handle.truncate(length);
    await handle.sync();
  } finally {
    await handle.close();
  }
}
```

**New options and types**

- `maxSegmentBytes` (default 64 MiB). Checked in `open()`: `Number.isSafeInteger` rejects `1.5`,
  `NaN` and `Infinity`; `< 1` rejects zero and negatives. It throws `RangeError` (a built-in
  error for "a number outside the allowed range"), not a `KVError`: it's a programming mistake by
  the caller, not a database condition.
- `SegmentStats`, `KVStats`, `CompactionResult`: the shapes of what `stats()` and `compact()`
  return. They are **plain data**, ready to be sent as JSON to the Stage 8 dashboard.

**New fields**

- `#segments: Map<number, Segment>`: every open segment by id. A `Map` keeps insertion order,
  and segments are always added with a higher id, so iterating it goes oldest first.
- `#active`: the segment writes go to. Replaces Stage 3's `#file` and `#end` (now `#active.file`
  and `#active.size`).
- `#compaction`: a second promise chain like `#queue`, so compactions run one at a time.
- `#reads`: the set of reads in progress (see `get`).

**`open()`**

1. Validate options, create the folder.
2. **Delete `compact.tmp`** if it exists (`force: true` = no error if it doesn't). It can only be a
   compaction that crashed before its rename, so the old segments are all still there.
3. List segments. None → create `000001.log`. Otherwise open them all; only the newest for
   appending.
4. Replay each, **oldest first**, into one index. Each `Set` stores `segment: segment.id`; a
   tombstone deletes the key, whichever segment set it.
5. **A torn tail is accepted only on the newest segment.** Anywhere else it is a
   `CorruptionError`. This is only sound because `#roll()` fsyncs a segment before creating the
   next one: a crash can only ever tear the newest one.
6. `segment.size = validEnd` for every segment.
7. If anything fails, every segment opened so far is closed (`Promise.allSettled` closes them all
   even if one `close` fails).

**`get()`**

- Looks up the entry, then the segment **by the entry's id**. A missing segment means the index
  and the files disagree: `CorruptionError`.
- **No `await` between looking up the entry and looking up the file.** JavaScript runs one piece
  of code at a time and only switches at an `await`; the swap also changes the index and the
  segment map with no `await` in between. So a `get` sees either the old entry with the old file,
  or the new entry with the new file, never a mix.
- `readValue(...)` is called **without** `await` first, so the read is added to `#reads` in the
  same synchronous step, before anything else can run. The `finally` removes it when done.
- `readValue` (a module function now) is Stage 3's verified read. It takes the key as the
  `string` `k` (whose length is the key's size in bytes), so it doesn't need the caller's Buffer
  at all once the read has started.

**`set()`, `delete()`**: `set` stores the `segment` that `#append` returns. `delete` is unchanged.

**`#append()` and `#roll()`**

- Before writing: if the active segment is **not empty** and the record **wouldn't fit**, roll.
  "Not empty" means a record bigger than `maxSegmentBytes` still gets written: it goes alone into
  a fresh segment, instead of rolling forever. A record never straddles two files.
- `#roll()` **fsyncs the full segment first**, even with `sync: "none"`. It costs one fsync per
  64 MiB, and it is what lets `open()` say "only the newest segment can be torn".
- The old active segment stays open (for reads) but is never written again.
- The roll is inside `#append`'s `try`: if creating the next file fails, the database becomes
  read-only, like any other failed write.

**`stats()`**

- Walks the index once, adding each live record's size (`HEADER_SIZE + k.length + valueSize`) to
  its segment's total. `k.length` is the key size in bytes because `k` is a `latin1` string.
- Everything else in a segment is dead (overwritten values and tombstones).
- It is synchronous and O(number of keys). Fine for a dashboard refresh; Stage 7 could maintain
  the counters incrementally instead.

**`compact()` and `#compactNow()`**

- `compact()` chains onto `#compaction`, exactly like `#enqueue` does for writes: a second call
  waits for the first.
- **Inputs = every segment except the active one, chosen once, at the start.** Segments created
  by writes during the compaction are newer than every input, so they are left alone.
- No inputs → return zeros, change nothing.
- Step 1, `writeCompacted(...)`, runs **outside** the write queue: writes continue meanwhile.
- Steps 2 and 3, `#swap(...)`, run **inside** the write queue.

**`#swap()`: the delicate part**

1. Open the new file (still called `compact.tmp`) for reading.
2. **Synchronously, with no `await`:**
   - remove the older inputs from `#segments`, and put the new file under the **newest input's
     id**, the name it is about to get. `Map.set` on a key that already exists keeps its
     **position**, so the Map stays in id order. (Deleting it and adding it again would move it
     to the end: see lesson 4 below.)
   - apply each `Move` **only if `this.#index.get(key) === from`**. This is **compare-and-swap**:
     if a write changed the key after the copy saw it, the index holds a different object, and
     the newer value is kept.
3. **Wait for reads in flight**: they may hold the old file handles. Then close the old handles.
   On Windows, a file that is still open may not be replaceable or deletable.
4. **Step 2:** `rename(compact.tmp → 0000M.log)` replaces the newest input atomically; fsync the
   directory.
5. **Step 3:** delete the other inputs oldest first; fsync the directory.
6. If anything fails after step 2 began, memory and disk may disagree. The database becomes
   read-only (`#failure`); reads keep working, and reopening rebuilds everything from disk.

The new file is renamed **while it is open** (handle from step 1). This works on Linux and
Windows: Node opens files on Windows with `FILE_SHARE_DELETE`, which allows renaming an open file.
What would fail on Windows is replacing the **target** while it is open, which is why the old
handles are closed first.

**`close()`** now waits for a running compaction, then for queued writes, then closes **all**
segment files.

### File 6: `index.ts` (changed)

```ts
export {
  KV,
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
```

Exports the new public types: `CompactionResult`, `KVStats`, `SegmentStats`, and
`RecoveryReport` (which `kv.ts` already exported but `index.ts` didn't). `Segment` and the
compaction internals stay private to the package.

### The tests

| File                      | Tests          | What it proves                                                                                                                                                                                                    |
| ------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/segments.test.ts`   | 12             | Rolling at the limit; oversized records get their own file; reads across files; newest record wins on reopen; torn tail repaired on the newest segment only; option validation; stats                             |
| `test/compaction.test.ts` | 14             | Merging reclaims dead bytes; the output takes the newest input's id; segments stay in id order; tombstones dropped or kept; writes and reads during compaction; `close()` waits; every crash point (16 file sets) |
| `test/crash/writer.mjs`   | (crash helper) | Now uses 512-byte segments and compacts every 20 writes, so some kills land in the middle of a compaction                                                                                                         |

```ts
import { appendFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CorruptionError, KV, type KVOptions } from "../src/index.js";
import { b, makeTempDir, removeDir } from "./helpers.js";

describe("segments", () => {
  let dir: string;
  let db: KV | undefined;

  const openDb = async (options: KVOptions = {}): Promise<KV> => {
    db = await KV.open(dir, { sync: "none", ...options });
    return db;
  };
  const reopen = async (options: KVOptions = {}): Promise<KV> => {
    await db?.close();
    return openDb(options);
  };
  const logFiles = async (): Promise<string[]> =>
    (await readdir(dir)).filter((name) => name.endsWith(".log")).sort();
  const sizeOf = async (name: string): Promise<number> => (await stat(path.join(dir, name))).size;

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    await db?.close();
    db = undefined;
    await removeDir(dir);
  });

  describe("rolling", () => {
    it("starts a new segment when the next record would not fit", async () => {
      const kv = await openDb({ maxSegmentBytes: 30 });
      await kv.set(b("a"), b("1")); // 13 bytes
      await kv.set(b("b"), b("2")); // 26 bytes: still fits
      expect(await logFiles()).toEqual(["000001.log"]);
      await kv.set(b("c"), b("3")); // 39 > 30: goes to a new file
      expect(await logFiles()).toEqual(["000001.log", "000002.log"]);
      expect(await sizeOf("000001.log")).toBe(26);
      expect(await sizeOf("000002.log")).toBe(13);
    });

    it("puts a record bigger than the limit in a segment of its own", async () => {
      const kv = await openDb({ maxSegmentBytes: 1 });
      await kv.set(b("a"), b("1"));
      await kv.set(b("b"), b("2"));
      await kv.delete(b("a"));
      expect(await logFiles()).toEqual(["000001.log", "000002.log", "000003.log"]);
    });

    it("reads values from every segment", async () => {
      const kv = await openDb({ maxSegmentBytes: 40 });
      for (let i = 0; i < 20; i++) await kv.set(b(`k${i}`), b(`v${i}`));
      expect((await logFiles()).length).toBeGreaterThan(5);
      for (let i = 0; i < 20; i++) expect(await kv.get(b(`k${i}`))).toEqual(b(`v${i}`));
    });

    it("rejects a maxSegmentBytes that is not a positive integer", async () => {
      for (const maxSegmentBytes of [0, -1, 1.5, Number.NaN]) {
        await expect(KV.open(dir, { maxSegmentBytes })).rejects.toThrow(RangeError);
      }
    });
  });

  describe("reopening", () => {
    it("replays segments oldest first, so the newest record of a key wins", async () => {
      const kv = await openDb({ maxSegmentBytes: 1 });
      await kv.set(b("a"), b("old")); // segment 1
      await kv.set(b("a"), b("new")); // segment 2
      await kv.set(b("gone"), b("x")); // segment 3
      await kv.delete(b("gone")); // segment 4
      const reopened = await reopen();
      expect(await reopened.get(b("a"))).toEqual(b("new"));
      expect(await reopened.get(b("gone"))).toBeUndefined();
    });

    it("keeps everything across reopens, with any segment size", async () => {
      const model = new Map<string, string>();
      let kv = await openDb({ maxSegmentBytes: 64 });
      for (let round = 0; round < 3; round++) {
        for (let i = 0; i < 40; i++) {
          const key = `k${(i * 7 + round) % 25}`;
          if (i % 5 === 4) {
            await kv.delete(b(key));
            model.delete(key);
          } else {
            await kv.set(b(key), b(`${round}-${i}`));
            model.set(key, `${round}-${i}`);
          }
        }
        kv = await reopen({ maxSegmentBytes: 64 * (round + 2) });
        for (let i = 0; i < 25; i++) {
          const expected = model.get(`k${i}`);
          expect(await kv.get(b(`k${i}`))).toEqual(
            expected === undefined ? undefined : b(expected),
          );
        }
      }
    });

    it("appends to the newest segment after reopening", async () => {
      const kv = await openDb({ maxSegmentBytes: 30 });
      await kv.set(b("a"), b("1"));
      await kv.set(b("b"), b("2"));
      await kv.set(b("c"), b("3")); // segment 2
      const reopened = await reopen({ maxSegmentBytes: 30 });
      await reopened.set(b("d"), b("4")); // 13 + 13 = 26: still fits in segment 2
      expect(await logFiles()).toEqual(["000001.log", "000002.log"]);
      expect(await sizeOf("000002.log")).toBe(26);
    });

    it("ignores files that are not segments", async () => {
      await writeFile(path.join(dir, "notes.txt"), "hello");
      const kv = await openDb();
      await kv.set(b("a"), b("1"));
      expect(await (await reopen()).get(b("a"))).toEqual(b("1"));
    });
  });

  describe("damage", () => {
    async function twoSegments(): Promise<void> {
      const kv = await openDb({ maxSegmentBytes: 1 });
      await kv.set(b("a"), b("1"));
      await kv.set(b("b"), b("2"));
      await kv.close();
      db = undefined;
    }

    it("repairs a torn tail on the newest segment", async () => {
      await twoSegments();
      await appendFile(path.join(dir, "000002.log"), Buffer.from([7, 7, 7, 7, 7]));
      const kv = await openDb();
      expect(kv.recovery.truncatedBytes).toBe(5);
      expect(await kv.get(b("b"))).toEqual(b("2"));
    });

    it("reports a torn tail on an older segment as corruption", async () => {
      await twoSegments();
      // Only the newest segment can be torn by a crash: segments are fsynced before rolling.
      await appendFile(path.join(dir, "000001.log"), Buffer.from([7, 7, 7, 7, 7]));
      await expect(openDb()).rejects.toThrow(CorruptionError);
    });
  });

  describe("stats()", () => {
    it("counts live and dead bytes per segment", async () => {
      const kv = await openDb({ maxSegmentBytes: 30 });
      await kv.set(b("a"), b("1")); // segment 1
      await kv.set(b("a"), b("2")); // segment 1: makes the first record dead
      await kv.set(b("b"), b("3")); // segment 2
      expect(kv.stats()).toEqual({
        keys: 2,
        totalBytes: 39,
        liveBytes: 26,
        segments: [
          { id: 1, bytes: 26, liveBytes: 13, active: false },
          { id: 2, bytes: 13, liveBytes: 13, active: true },
        ],
      });
    });

    it("counts a deleted key's records as dead", async () => {
      const kv = await openDb();
      await kv.set(b("a"), b("1"));
      await kv.delete(b("a"));
      expect(kv.stats()).toMatchObject({ keys: 0, totalBytes: 25, liveBytes: 0 });
    });
  });
});
```

**Notes on `segments.test.ts`**

- `maxSegmentBytes: 1` gives **every record its own file**: the simplest way to control exactly
  which record lands in which segment.
- Record sizes are easy to compute: `set("a", "1")` is 11 + 1 + 1 = 13 bytes, `delete("a")` is 12.
  The rolling test uses them to assert exact file sizes.
- The damage tests append 5 bytes of `7`s: not zeros, but at the end of the file, so on the
  newest segment it is a torn tail, and on an older one it must be corruption.

```ts
import { readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseClosedError, KV, type KVOptions } from "../src/index.js";
import { b, makeTempDir, removeDir } from "./helpers.js";

/** Every file in `dir`, by name. */
async function snapshot(dir: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  for (const name of await readdir(dir)) files.set(name, await readFile(path.join(dir, name)));
  return files;
}

/** Makes `dir` hold exactly `files`. */
async function restore(dir: string, files: Map<string, Buffer>): Promise<void> {
  for (const name of await readdir(dir)) await unlink(path.join(dir, name));
  for (const [name, bytes] of files) await writeFile(path.join(dir, name), bytes);
}

describe("compaction", () => {
  let dir: string;
  let db: KV | undefined;

  const openDb = async (options: KVOptions = {}): Promise<KV> => {
    db = await KV.open(dir, { sync: "none", ...options });
    return db;
  };
  const reopen = async (options: KVOptions = {}): Promise<KV> => {
    await db?.close();
    return openDb(options);
  };
  const logFiles = async (): Promise<string[]> =>
    (await readdir(dir)).filter((name) => name.endsWith(".log")).sort();

  /** Checks that the database holds exactly what `model` says (for keys k0..k{n-1}). */
  async function expectModel(kv: KV, model: Map<string, string>, n: number): Promise<void> {
    for (let i = 0; i < n; i++) {
      const expected = model.get(`k${i}`);
      expect(await kv.get(b(`k${i}`)), `k${i}`).toEqual(
        expected === undefined ? undefined : b(expected),
      );
    }
  }

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    await db?.close();
    db = undefined;
    await removeDir(dir);
  });

  describe("what it does", () => {
    it("merges the immutable segments into one file of live data", async () => {
      const kv = await openDb({ maxSegmentBytes: 100 });
      const model = new Map<string, string>();
      for (let i = 0; i < 200; i++) {
        await kv.set(b(`k${i % 10}`), b(`v${i}`)); // each key overwritten 20 times
        model.set(`k${i % 10}`, `v${i}`);
      }
      const before = kv.stats();
      const result = await kv.compact();

      expect(result.segmentsCompacted).toBe(before.segments.length - 1);
      expect(result.bytesAfter).toBeLessThan(result.bytesBefore);
      const after = kv.stats();
      expect(after.segments).toHaveLength(2); // the merged file + the active one
      expect(after.segments[0]!.bytes).toBe(after.segments[0]!.liveBytes); // nothing dead left
      expect(after.liveBytes).toBe(before.liveBytes);
      expect(await logFiles()).toHaveLength(2);
      await expectModel(kv, model, 10);
      await expectModel(await reopen(), model, 10);
    });

    it("gives the merged file the id of the newest input", async () => {
      const kv = await openDb({ maxSegmentBytes: 1 });
      for (let i = 0; i < 5; i++) await kv.set(b(`k${i}`), b("v")); // segments 1..5
      await kv.compact();
      expect(await logFiles()).toEqual(["000004.log", "000005.log"]);
    });

    it("does nothing when there is only the active segment", async () => {
      const kv = await openDb();
      await kv.set(b("a"), b("1"));
      expect(await kv.compact()).toEqual({ segmentsCompacted: 0, bytesBefore: 0, bytesAfter: 0 });
      expect(await logFiles()).toEqual(["000001.log"]);
    });

    it("drops a tombstone that has nothing left to hide", async () => {
      const kv = await openDb({ maxSegmentBytes: 30 });
      await kv.set(b("x"), b("1")); // segment 1
      await kv.delete(b("x")); // segment 1 (25 bytes)
      await kv.set(b("y"), b("2")); // segment 2
      expect((await kv.compact()).bytesAfter).toBe(0);
      expect(await (await reopen()).get(b("x"))).toBeUndefined();
    });

    it("can run again and again", async () => {
      const kv = await openDb({ maxSegmentBytes: 64 });
      const model = new Map<string, string>();
      for (let round = 0; round < 5; round++) {
        for (let i = 0; i < 30; i++) {
          const key = `k${(i * 3 + round) % 12}`;
          if (i % 4 === 3) {
            await kv.delete(b(key));
            model.delete(key);
          } else {
            await kv.set(b(key), b(`${round}.${i}`));
            model.set(key, `${round}.${i}`);
          }
        }
        await kv.compact();
        await expectModel(kv, model, 12);
      }
      await expectModel(await reopen({ maxSegmentBytes: 64 }), model, 12);
    });

    it("keeps segments in id order across compactions", async () => {
      const kv = await openDb({ maxSegmentBytes: 26 });
      await kv.set(b("x"), b("1")); // segment 1
      await kv.set(b("p"), b("1")); // segment 1 (26 bytes: full)
      await kv.delete(b("x")); // segment 2
      await kv.set(b("q"), b("1")); // segment 2
      await kv.set(b("y"), b("1")); // segment 3 (active)
      await kv.compact(); // merges 1 and 2 into a new 2, which keeps x's tombstone
      await kv.set(b("x"), b("2")); // segment 3: newer than the merged file
      await kv.set(b("z"), b("1")); // segment 4 (active)
      expect(kv.stats().segments.map((s) => s.id)).toEqual([2, 3, 4]);

      await kv.compact(); // merges 2 and 3: segment 3 is the newest input, not 2
      expect(kv.stats().segments.map((s) => s.id)).toEqual([3, 4]);
      const check = async (db: KV): Promise<void> => {
        expect(await db.get(b("x"))).toEqual(b("2"));
        for (const key of ["p", "q", "y", "z"]) expect(await db.get(b(key))).toEqual(b("1"));
      };
      await check(kv);
      await check(await reopen());
    });

    it("runs compactions one at a time", async () => {
      const kv = await openDb({ maxSegmentBytes: 40 });
      for (let i = 0; i < 30; i++) await kv.set(b(`k${i % 5}`), b(`v${i}`));
      const [first, second] = await Promise.all([kv.compact(), kv.compact()]);
      expect(first.segmentsCompacted).toBeGreaterThan(1);
      expect(second.segmentsCompacted).toBe(1); // only the file the first one made
      for (let i = 25; i < 30; i++) expect(await kv.get(b(`k${i % 5}`))).toEqual(b(`v${i}`));
    });
  });

  describe("alongside reads and writes", () => {
    it("never loses a write made while it runs", async () => {
      let kv = await openDb({ maxSegmentBytes: 1024 });
      for (let i = 0; i < 600; i++) await kv.set(b(`k${i % 200}`), b(`old${i}`));
      // fsync every write from now on: the writes below become slower than the copy.
      kv = await reopen({ sync: "always", maxSegmentBytes: 1024 });

      const compaction = kv.compact();
      // Queued now, so all of them run BEFORE the swap (which is queued when the copy is done).
      // Keys the copy takes before their write lands must keep the newer value at the swap:
      // that is compare-and-swap's job.
      const writes = Array.from({ length: 200 }, (_, i) =>
        i % 5 === 0 ? kv.delete(b(`k${i}`)) : kv.set(b(`k${i}`), b(`new${i}`)),
      );
      await Promise.all([compaction, ...writes]);

      const model = new Map<string, string>();
      for (let i = 0; i < 200; i++) if (i % 5 !== 0) model.set(`k${i}`, `new${i}`);
      await expectModel(kv, model, 200);
      await expectModel(await reopen(), model, 200);
    });

    it("keeps reads working while files are swapped and closed", async () => {
      const kv = await openDb({ maxSegmentBytes: 128 });
      for (let i = 0; i < 200; i++) await kv.set(b(`k${i % 50}`), b(`v${i}`));

      let compacting = true;
      const compaction = kv.compact().finally(() => (compacting = false));
      let reads = 0;
      while (compacting) {
        // Many reads at once, so some are still in flight when the swap happens.
        const values = await Promise.all(Array.from({ length: 50 }, (_, i) => kv.get(b(`k${i}`))));
        values.forEach((value, i) => expect(value).toEqual(b(`v${150 + i}`)));
        reads += values.length;
      }
      await compaction;
      expect(reads).toBeGreaterThan(0);
    });

    it("is waited for by close()", async () => {
      const kv = await openDb({ maxSegmentBytes: 64 });
      for (let i = 0; i < 50; i++) await kv.set(b(`k${i % 5}`), b(`v${i}`));
      const compaction = kv.compact();
      await kv.close();
      await expect(compaction).resolves.toMatchObject({ segmentsCompacted: expect.any(Number) });
      for (let i = 45; i < 50; i++)
        expect(await (await reopen()).get(b(`k${i % 5}`))).toEqual(b(`v${i}`));
    });

    it("is refused after close()", async () => {
      const kv = await openDb();
      await kv.close();
      await expect(kv.compact()).rejects.toThrow(DatabaseClosedError);
    });
  });

  describe("crash safety (ADR-0007)", () => {
    /*
     * Every record gets a segment of its own (maxSegmentBytes: 1):
     *   1: set x=1   2: set y=1   3: set y=2   4: set z=1   5: delete x   6: set w=1 (active)
     * Compaction merges 1..5 into a new 000005.log: y=2, z=1 and the tombstone of x.
     * x's tombstone must be kept: x=1 is in segment 1, which a crash may leave behind.
     */
    const expected = new Map([
      ["x", undefined],
      ["y", "2"],
      ["z", "1"],
      ["w", "1"],
    ]);

    async function expectFinalState(): Promise<void> {
      const kv = await openDb();
      for (const [key, value] of expected) {
        expect(await kv.get(b(key)), key).toEqual(value === undefined ? undefined : b(value));
      }
      await kv.close();
      db = undefined;
    }

    async function writeScenario(): Promise<void> {
      const kv = await openDb({ maxSegmentBytes: 1 });
      await kv.set(b("x"), b("1"));
      await kv.set(b("y"), b("1"));
      await kv.set(b("y"), b("2"));
      await kv.set(b("z"), b("1"));
      await kv.delete(b("x"));
      await kv.set(b("w"), b("1"));
      await kv.close();
      db = undefined;
    }

    /** Returns the files before compaction and the merged file it produces. */
    async function compactOnce(): Promise<{ before: Map<string, Buffer>; merged: Buffer }> {
      await writeScenario();
      const before = await snapshot(dir);
      await (await openDb()).compact();
      await db?.close();
      db = undefined;
      return { before, merged: await readFile(path.join(dir, "000005.log")) };
    }

    it("recovers from a crash while copying (a partial temp file is left)", async () => {
      await writeScenario();
      await writeFile(path.join(dir, "compact.tmp"), Buffer.from("half a record"));
      await expectFinalState();
      expect(await readdir(dir)).not.toContain("compact.tmp");
    });

    it("recovers from a crash at every point after the rename", async () => {
      const { before, merged } = await compactOnce();
      expect(merged.length).toBe(13 + 13 + 12); // y=2, z=1 and x's tombstone

      // After the rename, old segments 1..4 are deleted one by one. Deleting oldest first, a
      // crash leaves 1..4, 2..4, 3..4, 4 or nothing behind. Test every one of the 16 subsets:
      // with the tombstone rule, ANY set of survivors must give the same result.
      for (let survivors = 0; survivors < 16; survivors++) {
        const files = new Map(before);
        files.set("000005.log", merged);
        for (let id = 1; id <= 4; id++) {
          if ((survivors & (1 << (id - 1))) === 0) files.delete(`00000${id}.log`);
        }
        await restore(dir, files);
        await expectFinalState();
      }
    });

    it("drops the kept tombstone in a later compaction", async () => {
      await compactOnce();
      const kv = await openDb({ maxSegmentBytes: 1 });
      await kv.set(b("v"), b("1")); // rolls: segment 6 is no longer the active one
      await kv.compact(); // merges 5 and 6: nothing older than x's tombstone is left
      // The new 000006.log holds y=2, z=1 and w=1 only: x's tombstone is gone.
      expect((await stat(path.join(dir, "000006.log"))).size).toBe(3 * 13);
      await kv.close();
      db = undefined;
      await expectFinalState();
    });
  });
});
```

**Notes on `compaction.test.ts`**

- **The crash tests don't kill anything.** They build, **file by file**, exactly what a crash
  would leave on disk at each point, then open it:
  - `snapshot` and `restore` save and recreate a folder's files.
  - "while copying": the original files + a half-written `compact.tmp`.
  - "after the rename": the original files with `000005.log` replaced by the merged file, and then
    **every one of the 16 subsets** of segments 1–4 deleted. Deleting oldest first produces only
    5 of these 16; testing all of them proves the stronger claim from ADR-0007, that any set of
    survivors is safe.
  - This is deterministic: the same states every run, unlike a random kill.
- **"never loses a write made while it runs"** forces the race it tests. Writes use
  `sync: "always"` (slow), and all 200 are queued right after `compact()` starts, so they are all
  queued **before** the swap. Keys the copy takes before their write lands must keep the new value
  at the swap: that is compare-and-swap's job. (See "What building it taught us" for why the first
  two versions of this test proved nothing.)
- "keeps reads working" fires batches of 50 `get`s until the compaction finishes, so reads are in
  flight during the swap.

**The crash writer** (`test/crash/writer.mjs`):

```js
// Child process for the crash test. Writes forever, printing the number of each acknowledged
// write, until the parent kills it. It uses the compiled engine (dist/), so build first.
import { KV } from "../../dist/index.js";

const [dir, round] = process.argv.slice(2);
// Small segments and frequent compactions, so some kills land in the middle of a compaction.
const db = await KV.open(dir, { sync: "always", maxSegmentBytes: 512 });

for (let i = 0; ; i++) {
  await db.set(Buffer.from(`r${round}-k${i}`), Buffer.from(`value-${round}-${i}`));
  await db.set(Buffer.from(`counter-r${round}`), Buffer.from(String(i)));
  // Both writes have resolved: they are acknowledged, so report them.
  process.stdout.write(`${i}\n`);
  if (i % 20 === 19) await db.compact();
}
```

`crash.test.ts` itself is unchanged. Each kill now has a good chance of landing in the middle of a
compaction; a manual run showed a leftover `compact.tmp` after a kill, and the next `open()`
recovered.

## What building it taught us

**1. The design had a hole, and a test found it.** ADR-0007 first said "drop every tombstone;
deleting old files oldest-first keeps deleted keys deleted". But a tombstone in the **newest
input** is destroyed by the **rename** (step 2), not by a deletion (step 3), and no deletion order
can protect it. The crash-point test with `x=1` in segment 1 and `delete x` in segment 5 shows
`x` coming back. Fix: keep a tombstone when an older input holds its key. With that rule, **any**
set of surviving old files is safe, so the deletion order no longer matters for correctness.
ADR-0007 now has a "Found during implementation" section.

**2. A concurrency test that doesn't force the interleaving proves nothing.** The first version of
"never loses a write" overwrote keys while compaction ran, and passed. It **also passed with
compare-and-swap removed**. Counting showed why: by the time the copy started, the writes had
already overwritten every key, so the copy moved **zero** records and the swap had nothing to
check. A second version (writes in reverse order, then writes in a loop) had the same problem.
The final version queues the writes before the swap can be queued, which makes the race happen on
every run. With compare-and-swap removed, it now fails 5 runs out of 5.

**3. Some protections can't be caught by a test, and that's worth knowing.** Removing the "wait
for in-flight reads" step doesn't fail any test. Node's `FileHandle.close()` already waits for
operations that are running on that handle, so the reads in flight finish anyway. The engine
keeps its own tracking so it doesn't depend on that detail.

**4. A `Map` remembers insertion order, and that bit us.** The first `#swap` deleted **every**
input from `#segments`, then added the newest input's id again for the new file. A `Map` puts a
re-added key at the **end**, so the merged file ended up _after_ the active segment. The next
compaction then got its inputs in the wrong order: it treated the merged file as the newest
input, let its old tombstone beat a newer value, and lost the value. The 84 tests at that point
all passed. It was found by re-reading the code, and the test "keeps segments in id order across
compactions" now reproduces it. The fix: never delete the newest input's id; overwrite it, which
keeps its position.

**Checked by breaking the code on purpose:**

| Deliberate bug                                | Caught?                                                  |
| --------------------------------------------- | -------------------------------------------------------- |
| Drop **every** tombstone                      | Yes: crash at every point after the rename               |
| No compare-and-swap (always apply the move)   | Yes, 5/5 runs: never loses a write made while it runs    |
| Accept a torn tail in any segment             | Yes: torn tail on an older segment                       |
| Don't delete a leftover `compact.tmp`         | Yes: crash while copying                                 |
| Copy values that were overwritten since       | Yes: 5 tests (stale data, wrong sizes)                   |
| Re-add the merged file at the end of the Map  | Yes: keeps segments in id order across compactions       |
| Delete old segments **newest** first          | No, correctly: with the tombstone rule any order is safe |
| Don't wait for in-flight reads before closing | No: `FileHandle.close()` waits for them itself           |

Results in the reference build: `pnpm check` green, **85 tests** in 8 files (59 + 12 + 14). The
crash test passed 9 runs in a row with compaction running inside it.

## Code review: round 1 (my version)

Result when first submitted: `pnpm check` stopped at the formatting step. Run on their own, the
other checks showed **10 typecheck errors** and **73 failing tests**, and the crash test could
not even build the engine. Almost all of it came from one file.

| #   | Problem                                                                      | Effect                                                                                                                                 | Fix                                      |
| --- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| 1   | `segments.ts` was **empty** (0 bytes on disk: never typed, or not saved)     | 7 "has no exported member" errors in `kv.ts` and `compaction.ts`, and every test that opens a database failed                          | Typed the file in from the walkthrough   |
| 2   | Side effect of 1: `Segment` unknown, so `record.segment.id` had no type      | 3 more errors in `compaction.ts` ("`entry` is possibly undefined"): TypeScript's narrowing stops working when a type can't be resolved | Gone once `segments.ts` existed          |
| 3   | `compaction.ts` had Windows line endings (CRLF)                              | `format:check` failed                                                                                                                  | Converted to LF                          |
| 4   | No newline at the end of `compaction.ts`, `kv.ts`, `recovery.ts`, `index.ts` | `format:check` failed                                                                                                                  | `pnpm format`                            |
| 5   | `keydir.ts` comments: `//` instead of `/** */`, typos, `00001.log`           | Hover documentation lost; the file-name format was documented wrong (5 digits instead of 6)                                            | Rewrote as doc comments, fixed the typos |

After the fixes, every file is byte-for-byte the reference version: `pnpm check` green, **85
tests** in 8 files, crash test included.

**What went right:** `kv.ts` and `compaction.ts`, the hardest code of the stage, were typed
**exactly** right. That includes compare-and-swap, the Map-order fix, the tombstone rule and the
"no await between entry and file" rule in `get()`.

**Lessons**

- **One missing file can look like many bugs.** 10 type errors and 73 failures, but only one
  cause. Read the **first** error first: "Module './segments.js' has no exported member
  'Segment'" pointed straight at it. The `entry is possibly undefined` errors were noise caused by
  the missing type.
- **Check that the file is saved.** A tab with a dot (●) in VS Code has unsaved changes, and the
  tools only see what's on disk. `File > Auto Save` avoids this.
- **Line endings:** VS Code shows `CRLF` or `LF` in the status bar; click it to switch. Setting
  `"files.eol": "\n"` makes new files LF on Windows.

## Questions and answers

**Q4.1 — (Answered)** _"Compaction drops a tombstone. Describe exactly how a deleted key could come
back to life, and how your design prevents it."_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

**A tombstone is only needed while an older copy of its key exists somewhere.** It is the thing
that tells replay "ignore the value you saw earlier". Drop it while that earlier value still
exists, and replay sees the value with nothing after it saying "deleted".

The concrete case in this engine: `x=1` is in segment 1 and `delete x` is in segment 5.
Compaction merges segments 1–5:

1. It writes the live data into a temp file. `x` is dead, so it isn't copied.
2. It renames the temp file over `000005.log`. **The old segment 5, with the tombstone, is gone
   at this moment.**
3. It deletes segments 1–4.

A crash between steps 2 and 3 leaves `000001.log` (with `x=1`) plus the new `000005.log`
(without anything about `x`). On restart, replay finds `x=1` and nothing hides it: **the deleted
key is back.** Our first design (ADR-0007) had exactly this hole. It relied on deleting old files
oldest-first, but no deletion order can protect a tombstone that the **rename** destroyed.

**How the design prevents it:** compaction keeps a tombstone in the new file **if an older input
segment also holds its key**, because that older file might survive a crash. The new file
replays after every surviving old file, so the tombstone still wins. A tombstone whose key appears
only in its own segment, before it, hides nothing outside that segment, so it is dropped.

And it doesn't keep tombstones forever: after the old files are gone, the **next** compaction sees
no older copy and drops it. The test "recovers from a crash at every point after the rename"
builds all 16 possible sets of surviving files and checks that `x` stays deleted in every one.
It fails if the rule is removed.

**In an interview, add:** this is the general problem of **deletes in log-structured storage**.
LSM trees (RocksDB, Cassandra) have the same issue. They may drop a tombstone only when compacting
into the **bottom** level, where no older data can exist. Cassandra also waits a grace period
(`gc_grace_seconds`) so that replicas that missed the delete don't bring the data back.

**Q4.2 — (Answered)** _"A `set` overwrites a key while compaction is copying the old value of that
same key. What goes wrong if compaction updates the index blindly?"_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

**The newer value is silently replaced by the older one: a lost update.** The timeline:

1. Compaction copies `k=old` from an old segment into the new file, and remembers "move `k` to
   the new file at offset X".
2. Meanwhile, `set(k, "new")` writes to the active segment and points the index at it. The
   caller is told "saved".
3. Compaction finishes and applies its moves **blindly**: `index.set(k, new file @ X)`. The index
   now points at `old`.

From now on `get(k)` returns `old`, though the write was acknowledged. Nothing crashes and no
error appears. It's the worst kind of bug, because it only happens under concurrency, and only
in a narrow timing window.

On disk the data is actually fine (`k=new` in a newer segment replays last), so a restart
"fixes" it. That makes it even harder to notice: memory and disk disagree until the next restart.

**How we prevent it: compare-and-swap.** For every move, compaction remembers the exact index
entry object it saw (`from`). At the swap, inside the write queue, it updates the index **only if
the entry is still that same object**: `if (index.get(key) === from) index.set(key, to)`. Any
write in between replaced the entry with a new object, so the check fails and the newer value
stays. It works because entries are never changed in place, only replaced. That rule is written
in `keydir.ts`.

**Why the queue alone isn't enough:** the swap runs in the write queue, so no write happens
**during** the swap. But the **copy** runs outside the queue, for a long time, while writes keep
going. The race is between the copy and the writes, and only the compare-and-swap check catches
it.

**A lesson from testing this:** our first test of this passed even with compare-and-swap removed.
The writes all landed before the copy started, so no move was ever stale. The final test queues
200 slow (`sync: "always"`) writes right after `compact()` starts, so they are guaranteed to be
queued before the swap. Without compare-and-swap it fails every time. **A concurrency test must
force the interleaving it claims to test.**

**Q4.3 — (Answered)** _"Your process crashes half-way through compaction. Walk me through what
`open()` finds on disk, and why the result is still correct."_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

Compaction has three steps, and the answer depends on which one the crash interrupts. Say we
compact segments 1–5 and segment 6 is active.

**Crash during step 1 (copying into `compact.tmp`):**

- On disk: all old segments 1–5, untouched, segment 6, and a partial `compact.tmp`.
- `open()` deletes `compact.tmp` first, then replays 1–6 as if compaction never started.
- Correct because nothing the database relies on was changed yet: the temp file isn't a segment
  name, so replay never reads it.

**Crash during step 2 (the rename):**

- `rename()` is **atomic**: `000005.log` is either the whole old file or the whole new one,
  never a mix. Either case is covered by the case before or the case after.
- The new file was **fsynced before** the rename. Otherwise a power cut could keep the rename but
  lose the file's contents.

**Crash after the rename, during step 3 (deleting segments 1–4):**

- On disk: any of the old segments 1–4 that weren't deleted yet, the **new** `000005.log`, and
  segment 6.
- `open()` replays them in id order. The new segment 5 holds the final state of everything in
  1–5, and it replays **after** any survivor:
  - a live key: its newest value is in the new segment 5, which wins;
  - a deleted key with an older copy: the tombstone was kept in segment 5, which wins (Q4.1);
  - any other key: all of its records are in one segment, ending with its tombstone, so it
    replays as deleted anyway.
- So **any** set of survivors gives the same answer. The test builds all 16 of them.
- The leftover old files only waste space. The next compaction includes them again.

**What about writes during the compaction?** They went to segment 6 (or later), which compaction
never touches, and which replays after segment 5. So the newer values win, and recovery of a
torn tail on segment 6 works as in Stage 3.

**Why no manifest file is needed:** the state on disk is always "a set of segment files, replayed
in id order". Every step of compaction leaves a set that replays correctly, so `open()` doesn't
need to know a compaction was running. (RocksDB uses a MANIFEST log instead, because its
compactions produce many files whose order can't be expressed by names alone.)

**In an interview, add:** the pattern is "write new, fsync, atomically rename, fsync the
directory, then delete old". It's how editors save files safely and how many databases install
new data files.
