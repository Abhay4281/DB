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
| 5     | TCP server and protocol    | **Done**    |
| 6     | CLI                        | **Done**    |
| 7     | Metrics and benchmarks     | **Done**    |
| 8     | Dashboard                  | **Done**    |
| 9     | Docker and CI hardening    | **Done**    |
| Guide | In-app guide (dashboard)   | **Done**    |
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

# 8. Stage 5 — TCP server and protocol

**Status:** Done (22 Dec 2026). 143 / 143 tests, `pnpm check` green. Questions answered with model
answers.

## Goal

Let other programs use the database over the network. A **server** owns the database and listens
on a TCP port; **clients** connect, send commands (`SET`, `GET`, `DEL`, ...) and get replies. The
engine stays unchanged and knows nothing about the network: the server is just one more caller of
`KV`. The CLI (Stage 6) and the dashboard (Stage 8) will both be clients of this server.

## Concepts

### 1. TCP is a stream of bytes, not of messages

TCP guarantees that bytes arrive **in order and without gaps**, but it does **not** keep message
boundaries. If a client sends two commands with two `write()` calls, the server's `"data"` events
can deliver them:

- in one chunk (both commands together),
- in three chunks (the second command split in half),
- or one byte at a time.

So the server can never assume "one `data` event = one command". It needs **framing**: a rule,
part of the protocol, that says where each message ends. Two classic ways:

| Framing           | How the end is found                    | Examples                    | Binary-safe?                      |
| ----------------- | --------------------------------------- | --------------------------- | --------------------------------- |
| **Delimiter**     | A special byte sequence, e.g. a newline | HTTP/1 headers, SMTP, JSONL | Only if the data can't contain it |
| **Length prefix** | The message starts with its own length  | HTTP/2, Kafka, Postgres     | Yes                               |

Our keys and values are **arbitrary bytes** (Stage 1 chose `Buffer` for exactly that), so they can
contain newlines. Whatever protocol we pick, values must be sent with a **length prefix**.

### 2. Parsing a stream: the incremental decoder

The decoder keeps a **buffer of bytes received but not yet used**. On every `data` event it:

1. appends the new chunk;
2. tries to parse one complete message from the front;
3. if it worked, removes those bytes and tries again (a chunk can hold many messages);
4. if the message is **incomplete**, stops and waits for more data, without throwing.

So the decoder has three possible answers: "here is a message", "need more bytes", and "these
bytes are invalid" (a protocol error). Getting "need more bytes" right at **every** possible split
point is the hard part, and it's what the tests must check: feed a valid stream in every possible
pair of chunks, and one byte at a time.

A performance trap: `Buffer.concat(old, chunk)` on every chunk copies everything received so far
each time, which is O(n²) for a large value arriving in small chunks. Keep a list of chunks, or
concatenate only when a message is known to be complete.

### 3. Pipelining and reply order

A client doesn't have to wait for a reply before sending the next command: it can send 100
commands in one go and read 100 replies. This is **pipelining**, and it's how Redis reaches
hundreds of thousands of operations per second: one network round trip for many commands.

Most protocols (Redis, HTTP/1.1) have **no request ids**: replies are matched to requests by
**order**. So the server must send replies **in the order the requests arrived**, even though the
engine's operations are asynchronous and could finish in a different order (a `GET` can finish
before an earlier `SET` that is waiting for `fsync`). The server needs a per-connection queue
that sends each reply only after the previous ones.

Order also matters for **meaning**: `SET k 1` followed by `GET k` on the same connection must
return `1`. Calling the engine in arrival order is **not** enough for that: the engine queues
writes, but `get()` doesn't wait for them, so a `GET` started while the `SET` is waiting for
`fsync` reads the old value. The simplest correct answer: a connection runs its commands **one
at a time**. ("What building it taught us" tells how this was found.)

### 4. Backpressure

Two ways a client can make the server use unlimited memory:

- **Sending faster than the server can process.** Pipelined commands pile up in memory.
- **Not reading replies.** `socket.write()` never blocks: if the client doesn't read, the reply
  bytes pile up in the server's memory. `write()` returns `false` when its buffer is over the
  limit (`highWaterMark`), and emits `"drain"` when it has emptied.

**Backpressure** means passing "slow down" back to the sender: when too much work is pending or
`write()` returned `false`, the server calls `socket.pause()` and stops reading. TCP's own flow
control then makes the client's sends wait. When the backlog shrinks, `socket.resume()`.

A third limit: **maximum message size**. Without one, a client can announce a 4 GB value and the
server will try to buffer it. The limit comes from the engine: a value is at most 1 MiB, so a
bigger request is a protocol error.

### 5. Two kinds of errors

| Kind                                                    | Example                                                  | What the server does                                     |
| ------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------- |
| **Command error**: the request is well-formed but wrong | Unknown command, key too long, wrong number of arguments | Send an error reply; the connection stays usable         |
| **Protocol error**: the bytes make no sense             | Garbage, a negative length, a frame too large            | Send an error if possible, then **close the connection** |

After a protocol error the server no longer knows where the next message starts, so it can't
safely continue: closing is the only correct answer.

### 6. Shutting down gracefully

On `SIGINT` (Ctrl+C) or `SIGTERM` (sent by Docker and process managers), the server should:

1. stop accepting new connections (`server.close()`);
2. let requests already received finish and send their replies;
3. close the connections;
4. `db.close()`, so queued writes reach the disk;
5. exit. A second signal, or a timeout, forces the exit.

### 7. Security, briefly

A database with no password listening on every network interface is a classic incident (many
Redis and MongoDB instances were wiped this way). The server will listen on **`127.0.0.1` by
default**: only programs on the same machine can connect. Authentication and TLS are out of scope
for now; making them a conscious "not yet" is part of the design.

## Decisions made

Decided 17 Dec 2026, recorded in full in ADR-0008.

| #   | Question | Decision                                                                                                 |
| --- | -------- | -------------------------------------------------------------------------------------------------------- |
| 1   | Protocol | A subset of RESP2, the Redis protocol: binary-safe, and `redis-cli` can talk to our server               |
| 2   | Commands | `PING`, `GET`, `SET`, `DEL`, `EXISTS`, `STATS`, `COMPACT`, `QUIT`                                        |
| 3   | Packages | `packages/protocol` (pure encode/decode), `packages/server`, `packages/client`                           |
| 4   | Limits   | 1 MiB per bulk string, 1,024 arguments; pause reading when replies back up or 1,000 requests are pending |

**Defaults:** the server listens on `127.0.0.1:7379` (only local programs can connect; Redis uses
6379, so the two don't collide). Replies go out in request order. Ctrl+C or `SIGTERM` finishes
requests already received, then closes the database.

**What a request looks like on the wire.** `SET k hello` is an array of 3 bulk strings:

```
*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$5\r\nhello\r\n
```

`*3` = "an array of 3 items"; each `$n` = "a bulk string of n bytes", followed by exactly n
bytes and `\r\n`. Because the length comes first, the 5 bytes of `hello` could be anything,
including `\r\n`.

## Code walkthrough

Three new packages. The setup files (package.json, tsconfig and vitest configs) and the tests were
added by the mentor; the source files are typed by hand. Build order: `protocol` → `server` →
`client`. The engine's source doesn't change; only its `package.json` gains one line.

| File                       | Purpose                                                                    |
| -------------------------- | -------------------------------------------------------------------------- |
| `protocol/src/types.ts`    | `RespValue` (the five kinds of value) and `ProtocolError`                  |
| `protocol/src/encode.ts`   | Values and commands → bytes                                                |
| `protocol/src/decoder.ts`  | Bytes, cut anywhere → values (the incremental decoder)                     |
| `protocol/src/index.ts`    | Public exports                                                             |
| `server/src/commands.ts`   | One request → one reply: the command table, argument checks, error mapping |
| `server/src/connection.ts` | One client: ordering, backpressure, QUIT, protocol errors, half-close      |
| `server/src/server.ts`     | `KVServer`: listen, accept, list connections, graceful close               |
| `server/src/main.ts`       | The runnable program: options, start, Ctrl+C                               |
| `server/src/index.ts`      | Public exports                                                             |
| `client/src/client.ts`     | `KVClient`: pipelined commands, typed helpers, failures                    |
| `client/src/index.ts`      | Public exports                                                             |

### Setup: packages that use each other's source

**The problem.** `@kvdb/server` imports `@kvdb/engine`. A package's `exports` normally point at
`dist/`, the compiled output. Then typechecking or testing the server would first need the engine
**built**, and CI runs `typecheck` before anything is built.

**The answer: a custom export condition.** Each package's `exports` gets one extra entry:

```json
{
  "name": "@kvdb/server",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "bin": {
    "kvdb-server": "./dist/main.js"
  },
  "exports": {
    ".": {
      "@kvdb/source": "./src/index.ts",
      "types": "./dist/index.d.ts",
      "default": "./dist/index.js"
    }
  },
  "scripts": {
    "build": "tsc -p tsconfig.build.json",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "start": "node dist/main.js"
  },
  "dependencies": {
    "@kvdb/engine": "workspace:*",
    "@kvdb/protocol": "workspace:*"
  },
  "devDependencies": {
    "@kvdb/client": "workspace:*"
  }
}
```

- `exports` is a list of **conditions**, checked in order. Node, at run time, doesn't know
  `@kvdb/source`, so it skips it and uses `default` → `dist/`. Tools that are **told** about the
  condition use `src/index.ts` instead.
- `"@kvdb/engine": "workspace:*"`: pnpm links the package from this repository instead of
  downloading it. `@kvdb/client` is only a **dev** dependency of the server: the tests use it.
- `bin`: `kvdb-server` becomes a command when the package is installed.

**TypeScript** is told about the condition in each new package's `tsconfig.json` (only there, not
in `tsconfig.build.json`, so `pnpm build` still compiles against the engine's `dist/`):

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    // Resolve the other @kvdb packages to their TypeScript source, so typechecking
    // doesn't need them built first (see their "exports").
    "customConditions": ["@kvdb/source"]
  },
  "include": ["src", "test"]
}
```

**Vitest** is told in each `vitest.config.ts`. Tests run on the Node side, which Vite calls
"ssr", so the setting is `ssr.resolve.conditions`; setting it replaces Vite's default list, so the
defaults are listed again. (The first attempt used `resolve.conditions`, which only applies to
browser code: the tests failed with "Failed to resolve entry for package".)

```ts
import { defineProject } from "vitest/config";

export default defineProject({
  // Tests run on the Node side ("ssr" in Vite terms). Resolve the other @kvdb packages to their
  // TypeScript source, not to dist/, so they don't have to be built first. Setting conditions
  // replaces Vite's defaults, so those are listed too.
  ssr: { resolve: { conditions: ["@kvdb/source", "module", "node", "development|production"] } },
  test: {
    name: "server",
    include: ["test/**/*.test.ts"],
  },
});
```

`packages/protocol` and `packages/client` have the same three files with their own names; the
protocol package has no dependencies, the client depends on `@kvdb/protocol` only.

### File 1: `protocol/src/types.ts`

```ts
/**
 * The RESP2 values this project uses (ADR-0008). Requests are arrays of bulk strings; replies are
 * any of the other kinds. Arrays never contain arrays in our subset.
 */
export type RespValue =
  | { kind: "simple"; value: string }
  | { kind: "error"; message: string }
  | { kind: "integer"; value: number }
  | { kind: "bulk"; value: Buffer | null }
  | { kind: "array"; items: RespItem[] | null };

/** What an array may hold: anything but another array. */
export type RespItem = Exclude<RespValue, { kind: "array" }>;

/** The bytes can't be RESP. The stream can't be trusted after this, so close the connection. */
export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}
```

- **`RespValue` is a discriminated union**, like Stage 3's `Step`: `kind` says which of the five
  shapes it is, and after `if (value.kind === "bulk")` TypeScript knows `value.value` exists.
- `bulk` with `value: null` is RESP's "null bulk string", our "key not found".
- **`RespItem = Exclude<RespValue, { kind: "array" }>`**: everything except arrays. Using it as
  the type of an array's items makes "no nested arrays" (our subset) a rule the compiler enforces.
- **`ProtocolError`** extends plain `Error`, not `KVError`: it's not a database condition, and the
  protocol package doesn't depend on the engine.

### File 2: `protocol/src/encode.ts`

```ts
import type { RespItem, RespValue } from "./types.js";

const CRLF = Buffer.from("\r\n");

/** Encodes one RESP value into the bytes sent on the wire. */
export function encode(value: RespValue): Buffer {
  if (value.kind !== "array") return Buffer.concat(encodeItem(value));
  if (value.items === null) return Buffer.from("*-1\r\n");
  const parts: Buffer[] = [Buffer.from(`*${value.items.length}\r\n`)];
  for (const item of value.items) parts.push(...encodeItem(item));
  return Buffer.concat(parts);
}

/** Encodes a command: an array of bulk strings. Strings are sent as UTF-8. */
export function encodeCommand(args: readonly (string | Buffer)[]): Buffer {
  return encode({
    kind: "array",
    items: args.map((arg) => ({ kind: "bulk", value: Buffer.from(arg) })),
  });
}

function encodeItem(item: RespItem): Buffer[] {
  switch (item.kind) {
    case "simple":
      return [Buffer.from(`+${oneLine(item.value)}\r\n`)];
    case "error":
      return [Buffer.from(`-${oneLine(item.message)}\r\n`)];
    case "integer":
      return [Buffer.from(`:${item.value}\r\n`)];
    case "bulk":
      if (item.value === null) return [Buffer.from("$-1\r\n")];
      // The length goes first, so the bytes themselves may contain anything, even \r\n.
      return [Buffer.from(`$${item.value.length}\r\n`), item.value, CRLF];
  }
}

/** A simple string or error ends at the first \r\n, so it must not contain line breaks. */
function oneLine(text: string): string {
  return text.replaceAll("\r", " ").replaceAll("\n", " ");
}
```

- `encode(value)`: one value → its bytes. An array is its header `*n\r\n` followed by each item.
- **Bulk strings**: `$<length>\r\n`, then the raw bytes **as a separate Buffer** (no copy into a
  string, no encoding), then `\r\n`. `Buffer.concat` joins the parts once.
- `encodeCommand(args)`: what a client sends, an array of bulk strings. `Buffer.from(arg)` turns a
  string into UTF-8 bytes and copies a Buffer.
- **`oneLine`**: a simple string or an error ends at the first `\r\n`. If an error message
  contained one, the client would read the rest as the start of the next reply, and every reply
  after it would be matched to the wrong command. Replacing line breaks makes that impossible.
- `const parts: Buffer[]`: the explicit type is needed because newer `@types/node` makes
  `Buffer` generic; without it, TypeScript infers a narrower Buffer type and refuses to push the
  value Buffers into the array.

### File 3: `protocol/src/decoder.ts`

The heart of the stage: bytes arrive in chunks cut anywhere; values come out.

```ts
import { ProtocolError, type RespItem, type RespValue } from "./types.js";

export interface DecoderLimits {
  /** Longest bulk string accepted, in bytes. */
  maxBulkLength: number;
  /** Most items accepted in one array. */
  maxArrayLength: number;
}

const DEFAULT_LIMITS: DecoderLimits = { maxBulkLength: 16 * 1024 * 1024, maxArrayLength: 1024 };

/** A line (`$5`, `*3`, `+OK`, `-ERR ...`) longer than this is rejected. */
const MAX_LINE_LENGTH = 64 * 1024;

/** The result of trying to parse one value at a position of a buffer. */
type Parsed<T> = { done: true; value: T; end: number } | { done: false; needed: number };

/**
 * Turns a stream of chunks, cut anywhere, back into RESP values.
 *
 * Call `push(chunk)` for every chunk received, then `next()` until it returns `undefined`
 * ("need more bytes"). `next()` throws ProtocolError if the bytes can't be RESP.
 */
export class RespDecoder {
  readonly #limits: DecoderLimits;
  /** Bytes received but not used yet, in order. Joined only when a value may be complete. */
  #chunks: Buffer[] = [];
  #buffered = 0;
  /** Parsing can't succeed before at least this many bytes are buffered. */
  #needed = 1;

  constructor(limits: Partial<DecoderLimits> = {}) {
    this.#limits = { ...DEFAULT_LIMITS, ...limits };
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.#chunks.push(chunk);
    this.#buffered += chunk.length;
  }

  /** The next complete value, or `undefined` if more bytes are needed. */
  next(): RespValue | undefined {
    // Don't even look until enough bytes have arrived: a 1 MiB value arriving in 64 KiB chunks
    // is joined and parsed once, not 16 times.
    if (this.#buffered < this.#needed) return undefined;

    const buffer = this.#join();
    const parsed = this.#parseValue(buffer, 0);
    if (!parsed.done) {
      this.#needed = parsed.needed;
      return undefined;
    }
    const rest = buffer.subarray(parsed.end);
    this.#chunks = rest.length > 0 ? [rest] : [];
    this.#buffered = rest.length;
    this.#needed = 1;
    return parsed.value;
  }

  /** Joins the buffered chunks into one Buffer, and keeps it, so they're only joined once. */
  #join(): Buffer {
    if (this.#chunks.length === 1) return this.#chunks[0]!;
    const buffer = Buffer.concat(this.#chunks, this.#buffered);
    this.#chunks = [buffer];
    return buffer;
  }

  #parseValue(buffer: Buffer, start: number): Parsed<RespValue> {
    if (buffer[start] !== ASTERISK) return this.#parseItem(buffer, start);

    const header = readLine(buffer, start);
    if (!header.done) return header;
    const count = parseLength(header.value, "array", this.#limits.maxArrayLength);
    if (count === null) {
      return { done: true, value: { kind: "array", items: null }, end: header.end };
    }

    const items: RespItem[] = [];
    let position = header.end;
    for (let i = 0; i < count; i++) {
      if (buffer[position] === ASTERISK) {
        throw new ProtocolError("nested arrays are not supported");
      }
      const item = this.#parseItem(buffer, position);
      if (!item.done) return item;
      items.push(item.value);
      position = item.end;
    }
    return { done: true, value: { kind: "array", items }, end: position };
  }

  #parseItem(buffer: Buffer, start: number): Parsed<RespItem> {
    const line = readLine(buffer, start);
    if (!line.done) return line;
    const text = line.value;

    switch (buffer[start]) {
      case PLUS:
        return { done: true, value: { kind: "simple", value: text }, end: line.end };
      case MINUS:
        return { done: true, value: { kind: "error", message: text }, end: line.end };
      case COLON:
        return {
          done: true,
          value: { kind: "integer", value: parseInteger(text) },
          end: line.end,
        };
      case DOLLAR: {
        // A length line, then exactly that many bytes, then \r\n.
        const length = parseLength(text, "bulk string", this.#limits.maxBulkLength);
        if (length === null) {
          return { done: true, value: { kind: "bulk", value: null }, end: line.end };
        }
        const end = line.end + length + 2;
        if (buffer.length < end) return { done: false, needed: end };
        if (buffer[end - 2] !== CR || buffer[end - 1] !== LF) {
          throw new ProtocolError("bulk string is not followed by \\r\\n");
        }
        // A copy, so the value doesn't keep the whole receive buffer alive.
        const value = Buffer.from(buffer.subarray(line.end, end - 2));
        return { done: true, value: { kind: "bulk", value }, end };
      }
      default:
        throw new ProtocolError(
          `unexpected byte 0x${buffer[start]!.toString(16)} at the start of a value`,
        );
    }
  }
}

const ASTERISK = 0x2a; // '*'
const PLUS = 0x2b; // '+'
const MINUS = 0x2d; // '-'
const COLON = 0x3a; // ':'
const DOLLAR = 0x24; // '$'
const CR = 0x0d; // '\r'
const LF = 0x0a; // '\n'

/** Reads the line that starts at `start`: the text after its type byte, up to \r\n. */
function readLine(buffer: Buffer, start: number): Parsed<string> {
  const cr = buffer.indexOf("\r\n", start);
  if (cr === -1) {
    // Not complete yet. But a line can't be endless: reject it before it eats all memory.
    if (buffer.length - start > MAX_LINE_LENGTH) throw new ProtocolError("line too long");
    return { done: false, needed: buffer.length + 1 };
  }
  if (cr - start > MAX_LINE_LENGTH) throw new ProtocolError("line too long");
  return { done: true, value: buffer.toString("utf8", start + 1, cr), end: cr + 2 };
}

/** Parses an integer strictly: digits with an optional minus sign, nothing else. */
function parseInteger(text: string): number {
  if (!/^-?\d+$/.test(text)) throw new ProtocolError(`invalid integer "${text}"`);
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new ProtocolError(`integer out of range "${text}"`);
  return value;
}

/** Parses a length: -1 means null; otherwise 0 up to `max`. */
function parseLength(text: string, what: string, max: number): number | null {
  const length = parseInteger(text);
  if (length === -1) return null;
  if (length < 0) throw new ProtocolError(`invalid ${what} length ${length}`);
  if (length > max) throw new ProtocolError(`${what} too long (${length} > ${max})`);
  return length;
}
```

**The idea: try to parse; if it's incomplete, remember how much is needed.**

- `push(chunk)` only stores the chunk (`#chunks`) and counts bytes (`#buffered`). No copying.
- `next()`:
  1. If fewer bytes are buffered than `#needed`, return `undefined` immediately.
  2. Join the chunks into one Buffer (`#join`) and parse **from the start of the value**.
  3. Complete → keep only the bytes after it (`subarray`, no copy), reset `#needed` to 1, return
     the value.
  4. Incomplete → store the parser's best estimate of the bytes needed, return `undefined`.

**Why `#needed` matters.** Without it, every new chunk of a 1 MiB value would join all chunks so
far and re-parse: 1,024 chunks of 1 KiB means about 512 MiB copied, O(n²). With it, once the
header `$1048576` has been read, the decoder knows the exact total and doesn't look again until
all of it is there: **one** join. The test counts `Buffer.concat` calls to prove it.

**`Parsed<T>`**: every parse step returns either `{ done: true, value, end }` (where the value
ends) or `{ done: false, needed }`. It is never an exception, because "incomplete" is normal.
Exceptions are only for **invalid** bytes.

**The parsers**

- `#parseValue`: an array is `*count\r\n` followed by `count` items. `-1` is a null array.
  An item starting with `*` is rejected: our subset has no nested arrays.
- `#parseItem`: reads the line, then switches on the first byte. `+`, `-` and `:` are complete
  after their line. `$` reads a length, then needs exactly that many bytes **plus `\r\n`**, and
  checks those two bytes really are `\r\n`: if they aren't, the length was a lie and the stream
  can't be trusted.
- The value is **copied** (`Buffer.from(subarray)`): a view would keep the entire receive buffer
  in memory for as long as the value lives (the same trap as Stage 4's `LogRecord.key`).
- `readLine`: `indexOf("\r\n")` from the start of the line.

**The limits, and when they fire**

- `maxBulkLength` is checked **as soon as the length line arrives**, before any of the value. A
  client announcing `$4000000000` is rejected after 13 bytes, not after 4 GB.
- `maxArrayLength`: same, for the number of items.
- `MAX_LINE_LENGTH` (64 KiB): a line with no `\r\n` would otherwise be buffered forever.
- `parseInteger` is **strict**: `/^-?\d+$/` rejects `5x`, `1.5`, ` 5` and empty strings, which
  `Number()` or `parseInt()` would quietly accept or misread.
- Byte values are named constants (`ASTERISK = 0x2a`) because the code compares raw bytes, not
  characters.

### File 4: `protocol/src/index.ts`

```ts
export { RespDecoder, type DecoderLimits } from "./decoder.js";
export { encode, encodeCommand } from "./encode.js";
export { ProtocolError, type RespItem, type RespValue } from "./types.js";
```

### File 5: `server/src/commands.ts`

```ts
import { type KV, KVError } from "@kvdb/engine";
import type { RespValue } from "@kvdb/protocol";

export interface CommandResult {
  reply: RespValue;
  /** Close the connection once the reply is sent (QUIT). */
  close?: boolean;
}

interface Command {
  /** How many arguments it takes, not counting the command name. */
  minArgs: number;
  maxArgs: number;
  run(db: KV, args: Buffer[]): Promise<CommandResult>;
}

const OK: CommandResult = { reply: { kind: "simple", value: "OK" } };

const integer = (value: number): CommandResult => ({ reply: { kind: "integer", value } });
const bulk = (value: Buffer | null): CommandResult => ({ reply: { kind: "bulk", value } });
const json = (value: unknown): CommandResult => bulk(Buffer.from(JSON.stringify(value)));
const error = (message: string): CommandResult => ({ reply: { kind: "error", message } });

/** Every command the server understands (ADR-0008). Names are matched in upper case. */
const COMMANDS = new Map<string, Command>([
  [
    "PING",
    {
      minArgs: 0,
      maxArgs: 1,
      run: async (_db, args) =>
        args[0] === undefined ? { reply: { kind: "simple", value: "PONG" } } : bulk(args[0]),
    },
  ],
  [
    "GET",
    { minArgs: 1, maxArgs: 1, run: async (db, args) => bulk((await db.get(args[0]!)) ?? null) },
  ],
  [
    "SET",
    {
      minArgs: 2,
      maxArgs: 2,
      run: async (db, args) => {
        await db.set(args[0]!, args[1]!);
        return OK;
      },
    },
  ],
  [
    "DEL",
    {
      minArgs: 1,
      maxArgs: Infinity,
      run: async (db, keys) => {
        let deleted = 0;
        for (const key of keys) if (await db.delete(key)) deleted++;
        return integer(deleted);
      },
    },
  ],
  [
    "EXISTS",
    {
      minArgs: 1,
      maxArgs: Infinity,
      run: async (db, keys) => {
        // The engine has no has(), so this reads each value: fine for now.
        let found = 0;
        for (const key of keys) if ((await db.get(key)) !== undefined) found++;
        return integer(found);
      },
    },
  ],
  ["STATS", { minArgs: 0, maxArgs: 0, run: async (db) => json(db.stats()) }],
  ["COMPACT", { minArgs: 0, maxArgs: 0, run: async (db) => json(await db.compact()) }],
  ["QUIT", { minArgs: 0, maxArgs: 0, run: async () => ({ ...OK, close: true }) }],
]);

/**
 * Runs one request (the command name followed by its arguments) and returns the reply.
 * Never throws: every failure becomes an error reply, and the connection stays usable.
 */
export async function execute(db: KV, request: Buffer[]): Promise<CommandResult> {
  const [nameBytes, ...args] = request;
  if (nameBytes === undefined) return error("ERR empty command");
  const name = nameBytes.toString("latin1").toUpperCase();
  const command = COMMANDS.get(name);
  if (command === undefined) return error(`ERR unknown command '${name.slice(0, 64)}'`);
  if (args.length < command.minArgs || args.length > command.maxArgs) {
    return error(`ERR wrong number of arguments for '${name}'`);
  }

  try {
    return await command.run(db, args);
  } catch (err) {
    // Engine errors carry a stable code (INVALID_KEY, STORAGE_FAILED...): it becomes the first
    // word of the error, as in Redis, so clients can tell them apart.
    if (err instanceof KVError) return error(`${err.code} ${err.message}`);
    // Anything else is a bug in the server. Log it, but don't kill every other client.
    console.error("kvdb: command failed", err);
    return error("ERR internal error");
  }
}
```

- **A table, not a `switch`.** Each command declares its argument count (`minArgs`, `maxArgs`)
  and its `run` function. `execute` does the shared work once: look up the name, check the count,
  catch errors. Adding a command means adding one entry.
- **Case-insensitive names**: `toString("latin1").toUpperCase()`. `latin1` maps every byte to a
  character, so even garbage bytes in a name can't throw; the name is cut to 64 characters in the
  error message.
- `args[0]!`: the `!` tells TypeScript "this exists". It is safe because the argument count was
  checked just before; `noUncheckedIndexedAccess` would otherwise make every `args[i]` possibly
  `undefined`.
- `DEL` runs the deletes one after another and counts the `true`s. A duplicate key counts once,
  because the second delete finds nothing. `EXISTS` counts duplicates twice, as Redis does.
- `STATS` and `COMPACT` reply with **JSON in a bulk string**, like Redis's `INFO` replies with
  text. The dashboard will parse it.
- **Errors never escape `execute`.** A `KVError` becomes `-<code> <message>`, e.g.
  `-INVALID_KEY key must be non empty`, so clients can tell errors apart by their first word.
  Anything else is a bug in the server: it is logged and answered with `ERR internal error`,
  rather than crashing a server that other clients are using.

### File 6: `server/src/connection.ts`

The most delicate file: it decides **when** each command runs and when to stop listening.

```ts
import type { Socket } from "node:net";
import type { KV } from "@kvdb/engine";
import { ProtocolError, RespDecoder, type RespValue, encode } from "@kvdb/protocol";
import { type CommandResult, execute } from "./commands.js";

export interface ConnectionLimits {
  maxBulkLength: number;
  maxArrayLength: number;
  /** Stop reading a client's commands while this many of them are waiting or running. */
  maxPending: number;
}

/** A snapshot of one connection, for tests and (later) the dashboard. */
export interface ConnectionInfo {
  id: number;
  remoteAddress: string;
  /** Commands finished so far. */
  commands: number;
  /** Commands received and not finished yet. */
  pending: number;
  /** True while the server has stopped reading from this client (backpressure). */
  paused: boolean;
  /** Reply bytes written but not yet handed to the OS: what a slow reader costs us. */
  bufferedBytes: number;
}

/** How long a closing connection may take before it's cut off. */
const SHUTDOWN_TIMEOUT_MS = 5000;

/**
 * One client. Commands run one at a time in the order they arrived, so replies go out in
 * that order too, and a command always sees the effects of the ones before it.
 */
export class Connection {
  readonly id: number;
  readonly #socket: Socket;
  readonly #db: KV;
  readonly #decoder: RespDecoder;
  readonly #maxPending: number;
  /** Resolves when the socket is fully closed. */
  readonly closed: Promise<void>;
  /** Each command waits for this promise: the previous command. */
  #queue: Promise<void> = Promise.resolve();
  #pending = 0;
  #commands = 0;
  /** No new commands are taken (protocol error, QUIT, or the server is shutting down). */
  #stopped = false;
  /** A reply asked to close the connection: commands still queued are skipped. */
  #closing = false;
  /** The client has finished sending (half-close). Its commands still get their replies. */
  #inputEnded = false;

  constructor(id: number, socket: Socket, db: KV, limits: ConnectionLimits) {
    this.id = id;
    this.#socket = socket;
    this.#db = db;
    this.#decoder = new RespDecoder(limits);
    this.#maxPending = limits.maxPending;
    this.closed = new Promise((resolve) => socket.once("close", () => resolve()));

    socket.on("data", (chunk: Buffer) => {
      if (this.#stopped) return; // ignore anything sent after QUIT or a protocol error
      this.#decoder.push(chunk);
      this.#readCommands();
    });
    socket.on("end", () => {
      this.#inputEnded = true;
      this.#readCommands();
      this.#maybeEnd();
    });
    socket.on("drain", () => this.#updateFlow());
    // Without an "error" listener, one client's ECONNRESET would crash the whole server.
    // Node destroys the socket after the error; "close" follows.
    socket.on("error", () => undefined);
  }

  info(): ConnectionInfo {
    return {
      id: this.id,
      remoteAddress: `${this.#socket.remoteAddress}:${this.#socket.remotePort}`,
      commands: this.#commands,
      pending: this.#pending,
      paused: this.#socket.isPaused(),
      bufferedBytes: this.#socket.writableLength,
    };
  }

  /** Graceful close: finish the commands already received, send their replies, then close. */
  async shutdown(): Promise<void> {
    this.#stopped = true;
    this.#maybeEnd();
    const timer = setTimeout(() => this.#socket.destroy(), SHUTDOWN_TIMEOUT_MS);
    await this.closed;
    clearTimeout(timer);
  }

  /** Takes complete commands from the decoder, as long as there is room in the queue. */
  #readCommands(): void {
    while (!this.#stopped && this.#pending < this.#maxPending) {
      let request: Buffer[];
      try {
        const value = this.#decoder.next();
        if (value === undefined) break; // need more bytes
        request = toRequest(value);
      } catch (err) {
        if (!(err instanceof ProtocolError)) throw err;
        // We no longer know where the next command starts: reply (after the replies already
        // owed), then close.
        this.#stopped = true;
        const reply: RespValue = { kind: "error", message: `ERR protocol error: ${err.message}` };
        this.#enqueue(async () => ({ reply, close: true }));
        break;
      }
      this.#enqueue(() => execute(this.#db, request));
    }
    this.#updateFlow();
  }

  #enqueue(run: () => Promise<CommandResult>): void {
    this.#pending++;
    this.#queue = this.#queue
      .then(async () => {
        // Commands already received would keep producing replies even while the socket is
        // paused. So don't start the next one while the client is behind on reading.
        await this.#repliesFlushed();
        if (this.#closing) return;
        const { reply, close } = await run();
        this.#commands++;
        if (this.#socket.writable) this.#socket.write(encode(reply));
        if (close) {
          this.#closing = true;
          this.#stopped = true;
        }
      })
      .catch((err: unknown) => {
        // execute() never throws, so this is a bug: drop the client rather than the server.
        console.error("kvdb: connection failed", err);
        this.#socket.destroy();
      })
      .finally(() => {
        this.#pending--;
        this.#readCommands(); // there is room in the queue again
        this.#maybeEnd();
      });
  }

  /** Resolves when the replies sent so far are flushed to the OS (or the socket is closed). */
  #repliesFlushed(): Promise<void> {
    const socket = this.#socket;
    if (!socket.writableNeedDrain || socket.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        socket.off("drain", done);
        socket.off("close", done);
        resolve();
      };
      socket.on("drain", done);
      socket.on("close", done);
    });
  }

  /** Pauses reading while the client is ahead of us; resumes when it isn't any more. */
  #updateFlow(): void {
    if (this.#socket.destroyed) return;
    // writableNeedDrain: write() returned false and "drain" hasn't fired yet, so the client is
    // not reading its replies fast enough.
    const busy = this.#pending >= this.#maxPending || this.#socket.writableNeedDrain;
    if (busy) this.#socket.pause();
    else if (this.#socket.isPaused()) this.#socket.resume();
  }

  /** Ends our side of the connection once nothing is left to do. */
  #maybeEnd(): void {
    if (this.#pending > 0 || this.#socket.writableEnded) return;
    if (this.#stopped || this.#inputEnded) this.#socket.end();
  }
}

/** A request must be an array of bulk strings: the command name, then its arguments. */
function toRequest(value: RespValue): Buffer[] {
  if (value.kind !== "array" || value.items === null) {
    throw new ProtocolError("a request must be an array of bulk strings");
  }
  return value.items.map((item) => {
    if (item.kind !== "bulk" || item.value === null) {
      throw new ProtocolError("a request must be an array of bulk strings");
    }
    return item.value;
  });
}
```

**State**

| Field         | Meaning                                                                       |
| ------------- | ----------------------------------------------------------------------------- |
| `#queue`      | The previous command's promise: each command waits for it                     |
| `#pending`    | Commands decoded and not finished yet                                         |
| `#stopped`    | Take no new commands: after a protocol error, QUIT, or during shutdown        |
| `#closing`    | A reply asked to close: commands still queued are skipped                     |
| `#inputEnded` | The client half-closed: no more bytes will arrive, but replies are still owed |

**Events**

- `"data"`: push the chunk into the decoder, then `#readCommands()`. Data after a stop is ignored.
- `"end"`: the client finished sending. Read whatever complete commands are left; end our side
  only once they're answered (`#maybeEnd`).
- `"drain"`: the OS took the buffered replies: reading may resume.
- `"error"`: an empty listener. **Without one, a single client's reset connection
  (`ECONNRESET`) would be an unhandled error and crash the whole server.** Node destroys the
  socket anyway, and `"close"` follows.

**`#readCommands()`: decode only while there's room**

- The loop stops when the decoder needs more bytes, when `#pending` reaches `maxPending`, or when
  the connection is stopped. Bytes beyond that stay in the decoder until a command finishes and
  `finally` calls `#readCommands()` again.
- A `ProtocolError` doesn't reply at once: the error reply is **queued like a command**, so it
  goes out after the replies already owed, in order. Then the connection closes.

**`#enqueue()`: one command at a time**

1. Wait for the previous command (`this.#queue.then`).
2. **Wait until earlier replies are flushed** (`#repliesFlushed`): see "What building it taught
   us".
3. Skip if a QUIT or protocol error came before.
4. Run the command, write the reply, mark `close` if asked.
5. `.catch`: `execute()` never throws, so this only runs on a bug; that client is dropped.
6. `.finally`: one less pending; read more commands; maybe end.

The chain is built with `.then().catch().finally()` and stored in `#queue`, so the next command
waits for **all** of it, including the bookkeeping.

**`#updateFlow()`: backpressure, part 1.** The socket is paused while too many commands are
pending or `writableNeedDrain` is true (`write()` returned `false` and `"drain"` hasn't fired).
While paused, Node stops reading from the OS; the OS's receive buffer fills, and TCP tells the
client to stop sending.

**`#repliesFlushed()`: backpressure, part 2.** Resolves at once if nothing is backed up;
otherwise on `"drain"`, or on `"close"` (so it can't wait forever on a dead socket). Both
listeners are removed when either fires.

**`shutdown()`**: stop taking commands, end once the pending ones are done, and destroy the socket
after 5 seconds if the client never closes its side.

**`toRequest()`**: a request must be an array of bulk strings. Anything else (`+PING`, an
integer, a null) is a protocol error.

### File 7: `server/src/server.ts`

```ts
import { type AddressInfo, type Server, type Socket, createServer } from "node:net";
import { type KV, MAX_VALUE_SIZE } from "@kvdb/engine";
import { Connection, type ConnectionInfo, type ConnectionLimits } from "./connection.js";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 7379;

export interface ServerOptions {
  /** Default 127.0.0.1: only programs on this machine can connect. */
  host?: string;
  /** Default 7379. 0 picks a free port (tests). */
  port?: number;
  /** Default 1,000. */
  maxPendingPerConnection?: number;
}

/** A TCP server that gives clients access to one open database (ADR-0008). */
export class KVServer {
  readonly #db: KV;
  readonly #limits: ConnectionLimits;
  readonly #server: Server;
  readonly #connections = new Set<Connection>();
  #nextId = 1;

  private constructor(db: KV, limits: ConnectionLimits) {
    this.#db = db;
    this.#limits = limits;
    // allowHalfOpen: when a client finishes sending, keep our side open until its replies are
    // sent. Otherwise `printf "..." | nc` style clients would lose their last replies.
    this.#server = createServer({ allowHalfOpen: true }, (socket) => this.#accept(socket));
  }

  /** Starts listening. The database stays owned by the caller: close it after `close()`. */
  static async start(db: KV, options: ServerOptions = {}): Promise<KVServer> {
    const server = new KVServer(db, {
      maxBulkLength: MAX_VALUE_SIZE,
      maxArrayLength: 1024,
      maxPending: options.maxPendingPerConnection ?? 1000,
    });
    await server.#listen(options.port ?? DEFAULT_PORT, options.host ?? DEFAULT_HOST);
    return server;
  }

  /** The port it listens on (useful with port 0). */
  get port(): number {
    return (this.#server.address() as AddressInfo).port;
  }

  connections(): ConnectionInfo[] {
    return [...this.#connections].map((connection) => connection.info());
  }

  /**
   * Graceful shutdown: stop accepting connections, let every client's received commands
   * finish and get their replies, then close the connections.
   */
  async close(): Promise<void> {
    const stopped = new Promise<void>((resolve) => this.#server.close(() => resolve()));
    await Promise.all([...this.#connections].map((connection) => connection.shutdown()));
    await stopped;
  }

  #listen(port: number, host: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#server.once("error", reject); // e.g. EADDRINUSE: the port is taken
      this.#server.listen(port, host, () => {
        this.#server.off("error", reject);
        resolve();
      });
    });
  }

  #accept(socket: Socket): void {
    // Send small replies at once instead of waiting to batch them (Nagle's algorithm).
    socket.setNoDelay(true);
    const connection = new Connection(this.#nextId++, socket, this.#db, this.#limits);
    this.#connections.add(connection);
    void connection.closed.then(() => this.#connections.delete(connection));
  }
}
```

- **`allowHalfOpen: true`.** By default, when a client half-closes (finishes sending), Node ends
  our side straight away, and the replies still being computed are lost. Tools like
  `printf "..." | nc` do exactly that. With `allowHalfOpen`, the connection decides when to end
  (`#maybeEnd`).
- **`setNoDelay(true)`** turns off Nagle's algorithm, which holds small packets back for up to
  ~40 ms hoping to batch them. For a request/reply protocol, that's pure added latency.
- **`static async start()`**, like `KV.open()`: a constructor can't `await` the `listen()`.
  `#listen` turns the callback API into a promise, and turns an `"error"` (e.g. `EADDRINUSE`, the
  port is taken) into a rejection.
- **The server doesn't own the database.** It's given an open `KV`, and the caller closes it
  after `server.close()`. Clear ownership makes the shutdown order obvious.
- `port`: the real port, useful with `port: 0` (the OS picks a free one: no clashes between
  parallel tests).
- `connections()`: a snapshot for tests now, and for the dashboard in Stage 8.
- `close()`: `server.close()` stops accepting at once, and calls back when every connection has
  closed; meanwhile each connection shuts down gracefully.
- `void connection.closed.then(...)`: `void` tells the linter the promise is intentionally not
  awaited (`no-floating-promises`).

### File 8: `server/src/main.ts`

```ts
#!/usr/bin/env node
// Runs the server: node packages/server/dist/main.js --dir ./data --port 7379
import path from "node:path";
import { parseArgs } from "node:util";
import { KV } from "@kvdb/engine";
import { DEFAULT_HOST, DEFAULT_PORT, KVServer } from "./server.js";

const { values } = parseArgs({
  options: {
    dir: { type: "string", default: "./data" },
    host: { type: "string", default: DEFAULT_HOST },
    port: { type: "string", default: String(DEFAULT_PORT) },
  },
});

const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error(`--port must be a number from 0 to 65535, got "${values.port}"`);
}

const db = await KV.open(values.dir);
if (db.recovery.truncatedBytes > 0) {
  console.log(`recovered from a crash: cut ${db.recovery.truncatedBytes} bytes of torn tail`);
}
const server = await KVServer.start(db, { host: values.host, port });
console.log(`kvdb listening on ${values.host}:${server.port}, data in ${path.resolve(values.dir)}`);

let stopping = false;

async function shutdown(signal: string): Promise<void> {
  if (stopping) {
    console.log("second signal: exiting now");
    process.exit(1);
  }
  stopping = true;
  console.log(`${signal}: finishing requests, then closing`);
  await server.close(); // replies to everything already received
  await db.close(); // queued writes reach the disk
  console.log("closed");
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    shutdown(signal).catch((err: unknown) => {
      console.error("shutdown failed", err);
      process.exit(1);
    });
  });
}
```

- `#!/usr/bin/env node` (the "shebang"): on Linux and macOS, lets the file run as a command. On
  Windows it's ignored. TypeScript keeps it in the output.
- **`parseArgs`** (built into Node) reads `--dir`, `--host`, `--port`. Values are strings; the
  port is checked before use.
- **Top-level `await`**: allowed in ES modules, so start-up reads top to bottom.
- **Shutdown order**: `server.close()` first (answer everything already received), then
  `db.close()` (queued writes reach the disk). The other way round, in-flight commands would hit a
  closed database.
- **A second Ctrl+C exits at once**, for when a graceful shutdown hangs.
- `.catch` on `shutdown()`: an error during shutdown is logged and exits with code 1, instead of
  becoming an unhandled rejection.
- On Windows, `SIGINT` is delivered for Ctrl+C in a terminal; `SIGTERM` from another process is
  not delivered to handlers (Windows simply terminates the process).

### File 9: `server/src/index.ts`

```ts
export { KVServer, DEFAULT_HOST, DEFAULT_PORT, type ServerOptions } from "./server.js";
export type { ConnectionInfo } from "./connection.js";
```

### File 10: `client/src/client.ts`

```ts
import { type Socket, connect } from "node:net";
import { ProtocolError, RespDecoder, type RespValue, encodeCommand } from "@kvdb/protocol";

/** The server answered with an error reply. `code` is its first word, e.g. INVALID_KEY. */
export class ServerError extends Error {
  readonly code: string;
  constructor(message: string) {
    super(message);
    this.name = "ServerError";
    this.code = message.split(" ", 1)[0] ?? "ERR";
  }
}

/** The connection failed or was closed: the command may or may not have been run. */
export class ConnectionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConnectionError";
  }
}

export interface ClientOptions {
  /** Default 127.0.0.1. */
  host?: string;
  /** Default 7379. */
  port?: number;
}

/** A command sent and waiting for its reply. */
interface Waiting {
  resolve(value: RespValue): void;
  reject(error: Error): void;
}

type Key = string | Buffer;

/**
 * A client for the kvdb server. Commands may be sent without waiting for earlier ones
 * (pipelining): replies come back in order, and each is matched to the oldest waiting command.
 */
export class KVClient {
  readonly #socket: Socket;
  readonly #decoder = new RespDecoder();
  /** Commands sent, oldest first, waiting for their replies. */
  readonly #waiting: Waiting[] = [];
  readonly #closed: Promise<void>;
  /** Set once the connection is unusable: every later command fails with it. */
  #failure: ConnectionError | undefined;

  private constructor(socket: Socket) {
    this.#socket = socket;
    this.#closed = new Promise((resolve) => socket.once("close", () => resolve()));
    socket.on("data", (chunk: Buffer) => this.#onData(chunk));
    socket.on("error", (err) => this.#fail(new ConnectionError(err.message, { cause: err })));
    socket.on("close", () => this.#fail(new ConnectionError("connection closed")));
  }

  static connect(options: ClientOptions = {}): Promise<KVClient> {
    return new Promise((resolve, reject) => {
      const socket = connect({
        host: options.host ?? "127.0.0.1",
        port: options.port ?? 7379,
        noDelay: true,
      });
      socket.once("error", reject); // e.g. ECONNREFUSED: no server on that port
      socket.once("connect", () => {
        socket.off("error", reject);
        resolve(new KVClient(socket));
      });
    });
  }

  /** Sends any command. Resolves with the reply; an error reply rejects with ServerError. */
  command(...args: Key[]): Promise<RespValue> {
    if (this.#failure) return Promise.reject(this.#failure);
    return new Promise((resolve, reject) => {
      this.#waiting.push({ resolve, reject });
      this.#socket.write(encodeCommand(args));
    });
  }

  async ping(): Promise<string> {
    const reply = await this.command("PING");
    return reply.kind === "simple" ? reply.value : unexpected(reply);
  }

  async get(key: Key): Promise<Buffer | undefined> {
    const reply = await this.command("GET", key);
    return reply.kind === "bulk" ? (reply.value ?? undefined) : unexpected(reply);
  }

  async set(key: Key, value: Key): Promise<void> {
    const reply = await this.command("SET", key, value);
    if (reply.kind !== "simple") unexpected(reply);
  }

  /** Deletes keys. Returns how many existed. */
  async delete(...keys: Key[]): Promise<number> {
    return integerReply(await this.command("DEL", ...keys));
  }

  /** Returns how many of the keys exist. */
  async exists(...keys: Key[]): Promise<number> {
    return integerReply(await this.command("EXISTS", ...keys));
  }

  /** The server's `db.stats()`. Untrusted JSON from the network: check it before relying on it. */
  async stats(): Promise<unknown> {
    return jsonReply(await this.command("STATS"));
  }

  /** Runs `db.compact()` on the server and returns its result. */
  async compact(): Promise<unknown> {
    return jsonReply(await this.command("COMPACT"));
  }

  /** Waits for the replies already owed, then closes the connection. */
  async close(): Promise<void> {
    this.#socket.end();
    await this.#closed;
  }

  #onData(chunk: Buffer): void {
    this.#decoder.push(chunk);
    for (;;) {
      let reply: RespValue | undefined;
      try {
        reply = this.#decoder.next();
      } catch (err) {
        if (!(err instanceof ProtocolError)) throw err;
        this.#fail(new ConnectionError(`bad reply from server: ${err.message}`, { cause: err }));
        this.#socket.destroy();
        return;
      }
      if (reply === undefined) return;

      const waiting = this.#waiting.shift();
      if (waiting === undefined) {
        this.#fail(new ConnectionError("reply received for no command"));
        this.#socket.destroy();
        return;
      }
      if (reply.kind === "error") waiting.reject(new ServerError(reply.message));
      else waiting.resolve(reply);
    }
  }

  /** Marks the connection unusable and rejects every command still waiting. */
  #fail(error: ConnectionError): void {
    this.#failure ??= error;
    for (const waiting of this.#waiting.splice(0)) waiting.reject(this.#failure);
  }
}

function integerReply(reply: RespValue): number {
  return reply.kind === "integer" ? reply.value : unexpected(reply);
}

function jsonReply(reply: RespValue): unknown {
  return reply.kind === "bulk" && reply.value !== null
    ? JSON.parse(reply.value.toString("utf8"))
    : unexpected(reply);
}

function unexpected(reply: RespValue): never {
  throw new ProtocolError(`unexpected ${reply.kind} reply`);
}
```

- **Matching replies to commands.** `#waiting` is a FIFO queue: every command pushes its
  `resolve`/`reject` and writes its bytes; every decoded reply is given to the **oldest** waiting
  command (`shift()`). This only works because the server replies in order.
- **Pipelining for free**: `command()` doesn't wait for anything before writing, so
  `Promise.all([get(a), get(b), get(c)])` sends three commands in one go.
- **Two error classes**, because they mean different things to the caller:
  - `ServerError`: the server answered "no" (`code` = first word, e.g. `INVALID_KEY`). The
    connection is fine.
  - `ConnectionError`: the connection broke. **The command may or may not have run**; the client
    can't know.
- `#fail()`: on any connection problem, every waiting command is rejected, and `#failure` makes
  every **later** command fail immediately too. `??=` keeps the first (most informative) error.
- A reply nobody asked for, or bytes that aren't RESP, mean client and server disagree about the
  stream: the client gives up on the connection.
- Typed helpers (`get`, `set`, `delete`...) check the reply's **kind**: a server that answered a
  `GET` with an integer is broken, and `unexpected()` says so instead of returning nonsense.
  Its return type `never` means "this function always throws".
- `stats()` returns **`unknown`**: it's JSON from the network, and TypeScript should force the
  caller to check it before trusting its shape.
- `close()` uses `end()`, not `destroy()`: it sends a FIN after the commands already written, so
  their replies still arrive before the connection closes.

### File 11: `client/src/index.ts`

```ts
export { KVClient, ServerError, ConnectionError, type ClientOptions } from "./client.js";
```

### The tests

| File                            | Tests | What it proves                                                                                                                                      |
| ------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `protocol/test/decoder.test.ts` | 30    | Every kind of value; binary safety; **every** split of a stream into two chunks, and byte by byte; one join for a large value; every protocol error |
| `server/test/server.test.ts`    | 21    | Every command and error; pipelining and order; GET sees the SET before it; half-close; protocol errors; QUIT; backpressure; graceful close          |
| `client/test/client.test.ts`    | 7     | Against a **fake** server: refused connection, pipelined replies, split replies, error codes, a dropped connection, garbage replies                 |

Total: **143 tests** (85 engine + 58 new).

```ts
import { describe, expect, it, vi } from "vitest";
import {
  ProtocolError,
  RespDecoder,
  type RespItem,
  type RespValue,
  encode,
  encodeCommand,
} from "../src/index.js";

const b = (s: string): Buffer => Buffer.from(s, "latin1");

/** Feeds `chunks` to a fresh decoder and returns every value it produces. */
function decodeAll(chunks: Buffer[], decoder = new RespDecoder()): RespValue[] {
  const values: RespValue[] = [];
  for (const chunk of chunks) {
    decoder.push(chunk);
    for (let value = decoder.next(); value !== undefined; value = decoder.next()) {
      values.push(value);
    }
  }
  return values;
}

const bulk = (s: string | null): RespItem => ({
  kind: "bulk",
  value: s === null ? null : b(s),
});

describe("RespDecoder", () => {
  describe("each kind of value", () => {
    const cases: [string, string, RespValue][] = [
      ["simple string", "+OK\r\n", { kind: "simple", value: "OK" }],
      ["error", "-ERR boom\r\n", { kind: "error", message: "ERR boom" }],
      ["integer", ":42\r\n", { kind: "integer", value: 42 }],
      ["negative integer", ":-7\r\n", { kind: "integer", value: -7 }],
      ["bulk string", "$5\r\nhello\r\n", bulk("hello")],
      ["empty bulk string", "$0\r\n\r\n", bulk("")],
      ["null bulk string", "$-1\r\n", bulk(null)],
      ["null array", "*-1\r\n", { kind: "array", items: null }],
      ["empty array", "*0\r\n", { kind: "array", items: [] }],
    ];
    for (const [name, wire, expected] of cases) {
      it(`decodes a ${name}`, () => {
        expect(decodeAll([b(wire)])).toEqual([expected]);
      });
    }

    it("decodes a command (an array of bulk strings)", () => {
      expect(decodeAll([b("*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$5\r\nhello\r\n")])).toEqual([
        { kind: "array", items: [bulk("SET"), bulk("k"), bulk("hello")] },
      ]);
    });

    it("is binary-safe: a bulk string may contain \\r\\n and any byte", () => {
      const value = Buffer.from([0, 13, 10, 255, 13, 10, 36, 42]);
      const [decoded] = decodeAll([encodeCommand(["SET", "k", value])]);
      expect(decoded).toEqual({
        kind: "array",
        items: [bulk("SET"), bulk("k"), { kind: "bulk", value }],
      });
    });
  });

  describe("a stream cut anywhere (TCP keeps no message boundaries)", () => {
    // Three values, one of them with \r\n inside a bulk string.
    const stream = Buffer.concat([
      encodeCommand(["SET", "key", "a\r\nb"]),
      encode({ kind: "integer", value: 12 }),
      encodeCommand(["GET", "key"]),
    ]);
    const expected = decodeAll([stream]);

    it("finds all the values in one chunk", () => {
      expect(expected).toHaveLength(3);
    });

    it("gives the same values for every split into two chunks", () => {
      for (let cut = 0; cut <= stream.length; cut++) {
        const values = decodeAll([stream.subarray(0, cut), stream.subarray(cut)]);
        expect(values, `cut at ${cut}`).toEqual(expected);
      }
    });

    it("gives the same values when fed one byte at a time", () => {
      const bytes = [...stream].map((byte) => Buffer.from([byte]));
      expect(decodeAll(bytes)).toEqual(expected);
    });

    it("returns undefined, not an error, while a value is incomplete", () => {
      const decoder = new RespDecoder();
      decoder.push(stream.subarray(0, 10));
      expect(decoder.next()).toBeUndefined();
      expect(decoder.next()).toBeUndefined();
    });

    it("joins a large value's chunks once, not once per chunk", () => {
      const wire = encodeCommand(["SET", "k", Buffer.alloc(1024 * 1024, 7)]);
      const decoder = new RespDecoder();
      const concat = vi.spyOn(Buffer, "concat");
      try {
        for (let i = 0; i < wire.length; i += 1024) {
          decoder.push(wire.subarray(i, i + 1024));
          decoder.next();
        }
        // Once the header said "1 MiB follows", it waited for all of it: one join, not 1,024.
        expect(concat).toHaveBeenCalledTimes(1);
      } finally {
        concat.mockRestore();
      }
    });
  });

  describe("protocol errors", () => {
    const bad: [string, string][] = [
      ["an unknown type byte (inline commands are not supported)", "PING\r\n"],
      ["a length that is not a number", "$abc\r\n"],
      ["a length with extra characters", "$5x\r\nhello\r\n"],
      ["a negative length other than -1", "$-2\r\n"],
      ["a bulk string not followed by \\r\\n", "$3\r\nabcXY"],
      ["a nested array", "*1\r\n*0\r\n"],
      ["an integer that is not one", ":1.5\r\n"],
    ];
    for (const [name, wire] of bad) {
      it(`rejects ${name}`, () => {
        expect(() => decodeAll([b(wire)])).toThrow(ProtocolError);
      });
    }

    it("rejects a bulk string longer than the limit, before receiving it", () => {
      const decoder = new RespDecoder({ maxBulkLength: 10 });
      decoder.push(b("$11\r\n"));
      expect(() => decoder.next()).toThrow(/too long/);
    });

    it("rejects an array with too many items", () => {
      const decoder = new RespDecoder({ maxArrayLength: 2 });
      decoder.push(b("*3\r\n"));
      expect(() => decoder.next()).toThrow(/too long/);
    });

    it("rejects a line that never ends, instead of buffering forever", () => {
      const decoder = new RespDecoder();
      decoder.push(b("+" + "a".repeat(65 * 1024)));
      expect(() => decoder.next()).toThrow(/line too long/);
    });
  });
});

describe("encode", () => {
  it("writes each kind of value", () => {
    expect(encode({ kind: "simple", value: "OK" }).toString()).toBe("+OK\r\n");
    expect(encode({ kind: "error", message: "ERR x" }).toString()).toBe("-ERR x\r\n");
    expect(encode({ kind: "integer", value: 3 }).toString()).toBe(":3\r\n");
    expect(encode({ kind: "bulk", value: b("hi") }).toString()).toBe("$2\r\nhi\r\n");
    expect(encode({ kind: "bulk", value: null }).toString()).toBe("$-1\r\n");
  });

  it("encodes a command as an array of bulk strings", () => {
    expect(encodeCommand(["GET", "k"]).toString()).toBe("*2\r\n$3\r\nGET\r\n$1\r\nk\r\n");
  });

  it("never lets a line break end an error early", () => {
    expect(encode({ kind: "error", message: "ERR a\r\nb" }).toString()).toBe("-ERR a  b\r\n");
  });

  it("round-trips through the decoder", () => {
    const values: RespValue[] = [
      { kind: "simple", value: "PONG" },
      { kind: "error", message: "INVALID_KEY key is empty" },
      { kind: "integer", value: -1 },
      bulk("x\r\ny"),
      bulk(null),
      { kind: "array", items: [bulk("a"), { kind: "integer", value: 1 }, bulk(null)] },
    ];
    expect(decodeAll(values.map(encode))).toEqual(values);
  });
});
```

**Notes:** the split test is the important one. A stream of three values (one containing `\r\n`)
is cut at **every** position, and fed in two chunks; and once more one byte at a time. Every
"incomplete" path in the decoder runs. `vi.spyOn(Buffer, "concat")` counts the joins without
changing them.

```ts
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { type Socket, connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { RespDecoder, type RespValue } from "@kvdb/protocol";

export async function makeTempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "kvdb-server-test-"));
}

export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

/** A plain TCP connection: the test writes exact bytes and reads decoded replies. */
export interface RawConnection {
  socket: Socket;
  /** Every reply received so far, in order. */
  replies: RespValue[];
  /** Resolves when the server has closed the connection. */
  closed: Promise<void>;
  /** Waits until at least `count` replies have arrived; fails if the connection closes first. */
  waitForReplies(count: number): Promise<RespValue[]>;
}

export async function connectRaw(port: number): Promise<RawConnection> {
  const socket = connect({ host: "127.0.0.1", port });
  await once(socket, "connect");
  const decoder = new RespDecoder({ maxBulkLength: 64 * 1024 * 1024 });
  const replies: RespValue[] = [];
  let isClosed = false;
  const closed = new Promise<void>((resolve) =>
    socket.once("close", () => {
      isClosed = true;
      resolve();
    }),
  );
  socket.on("data", (chunk: Buffer) => {
    decoder.push(chunk);
    for (let value = decoder.next(); value !== undefined; value = decoder.next()) {
      replies.push(value);
    }
  });

  return {
    socket,
    replies,
    closed,
    async waitForReplies(count) {
      while (replies.length < count) {
        if (isClosed) throw new Error(`connection closed after ${replies.length} replies`);
        await Promise.race([once(socket, "data"), closed]);
      }
      return replies.slice(0, count);
    },
  };
}

export const ok: RespValue = { kind: "simple", value: "OK" };
export const bulk = (s: string | null): RespValue => ({
  kind: "bulk",
  value: s === null ? null : Buffer.from(s),
});

/** Waits until `condition()` is true, checking every few milliseconds. */
export async function waitUntil(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for a condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
```

`connectRaw` is a client with no protocol logic: the test writes **exact bytes** (half a command,
two commands in one write, garbage) and inspects the decoded replies.

```ts
import { KVClient, ServerError } from "@kvdb/client";
import { KV, type KVOptions, MAX_VALUE_SIZE } from "@kvdb/engine";
import { encodeCommand } from "@kvdb/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { KVServer, type ServerOptions } from "../src/index.js";
import { bulk, connectRaw, makeTempDir, ok, removeDir, waitUntil } from "./helpers.js";

describe("KVServer", () => {
  let dir: string | undefined;
  let db: KV | undefined;
  let server: KVServer | undefined;
  const clients: KVClient[] = [];

  async function start(options: ServerOptions = {}, dbOptions: KVOptions = { sync: "none" }) {
    dir = await makeTempDir();
    db = await KV.open(dir, dbOptions);
    server = await KVServer.start(db, { port: 0, ...options });
    return { db, server, port: server.port };
  }

  async function client(): Promise<KVClient> {
    const c = await KVClient.connect({ port: server!.port });
    clients.push(c);
    return c;
  }

  afterEach(async () => {
    await Promise.allSettled(clients.splice(0).map((c) => c.close()));
    await server?.close();
    await db?.close();
    if (dir) await removeDir(dir);
    server = db = dir = undefined;
  });

  describe("commands", () => {
    it("answers PING", async () => {
      await start();
      const c = await client();
      expect(await c.ping()).toBe("PONG");
      expect(await c.command("PING", "hello")).toEqual(bulk("hello"));
    });

    it("sets and gets values", async () => {
      await start();
      const c = await client();
      await c.set("name", "kvdb");
      expect(await c.get("name")).toEqual(Buffer.from("kvdb"));
      expect(await c.get("missing")).toBeUndefined();
    });

    it("keeps keys and values binary-safe", async () => {
      await start();
      const c = await client();
      const key = Buffer.from([0, 13, 10, 255]);
      const value = Buffer.from("line 1\r\nline 2\r\n$5\r\n");
      await c.set(key, value);
      expect(await c.get(key)).toEqual(value);
    });

    it("counts deleted and existing keys", async () => {
      await start();
      const c = await client();
      await c.set("a", "1");
      await c.set("b", "2");
      expect(await c.exists("a", "b", "nope", "a")).toBe(3);
      expect(await c.delete("a", "nope", "a")).toBe(1);
      expect(await c.exists("a", "b")).toBe(1);
    });

    it("returns stats and runs compaction", async () => {
      await start();
      const c = await client();
      await c.set("a", "1");
      expect(await c.stats()).toMatchObject({ keys: 1, totalBytes: 13 });
      expect(await c.compact()).toEqual({ segmentsCompacted: 0, bytesBefore: 0, bytesAfter: 0 });
    });

    it("accepts command names in any case", async () => {
      await start();
      const c = await client();
      expect(await c.command("set", "k", "v")).toEqual(ok);
      expect(await c.command("gEt", "k")).toEqual(bulk("v"));
    });

    it("answers bad commands with an error, and stays usable", async () => {
      await start();
      const c = await client();
      await expect(c.command("FLY")).rejects.toThrow("ERR unknown command 'FLY'");
      await expect(c.command("GET")).rejects.toThrow("ERR wrong number of arguments for 'GET'");
      await expect(c.command("GET", "a", "b")).rejects.toThrow(/wrong number/);
      expect(await c.ping()).toBe("PONG");
    });

    it("passes engine errors on with their code", async () => {
      await start();
      const c = await client();
      const error = await c.set("", "v").catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ServerError);
      expect((error as ServerError).code).toBe("INVALID_KEY");
      await expect(c.set("k".repeat(1025), "v")).rejects.toThrow(/^INVALID_KEY/);
      expect(await c.ping()).toBe("PONG");
    });

    it("accepts a value of the maximum size, and closes on a bigger one", async () => {
      await start();
      const c = await client();
      await c.set("big", Buffer.alloc(MAX_VALUE_SIZE, 1));
      expect((await c.get("big"))?.length).toBe(MAX_VALUE_SIZE);

      // One byte too many is a protocol error: the server can't skip it, so it closes.
      await expect(c.set("big", Buffer.alloc(MAX_VALUE_SIZE + 1))).rejects.toThrow(
        /protocol error/,
      );
      await expect(c.ping()).rejects.toThrow(/connection closed/);
    });

    it("writes to the database, so data outlives the server", async () => {
      const { port } = await start();
      const c = await KVClient.connect({ port });
      await c.set("kept", "yes");
      await c.close();
      await server!.close();
      await db!.close();

      db = await KV.open(dir!);
      expect(await db.get(Buffer.from("kept"))).toEqual(Buffer.from("yes"));
    });
  });

  describe("the byte stream", () => {
    it("handles a command that arrives in two pieces", async () => {
      const { port } = await start();
      const raw = await connectRaw(port);
      const wire = encodeCommand(["SET", "k", "hello"]);
      raw.socket.write(wire.subarray(0, 9));
      await new Promise((resolve) => setTimeout(resolve, 50)); // a separate TCP packet
      expect(raw.replies).toEqual([]);
      raw.socket.write(wire.subarray(9));
      expect(await raw.waitForReplies(1)).toEqual([ok]);
    });

    it("answers pipelined commands in order", async () => {
      const { port } = await start();
      const raw = await connectRaw(port);
      const commands = [];
      for (let i = 0; i < 100; i++) commands.push(encodeCommand(["SET", `k${i}`, `v${i}`]));
      for (let i = 0; i < 100; i++) commands.push(encodeCommand(["GET", `k${i}`]));
      raw.socket.write(Buffer.concat(commands)); // all 200 in one write

      const replies = await raw.waitForReplies(200);
      for (let i = 0; i < 100; i++) expect(replies[i]).toEqual(ok);
      for (let i = 0; i < 100; i++) expect(replies[100 + i]).toEqual(bulk(`v${i}`));
    });

    it("runs a connection's commands one at a time: a GET sees the SET before it", async () => {
      // fsync on every write: the SET is slow, and a GET started at the same time would
      // read the index before the SET had updated it.
      const { port } = await start({}, { sync: "always" });
      const raw = await connectRaw(port);
      raw.socket.write(
        Buffer.concat([encodeCommand(["SET", "k", "new"]), encodeCommand(["GET", "k"])]),
      );
      expect(await raw.waitForReplies(2)).toEqual([ok, bulk("new")]);
    });

    it("still answers everything when the client stops sending (half-close)", async () => {
      const { port } = await start();
      const raw = await connectRaw(port);
      const commands = Array.from({ length: 50 }, (_, i) => encodeCommand(["SET", `k${i}`, "v"]));
      raw.socket.end(Buffer.concat(commands)); // send, then close our sending side at once
      await raw.closed;
      expect(raw.replies).toHaveLength(50);
    });

    it("answers what came before a protocol error, then closes", async () => {
      const { port } = await start();
      const raw = await connectRaw(port);
      raw.socket.write(Buffer.concat([encodeCommand(["PING"]), Buffer.from("hello\r\n")]));
      await raw.closed;
      expect(raw.replies[0]).toEqual({ kind: "simple", value: "PONG" });
      expect(raw.replies[1]).toMatchObject({
        kind: "error",
        message: expect.stringMatching(/^ERR protocol error/),
      });
      expect(raw.replies).toHaveLength(2);
    });

    it("treats a request that is not an array of bulk strings as a protocol error", async () => {
      const { port } = await start();
      const raw = await connectRaw(port);
      raw.socket.write("+PING\r\n");
      await raw.closed;
      expect(raw.replies).toEqual([
        {
          kind: "error",
          message: "ERR protocol error: a request must be an array of bulk strings",
        },
      ]);
    });

    it("closes after QUIT, without running the commands sent after it", async () => {
      const { port, db } = await start();
      const raw = await connectRaw(port);
      raw.socket.write(
        Buffer.concat([encodeCommand(["QUIT"]), encodeCommand(["SET", "after", "quit"])]),
      );
      await raw.closed;
      expect(raw.replies).toEqual([ok]);
      expect(await db.get(Buffer.from("after"))).toBeUndefined();
    });
  });

  describe("backpressure", () => {
    it("stops reading from a client that doesn't read its replies", async () => {
      const { port, db, server } = await start();
      await db.set(Buffer.from("big"), Buffer.alloc(32 * 1024, 1));
      const raw = await connectRaw(port);
      raw.socket.pause(); // a client that never reads

      const total = 2000; // 2,000 replies of 32 KiB: 64 MiB if the server buffered them all
      raw.socket.write(
        Buffer.concat(Array.from({ length: total }, () => encodeCommand(["GET", "big"]))),
      );

      // Wait until the server has made no progress for 100 ms.
      let last = -1;
      let still = 0;
      await waitUntil(() => {
        const done = server.connections()[0]?.commands ?? 0;
        still = done === last && done > 0 ? still + 1 : 0;
        last = done;
        return still >= 20;
      });
      const info = server.connections()[0]!;
      expect(info.paused).toBe(true);
      expect(info.commands).toBeLessThan(total);
      // The point of it all: the server holds at most about one reply, not megabytes.
      expect(info.bufferedBytes).toBeLessThan(256 * 1024);

      raw.socket.resume(); // the client reads again: everything arrives
      expect(await raw.waitForReplies(total)).toHaveLength(total);
    }, 30_000);

    it("never has more than maxPendingPerConnection commands waiting", async () => {
      const { port, server } = await start({ maxPendingPerConnection: 3 }, { sync: "always" });
      const raw = await connectRaw(port);
      let maxSeen = 0;
      const timer = setInterval(() => {
        maxSeen = Math.max(maxSeen, server.connections()[0]?.pending ?? 0);
      }, 1);
      try {
        raw.socket.write(
          Buffer.concat(Array.from({ length: 50 }, (_, i) => encodeCommand(["SET", `k${i}`, "v"]))),
        );
        await raw.waitForReplies(50);
      } finally {
        clearInterval(timer);
      }
      expect(maxSeen).toBeGreaterThan(0);
      expect(maxSeen).toBeLessThanOrEqual(3);
    });
  });

  describe("close()", () => {
    it("finishes the commands already received before closing", async () => {
      const { port, db, server } = await start({}, { sync: "always" });
      const raw = await connectRaw(port);
      raw.socket.write(
        Buffer.concat(Array.from({ length: 20 }, (_, i) => encodeCommand(["SET", `k${i}`, "v"]))),
      );
      await waitUntil(() => (server.connections()[0]?.pending ?? 0) > 0);
      await server.close();

      await raw.closed;
      expect(raw.replies).toHaveLength(20);
      for (let i = 0; i < 20; i++)
        expect(await db.get(Buffer.from(`k${i}`))).toEqual(Buffer.from("v"));
    });

    it("refuses new connections afterwards", async () => {
      const { port, server } = await start();
      await server.close();
      await expect(KVClient.connect({ port })).rejects.toThrow(/ECONNREFUSED/);
    });
  });
});
```

**Notes on the server tests**

- `port: 0` lets the OS pick a free port, so test files can run in parallel.
- "a GET sees the SET before it" uses `sync: "always"`, so the `SET` is slow (fsync), which makes
  the bug it guards against happen on every run.
- The backpressure test pauses the raw client's socket, sends 2,000 `GET`s of 32 KiB (64 MiB of
  replies), waits until the server has made **no progress for 100 ms**, and checks the server is
  paused, did not run everything, and holds under 256 KiB of unsent replies. Then the client reads
  again and all 2,000 replies arrive.
- The pending-limit test samples `connections()` every millisecond while 50 slow `SET`s run with
  a limit of 3.

```ts
import { once } from "node:events";
import { type AddressInfo, type Server, type Socket, createServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ConnectionError, KVClient, ServerError } from "../src/index.js";

/**
 * A fake server: `onData` decides what to send back. Testing the client against it, not the
 * real server, checks the client on its own, including replies a real server would never send.
 */
async function fakeServer(onData: (socket: Socket, data: Buffer) => void): Promise<Server> {
  const server = createServer((socket) => {
    socket.on("data", (data: Buffer) => onData(socket, data));
    socket.on("error", () => undefined);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

const portOf = (server: Server): number => (server.address() as AddressInfo).port;

describe("KVClient", () => {
  let server: Server | undefined;
  let client: KVClient | undefined;

  afterEach(async () => {
    await client?.close().catch(() => undefined);
    server?.close();
    client = server = undefined;
  });

  it("fails to connect when nothing is listening", async () => {
    server = await fakeServer(() => undefined);
    const port = portOf(server);
    await new Promise((resolve) => server!.close(resolve));
    server = undefined;
    await expect(KVClient.connect({ port })).rejects.toThrow(/ECONNREFUSED/);
  });

  it("matches pipelined replies to commands in order", async () => {
    server = await fakeServer((socket) => socket.write("$1\r\na\r\n$1\r\nb\r\n$-1\r\n"));
    client = await KVClient.connect({ port: portOf(server) });
    // Sent together; the fake server answers all three at once, after the first chunk.
    const [a, b, c] = await Promise.all([client.get("1"), client.get("2"), client.get("3")]);
    expect([a?.toString(), b?.toString(), c]).toEqual(["a", "b", undefined]);
  });

  it("puts a reply back together when it arrives in pieces", async () => {
    server = await fakeServer((socket) => {
      socket.write("$11\r\nhello");
      setTimeout(() => socket.write(" world\r\n"), 20);
    });
    client = await KVClient.connect({ port: portOf(server) });
    expect((await client.get("k"))?.toString()).toBe("hello world");
  });

  it("rejects an error reply with a ServerError that has the code", async () => {
    server = await fakeServer((socket) => socket.write("-INVALID_KEY key is empty\r\n"));
    client = await KVClient.connect({ port: portOf(server) });
    const error = await client.get("").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ code: "INVALID_KEY", message: "INVALID_KEY key is empty" });
  });

  it("fails every waiting command when the server closes the connection", async () => {
    server = await fakeServer((socket) => socket.destroy());
    client = await KVClient.connect({ port: portOf(server) });
    const results = await Promise.allSettled([client.get("a"), client.get("b")]);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(ConnectionError);
    }
    await expect(client.ping()).rejects.toThrow(ConnectionError); // and every later one
  });

  it("gives up on a server that sends garbage", async () => {
    server = await fakeServer((socket) => socket.write("garbage\r\n"));
    client = await KVClient.connect({ port: portOf(server) });
    await expect(client.ping()).rejects.toThrow(/bad reply from server/);
  });

  it("rejects a reply of the wrong kind", async () => {
    server = await fakeServer((socket) => socket.write(":1\r\n"));
    client = await KVClient.connect({ port: portOf(server) });
    await expect(client.get("k")).rejects.toThrow(/unexpected integer reply/);
  });
});
```

The client is tested against a **fake server** that sends whatever the test wants, including
replies a correct server never sends (garbage, an integer for a `GET`). The real server's tests
already cover the happy path from the other side.

## What building it taught us

**1. "Start commands in order" is not the same as "run them in order".** The first design
started each command as soon as it arrived and only sent the **replies** in order. But the
engine's `get()` doesn't wait for queued writes. With `SET k new` and `GET k` sent together, the
`GET` read the index while the `SET` was still waiting for `fsync`, and returned the old value.
A connection now runs its commands **one at a time**. Different connections still run
concurrently, so throughput across clients is unaffected.

**2. Pausing the socket is not enough backpressure.** The first version paused reading when
`write()` returned `false`. The backpressure test failed: all 2,000 `GET`s had arrived in **one
chunk** before the pause, and every one of them still ran, buffering 64 MiB of replies. Pausing
stops **new bytes**, not work already received. Fix: the command queue waits for `"drain"` before
running the next command.

**3. A test that checks "has it stopped?" once can be fooled.** The first backpressure test
decided the server had stalled when one 5 ms poll showed no progress. With the fix above removed,
it sometimes still passed. It now requires 100 ms of no progress **and** checks the number that
matters: unsent reply bytes (`bufferedBytes`, now part of `ConnectionInfo`). The drain mutation
now fails 3 runs out of 3.

**4. Tool configuration has traps too.** Vitest ignored `resolve.conditions` (browser code only);
tests run under `ssr.resolve.conditions`. And `@types/node`'s generic `Buffer` needed an
explicit `Buffer[]` type in `encode.ts`.

**Checked by breaking the code on purpose:**

| Deliberate bug                                      | Caught by                                               |
| --------------------------------------------------- | ------------------------------------------------------- |
| Start each command at once (replies still in order) | GET sees the SET before it; pipelined commands in order |
| Don't wait for `"drain"` before the next command    | Backpressure (3 runs out of 3)                          |
| No limit on pending commands                        | Never more than `maxPendingPerConnection`               |
| `allowHalfOpen: false`                              | Still answers everything after a half-close             |
| Run commands queued after QUIT                      | Closes after QUIT without running what follows          |
| Send the protocol-error reply at once               | Answers what came before a protocol error               |
| Decoder parses on every chunk (no `#needed`)        | Joins a large value once                                |

**Results** in the reference build: `pnpm check` green, **143 tests** in 11 files; `pnpm build`
compiles all four packages; and the real program was started and used:

```
$ node packages/server/dist/main.js --dir ./data
kvdb listening on 127.0.0.1:7379, data in ...\data

PING -> PONG
GET hello -> world
EXISTS -> 1
STATS -> {"keys":1,"totalBytes":21,"liveBytes":21,"segments":[{"id":1,...,"active":true}]}
```

**Try it yourself:** `pnpm build`, then `node packages/server/dist/main.js --dir ./data`. With
`redis-cli` installed: `redis-cli -p 7379 SET hello world`, `redis-cli -p 7379 GET hello`.

## Code review: round 1 (my version)

From this stage on, the approach changed: **build the whole project first, then study it** from
this journal. Typing code and studying it at the same time was too slow, so the Stage 5 files were
copy-pasted from the walkthrough rather than typed.

Result: 143 / 143 tests passed and typecheck and lint were clean, but `format:check` failed.

| #   | Problem                                                                 | Fix                         |
| --- | ----------------------------------------------------------------------- | --------------------------- |
| 1   | All 11 files had Windows line endings (CRLF)                            | `pnpm format`               |
| 2   | No newline at the end of any file                                       | `pnpm format`               |
| 3   | `types.ts` lost its three doc comments, and its spacing and indentation | Restored from the reference |

Apart from that, all 11 files were the reference code exactly.

**A flaky old test, found along the way.** The Stage 2 test "keeps 1000 keys" failed in 2 of 5
full runs, at 5.07 and 5.17 seconds: just over Vitest's default 5-second limit. On its own it takes
about 0.4 seconds. It only slowed down because the four packages' tests now run **in parallel**,
and the server's backpressure and fsync tests compete with its 2,000 file operations for the CPU
and disk. Not a bug: the test got a 30-second limit, with a comment explaining why. `pnpm check`
then passed 3 runs in a row.

**Tip:** in VS Code, set **Files: Eol** to `\n` (Settings → search "eol"). New files are then
created with LF line endings, and this problem doesn't come back.

## Questions and answers

**Q5.1 — (Answered)** _"A client sends two commands, and your server's `data` event receives 1½
commands. What does your server do, and how did you test it?"_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

**It runs the first command and keeps the half for later.** TCP is a byte stream: a `data` event
is just "some bytes arrived", with no relation to where messages begin or end. So the server never
treats a chunk as a command. Each connection has a **decoder** that keeps the bytes it hasn't used
yet:

1. The chunk is appended to the decoder's buffer.
2. The decoder parses one complete command from the front: `*2\r\n$3\r\nGET\r\n$1\r\nk\r\n`.
   The lengths in the message (`*2`, `$3`) say exactly where it ends.
3. It tries again. The second command is incomplete, so the parser answers **"need more bytes"**:
   not an error, just `undefined`. The half stays buffered.
4. When the next `data` event brings the rest, parsing starts again from the beginning of that
   command and succeeds.

Two details make this efficient and safe:

- "Need more" comes with **how many** bytes are needed. For a 1 MiB value, once the length line
  `$1048576` has arrived, the decoder doesn't look again until all of it is there. Without that,
  re-parsing after every chunk would be O(n²).
- **Limits are checked as soon as a length arrives**: a client announcing a 4 GB value is rejected
  after a few bytes, instead of the server trying to buffer it.

**How it was tested:** the decoder is a pure function of bytes, with no network, so it can be
tested exhaustively. A stream of three messages (one containing `\r\n` inside a value) is cut at
**every possible position** and fed in two chunks, and once more one byte at a time; the result
must always be the same three messages. A spy on `Buffer.concat` proves a large value is joined
once. On the server side, a test writes half a command, waits 50 ms so it arrives as a separate
packet, checks there's no reply yet, then writes the rest.

**In an interview, add:** this is **framing**, and every protocol over TCP needs it: HTTP/1 uses
`Content-Length` or chunked encoding, HTTP/2 and Kafka use length-prefixed frames.

**Q5.2 — (Answered)** _"A client pipelines a slow `SET` (waiting for fsync) followed by a fast `GET`
of a different key. In what order do the replies go out, and why?"_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

**`SET`'s reply first, then `GET`'s: always in request order.** RESP has no request ids. The
client matches replies to commands only by **order**: the first reply belongs to the first command
still waiting. If the `GET`'s reply went out first, the client would hand the value to the `SET`
and `OK` to the `GET`. Every reply after that would be shifted too.

**How our server guarantees it:** each connection runs its commands **one at a time**. The `GET`
doesn't start until the `SET` has finished and its reply has been written. So the order is right by
construction.

**Why not run the `GET` early and just hold its reply back?** That was the first design, and it
has a real bug: correct order of replies, wrong **results**. The engine's `get()` doesn't wait for
writes in the queue. With `SET k new` + `GET k` (the **same** key) pipelined, a `GET` started
while the `SET` was waiting for `fsync` read the index before the update and returned the old
value. A test ("a GET sees the SET before it") now proves the fix, and fails if commands run early.

**The cost, and why it's fine:** one connection can't overlap its own commands. But different
connections still run concurrently, and pipelining still saves the network round trips, which is
where its benefit comes from. Redis makes the same choice: one connection's commands run in order.

**In an interview, add:** HTTP/1.1 pipelining had the same "replies in order" rule, and a slow
response blocked all the responses behind it (**head-of-line blocking**). HTTP/2 fixed it by giving
every request a stream id, so responses can come back in any order. That's the trade: request ids
allow out-of-order replies, at the cost of a more complex protocol.

**Q5.3 — (Answered)** _"A client sends millions of commands but never reads the replies. What
happens to your server's memory, and what stops it?"_

_Model answer (written by the mentor: rephrase it in your own words before an interview):_

**Without protection, memory grows until the server dies.** `socket.write()` never blocks: if the
client doesn't read, the OS's buffers fill up, and then Node keeps every further reply **in the
server's memory**. Meanwhile the commands keep arriving and being decoded. One slow or malicious
client can take down a server that all the other clients depend on.

**What stops it: backpressure, in three layers.**

1. **Stop starting commands.** When `write()` returns `false` (Node's buffer is over its limit),
   the connection's command queue waits for the `"drain"` event before running the next command.
   So at most about one reply sits in memory.
2. **Stop reading.** The socket is paused (`socket.pause()`) while replies are backed up, or while
   1,000 commands are waiting. Node stops reading from the OS, the OS's receive buffer fills, and
   **TCP flow control** tells the client to stop sending. The client's own `write()` calls now
   back up: the pressure has been pushed back to where it came from.
3. **Bound everything else.** A single value is at most 1 MiB and a command at most 1,024
   arguments; a header line at most 64 KiB. All checked before buffering.

When the client starts reading again, `"drain"` fires, the queue continues, and the socket is
resumed.

**What I learned testing it:** layer 2 alone isn't enough. The test sends 2,000 `GET`s of a 32 KiB
value and doesn't read. The first version only paused the socket, and the test failed: all 2,000
commands had arrived in **one chunk** before the pause, so all of them ran and 64 MiB of replies
piled up. Pausing stops **new bytes**, not work already received. Layer 1 fixed it. The test now
checks that the server stalls with under 256 KiB of unsent replies, then resumes the client and
expects all 2,000 replies.

**In an interview, add:** this is the same idea as Node streams' `highWaterMark` and
`pipe()`, and as TCP's receive window. Every layer passes "slow down" back to the layer before
it, instead of buffering without limit. Production servers add per-client output limits too:
Redis disconnects a client whose output buffer passes a set size.

# 9. Stage 6 — CLI

**Status:** Done (22 Dec 2026). 194 / 194 tests, `pnpm check` green. Questions answered with model
answers.

## Goal

A command-line program, `kvdb-cli`, to talk to the server by hand, like `redis-cli` or `psql`: type
`SET name kvdb`, see `OK`. It's the first real **user** of `@kvdb/client`, and the tool for
trying the database out, demoing it, and scripting it.

## Concepts

### 1. Three ways a CLI is used

| Mode            | Example                        | What matters                                                    |
| --------------- | ------------------------------ | --------------------------------------------------------------- |
| **Interactive** | `kvdb-cli`, then type commands | A prompt, line editing, history, readable output                |
| **One-shot**    | `kvdb-cli GET name`            | Run one command from the arguments, print, exit                 |
| **Piped**       | `cat commands.txt \| kvdb-cli` | No prompt; plain output; a meaningful **exit code** for scripts |

A program can tell the first and third apart with `process.stdin.isTTY`: `true` when a person is
typing at a terminal, `undefined` when input comes from a file or a pipe.

### 2. The REPL

**R**ead a line, **E**valuate it, **P**rint the result, **L**oop. Node's built-in `node:readline`
provides the hard parts: line editing (arrow keys, Home/End), history (up arrow), Ctrl+C and Ctrl+D
handling, and tab completion.

### 3. Turning a typed line into arguments (tokenizing)

`SET greeting hello world` is four words, but the user probably meant a value with a space. Shells
solve this with **quoting**, and `redis-cli` copies the shell's rules:

- `SET greeting "hello world"`: double quotes group words, and allow escapes: `\n`, `\t`, `\"`,
  `\\`, and `\xNN` for any byte (so binary values can be typed: `"\x00\xff"`).
- `'single quotes'`: everything literal, no escapes.
- An unterminated quote is an error, not a guess.

The tokenizer is a small **state machine**: "outside a word", "in a bare word", "in double
quotes", "after a backslash". It is pure (string in, arguments out), so it can be tested
exhaustively without a server.

### 4. Showing replies

The reply's **kind** should be visible, otherwise a missing key and an empty string, or the number
`1` and the string `"1"`, look the same. `redis-cli`'s style:

| Reply                   | Shown as                |
| ----------------------- | ----------------------- |
| Simple string `OK`      | `OK`                    |
| Bulk string `hello`     | `"hello"`               |
| Null bulk (missing key) | `(nil)`                 |
| Integer `3`             | `(integer) 3`           |
| Error                   | `(error) INVALID_KEY …` |

Values are **bytes**, not text: a value may be invalid UTF-8, or contain control characters that
would mess up the terminal (an escape sequence can change colours or move the cursor). So bytes
outside printable ASCII are shown escaped, `"\xff\x00"`, which is exactly the syntax the tokenizer
accepts back. What you see can be pasted as input.

### 5. Exit codes

Scripts check `$?` (the exit code): `0` means success, anything else failure. A CLI should exit
non-zero when it can't connect, or when a one-shot command gets an error reply, so
`kvdb-cli SET k v && echo done` behaves correctly.

### 6. When the connection drops

If the server restarts while the CLI is open, the next command fails. Options: exit, or **reconnect**
on the next command. `redis-cli` reconnects, and prints `not connected>` meanwhile. Reconnecting is
friendlier, but a command that was **in flight** when the connection dropped may or may not have run
(the `ConnectionError` from Stage 5): the CLI must say so, not silently retry it.

### 7. Testing a CLI

Keep the logic pure and the I/O thin: the **tokenizer** and the **formatter** are plain functions
with unit tests. The program itself is tested end to end against a real server, feeding it input
and checking its output and exit code. One way is to **spawn** it as a child process (the
technique of Stage 3's crash test). We chose a faster one: the program takes its streams as
parameters, so a test runs it in-process with fake stdin and stdout (see `cli.ts` below).

## Decisions made

Decided 22 Dec 2026, recorded in full in ADR-0009.

| #   | Question  | Decision                                                                                                    |
| --- | --------- | ----------------------------------------------------------------------------------------------------------- |
| 1   | Input     | Shell-style quoting: `"…"` with escapes (`\n \r \t \" \\ \xHH`), `'…'` literal; unclosed quote = error      |
| 2   | Output    | Labelled at a terminal (`"v"`, `(nil)`, `(integer) 3`, `(error) …`), bytes escaped; bare with `--raw`/pipes |
| 3   | Modes     | One-shot (arguments), interactive REPL (terminal), pipe (stdin); exit codes 0 / 1 / 2                       |
| 4   | Reconnect | The REPL reconnects on the next command; scripts stop; a command in flight is never resent                  |

**What it looks like:**

```
$ kvdb-cli
127.0.0.1:7379> SET greeting "hello world"
OK
127.0.0.1:7379> GET greeting
"hello world"
127.0.0.1:7379> GET nothing
(nil)
127.0.0.1:7379> SET bin "\x00\xff"
OK
127.0.0.1:7379> GET bin
"\x00\xff"
127.0.0.1:7379> EXISTS greeting bin nothing
(integer) 2
127.0.0.1:7379> GET ""
(error) INVALID_KEY key must be non empty
127.0.0.1:7379> exit

$ kvdb-cli GET greeting          # one-shot; output to a terminal → labelled
"hello world"
$ kvdb-cli GET greeting | cat    # output to a pipe → bare
hello world
$ printf 'SET a 1\nGET a\n' | kvdb-cli
OK
1
```

## Code walkthrough

One new package, `packages/cli`, and one small addition to the client. All code was written by
the mentor (the workflow since Stage 5: build first, study from this journal afterwards).

| File                    | Purpose                                                           |
| ----------------------- | ----------------------------------------------------------------- |
| `client/src/client.ts`  | Gains `isOpen`: has the connection already failed?                |
| `cli/package.json` etc. | The package, its `kvdb-cli` command, and its configs              |
| `cli/src/tokenize.ts`   | A typed line → arguments (bytes): quotes and escapes              |
| `cli/src/format.ts`     | A reply → text for people, or bare bytes for scripts              |
| `cli/src/help.ts`       | The command list: `help` text and tab completion                  |
| `cli/src/cli.ts`        | The program: options, the three modes, the connection, exit codes |
| `cli/src/main.ts`       | The runnable entry point: real stdin/stdout, exit code            |
| `cli/src/index.ts`      | Public exports                                                    |

The layering is the lesson of Stage 6's concept 7: **the logic is pure, the I/O is thin.**
`tokenize`, `quoteBytes`, `formatHuman`, `formatRaw`, `helpText`, `complete` and `parseCliArgs`
are functions from values to values, tested with no server. `cli.ts` wires them to streams and a
connection, and even it takes its streams as parameters, so the tests run the whole program
in-process.

### Change: `client/src/client.ts` gains `isOpen`

Added just before `command()`:

```ts
  /**
   * False once the connection has failed or closed: every command will then fail with
   * ConnectionError, and the caller needs a new client.
   */
  get isOpen(): boolean {
    return this.#failure === undefined;
  }
```

**Why it's needed.** The REPL shows `not connected>` when the server has gone, and reconnects
before the next command. For that it must know the connection is dead **before** sending
anything. The client already knew: its socket's `"close"` listener calls `#fail`, which sets
`#failure`, even when no command is waiting. `isOpen` just exposes that.

**Why a getter, not a field.** `#failure` is the single source of truth. A separate `isOpen`
boolean would have to be kept in step with it everywhere, and one forgotten update would be a
bug; a getter can't disagree.

Its test, in `client/test/client.test.ts`:

```ts
it("reports isOpen false once the server has closed the connection", async () => {
  let serverSide: Socket | undefined;
  server = await fakeServer(() => undefined);
  server.on("connection", (socket: Socket) => (serverSide = socket));
  client = await KVClient.connect({ port: portOf(server) });
  expect(client.isOpen).toBe(true);
  await vi.waitUntil(() => serverSide !== undefined);
  serverSide!.destroy();
  await vi.waitUntil(() => !client!.isOpen); // noticed without sending anything
});
```

### Setup: the package

```json
{
  "name": "@kvdb/cli",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "bin": {
    "kvdb-cli": "./dist/main.js"
  },
  "exports": {
    ".": {
      "@kvdb/source": "./src/index.ts",
      "types": "./dist/index.d.ts",
      "default": "./dist/index.js"
    }
  },
  "scripts": {
    "build": "tsc -p tsconfig.build.json",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "start": "node dist/main.js"
  },
  "dependencies": {
    "@kvdb/client": "workspace:*",
    "@kvdb/protocol": "workspace:*"
  },
  "devDependencies": {
    "@kvdb/engine": "workspace:*",
    "@kvdb/server": "workspace:*"
  }
}
```

- `bin`: installing the package makes a `kvdb-cli` command that runs `dist/main.js`.
- **Dependencies:** only `@kvdb/client` (to talk to the server) and `@kvdb/protocol` (for the
  `RespValue` type). The CLI never touches the engine. The engine and server are **dev**
  dependencies: the tests start a real server.
- `tsconfig.json`, `tsconfig.build.json` and `vitest.config.ts` are the same as the server's
  (Stage 5, "packages that use each other's source"), with the project name `cli`.

### File 1: `cli/src/tokenize.ts`

```ts
/** A typed line can't be split into arguments, e.g. a quote is never closed. */
export class TokenizeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenizeError";
  }
}

/** Escapes allowed inside double quotes, besides \xHH. */
const ESCAPES: Readonly<Record<string, number>> = {
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  '"': 0x22,
  "\\": 0x5c,
};

const isSpace = (ch: string): boolean => ch === " " || ch === "\t";
const isHex = (ch: string | undefined): boolean => ch !== undefined && /^[0-9a-fA-F]$/.test(ch);

/**
 * Splits a typed line into arguments, the way a shell does:
 *
 * - Spaces and tabs separate arguments.
 * - "Double quotes" group words and allow escapes: \n \r \t \" \\ and \xHH for any byte.
 * - 'Single quotes' group words with no escapes: everything inside is literal.
 * - Quoted and bare parts next to each other join into one argument: a"b c" is `ab c`.
 * - A backslash outside quotes is an ordinary character.
 *
 * Returns bytes, not strings, because \xHH can make any byte, including invalid UTF-8.
 * Everything else is encoded as UTF-8.
 */
export function tokenize(line: string): Buffer[] {
  const args: Buffer[] = [];
  // Code points, not UTF-16 units, so an emoji is one character.
  const chars = Array.from(line);
  /** Bytes of the argument being built. */
  let bytes: number[] = [];
  /** True once the current argument has started, even if still empty: "" is an argument. */
  let inArg = false;
  let quote: '"' | "'" | undefined;

  const pushText = (text: string): void => {
    for (const byte of Buffer.from(text, "utf8")) bytes.push(byte);
  };
  const finishArg = (): void => {
    if (inArg) args.push(Buffer.from(bytes));
    bytes = [];
    inArg = false;
  };

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;

    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else pushText(ch);
    } else if (quote === '"') {
      if (ch === '"') {
        quote = undefined;
      } else if (ch === "\\") {
        const next = chars[i + 1];
        if (next === "x") {
          const hi = chars[i + 2];
          const lo = chars[i + 3];
          if (!isHex(hi) || !isHex(lo)) {
            throw new TokenizeError(`\\x must be followed by two hex digits (column ${i + 1})`);
          }
          bytes.push(Number.parseInt(hi! + lo!, 16));
          i += 3;
        } else if (next !== undefined && next in ESCAPES) {
          bytes.push(ESCAPES[next]!);
          i += 1;
        } else {
          const shown = next === undefined ? "at end of line" : `\\${next}`;
          throw new TokenizeError(`unknown escape ${shown} (column ${i + 1})`);
        }
      } else {
        pushText(ch);
      }
    } else if (isSpace(ch)) {
      finishArg();
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inArg = true;
    } else {
      pushText(ch);
      inArg = true;
    }
  }

  if (quote !== undefined) throw new TokenizeError(`unclosed ${quote} quote`);
  finishArg();
  return args;
}
```

**What it does.** `SET greeting "hello world"` → `[SET, greeting, hello world]`, as bytes.

**It is a state machine.** At each character the code is in one of three states, held in
`quote`:

| State `quote` | Meaning              | A space…             | `"`                 | `'`                 | `\`                 |
| ------------- | -------------------- | -------------------- | ------------------- | ------------------- | ------------------- |
| `undefined`   | Outside quotes       | ends the argument    | opens double quotes | opens single quotes | is an ordinary char |
| `'"'`         | Inside double quotes | is part of the value | closes them         | is an ordinary char | starts an escape    |
| `"'"`         | Inside single quotes | is part of the value | is an ordinary char | closes them         | is an ordinary char |

Writing the rules as a table first, then coding one `if` branch per state, is how most parsers
are built. Here the whole parser is 60 lines.

**`inArg`, and why `""` is an argument.** `SET k ""` means "set k to the empty value". If the
code only finished an argument when it had bytes, the empty quotes would vanish and the server
would get `SET k`, which is the wrong number of arguments. `inArg` records that an argument has
**started**, even with no bytes yet. Opening a quote sets it.

**Why bytes, not strings.** `"\xff"` must produce the byte `0xff`. But `0xff` alone isn't valid
UTF-8, so no JavaScript string can hold it in a way that encodes back to that byte. So each
argument is built as a `number[]` of bytes:

- Typed characters are encoded as UTF-8 (`pushText`).
- `\xHH` pushes the byte directly.

This matches the database: keys and values are bytes (ADR-0002).

**`Array.from(line)`**, not `line[i]`. JavaScript strings are UTF-16: 😀 is **two** units (a
surrogate pair). Indexing by unit would split it, and `Buffer.from` of half a pair gives the
replacement character `�`. `Array.from` splits by **code point**, so 😀 is one element.

**Strict escapes.** `"\q"` is an error, not "backslash q" or "q". A guess would silently store
something the user didn't mean, and they'd only find out later. The same reasoning made the
server's integer parsing strict in Stage 5.

**Columns in errors.** `unknown escape \q (column 5)` tells the user where to look in a long line.

### File 2: `cli/src/format.ts`

```ts
import type { RespValue } from "@kvdb/protocol";

/** Commands whose bulk reply is JSON: shown pretty-printed instead of as one quoted line. */
const JSON_COMMANDS = new Set(["STATS", "COMPACT"]);

/**
 * Shows bytes as a double-quoted string that `tokenize` reads back as the same bytes.
 * Printable ASCII is shown as it is; everything else (control characters, bytes of UTF-8
 * text beyond ASCII, invalid UTF-8) is escaped, so a value can never send terminal control
 * sequences or be confused with another value.
 */
export function quoteBytes(bytes: Uint8Array): string {
  let out = '"';
  for (const byte of bytes) {
    if (byte === 0x22) out += '\\"';
    else if (byte === 0x5c) out += "\\\\";
    else if (byte === 0x0a) out += "\\n";
    else if (byte === 0x0d) out += "\\r";
    else if (byte === 0x09) out += "\\t";
    else if (byte >= 0x20 && byte <= 0x7e) out += String.fromCharCode(byte);
    else out += `\\x${byte.toString(16).padStart(2, "0")}`;
  }
  return out + '"';
}

/**
 * For a person at a terminal: the kind of each reply is visible, so a missing key `(nil)`,
 * an empty value `""`, the number `(integer) 1` and the string `"1"` all look different.
 * `command` is the command's name, upper-case; it only changes how JSON replies are shown.
 */
export function formatHuman(reply: RespValue, command = ""): string {
  switch (reply.kind) {
    case "simple":
      return reply.value;
    case "error":
      return `(error) ${reply.message}`;
    case "integer":
      return `(integer) ${reply.value}`;
    case "bulk":
      if (reply.value === null) return "(nil)";
      if (JSON_COMMANDS.has(command)) {
        try {
          return JSON.stringify(JSON.parse(reply.value.toString("utf8")), null, 2);
        } catch {
          // Not JSON after all: fall through and show it quoted.
        }
      }
      return quoteBytes(reply.value);
    case "array":
      // The server never sends arrays (Stage 5), but show one sensibly if it ever does.
      if (reply.items === null) return "(nil)";
      if (reply.items.length === 0) return "(empty array)";
      return reply.items.map((item, i) => `${i + 1}) ${formatHuman(item)}`).join("\n");
  }
}

/**
 * For scripts and pipes: values as they are, byte for byte, with no quotes or escapes, so
 * `kvdb-cli GET photo > photo.jpg` saves the exact bytes. A missing key is empty, like
 * redis-cli: use EXISTS to tell it apart from an empty value.
 */
export function formatRaw(reply: RespValue): Buffer {
  switch (reply.kind) {
    case "simple":
      return Buffer.from(reply.value, "utf8");
    case "error":
      return Buffer.from(reply.message, "utf8");
    case "integer":
      return Buffer.from(String(reply.value), "utf8");
    case "bulk":
      return reply.value ?? Buffer.alloc(0);
    case "array":
      return Buffer.concat(
        (reply.items ?? []).flatMap((item, i) =>
          i === 0 ? [formatRaw(item)] : [NEWLINE, formatRaw(item)],
        ),
      );
  }
}

const NEWLINE = Buffer.from("\n");
```

**`quoteBytes`: the reverse of `tokenize`.** Every byte is shown in a form the tokenizer reads
back as that byte:

- Printable ASCII (`0x20`–`0x7e`) as it is.
- `"` and `\` escaped, so they don't end the string or start an escape.
- `\n \r \t` by name, for readability.
- Everything else as `\xHH`.

The tests check `tokenize(quoteBytes(b))` equals `[b]` for 500 random buffers and for all 256
byte values. This is called a **round-trip property**: instead of a few examples, a rule that
must hold for every input.

**Why escape bytes beyond ASCII, even valid UTF-8 like `é`?**

1. **Terminal safety.** Terminals obey **escape sequences**: `ESC [ 2 J` clears the screen; others
   move the cursor, change the window title, and on some terminals worse. A stored value is data
   from anyone who could write to the database. Printing it raw lets that data control the
   user's terminal. Escaping every non-printable byte makes that impossible (one test checks
   exactly `ESC [ 2 J`).
2. **Honesty.** A value can be invalid UTF-8. Decoding it would show `�` and hide which bytes are
   really there.

`redis-cli` makes the same choice, which is why it shows Chinese text as `\xe4\xbd\xa0…`. The
trade-off: non-English text is hard to read in labelled mode. `--raw` shows it as text.

**`formatHuman`: the kind of every reply is visible.** Without labels, four different replies
would all print as `1` or as nothing:

| Reply                  | Labelled      | Bare    |
| ---------------------- | ------------- | ------- |
| Integer 1 (`EXISTS`)   | `(integer) 1` | `1`     |
| The value "1" (`GET`)  | `"1"`         | `1`     |
| An empty value (`GET`) | `""`          | (empty) |
| A missing key (`GET`)  | `(nil)`       | (empty) |

**The `switch` has no `default`.** Every `kind` of `RespValue` has a `case` that returns. If
someone adds a sixth kind to the union in `protocol`, TypeScript reports this function as able to
fall off the end, so the compiler points at every place that must handle the new kind. A
`default` would hide that.

**JSON for `STATS` and `COMPACT`.** The server sends their result as a JSON string (Stage 5).
Quoted, it would be one long line of `\"`. Pretty-printed it's readable. It only applies to
those two commands, so a **value** that happens to be JSON is still shown quoted. Showing it any
other way would hide that it's a stored string. If parsing fails, the code falls back to quoting.

**`formatRaw`: for scripts.** No quotes, no labels, no escapes: the bytes themselves. A missing key
is empty, like `redis-cli --raw`; a script that must tell "missing" from "empty" uses `EXISTS`.

### File 3: `cli/src/help.ts`

```ts
/** One server command, for `help` and tab completion. */
export interface CommandHelp {
  name: string;
  args: string;
  summary: string;
}

/** The commands the server knows (Stage 5), in the order `help` lists them. */
export const COMMANDS: readonly CommandHelp[] = [
  { name: "PING", args: "", summary: "Check the server is alive. Replies PONG." },
  { name: "GET", args: "key", summary: "Get the value of a key, or (nil) if missing." },
  { name: "SET", args: "key value", summary: "Set a key to a value." },
  { name: "DEL", args: "key [key ...]", summary: "Delete keys. Replies how many existed." },
  { name: "EXISTS", args: "key [key ...]", summary: "Count how many of the keys exist." },
  { name: "STATS", args: "", summary: "Show the database's statistics." },
  { name: "COMPACT", args: "", summary: "Run compaction and show what it did." },
  { name: "QUIT", args: "", summary: "Ask the server to close the connection." },
];

/** Words the CLI handles itself; they are never sent to the server. */
export const LOCAL_COMMANDS: readonly CommandHelp[] = [
  { name: "help", args: "[command]", summary: "Show this help, or one command's." },
  { name: "exit", args: "", summary: "Leave the CLI (also: quit, Ctrl+D)." },
];

const usage = (c: CommandHelp): string => (c.args ? `${c.name} ${c.args}` : c.name);

/** The text `help` prints: every command, or one if `name` is given. */
export function helpText(name?: string): string {
  if (name !== undefined) {
    const wanted = name.toUpperCase();
    const found = [...COMMANDS, ...LOCAL_COMMANDS].find((c) => c.name.toUpperCase() === wanted);
    return found ? `${usage(found)}\n  ${found.summary}` : `no such command: ${name}`;
  }
  const lines = [...COMMANDS, ...LOCAL_COMMANDS].map((c) => `  ${usage(c).padEnd(24)}${c.summary}`);
  return [
    "Commands:",
    ...lines,
    "",
    'Quote values with spaces: SET greeting "hello world". Inside double quotes,',
    "\\n \\r \\t \\\" \\\\ and \\xHH (any byte) are escapes; 'single quotes' are literal.",
  ].join("\n");
}

/**
 * Tab completion for readline: completes the command name (the first word) only.
 * Returns [matches, the text being completed], the shape readline expects.
 */
export function complete(line: string): [string[], string] {
  if (/\s/.test(line)) return [[], line]; // past the first word: nothing to suggest
  const prefix = line.toUpperCase();
  const names = [...COMMANDS.map((c) => c.name), ...LOCAL_COMMANDS.map((c) => c.name)];
  // Keep the case the user typed in: "ge" completes to "get", "GE" to "GET".
  const lower = line !== "" && line === line.toLowerCase();
  const matches = names
    .filter((n) => n.toUpperCase().startsWith(prefix))
    .map((n) => (lower ? n.toLowerCase() : n));
  return [matches, line];
}
```

- **One table, two uses.** `COMMANDS` feeds both `help` and tab completion, so they can't
  disagree. Adding a command to the server means adding one line here.
- **`LOCAL_COMMANDS`**: `help` and `exit` are handled by the CLI itself (see `cli.ts`).
- **`complete`** is called by readline when Tab is pressed. It returns
  `[suggestions, the text being completed]`. With one suggestion readline fills it in; with
  several it lists them. It only completes the first word, because keys aren't known in advance.
  It keeps the case typed (`ge` → `get`), since commands work in any case.

### File 4: `cli/src/cli.ts`

```ts
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { ConnectionError, KVClient, ServerError } from "@kvdb/client";
import type { RespValue } from "@kvdb/protocol";
import { formatHuman, formatRaw } from "./format.js";
import { complete, helpText } from "./help.js";
import { TokenizeError, tokenize } from "./tokenize.js";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 7379;

/** Exit codes, the way shells read them: 0 success, 1 a command failed, 2 bad usage. */
export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

/** Where the CLI reads and writes. The real program passes process.stdin/stdout/stderr. */
export interface CliIO {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  /** A person is typing at a terminal: show a prompt and keep going after errors. */
  stdinIsTTY: boolean;
  /** Output goes to a terminal: show replies for people, unless --raw says otherwise. */
  stdoutIsTTY: boolean;
}

export interface CliOptions {
  host: string;
  port: number;
  /** Print values as bare bytes (for scripts) instead of quoted and labelled. */
  raw: boolean;
  help: boolean;
  /** A command given on the command line: run it once and exit. Empty: read from stdin. */
  command: string[];
}

/** The command line itself is wrong, e.g. an unknown option. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export const USAGE = `Usage: kvdb-cli [options] [command [arg ...]]

With a command, runs it and exits. Without one, reads commands from stdin:
interactively with a prompt at a terminal, or one per line from a pipe.

Options:
  --host <host>   Server host (default ${DEFAULT_HOST})
  --port <port>   Server port (default ${DEFAULT_PORT})
  --raw           Print bare values (default when output is not a terminal)
  --no-raw        Print quoted, labelled values (default at a terminal)
  --help          Show this help

Examples:
  kvdb-cli SET greeting "hello world"
  kvdb-cli --raw GET photo > photo.jpg
  printf 'SET a 1\\nGET a\\n' | kvdb-cli`;

/**
 * Reads options up to the first word that isn't one: that word and everything after it are
 * the command, untouched, so `kvdb-cli SET k --raw` stores the value "--raw".
 */
export function parseCliArgs(argv: readonly string[], stdoutIsTTY: boolean): CliOptions {
  const options: CliOptions = {
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    raw: !stdoutIsTTY,
    help: false,
    command: [],
  };
  let i = 0;
  const valueOf = (name: string, inline: string | undefined): string => {
    if (inline !== undefined) return inline;
    const next = argv[++i];
    if (next === undefined) throw new UsageError(`${name} needs a value`);
    return next;
  };

  for (; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      i++;
      break;
    }
    if (!arg.startsWith("--")) break;
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);

    if (name === "--host") {
      options.host = valueOf(name, inline);
    } else if (name === "--port") {
      const text = valueOf(name, inline);
      const port = /^\d+$/.test(text) ? Number(text) : Number.NaN;
      if (!(port >= 1 && port <= 65535)) {
        throw new UsageError(`--port must be a number from 1 to 65535, got "${text}"`);
      }
      options.port = port;
    } else if (name === "--raw" || name === "--no-raw" || name === "--help") {
      if (inline !== undefined) throw new UsageError(`${name} takes no value`);
      if (name === "--help") options.help = true;
      else options.raw = name === "--raw";
    } else {
      throw new UsageError(`unknown option ${name}`);
    }
  }

  options.command = argv.slice(i);
  return options;
}

/** The command was never sent: connecting failed, or the connection was already gone. */
class NotSent extends Error {}

/**
 * The connection to the server. With `reconnect` (the REPL), a lost connection is opened again
 * by the next command, so a server restart doesn't end the session. Without it (scripts), a
 * lost connection is an error: a script shouldn't carry on as if nothing happened.
 * It never resends a command: one in flight when the connection dropped may already have run.
 */
class Session {
  #client: KVClient | undefined;

  constructor(
    readonly host: string,
    readonly port: number,
    readonly reconnect: boolean,
  ) {}

  get connected(): boolean {
    return this.#client?.isOpen === true;
  }

  async connect(): Promise<void> {
    try {
      this.#client = await KVClient.connect({ host: this.host, port: this.port });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new NotSent(`could not connect to ${this.host}:${this.port}: ${reason}`, {
        cause: err,
      });
    }
  }

  /** Sends a command. An error reply is returned, not thrown: it's a normal thing to print. */
  async send(args: Buffer[]): Promise<RespValue> {
    if (!this.connected) {
      if (this.#client !== undefined && !this.reconnect) {
        throw new NotSent(`the connection to ${this.host}:${this.port} was lost`);
      }
      await this.connect();
    }
    try {
      return await this.#client!.command(...args);
    } catch (err) {
      if (err instanceof ServerError) return { kind: "error", message: err.message };
      throw err;
    }
  }

  async close(): Promise<void> {
    await this.#client?.close();
    this.#client = undefined;
  }
}

/** What one command led to. `fatal`: stop reading more (only outside the REPL). */
type Outcome = "ok" | "failed" | "exit" | "fatal";

class Runner {
  readonly #session: Session;

  constructor(
    readonly io: CliIO,
    readonly options: CliOptions,
    /** A person is at the prompt: errors are shown and the CLI carries on. */
    readonly interactive: boolean,
  ) {
    this.#session = new Session(options.host, options.port, interactive);
  }

  /**
   * Runs one command. `exactValue`: print a value with no newline after it (one-shot raw
   * output to a file or pipe, so `> photo.jpg` gets exactly the value's bytes).
   */
  async run(args: Buffer[], exactValue = false): Promise<Outcome> {
    if (args.length === 0) return "ok";
    const name = args[0]!.toString("utf8").toUpperCase();

    // Handled here, never sent. QUIT too: the server would only close the connection.
    if (name === "EXIT" || name === "QUIT") return "exit";
    if (name === "HELP") {
      this.#out(`${helpText(args[1]?.toString("utf8"))}\n`);
      return "ok";
    }

    let reply: RespValue;
    try {
      reply = await this.#session.send(args);
    } catch (err) {
      if (err instanceof NotSent) {
        this.#err(`${err.message}; the command was not sent\n`);
      } else if (err instanceof ConnectionError) {
        this.#err(
          `connection lost: ${err.message}. The command may or may not have run; ` +
            `check before running it again.\n`,
        );
      } else {
        throw err;
      }
      return this.interactive ? "failed" : "fatal";
    }

    this.#printReply(reply, name, exactValue);
    return reply.kind === "error" ? "failed" : "ok";
  }

  /** The REPL and pipe modes: one command per line until EOF, `exit` or a fatal error. */
  async runLines(): Promise<number> {
    const { io, interactive } = this;
    // Connect before reading any input. Lines typed meanwhile wait in stdin; readline would
    // read them at once and emit them before the loop below is listening, losing them.
    if (interactive) {
      try {
        await this.#session.connect();
      } catch (err) {
        this.#err(`${(err as Error).message}\ncommands will try again; type help for help\n`);
      }
    }
    // readline's line editing and history need a real terminal (one with raw mode). A test
    // can be "interactive" with plain streams: then it gets prompts, without line editing.
    const terminal = interactive && "setRawMode" in io.stdin;
    const rl = createInterface({
      input: io.stdin,
      output: interactive ? io.stdout : undefined,
      terminal,
      historySize: 1000,
      ...(terminal ? { completer: complete } : {}),
    });
    // Ctrl+C at the prompt leaves, like Ctrl+D. (In a terminal readline catches it, so it
    // never becomes a SIGINT signal for the process.)
    rl.on("SIGINT", () => rl.close());

    const prompt = (): void => {
      if (!interactive) return;
      rl.setPrompt(this.#session.connected ? `${this.#address()}> ` : "not connected> ");
      rl.prompt();
    };

    let anyFailed = false;
    prompt();
    // `for await` takes one line at a time, so a pasted block runs in order, each command
    // after the previous one's reply.
    for await (const line of rl) {
      let args: Buffer[];
      try {
        args = tokenize(line);
      } catch (err) {
        if (!(err instanceof TokenizeError)) throw err;
        this.#err(`(error) ${err.message}\n`);
        anyFailed = true;
        prompt();
        continue;
      }
      const outcome = await this.run(args);
      if (outcome === "exit" || outcome === "fatal") {
        if (outcome === "fatal") anyFailed = true;
        break;
      }
      if (outcome === "failed") anyFailed = true;
      prompt();
    }
    rl.close();
    await this.#session.close();
    if (interactive) return EXIT_OK; // a person saw each error as it happened
    return anyFailed ? EXIT_FAILED : EXIT_OK;
  }

  /** One-shot mode: the command from the command line, then exit. */
  async runOnce(command: string[]): Promise<number> {
    // The shell already did the quoting, so the arguments are used as they are (as UTF-8).
    const args = command.map((word) => Buffer.from(word, "utf8"));
    const outcome = await this.run(args, this.options.raw && !this.io.stdoutIsTTY);
    await this.#session.close();
    return outcome === "ok" || outcome === "exit" ? EXIT_OK : EXIT_FAILED;
  }

  #printReply(reply: RespValue, name: string, exactValue: boolean): void {
    // Error replies go to stderr for scripts, so stdout holds only real values.
    const toErr = reply.kind === "error" && !this.interactive;
    const body = this.options.raw ? formatRaw(reply) : Buffer.from(formatHuman(reply, name));
    // Only a value is left bare: OK, numbers and errors are lines like any other.
    const newline = !(exactValue && reply.kind === "bulk");
    const bytes = newline ? Buffer.concat([body, Buffer.from("\n")]) : body;
    (toErr ? this.io.stderr : this.io.stdout).write(bytes);
  }

  #address(): string {
    return `${this.options.host}:${this.options.port}`;
  }

  #out(text: string): void {
    this.io.stdout.write(text);
  }

  #err(text: string): void {
    this.io.stderr.write(text);
  }
}

/** The whole CLI. Returns the exit code instead of exiting, so tests can run it in-process. */
export async function runCli(argv: readonly string[], io: CliIO): Promise<number> {
  let options: CliOptions;
  try {
    options = parseCliArgs(argv, io.stdoutIsTTY);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    io.stderr.write(`kvdb-cli: ${err.message}\n\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  if (options.help) {
    io.stdout.write(`${USAGE}\n`);
    return EXIT_OK;
  }

  if (options.command.length > 0) {
    return new Runner(io, options, false).runOnce(options.command);
  }
  return new Runner(io, options, io.stdinIsTTY).runLines();
}
```

**`CliIO`: dependency injection, without the jargon.** The program never touches `process.stdin`
or `process.stdout` directly; it is **given** them. The real program passes the real ones
(`main.ts`); tests pass `PassThrough` streams they can write to and read from. This is why 16
end-to-end tests run in about a second with no child processes: a child process per test would
take seconds each, and would make failures harder to read.

**`parseCliArgs`: options stop at the command.** Node has `util.parseArgs` (the server uses it),
but it accepts options **anywhere**. `kvdb-cli SET k --raw` would then treat `--raw` as an option
instead of the value. So the parser is hand-written: options are read until the first word that
isn't one, and everything from there is the command, untouched. `--` ends options explicitly
(`kvdb-cli -- GET --help` gets the key `--help`). This is the classic Unix convention.

**Raw by default when stdout isn't a terminal.** `process.stdout.isTTY` is `true` at a terminal,
`undefined` when output goes to a file or another program. People get labels; scripts get bare
values. Both can be overridden with `--raw` and `--no-raw`. `ls` does the same: columns and
colours at a terminal, one name per line into a pipe.

**`Session`: the connection, and the reconnect rule.**

- `connected` asks the client's `isOpen`.
- `send` reconnects only if `reconnect` is true (the REPL). In a script, a connection that was
  open and is now gone is an error, `NotSent`.
- Error replies come back from the client as a thrown `ServerError`. `send` turns them back into
  a reply value, because for a CLI an error reply is a normal result to print, not an exception.

**Three kinds of failure, three messages.** Getting these exactly right is the main point of this
file:

| Situation                                    | Was the command run? | Message                                          |
| -------------------------------------------- | -------------------- | ------------------------------------------------ |
| Server replied with an error                 | It ran and failed    | `(error) INVALID_KEY …`                          |
| Couldn't connect / connection known gone     | **No**: never sent   | `could not connect … ; the command was not sent` |
| Connection dropped while waiting for a reply | **Unknown**          | `connection lost … may or may not have run`      |

The third row is the important one. The bytes left this machine, and the server may have applied
the `SET` and crashed before replying, or never received it. Nobody can tell from the client
side. So the CLI says so and **doesn't retry**: for `SET` a retry is harmless, but for a command
like "add 10 to the balance" it would apply twice. This is the **idempotency** problem:

- A command is **idempotent** if running it twice has the same effect as once. `SET k v` and
  `DEL k` are; "increment" and "append" are not.
- Real systems that must retry safely attach a unique request ID, so the server can recognise a
  duplicate and skip it.

**`Outcome` and exit codes.** `run` returns what happened instead of printing and exiting, and the
mode decides what it means:

| Outcome  | REPL                    | Pipe                                    | One-shot |
| -------- | ----------------------- | --------------------------------------- | -------- |
| `ok`     | next prompt             | next line                               | exit 0   |
| `failed` | next prompt             | next line, exit 1 at the end            | exit 1   |
| `fatal`  | (never happens in REPL) | stop now, exit 1                        | exit 1   |
| `exit`   | leave, exit 0           | stop, exit 0 (or 1 if something failed) | exit 0   |

**`runLines`: the REPL and pipe mode share one loop.** The differences are a few `if
(interactive)` checks: the prompt, the first connect, and reconnecting.

- **`for await (const line of rl)`** takes one line at a time and **waits** for the command to
  finish before taking the next. A user who pastes ten lines gets them run in order, each seeing
  the previous one's result. With `rl.on("line", …)` instead, all ten handlers would start at
  once.
- **Connect before creating readline.** A bug found while building this (see "What building it
  taught us").
- **`terminal`** is true only for a real TTY: `"setRawMode" in io.stdin`. A terminal's input is
  normally **line-buffered by the OS**: the program gets nothing until Enter. For arrow keys,
  history and Tab, readline switches the terminal to **raw mode** and receives every keypress
  itself. `PassThrough` streams have no raw mode, so tests get prompts but no line editing.
- **Ctrl+C.** In raw mode, Ctrl+C is just a byte, `0x03`; the OS doesn't turn it into a `SIGINT`
  signal, readline does, as a `"SIGINT"` event on the interface. Closing the interface there makes
  Ctrl+C leave, like Ctrl+D.
- **Ctrl+D** at an empty prompt means **end of input** (EOF); the `for await` loop ends.
- **Exit code in the REPL is always 0**: a person saw every error as it happened. In pipe mode it
  is 1 if anything failed, so a script can check `$?`.

**`runOnce` and the exact-value rule.** One-shot arguments come from the shell, which already did
the quoting, so they are used as they are; `tokenize` would wrongly re-interpret backslashes.
When output is raw and not a terminal, a **value** is printed with nothing after it, so
`kvdb-cli GET photo > photo.jpg` saves a valid file: an extra newline would corrupt it. Status
lines, numbers and errors still end with a newline.

**Errors to stderr in scripts.** Unix programs have two output streams: stdout for results,
stderr for problems. `VALUE=$(kvdb-cli GET k)` captures only stdout; an error message there
would end up **in the variable**. In the REPL both go to the same screen anyway, so error replies
stay on stdout in order with everything else.

### File 5: `cli/src/main.ts`

```ts
#!/usr/bin/env node
// The kvdb-cli program: node packages/cli/dist/main.js [options] [command [arg ...]]
import { runCli } from "./cli.js";

// `kvdb-cli ... | head -1` closes the pipe early: stop quietly instead of crashing with EPIPE.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(process.exitCode ?? 0);
  throw err;
});

// exitCode, not process.exit(): output still being written to a pipe is flushed first.
process.exitCode = await runCli(process.argv.slice(2), {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  stdinIsTTY: process.stdin.isTTY === true,
  stdoutIsTTY: process.stdout.isTTY === true,
});
```

- **`#!/usr/bin/env node`** (the "shebang"): on Linux and macOS it lets the installed `kvdb-cli`
  run directly. On Windows pnpm generates a `.cmd` wrapper instead.
- **`process.exitCode = …`, not `process.exit(…)`.** `process.exit` stops **immediately**, even if
  output written to a pipe hasn't been flushed yet; the end of a large value would be lost. Setting
  `exitCode` lets Node finish writing, then exit with that code when nothing is left to do.
- **EPIPE.** `kvdb-cli GET big | head -c 10`: `head` reads 10 bytes and exits, closing the pipe.
  The CLI's next write fails with `EPIPE` ("broken pipe"). Unhandled, Node prints a crash trace for
  what is normal Unix behaviour. The handler exits quietly instead.
- **Top-level `await`** works because the package is an ES module (`"type": "module"`).

### File 6: `cli/src/index.ts`

```ts
export {
  type CliIO,
  type CliOptions,
  DEFAULT_HOST,
  DEFAULT_PORT,
  EXIT_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  USAGE,
  UsageError,
  parseCliArgs,
  runCli,
} from "./cli.js";
export { formatHuman, formatRaw, quoteBytes } from "./format.js";
export { COMMANDS, LOCAL_COMMANDS, type CommandHelp, complete, helpText } from "./help.js";
export { TokenizeError, tokenize } from "./tokenize.js";
```

The CLI is mainly a program, but its pieces (tokenizer, formatter) are exported so later stages
can reuse them. The dashboard's query console (Stage 8) can accept the same quoting.

### The tests

Three CLI test files with 50 tests, plus the one new client test; the whole project now has 194,
all passing.

**`tokenize.test.ts`**: the quoting rules, one per test, and every error.

```ts
import { describe, expect, it } from "vitest";
import { TokenizeError, tokenize } from "../src/tokenize.js";

/** The arguments as strings, for readable expectations. */
const words = (line: string): string[] => tokenize(line).map((b) => b.toString("utf8"));

describe("tokenize", () => {
  it("splits on spaces and tabs, ignoring extra ones", () => {
    expect(words("SET  key\tvalue")).toEqual(["SET", "key", "value"]);
    expect(words("   GET k   ")).toEqual(["GET", "k"]);
  });

  it("returns nothing for an empty or blank line", () => {
    expect(tokenize("")).toEqual([]);
    expect(tokenize("  \t ")).toEqual([]);
  });

  it("groups words in double quotes", () => {
    expect(words('SET greeting "hello world"')).toEqual(["SET", "greeting", "hello world"]);
  });

  it("groups words in single quotes, with no escapes", () => {
    expect(words("SET k 'a \\n \" b'")).toEqual(["SET", "k", 'a \\n " b']);
  });

  it("keeps an empty quoted argument", () => {
    expect(words('SET k ""')).toEqual(["SET", "k", ""]);
    expect(words("SET k ''")).toEqual(["SET", "k", ""]);
  });

  it("joins quoted and bare parts that touch", () => {
    expect(words(`a"b c"'d e'f`)).toEqual(["ab cd ef"]);
  });

  it("reads escapes inside double quotes", () => {
    expect(words('"a\\nb\\rc\\td\\"e\\\\f"')).toEqual(['a\nb\rc\td"e\\f']);
  });

  it("reads \\xHH as one byte, including bytes that aren't valid UTF-8", () => {
    expect(tokenize('"\\x00\\xff\\x41\\xAb"')).toEqual([Buffer.from([0x00, 0xff, 0x41, 0xab])]);
  });

  it("treats a backslash outside quotes as an ordinary character", () => {
    expect(words("C:\\data\\x41")).toEqual(["C:\\data\\x41"]);
  });

  it("encodes other characters as UTF-8", () => {
    expect(tokenize("héllo 😀")).toEqual([Buffer.from("héllo"), Buffer.from("😀")]);
  });

  it.each([
    ['"open', /unclosed " quote/],
    ["'open", /unclosed ' quote/],
    ['"\\q"', /unknown escape \\q/],
    ['"\\', /unknown escape at end of line/],
    ['"\\x4"', /two hex digits/],
    ['"\\xzz"', /two hex digits/],
  ])("rejects %s", (line, message) => {
    expect(() => tokenize(line)).toThrow(TokenizeError);
    expect(() => tokenize(line)).toThrow(message);
  });
});
```

**`format.test.ts`**: labels, escaping, the round-trip property, help and completion.

```ts
import { randomBytes } from "node:crypto";
import type { RespItem, RespValue } from "@kvdb/protocol";
import { describe, expect, it } from "vitest";
import { formatHuman, formatRaw, quoteBytes } from "../src/format.js";
import { complete, helpText } from "../src/help.js";
import { tokenize } from "../src/tokenize.js";

const bulk = (value: string | Buffer | null): RespItem => ({
  kind: "bulk",
  value: typeof value === "string" ? Buffer.from(value) : value,
});

describe("quoteBytes", () => {
  it("shows printable ASCII as it is", () => {
    expect(quoteBytes(Buffer.from("hello world 123"))).toBe('"hello world 123"');
  });

  it("escapes quotes, backslashes and control characters", () => {
    expect(quoteBytes(Buffer.from('a"b\\c\nd\re\tf'))).toBe('"a\\"b\\\\c\\nd\\re\\tf"');
  });

  it("escapes every other byte as \\xHH, so nothing reaches the terminal raw", () => {
    // ESC [ 2 J would clear the screen if printed as it is.
    expect(quoteBytes(Buffer.from([0x1b, 0x5b, 0x32, 0x4a]))).toBe('"\\x1b[2J"');
    expect(quoteBytes(Buffer.from("é"))).toBe('"\\xc3\\xa9"');
    expect(quoteBytes(Buffer.from([0x00, 0x7f, 0xff]))).toBe('"\\x00\\x7f\\xff"');
  });

  it("gives text that tokenize reads back as the same bytes, for any bytes", () => {
    for (let i = 0; i < 500; i++) {
      const bytes = randomBytes(i % 64);
      expect(tokenize(quoteBytes(bytes))).toEqual([bytes]);
    }
    const every = Buffer.from(Array.from({ length: 256 }, (_, b) => b));
    expect(tokenize(quoteBytes(every))).toEqual([every]);
  });
});

describe("formatHuman", () => {
  it("labels each kind of reply so they can't be confused", () => {
    expect(formatHuman({ kind: "simple", value: "OK" })).toBe("OK");
    expect(formatHuman({ kind: "error", message: "ERR nope" })).toBe("(error) ERR nope");
    expect(formatHuman({ kind: "integer", value: 1 })).toBe("(integer) 1");
    expect(formatHuman(bulk("1"))).toBe('"1"');
    expect(formatHuman(bulk(""))).toBe('""');
    expect(formatHuman(bulk(null))).toBe("(nil)");
  });

  it("pretty-prints the JSON of STATS and COMPACT", () => {
    expect(formatHuman(bulk('{"keys":2}'), "STATS")).toBe('{\n  "keys": 2\n}');
    expect(formatHuman(bulk('{"keys":2}'), "GET")).toBe('"{\\"keys\\":2}"'); // a value: quoted
    expect(formatHuman(bulk("not json"), "STATS")).toBe('"not json"');
  });

  it("numbers the items of an array", () => {
    const reply: RespValue = { kind: "array", items: [bulk("a"), { kind: "integer", value: 2 }] };
    expect(formatHuman(reply)).toBe('1) "a"\n2) (integer) 2');
    expect(formatHuman({ kind: "array", items: [] })).toBe("(empty array)");
    expect(formatHuman({ kind: "array", items: null })).toBe("(nil)");
  });
});

describe("formatRaw", () => {
  it("prints bare values, byte for byte", () => {
    expect(formatRaw({ kind: "simple", value: "OK" })).toEqual(Buffer.from("OK"));
    expect(formatRaw({ kind: "integer", value: -3 })).toEqual(Buffer.from("-3"));
    expect(formatRaw({ kind: "error", message: "ERR x" })).toEqual(Buffer.from("ERR x"));
    expect(formatRaw(bulk(Buffer.from([0, 255])))).toEqual(Buffer.from([0, 255]));
    expect(formatRaw(bulk(null))).toEqual(Buffer.alloc(0));
  });
});

describe("help", () => {
  it("lists every command, or one", () => {
    expect(helpText()).toMatch(/SET key value/);
    expect(helpText()).toMatch(/exit/);
    expect(helpText("del")).toMatch(/^DEL key \[key \.\.\.\]\n/);
    expect(helpText("nope")).toBe("no such command: nope");
  });

  it("completes the command name in the case typed", () => {
    expect(complete("GE")).toEqual([["GET"], "GE"]);
    expect(complete("ge")).toEqual([["get"], "ge"]);
    expect(complete("e")[0]).toEqual(["exists", "exit"]);
    expect(complete("GET k")).toEqual([[], "GET k"]);
  });
});
```

**`cli.test.ts`**: the program end to end, against a real engine and server.

```ts
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { type AddressInfo, type Server, type Socket, connect, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { KV } from "@kvdb/engine";
import { KVServer } from "@kvdb/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, parseCliArgs, runCli } from "../src/cli.js";

const B = (text: string): Buffer => Buffer.from(text);

/** Streams for one CLI run. Output is collected as bytes, so binary values can be checked. */
function makeIO(options: { stdinIsTTY?: boolean; stdoutIsTTY?: boolean } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  stdout.on("data", (c: Buffer) => outChunks.push(c));
  stderr.on("data", (c: Buffer) => errChunks.push(c));
  return {
    io: {
      stdin,
      stdout,
      stderr,
      stdinIsTTY: options.stdinIsTTY ?? false,
      stdoutIsTTY: options.stdoutIsTTY ?? false,
    },
    stdin,
    out: () => Buffer.concat(outChunks),
    text: () => Buffer.concat(outChunks).toString("utf8"),
    errText: () => Buffer.concat(errChunks).toString("utf8"),
  };
}

/** Passes bytes between the CLI and the server; `cut()` drops every connection, like a network
 * failure or server restart, while still accepting new ones. */
async function startProxy(targetPort: number) {
  const pairs = new Set<[Socket, Socket]>();
  const proxy = createServer((client) => {
    const upstream = connect({ host: "127.0.0.1", port: targetPort });
    const pair: [Socket, Socket] = [client, upstream];
    pairs.add(pair);
    client.pipe(upstream).pipe(client);
    for (const s of pair) {
      s.on("error", () => undefined);
      s.on("close", () => {
        pairs.delete(pair);
        client.destroy();
        upstream.destroy();
      });
    }
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  return {
    port: (proxy.address() as AddressInfo).port,
    connections: () => pairs.size,
    cut: () => {
      for (const [a, b] of pairs) {
        a.destroy();
        b.destroy();
      }
    },
    close: () => new Promise<void>((resolve) => proxy.close(() => resolve())),
  };
}

/** Waits until `pattern` has appeared in the output at least `times` times. */
async function waitForText(read: () => string, pattern: RegExp, times = 1): Promise<void> {
  await vi.waitUntil(() => (read().match(new RegExp(pattern, "g")) ?? []).length >= times, {
    timeout: 5000,
  });
}

describe("parseCliArgs", () => {
  it("reads options up to the command, and leaves the command untouched", () => {
    expect(parseCliArgs(["--host", "h", "--port=99", "SET", "k", "--raw"], true)).toEqual({
      host: "h",
      port: 99,
      raw: false,
      help: false,
      command: ["SET", "k", "--raw"],
    });
  });

  it("defaults to raw output when stdout isn't a terminal", () => {
    expect(parseCliArgs([], false).raw).toBe(true);
    expect(parseCliArgs(["--no-raw"], false).raw).toBe(false);
    expect(parseCliArgs(["--raw"], true).raw).toBe(true);
  });

  it("treats everything after -- as the command", () => {
    expect(parseCliArgs(["--", "--help"], true).command).toEqual(["--help"]);
  });

  it.each([
    [["--port", "0"], /--port must be/],
    [["--port", "12x"], /--port must be/],
    [["--port"], /needs a value/],
    [["--raw=1"], /takes no value/],
    [["--bogus"], /unknown option --bogus/],
  ])("rejects %j", (argv, message) => {
    expect(() => parseCliArgs(argv, true)).toThrow(message);
  });
});

describe("kvdb-cli against a real server", () => {
  let dir: string;
  let db: KV;
  let server: KVServer;
  let port: number;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "kvdb-cli-test-"));
    db = await KV.open(dir);
    server = await KVServer.start(db, { port: 0 });
    port = server.port;
  });

  afterEach(async () => {
    await server.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const opts = (): string[] => ["--port", String(port)];

  describe("one-shot mode", () => {
    it("runs the command from the arguments and exits 0", async () => {
      const { io, text } = makeIO({ stdoutIsTTY: true });
      expect(await runCli([...opts(), "SET", "greeting", "hello world"], io)).toBe(EXIT_OK);
      expect(text()).toBe("OK\n");
      expect((await db.get(B("greeting")))?.toString()).toBe("hello world");
    });

    it("labels replies at a terminal", async () => {
      await db.set(B("k"), B("1"));
      const run = async (...command: string[]) => {
        const t = makeIO({ stdoutIsTTY: true });
        await runCli([...opts(), ...command], t.io);
        return t.text();
      };
      expect(await run("GET", "k")).toBe('"1"\n');
      expect(await run("GET", "missing")).toBe("(nil)\n");
      expect(await run("EXISTS", "k")).toBe("(integer) 1\n");
      expect(await run("STATS")).toMatch(/^\{\n {2}"/); // pretty JSON
    });

    it("prints exact bytes with --raw to a pipe: nothing added", async () => {
      const value = Buffer.from([0x00, 0xff, 0x0a, 0x1b]);
      await db.set(B("bin"), value);
      const { io, out } = makeIO({ stdoutIsTTY: false });
      expect(await runCli([...opts(), "GET", "bin"], io)).toBe(EXIT_OK);
      expect(out()).toEqual(value);
    });

    it("leaves only values bare in raw output: OK and errors still end with a newline", async () => {
      const set = makeIO({ stdoutIsTTY: false });
      await runCli([...opts(), "SET", "k", "v"], set.io);
      expect(set.text()).toBe("OK\n");
      const bad = makeIO({ stdoutIsTTY: false });
      await runCli([...opts(), "GET", ""], bad.io);
      expect(bad.errText()).toMatch(/^INVALID_KEY .*\n$/);
    });

    it("sends an error reply to stderr and exits 1", async () => {
      const { io, text, errText } = makeIO({ stdoutIsTTY: true });
      expect(await runCli([...opts(), "GET", ""], io)).toBe(EXIT_FAILED);
      expect(text()).toBe("");
      expect(errText()).toMatch(/^\(error\) INVALID_KEY/);
    });

    it("exits 1 when it can't connect", async () => {
      const unused = await new Promise<number>((resolve) => {
        const s: Server = createServer().listen(0, "127.0.0.1", () => {
          const p = (s.address() as AddressInfo).port;
          s.close(() => resolve(p));
        });
      });
      const { io, errText } = makeIO();
      expect(await runCli(["--port", String(unused), "PING"], io)).toBe(EXIT_FAILED);
      expect(errText()).toMatch(/could not connect to 127\.0\.0\.1:\d+: .*ECONNREFUSED/);
    });

    it("exits 2 on a bad option, and 0 for --help", async () => {
      const bad = makeIO();
      expect(await runCli(["--nope"], bad.io)).toBe(EXIT_USAGE);
      expect(bad.errText()).toMatch(/unknown option --nope[\s\S]*Usage:/);
      const help = makeIO();
      expect(await runCli(["--help"], help.io)).toBe(EXIT_OK);
      expect(help.text()).toMatch(/^Usage: kvdb-cli/);
    });
  });

  describe("pipe mode", () => {
    it("runs one command per line, in order, with no prompt", async () => {
      const { io, stdin, text } = makeIO({ stdoutIsTTY: false });
      stdin.end('SET a 1\nGET a\n\nSET b "x y"\nGET b\nGET missing\nDEL a b\n');
      expect(await runCli(opts(), io)).toBe(EXIT_OK);
      expect(text()).toBe("OK\n1\nOK\nx y\n\n2\n");
    });

    it("keeps going after an error but exits 1", async () => {
      const { io, stdin, text, errText } = makeIO({ stdoutIsTTY: false });
      stdin.end('GET ""\nSET k "open\nSET k v\n');
      expect(await runCli(opts(), io)).toBe(EXIT_FAILED);
      expect(text()).toBe("OK\n");
      expect(errText()).toMatch(/INVALID_KEY[\s\S]*unclosed " quote/);
      expect((await db.get(B("k")))?.toString()).toBe("v");
    });

    it("stops at exit, running nothing after it", async () => {
      const { io, stdin } = makeIO();
      stdin.end("SET a 1\nexit\nSET b 2\n");
      expect(await runCli(opts(), io)).toBe(EXIT_OK);
      expect(await db.get(B("b"))).toBeUndefined();
    });

    it("stops with exit 1 when the connection is lost", async () => {
      const proxy = await startProxy(port);
      try {
        const { io, stdin, errText } = makeIO();
        const done = runCli(["--port", String(proxy.port)], io);
        stdin.write("SET a 1\n");
        await vi.waitUntil(async () => (await db.get(B("a"))) !== undefined);
        proxy.cut();
        await vi.waitUntil(() => proxy.connections() === 0);
        stdin.end("SET b 2\n");
        expect(await done).toBe(EXIT_FAILED);
        expect(errText()).toMatch(/connection to .* was lost; the command was not sent/);
        expect(await db.get(B("b"))).toBeUndefined(); // not silently reconnected and run
      } finally {
        await proxy.close();
      }
    });
  });

  describe("interactive mode", () => {
    it("shows a prompt with the address and labelled replies", async () => {
      const { io, stdin, text } = makeIO({ stdinIsTTY: true, stdoutIsTTY: true });
      const done = runCli(opts(), io);
      const prompt = `127.0.0.1:${port}> `;
      await waitForText(text, new RegExp(prompt));
      stdin.write("set k v\n");
      await waitForText(text, new RegExp(prompt), 2);
      stdin.write("get k\n");
      await waitForText(text, new RegExp(prompt), 3);
      stdin.write("quit\n"); // handled by the CLI: leaves
      expect(await done).toBe(EXIT_OK);
      expect(text()).toBe(`${prompt}OK\n${prompt}"v"\n${prompt}`);
    });

    it("prints help, and errors without leaving", async () => {
      const { io, stdin, text, errText } = makeIO({ stdinIsTTY: true, stdoutIsTTY: true });
      const done = runCli(opts(), io);
      stdin.write('help set\nGET ""\nSET k "open\nPING\n');
      await waitForText(text, /PONG/);
      stdin.end();
      expect(await done).toBe(EXIT_OK);
      expect(text()).toMatch(/SET key value\n {2}Set a key to a value\./);
      expect(text()).toMatch(/\(error\) INVALID_KEY/); // error replies: stdout, in the REPL
      expect(errText()).toMatch(/unclosed " quote/);
    });

    it("starts not connected when the server is down, then connects when it's back", async () => {
      const proxy = await startProxy(port);
      const proxyPort = proxy.port;
      await proxy.close(); // nothing listening on proxyPort now
      const { io, stdin, text, errText } = makeIO({ stdinIsTTY: true, stdoutIsTTY: true });
      const done = runCli(["--port", String(proxyPort)], io);
      await waitForText(text, /not connected> /);
      expect(errText()).toMatch(/could not connect/);

      stdin.write("PING\n"); // still down: an error, and the CLI carries on
      await waitForText(text, /not connected> /, 2);

      // The server comes back on the same port.
      const back = createServer((c) => {
        const up = connect({ host: "127.0.0.1", port });
        c.pipe(up).pipe(c);
        c.on("error", () => undefined);
        up.on("error", () => undefined);
      });
      back.listen(proxyPort, "127.0.0.1");
      await once(back, "listening");
      try {
        stdin.write("PING\n");
        await waitForText(text, /PONG/);
        await waitForText(text, new RegExp(`127\\.0\\.0\\.1:${proxyPort}> `));
        stdin.end();
        expect(await done).toBe(EXIT_OK);
      } finally {
        back.close();
      }
    });

    it("reconnects after the connection drops, without resending anything", async () => {
      const proxy = await startProxy(port);
      try {
        const { io, stdin, text } = makeIO({ stdinIsTTY: true, stdoutIsTTY: true });
        const done = runCli(["--port", String(proxy.port)], io);
        await waitForText(text, /> /);
        stdin.write("SET a 1\n");
        await waitForText(text, /OK/);
        proxy.cut();
        await vi.waitUntil(() => proxy.connections() === 0);
        stdin.write("GET a\n"); // the CLI notices the old connection is gone and opens a new one
        await waitForText(text, /"1"/);
        stdin.end();
        expect(await done).toBe(EXIT_OK);
      } finally {
        await proxy.close();
      }
    });
  });
});

describe("a command in flight when the connection drops", () => {
  it("is reported as maybe run, and not retried", async () => {
    let received = 0;
    // A server that reads the command, then dies before replying.
    const fake = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.on("data", () => {
        received++;
        socket.destroy();
      });
    });
    fake.listen(0, "127.0.0.1");
    await once(fake, "listening");
    try {
      const { io, stdin, text, errText } = makeIO({ stdinIsTTY: true, stdoutIsTTY: true });
      const done = runCli(["--port", String((fake.address() as AddressInfo).port)], io);
      await waitForText(text, /> /);
      stdin.write("SET k v\n");
      await waitForText(errText, /connection lost/);
      expect(errText()).toMatch(/may or may not have run/);
      stdin.end();
      expect(await done).toBe(EXIT_OK);
      expect(received).toBe(1); // sent once, never again
    } finally {
      fake.close();
    }
  });
});
```

How the hard cases are tested:

- **A dropped connection**: `startProxy` sits between the CLI and the server and passes bytes
  both ways. `cut()` destroys every connection through it but keeps accepting new ones, which is
  exactly what a server restart looks like to the CLI. The real server never notices.
- **A command in flight**: a fake server reads the command and destroys the connection without
  replying. The test checks the message says "may or may not have run" and that the fake server
  received the command **once**: no retry.
- **Server down, then back**: the test frees a port, starts the CLI on it (`not connected>`), then
  starts a server on that same port and checks the next command works.

**Mutation checks.** Each mutation was applied on its own, with the CLI and client tests run
against it:

| Mutation                                                | Caught by                                       |
| ------------------------------------------------------- | ----------------------------------------------- |
| `""` doesn't start an argument (`inArg` not set)        | "keeps an empty quoted argument"                |
| `quoteBytes` doesn't escape `"`                         | round-trip property                             |
| The DEL byte `0x7f` printed raw                         | "escapes every other byte"                      |
| Scripts reconnect silently                              | "stops with exit 1 when the connection is lost" |
| REPL skips the first connect                            | "shows a prompt with the address…"              |
| Error replies on stdout in scripts                      | "sends an error reply to stderr"                |
| Pipe mode ignores failures (always exit 0)              | "keeps going after an error but exits 1"        |
| Newline after exact values                              | "prints exact bytes with --raw to a pipe"       |
| `QUIT` sent to the server instead of handled locally    | "shows a prompt…" (an extra `OK` appears)       |
| `isOpen` always true                                    | "reconnects after the connection drops…"        |
| An in-flight command retried after the connection drops | "is reported as maybe run, and not retried"     |

All 11 caught. A twelfth was a real bug, found by a failing test (below).

## What building it taught us

**1. Lines typed during the first connect were lost.** The first version created the readline
interface, then awaited the initial connect, then started `for await`. A test that wrote four
lines at once timed out: nothing ran. The reason:

- readline starts reading stdin **as soon as it is created**, and emits a `"line"` event for each
  line.
- The `for await` loop only starts listening when the loop begins, after the connect.
- Lines emitted in between had no listener and were dropped.

The fix: connect **first**, then create readline. Until something reads stdin, its data waits in
the stream's buffer, so nothing is lost.

**The general lesson:** events are only delivered to listeners that exist when they fire.
"Subscribe, then await something, then start listening" is a classic way to lose events.

**2. Pipe mode reconnected silently.** `Session` first reconnected in every mode. A script that
lost its connection halfway would carry on with the second half on a new connection, and exit
0, as if nothing had happened. That is what the ADR's decision 4 said **not** to do, and the
test for it failed. Now only the REPL reconnects; scripts stop with exit 1 and "not sent".

**3. "Nothing added" was too broad.** The rule "raw output to a pipe gets no newline" was first
applied to every reply. The smoke test showed `INVALID_KEY key must be non emptyexit=1`: the
error ran into the shell's next output. Only a **value** needs exact bytes; `OK`, numbers and
errors are lines. Found by running the real program, not by a test: tests check what you thought
of; running the thing finds what you didn't.

## Questions and answers

**Q6.1** _"Why does your CLI print `\xff` instead of the raw byte? What could go wrong if it
printed values as they are?"_

_Answer:_ Two reasons: safety and honesty.

- **Safety.** A terminal doesn't just display bytes, it **obeys** some of them. Escape sequences
  starting with the byte `0x1b` clear the screen, move the cursor, change colours or the window
  title, and on some terminals do worse. A stored value is data from whoever wrote it. Printing it
  raw would let that data control the terminal of whoever reads it. So in labelled mode every byte
  outside printable ASCII is shown as `\xHH` and can't act on the terminal. A test checks that
  `ESC [ 2 J` (clear screen) comes out as text.
- **Honesty.** Values are bytes, not text, and can be invalid UTF-8. Decoding them would show `�`
  and hide which bytes are really stored. Two different values could look identical.
- **A bonus.** The escaped form is exactly what the tokenizer reads, so what you see can be pasted
  back as input. A round-trip test proves `tokenize(quoteBytes(b))` gives back `b` for all 256
  byte values and 500 random buffers.

The cost: non-English text is unreadable in this mode (`é` shows as `\xc3\xa9`). `--raw`
prints the bytes as they are, for when you **want** that, e.g. saving a file with
`kvdb-cli GET photo > photo.jpg`.

**Q6.2** _"How does your CLI know whether to show a prompt? What changes when its input is a
pipe instead of a person?"_

_Answer:_ It asks the operating system whether stdin is a terminal: `process.stdin.isTTY` is
`true` at a terminal and `undefined` when input comes from a file or a pipe. Stdout gets the
same check, separately.

| Input is a person (terminal)                                       | Input is a pipe or file                               |
| ------------------------------------------------------------------ | ----------------------------------------------------- |
| Prompt showing the address, or `not connected>`                    | No prompt; it would only clutter the output           |
| Line editing, history, Tab: readline puts the terminal in raw mode | Plain line reading                                    |
| An error is shown and the session carries on                       | An error is noted; the exit code is 1 at the end      |
| A lost connection reconnects on the next command                   | A lost connection stops the run, exit code 1          |
| Exit code always 0: the person saw each error                      | Exit code tells the calling script if anything failed |

Output has its own check: at a terminal, replies are labelled (`"v"`, `(nil)`); into a pipe,
values are bare, so `X=$(kvdb-cli GET k)` gets just the value. Error replies go to stderr there,
so they never end up in a captured value.

The principle: a person can see and react, a script can't. So a script gets an exit code and a
clean stdout instead of messages.

**Q6.3** _"The connection drops while a `SET` is in flight. What does your CLI tell the user,
and why can't it simply retry the command?"_

_Answer:_ It prints "connection lost … The command may or may not have run; check before running
it again", and it doesn't retry.

**The client can't know whether the command ran.** The bytes left the machine. There are three
possibilities:

1. The server never got them.
2. The server got them and crashed before running them.
3. The server ran them, and the connection died before the reply came back.

From the client side, all three look the same: no reply. This is a basic fact of distributed
systems, sometimes called the **two generals problem**.

**A retry is only safe for idempotent commands**, ones where running twice has the same effect as
once:

- `SET k v` twice leaves `k = v`, so here a retry would happen to be safe.
- A command like "increment" or "append" run twice is wrong. If the CLI retried automatically, it
  would need to know which commands are which, and get it right forever as commands are added.

So the CLI reports and lets the person decide; for a `SET` they can just run it again. It
separates this from the cases where it **knows** the command wasn't sent (couldn't connect, or the
connection was already known to be gone). Those say "the command was not sent", so the user knows
retrying is safe.

Systems that need automatic retries (payment APIs, for example) solve this with an **idempotency
key**: the client attaches a unique ID to each request, and the server remembers recent IDs and
answers a duplicate with the original result instead of running it again.

# 10. Stage 7 — Metrics and benchmarks

**Status:** Done (22 Dec 2026). 226 / 226 tests, `pnpm check` green. Questions answered with model
answers.

## Goal

Measure the database honestly, then use the numbers. Three parts:

1. **Benchmarks:** repeatable experiments that answer "how fast?" for the engine and the server,
   with latency **percentiles**, not just averages.
2. **Optimisations deferred until they could be measured.** Earlier stages postponed these:
   - group commit (ADR-0005: `fsync` costs about 12× in throughput);
   - hint files (ADR-0007: start-up time);
   - our CRC32 against Node's built-in one (ADR-0005);
   - the cost of verified reads (ADR-0006).

   Each is measured before and after; it is kept only if the numbers justify it.

3. **Live metrics:** counters and latency histograms inside the running server. They are what
   the dashboard (Stage 8) will draw.

## Concepts

### 1. Throughput and latency are different questions

- **Throughput** asks how many operations per second the system can do.
- **Latency** asks how long **one** operation takes.

They pull against each other. Batching raises throughput, because many operations share one
expensive step, but each operation waits for its batch. A system can do a million operations a
second while every user waits half a second.

### 2. Averages lie; percentiles don't

Suppose 99 requests take 1 ms and 1 takes 1,000 ms. The **average** is 10.99 ms, a number that
describes **no** request at all.

**Percentiles** sort the measurements and report the value at a rank:

- **p50 (the median):** half of the requests were faster than this. It is the typical
  experience.
- **p99:** 99% of the requests were faster, 1% slower. It is the experience of the unluckiest 1%.
- **p99.9 and max:** the tail. Garbage-collection pauses, `fsync` stalls and lock waits live here.

**Why the tail matters more than it looks.** A web page that makes 100 database calls needs **all**
of them before it can render. If each has a 1% chance of hitting the p99 delay, the page hits it
on 1 − 0.99¹⁰⁰ ≈ **63%** of loads. At scale, p99 becomes the median user's experience. This is
called **tail latency amplification** (Dean and Barroso, "The Tail at Scale").

### 3. Recording latency: samples or a histogram

There are two ways to keep latency measurements.

**Keep every sample**, then sort it:

- Exact.
- Memory grows with the number of requests. Fine for a 10-second benchmark; impossible for a
  server that runs for months.

**A histogram** counts how many measurements fell in each **bucket**, for example 1.0–1.1 ms. Its
memory is fixed, whatever the number of requests:

- A percentile is found by walking the buckets until the count reaches, say, 99% of the total.
- The answer is only as precise as the bucket width.
- With **logarithmic** buckets, each bucket is a fixed percentage wider than the last, for example
  10%. The error is then always under 10%, whether the latency is 50 µs or 5 s.
- Covering 1 µs to 1 minute this way takes about 200 counters.

HdrHistogram, used by many databases and load generators, is a refined version of this idea.

### 4. Benchmarking honestly

**Warm-up.** V8 first runs JavaScript slowly, then compiles the hot parts (JIT compilation). The
first thousands of operations are not representative: run a warm-up and throw it away.

**The page cache.** After a write, the file's data sits in the operating system's memory. A read
"from disk" is then really a read from RAM. Benchmarks must say which one they measure.

**`fsync` depends on the hardware.** A laptop SSD, a server NVMe drive and a cloud disk differ by
10× or more. Numbers are only meaningful next to a description of the machine.

**Noise.** Other programs, CPU frequency scaling and antivirus scanners (on Windows especially)
all disturb the results. Run several times and report the spread, not the best run.

**Benchmark one thing at a time.** "Engine `set` with `sync: none`" and "`SET` over TCP" measure
different things. Mixing them hides where time goes.

**The client can be the bottleneck.** When the load generator and the server share one machine,
they share the CPU. Say so.

### 5. Coordinated omission

A **closed-loop** load generator sends a request, waits for the reply, then sends the next. If the
server stalls for 1 second, the generator **stops sending** for that second, so it records one slow
request instead of the thousand that real users would have sent and that would all have waited.
The measuring tool has coordinated with the system to omit the bad data. This is **coordinated
omission** (a term from Gil Tene).

An **open-loop** generator sends at a fixed rate whatever happens, and measures each request from
when it **should** have been sent. That is honest about stalls, but harder to build.

Many published benchmarks are closed-loop without saying so, so their p99 is far too good. Ours
will say which kind it is.

### 6. Group commit

Today each `set` in `sync: "always"` mode does its own `write` and its own `fsync`. The `fsync`
(about 1 ms here) dominates, so the engine manages about 930 durable writes per second, however
many clients are waiting.

**Group commit:** while one `fsync` runs, new writes queue up. When it finishes, **all** the
queued records are written together and covered by **one** `fsync`. Every caller still hears
"success" only after its record is on disk: durability is unchanged.

- **With 1 client:** nothing changes, because there is never more than one write waiting.
- **With 50 clients:** up to 50 writes share each `fsync`, so throughput can rise by up to 50×.
- **The cost:** a write may wait for the `fsync` before it to finish. That is a slightly higher
  minimum latency in exchange for much higher throughput under load. Its tail latency usually
  **improves**, because the queue stops growing.

PostgreSQL, MySQL and most other databases do this.

### 7. Metrics: watching a running system

A benchmark is an **experiment**: run it, read the result. **Metrics** are continuous observation
of the real system, read by dashboards and alerts. Three basic kinds:

| Kind      | Meaning                           | Examples                                      |
| --------- | --------------------------------- | --------------------------------------------- |
| Counter   | Only goes up                      | Commands run, bytes received, errors          |
| Gauge     | Goes up and down; a current value | Open connections, keys, bytes on disk         |
| Histogram | A distribution                    | Command latency, from which p50, p99 are read |

**Rates come from counters.** Read "commands run" twice, 5 seconds apart, and divide the
difference by 5. Storing a running total instead of a rate means no event is ever missed between
two reads.

### 8. Measuring start-up (hint files)

`open()` reads every record of every segment to rebuild the index, values included. A hint file
holds only each key's location, so a database with 1 GB of values but only 10 MB of keys could
open roughly 100× faster. Whether that matters here depends on value sizes, which is exactly what
a start-up benchmark measures before anything is built.

## Decisions made

Decided 22 Dec 2026, recorded in full in ADR-0010.

| #   | Question     | Decision                                                                                                |
| --- | ------------ | ------------------------------------------------------------------------------------------------------- |
| 1   | Benchmarks   | Our own harness, `packages/bench`: warm-up, 3 runs, exact percentiles, machine description; closed-loop |
| 2   | Optimisation | Measure every deferred item; build group commit; build the rest only if the numbers show a real problem |
| 3   | Live metrics | A `METRICS` command over RESP, returning JSON (the dashboard reads it like any client)                  |
| 4   | Histogram    | Our own log-bucket histogram: fixed memory, percentiles within 10%                                      |

## What the numbers said

The benchmark was built **first**, and run on the unchanged Stage 6 code. These are its findings,
item by item:

| Deferred item       | First measurement                                                                                   | What it meant                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Durable writes      | ~2,250/s with 1, 16 **or** 64 callers; p50 28 ms with 64 callers                                    | Every write waits for its own fsync, behind everyone else's: build group commit |
| `open()`            | **8.8 s** for 200,000 records of 100 B (23 MiB, read at 3 MiB/s); 0.4 s for 49 MiB of large records | Slow per **record**, not per byte: a surprise                                   |
| Compaction          | **21 s** for 44 MiB of small records                                                                | Same cause: one read and one write per record                                   |
| Hint files          | Would shrink what `open()` reads to ~19% for small records                                          | But bytes weren't the problem: see above                                        |
| CRC32: ours vs zlib | zlib ~7× faster; ours ~0.65 µs per 128-byte record                                                  | ~4% of an 18 µs read: not worth changing                                        |
| Verified reads      | The CRC is ~4% of a `get`                                                                           | Keep them                                                                       |

The second and third rows are the lesson of the stage. The plan, from Stage 4, was "start-up
might be slow because it reads all the **values**: build hint files". The measurement said: a
log of **large** records (49 MiB) opens in 0.4 s; a log of **small** ones (23 MiB, half the
size) takes 8.8 s. So the time goes per record, not per byte. Each record cost two `file.read`
calls, and each call is a round trip through Node's thread pool (about 20 µs). 400,000 calls ×
20 µs = 8 s. Hint files would have kept one call per entry and fixed nothing. **Measure before
you optimise** is a cliché because guessing is so often wrong.

## Code walkthrough

| Part   | File                           | Purpose                                                           |
| ------ | ------------------------------ | ----------------------------------------------------------------- |
| Bench  | `bench/src/stats.ts`           | Exact percentiles from samples                                    |
| Bench  | `bench/src/harness.ts`         | The closed-loop load generator                                    |
| Bench  | `bench/src/machine.ts`         | What the numbers were measured on                                 |
| Bench  | `bench/src/scenarios.ts`       | Every benchmark: engine, TCP, start-up, compaction, checksums     |
| Bench  | `bench/src/report.ts`          | Results as Markdown tables                                        |
| Bench  | `bench/src/main.ts`            | `pnpm bench` and its options                                      |
| Engine | `engine/src/io.ts`             | Adds `SequentialReader` and `BufferedWriter`: I/O in 1 MiB chunks |
| Engine | `engine/src/recovery.ts`       | Replays through the chunked reader                                |
| Engine | `engine/src/compaction.ts`     | Copies through the chunked reader and writer                      |
| Engine | `engine/src/kv.ts`             | Group commit; commit counters in `stats()`                        |
| Server | `server/src/histogram.ts`      | The log-bucket latency histogram                                  |
| Server | `server/src/metrics.ts`        | Counters, gauges and per-command histograms                       |
| Server | `server/src/commands.ts`       | The `METRICS` command                                             |
| Server | `server/src/connection.ts`     | Times each command, counts bytes and protocol errors              |
| Server | `server/src/server.ts`         | Owns the metrics; `server.metrics()`                              |
| Client | `client/src/client.ts`         | `metrics()`                                                       |
| CLI    | `cli/src/format.ts`, `help.ts` | `METRICS` pretty-printed and listed in `help`                     |

### Part 1: the benchmark package

```json
{
  "name": "@kvdb/bench",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "tsc -p tsconfig.build.json",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "bench": "node dist/main.js"
  },
  "dependencies": {
    "@kvdb/client": "workspace:*",
    "@kvdb/engine": "workspace:*",
    "@kvdb/server": "workspace:*"
  }
}
```

It isn't a library: it has no `exports`, only a `build` and a `bench` script. The root
`package.json` gains `"bench": "pnpm build && node packages/bench/dist/main.js"`, so
`pnpm bench` always measures freshly compiled code. The benchmark runs the **compiled**
JavaScript, never the TypeScript source through a test runner, because that is what production
runs.

### File 1: `bench/src/stats.ts`

```ts
/** Latency percentiles, in microseconds. */
export interface LatencySummary {
  count: number;
  mean: number;
  p50: number;
  p90: number;
  p99: number;
  p999: number;
  max: number;
}

/**
 * The value at percentile `p` (0–100) of `sorted` (ascending), by the nearest-rank method: the
 * smallest value that at least p% of the samples are less than or equal to. It is always a real
 * sample, never an average of two.
 */
export function percentile(sorted: ArrayLike<number>, p: number): number {
  if (sorted.length === 0) return Number.NaN;
  if (p <= 0) return sorted[0]!;
  const rank = Math.ceil((p / 100) * sorted.length); // 1-based
  return sorted[Math.min(rank, sorted.length) - 1]!;
}

/** Summarises latency samples (any order, microseconds). Keeps every sample: exact. */
export function summarize(samples: Float64Array | number[]): LatencySummary {
  const sorted = Float64Array.from(samples).sort(); // typed arrays sort numerically
  let total = 0;
  for (const value of sorted) total += value;
  return {
    count: sorted.length,
    mean: sorted.length === 0 ? Number.NaN : total / sorted.length,
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    p99: percentile(sorted, 99),
    p999: percentile(sorted, 99.9),
    max: sorted.length === 0 ? Number.NaN : sorted[sorted.length - 1]!,
  };
}

/** The median of a few numbers (e.g. throughput across runs). */
export function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}
```

- **Nearest rank.** p99 of 1,000 samples is the 990th smallest. Some tools interpolate between
  two samples instead, and report a latency that nobody experienced. Nearest rank always returns
  a real measurement, and the definition fits in one line.
- **`Float64Array.from(samples).sort()`.** A **typed** array sorts numerically. A plain array's
  `.sort()` with no comparator sorts as **text**, so `[9, 10, 100]` becomes `[10, 100, 9]`. That
  is a classic JavaScript bug; a test pins it.
- The `summarize` test is concept 2 as code: 99 requests at 1 ms and one at 1 s give a mean of
  10.99 ms, while p50 and p99 are 1 ms and max is 1 s.

### File 2: `bench/src/harness.ts`

```ts
import { performance } from "node:perf_hooks";
import { type LatencySummary, summarize } from "./stats.js";

/** One operation. `worker` is which of the concurrent callers runs it; `i` counts its calls. */
export type Operation = (worker: number, i: number) => Promise<void>;

export interface LoadOptions {
  /** How many callers run operations at the same time. Each waits for its previous one. */
  concurrency: number;
  /** Measured time, in milliseconds. */
  durationMs: number;
  /** Time run first and thrown away (JIT warm-up, caches), in milliseconds. */
  warmupMs: number;
}

export interface LoadResult {
  operations: number;
  seconds: number;
  opsPerSecond: number;
  /** Microseconds, from every operation in the measured period. */
  latency: LatencySummary;
}

/** Grows like an array, but stores plain doubles: millions of samples without boxing. */
class Samples {
  #data = new Float64Array(1 << 16);
  #length = 0;

  push(value: number): void {
    if (this.#length === this.#data.length) {
      const bigger = new Float64Array(this.#data.length * 2);
      bigger.set(this.#data);
      this.#data = bigger;
    }
    this.#data[this.#length++] = value;
  }

  values(): Float64Array {
    return this.#data.subarray(0, this.#length);
  }
}

/**
 * A CLOSED-LOOP load generator: `concurrency` callers, each starting its next operation only when
 * the previous one has finished. Simple and common, but it under-reports stalls: while the system
 * is stuck, the callers stop sending (coordinated omission, journal Stage 7 concept 5). Results
 * should be read as "latency seen by N busy callers", not "latency at a given request rate".
 */
export async function runLoad(op: Operation, options: LoadOptions): Promise<LoadResult> {
  const { concurrency, durationMs, warmupMs } = options;
  if (!(concurrency >= 1)) throw new RangeError("concurrency must be at least 1");

  // Warm-up: same work, results discarded.
  await runWorkers(op, concurrency, performance.now() + warmupMs, undefined);

  const samples = new Samples();
  const start = performance.now();
  const operations = await runWorkers(op, concurrency, start + durationMs, samples);
  const seconds = (performance.now() - start) / 1000;

  return {
    operations,
    seconds,
    opsPerSecond: operations / seconds,
    latency: summarize(samples.values()),
  };
}

async function runWorkers(
  op: Operation,
  concurrency: number,
  deadline: number,
  samples: Samples | undefined,
): Promise<number> {
  let operations = 0;
  const counters = new Array<number>(concurrency).fill(0);
  const worker = async (id: number): Promise<void> => {
    // Every caller finishes the operation it started, so the run ends slightly after deadline.
    while (performance.now() < deadline) {
      const i = counters[id]!++;
      const t0 = performance.now();
      await op(id, i);
      samples?.push((performance.now() - t0) * 1000); // ms → µs
      operations++;
    }
  };
  await Promise.all(Array.from({ length: concurrency }, (_, id) => worker(id)));
  return operations;
}

/** Times `fn` once, in milliseconds. For things that happen once, like opening a database. */
export async function timeOnce(fn: () => Promise<unknown>): Promise<number> {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
}
```

- **`runLoad`** starts `concurrency` async loops ("workers"). Each one calls `op`, waits for it,
  and records how long it took, until the deadline. That is a **closed loop**, and the comment at
  the top says what that means for the results (concept 5). Being honest about the method costs
  one paragraph.
- **Warm-up** runs the same loops with no recording first. In the first fraction of a second V8
  is still compiling the hot functions, the OS is still caching file pages, and TCP is still
  growing its windows.
- **`Samples`** stores latencies in a `Float64Array` that doubles when full. Two seconds of a fast
  scenario is ~100,000 samples. A plain `number[]` would hold the same, but typed arrays keep
  unboxed doubles in one block, so measuring disturbs the measurement less.
- **`performance.now()`**, not `Date.now()`: sub-microsecond resolution, and **monotonic**. It
  never jumps when the system clock is adjusted, and a jump could otherwise produce a negative
  latency.
- **The run ends slightly after the deadline:** each worker finishes the operation it started.
  `seconds` is measured after all workers stop, so throughput stays correct.

### File 3: `bench/src/machine.ts`

```ts
import os from "node:os";

/** What the numbers were measured on. A benchmark result means nothing without it. */
export interface MachineInfo {
  cpu: string;
  cores: number;
  memoryGiB: number;
  os: string;
  node: string;
  date: string;
}

export function describeMachine(): MachineInfo {
  const cpus = os.cpus();
  return {
    cpu: cpus[0]?.model.trim() ?? "unknown",
    cores: cpus.length,
    memoryGiB: Math.round(os.totalmem() / 2 ** 30),
    os: `${os.type()} ${os.release()} (${process.platform}/${process.arch})`,
    node: process.version,
    date: new Date().toISOString(),
  };
}
```

A benchmark number without its machine is meaningless: an `fsync` costs 50 µs on one disk and
5 ms on another. Every report starts with this. (It can't describe the disk; Node has no
portable way to ask.)

### File 4: `bench/src/scenarios.ts`

```ts
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { crc32 as zlibCrc32 } from "node:zlib";
import { KVClient } from "@kvdb/client";
import { KV, type SyncMode, crc32 } from "@kvdb/engine";
import { KVServer } from "@kvdb/server";
import { type LoadResult, type Operation, runLoad, timeOnce } from "./harness.js";
import { type LatencySummary, median } from "./stats.js";

export interface BenchSettings {
  /** Measured time per run of a load scenario, ms. */
  durationMs: number;
  warmupMs: number;
  /** How many times each scenario runs. The median run is reported, with the spread. */
  runs: number;
}

/** Operations per second and latency: for scenarios that put load on the database. */
export interface LoadScenarioResult {
  kind: "load";
  name: string;
  /** Throughput of every run. */
  opsPerSecond: number[];
  /** Latency of the run with the median throughput, µs. */
  latency: LatencySummary;
}

/** One number measured several times: start-up time, checksum speed. */
export interface ValueScenarioResult {
  kind: "value";
  name: string;
  unit: string;
  values: number[];
  /** Extra facts worth printing next to the number. */
  notes: string[];
}

export type ScenarioResult = LoadScenarioResult | ValueScenarioResult;

export interface Scenario {
  name: string;
  group: string;
  run(settings: BenchSettings): Promise<ScenarioResult>;
}

const VALUE_SIZE = 100;
const KEY_COUNT = 10_000;

/** Keys made in advance, so making them isn't part of what is timed. */
const KEYS = Array.from({ length: KEY_COUNT }, (_, i) => Buffer.from(`key:${i}`));
/** A different key for each call, spread over workers. */
const keyFor = (worker: number, i: number): Buffer => KEYS[(worker * 7919 + i) % KEY_COUNT]!;

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "kvdb-bench-"));
}

async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}

async function dirBytes(dir: string): Promise<number> {
  let total = 0;
  for (const name of await readdir(dir)) total += (await stat(path.join(dir, name))).size;
  return total;
}

/** Fills a database with `count` keys of `valueSize` bytes. sync: "none", then closes it. */
async function fill(
  dir: string,
  count: number,
  valueSize: number,
  maxSegmentBytes?: number,
): Promise<void> {
  const db = await KV.open(
    dir,
    maxSegmentBytes ? { sync: "none", maxSegmentBytes } : { sync: "none" },
  );
  const value = randomBytes(valueSize);
  // 64 writes in flight at a time: fast, without holding every promise in memory.
  for (let i = 0; i < count; i += 64) {
    const batch: Promise<void>[] = [];
    for (let j = i; j < Math.min(i + 64, count); j++)
      batch.push(db.set(Buffer.from(`key:${j}`), value));
    await Promise.all(batch);
  }
  await db.close();
}

/**
 * Runs `once` `settings.runs` times; each run gets its own setup and teardown, so one run's
 * files can't speed up or slow down the next.
 */
async function loadScenario(
  name: string,
  settings: BenchSettings,
  concurrency: number,
  once: (load: (op: Operation) => Promise<LoadResult>) => Promise<LoadResult>,
): Promise<LoadScenarioResult> {
  const results: LoadResult[] = [];
  for (let r = 0; r < settings.runs; r++) {
    results.push(
      await once((op) =>
        runLoad(op, { concurrency, durationMs: settings.durationMs, warmupMs: settings.warmupMs }),
      ),
    );
  }
  const byThroughput = [...results].sort((a, b) => a.opsPerSecond - b.opsPerSecond);
  return {
    kind: "load",
    name,
    opsPerSecond: results.map((r) => r.opsPerSecond),
    latency: byThroughput[Math.floor(byThroughput.length / 2)]!.latency,
  };
}

// ---------------------------------------------------------------------------------------------
// Engine, in-process: no network.

function engineSet(sync: SyncMode, concurrency: number): Scenario {
  const name = `engine set, sync ${sync}, ${concurrency} caller${concurrency > 1 ? "s" : ""}`;
  return {
    name,
    group: "engine",
    run: (settings) =>
      loadScenario(name, settings, concurrency, async (load) => {
        const dir = await tempDir();
        const db = await KV.open(dir, { sync });
        const value = randomBytes(VALUE_SIZE);
        try {
          return await load((worker, i) => db.set(keyFor(worker, i), value));
        } finally {
          await db.close();
          await removeDir(dir);
        }
      }),
  };
}

function engineGet(concurrency: number): Scenario {
  const name = `engine get, ${concurrency} caller${concurrency > 1 ? "s" : ""}`;
  return {
    name,
    group: "engine",
    run: (settings) =>
      loadScenario(name, settings, concurrency, async (load) => {
        const dir = await tempDir();
        await fill(dir, KEY_COUNT, VALUE_SIZE);
        const db = await KV.open(dir);
        try {
          return await load(async (worker, i) => {
            if ((await db.get(keyFor(worker, i))) === undefined) throw new Error("missing key");
          });
        } finally {
          await db.close();
          await removeDir(dir);
        }
      }),
  };
}

// ---------------------------------------------------------------------------------------------
// Server over TCP on 127.0.0.1: the engine plus protocol, sockets and the event loop.

function tcp(command: "SET" | "GET" | "PING", sync: SyncMode, clients: number): Scenario {
  const name = `tcp ${command}${command === "SET" ? `, sync ${sync}` : ""}, ${clients} client${clients > 1 ? "s" : ""}`;
  return {
    name,
    group: "server",
    run: (settings) =>
      loadScenario(name, settings, clients, async (load) => {
        const dir = await tempDir();
        if (command === "GET") await fill(dir, KEY_COUNT, VALUE_SIZE);
        const db = await KV.open(dir, { sync });
        const server = await KVServer.start(db, { port: 0 });
        // One connection per caller, like separate application servers.
        const conns = await Promise.all(
          Array.from({ length: clients }, () => KVClient.connect({ port: server.port })),
        );
        const value = randomBytes(VALUE_SIZE);
        try {
          return await load(async (worker, i) => {
            const client = conns[worker]!;
            if (command === "SET") await client.set(keyFor(worker, i), value);
            else if (command === "GET") await client.get(keyFor(worker, i));
            else await client.ping();
          });
        } finally {
          await Promise.all(conns.map((c) => c.close()));
          await server.close();
          await db.close();
          await removeDir(dir);
        }
      }),
  };
}

// ---------------------------------------------------------------------------------------------
// Start-up: how long open() takes to rebuild the index from the log (hint files, ADR-0007).

/** Bytes a hint file would hold per key: key, key length, segment offset and size, CRC. */
const HINT_OVERHEAD = 2 + 4 + 4 + 4;

function startup(keys: number, valueSize: number): Scenario {
  const name = `open(): ${keys.toLocaleString("en")} keys × ${valueSize.toLocaleString("en")} B`;
  return {
    name,
    group: "startup",
    async run(settings) {
      const dir = await tempDir();
      try {
        await fill(dir, keys, valueSize);
        const bytes = await dirBytes(dir);
        const times: number[] = [];
        for (let r = 0; r < settings.runs; r++) {
          let db: KV | undefined;
          times.push(await timeOnce(async () => (db = await KV.open(dir))));
          await db!.close();
        }
        let keyBytes = 0;
        for (let j = 0; j < keys; j++) keyBytes += `key:${j}`.length; // the keys fill() wrote
        const hintBytes = keyBytes + keys * HINT_OVERHEAD;
        const mib = (n: number): string => `${(n / 2 ** 20).toFixed(1)} MiB`;
        return {
          kind: "value",
          name,
          unit: "ms",
          values: times,
          notes: [
            `log size ${mib(bytes)}, read at ${(bytes / 2 ** 20 / (median(times) / 1000)).toFixed(0)} MiB/s`,
            `a hint file would be about ${mib(hintBytes)} (${((hintBytes / bytes) * 100).toFixed(0)}% of the log)`,
          ],
        };
      } finally {
        await removeDir(dir);
      }
    },
  };
}

/**
 * Compaction of a log where every key was written twice: half the records are dead. Small
 * segments, so there are many files to merge.
 */
function compaction(keys: number): Scenario {
  const name = `compact(): ${keys.toLocaleString("en")} keys written twice × ${VALUE_SIZE} B`;
  return {
    name,
    group: "startup",
    async run(settings) {
      const times: number[] = [];
      let before = 0;
      let after = 0;
      for (let r = 0; r < settings.runs; r++) {
        const dir = await tempDir();
        try {
          await fill(dir, keys, VALUE_SIZE, 4 * 2 ** 20);
          await fill(dir, keys, VALUE_SIZE, 4 * 2 ** 20); // overwrite every key
          const db = await KV.open(dir, { maxSegmentBytes: 4 * 2 ** 20 });
          times.push(
            await timeOnce(
              async () => ({ bytesBefore: before, bytesAfter: after } = await db.compact()),
            ),
          );
          await db.close();
        } finally {
          await removeDir(dir);
        }
      }
      const mib = (n: number): string => `${(n / 2 ** 20).toFixed(1)} MiB`;
      return {
        kind: "value",
        name,
        unit: "ms",
        values: times,
        notes: [`${mib(before)} → ${mib(after)}`],
      };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Checksums: our table-based CRC32 against Node's built-in one (zlib, native code).

/** Where checksum results go, so the work that produced them can't be optimised away. */
export let blackhole = 0;

function checksum(which: "ours" | "zlib", size: number): Scenario {
  const label = size >= 2 ** 20 ? `${size / 2 ** 20} MiB` : `${size} B`;
  const name = `crc32 ${which}, ${label} buffers`;
  const fn = which === "ours" ? (b: Buffer) => crc32(b) : (b: Buffer) => zlibCrc32(b);
  return {
    name,
    group: "checksum",
    async run(settings) {
      const data = randomBytes(size);
      const values: number[] = [];
      let sink = 0;
      for (let r = 0; r < settings.runs; r++) {
        const warmEnd = performance.now() + Math.min(settings.warmupMs, 200);
        while (performance.now() < warmEnd) sink ^= fn(data);
        const end = performance.now() + Math.min(settings.durationMs, 1000);
        const t0 = performance.now();
        let calls = 0;
        while (performance.now() < end) {
          for (let k = 0; k < 100; k++) sink ^= fn(data);
          calls += 100;
        }
        const seconds = (performance.now() - t0) / 1000;
        values.push((calls * size) / 2 ** 20 / seconds);
      }
      blackhole ^= sink; // the results escape, so the compiler can't skip the calls
      const nsPerBuffer = (size / (median(values) * 2 ** 20)) * 1e9;
      return {
        kind: "value",
        name,
        unit: "MiB/s",
        values,
        notes: [`${Math.round(nsPerBuffer).toLocaleString("en")} ns per buffer`],
      };
    },
  };
}

/** Every scenario, in the order they run and are printed. */
export const SCENARIOS: readonly Scenario[] = [
  engineSet("none", 1),
  engineSet("always", 1),
  engineSet("always", 16),
  engineSet("always", 64),
  engineGet(1),
  engineGet(16),
  tcp("PING", "none", 1),
  tcp("SET", "none", 1),
  tcp("SET", "none", 16),
  tcp("GET", "none", 16),
  tcp("SET", "always", 16),
  startup(200_000, 100),
  startup(5_000, 10_240),
  compaction(200_000),
  checksum("ours", 128),
  checksum("zlib", 128),
  checksum("ours", 2 ** 20),
  checksum("zlib", 2 ** 20),
];
```

**Fairness, scenario by scenario.**

- **Keys are made in advance** (`KEYS`), so the measurement doesn't include `Buffer.from`.
  `keyFor` spreads callers over different keys.
- **A fresh database for each run** (`loadScenario` → `once`), deleted afterwards. A second run
  on the first run's files would start with a bigger log and different OS caches.
- **The median run** is reported, with the spread. A single run can be lucky or unlucky.
- **`fill`** writes with `sync: "none"` and 64 writes in flight. Preparing data isn't what's being
  measured, so it should be fast.
- **TCP scenarios** use one connection per caller, like separate application servers. The client
  and server share **one process**, so they compete for one thread. The report says so, and it
  turned out to matter (see "What building it taught us").
- **Start-up** writes the data once and opens it `runs` times. Its notes compute the log's read
  speed, and what a hint file would weigh. That second note is what settled the hint-file
  question.
- **Compaction** writes every key twice, so half the records are dead, with 4 MiB segments so
  there are several files to merge.
- **Checksums** run synchronous loops; there's nothing to await. `blackhole` gets the results:
  a JIT compiler may skip work whose result is never used (**dead-code elimination**), and a
  benchmark of skipped work measures nothing. Writing the result to a module variable makes it
  observable, so it can't be skipped.

### File 5: `bench/src/report.ts`

```ts
import type { MachineInfo } from "./machine.js";
import type { BenchSettings, ScenarioResult } from "./scenarios.js";
import { median } from "./stats.js";

/** 12345.6 → "12,346"; small numbers keep a decimal: 3.21 → "3.2". */
export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return "–";
  return n >= 100
    ? Math.round(n).toLocaleString("en")
    : n.toLocaleString("en", { maximumFractionDigits: 1 });
}

/** "12,000 (11,800–12,300)": the median, then the spread across runs. */
function withSpread(values: readonly number[]): string {
  const mid = formatNumber(median(values));
  if (values.length < 2) return mid;
  return `${mid} (${formatNumber(Math.min(...values))}–${formatNumber(Math.max(...values))})`;
}

function table(header: string[], rows: string[][]): string {
  const line = (cells: string[]): string => `| ${cells.join(" | ")} |`;
  return [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
}

/** The whole report, as Markdown: readable in a terminal and pasteable into the docs. */
export function renderReport(
  machine: MachineInfo,
  settings: BenchSettings,
  results: readonly ScenarioResult[],
): string {
  const load = results.filter((r) => r.kind === "load");
  const values = results.filter((r) => r.kind === "value");
  const parts = [
    "## Machine",
    "",
    `${machine.cpu}, ${machine.cores} logical cores, ${machine.memoryGiB} GiB RAM; ${machine.os}; Node ${machine.node}; ${machine.date.slice(0, 10)}.`,
    "",
    `${settings.runs} run(s) per scenario; load scenarios: ${settings.warmupMs} ms warm-up, ${settings.durationMs} ms measured.`,
    "Load is closed-loop (each caller waits for its reply before sending again). 100-byte values, 10,000 keys.",
  ];
  if (load.length > 0) {
    parts.push(
      "",
      "## Throughput and latency",
      "",
      "Throughput is the median run (slowest–fastest run). Latency in µs, from the median run.",
      "",
      table(
        ["Scenario", "ops/s", "p50", "p90", "p99", "p99.9", "max"],
        load.map((r) => [
          r.name,
          withSpread(r.opsPerSecond),
          formatNumber(r.latency.p50),
          formatNumber(r.latency.p90),
          formatNumber(r.latency.p99),
          formatNumber(r.latency.p999),
          formatNumber(r.latency.max),
        ]),
      ),
    );
  }
  if (values.length > 0) {
    parts.push(
      "",
      "## Measurements",
      "",
      table(
        ["Scenario", "Result", "Notes"],
        values.map((r) => [r.name, `${withSpread(r.values)} ${r.unit}`, r.notes.join("; ")]),
      ),
    );
  }
  return parts.join("\n") + "\n";
}
```

The report is Markdown: readable in a terminal, and it pastes straight into
`docs/benchmarks/RESULTS.md`. It always states the method (runs, warm-up, duration,
closed-loop), not just the numbers.

### File 6: `bench/src/main.ts`

```ts
#!/usr/bin/env node
// Runs the benchmarks: pnpm bench [--quick] [--only engine,tcp] [--runs 3] [--duration 2000]
//   [--json results.json] [--markdown results.md]
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { describeMachine } from "./machine.js";
import { renderReport } from "./report.js";
import { type BenchSettings, SCENARIOS, type ScenarioResult } from "./scenarios.js";

// `pnpm bench -- --quick` passes the "--" on: skip it.
const argv = process.argv.slice(2);
if (argv[0] === "--") argv.shift();

const { values } = parseArgs({
  args: argv,
  options: {
    quick: { type: "boolean", default: false },
    only: { type: "string" },
    runs: { type: "string" },
    duration: { type: "string" },
    json: { type: "string" },
    markdown: { type: "string" },
  },
});

const positiveInt = (name: string, text: string | undefined, fallback: number): number => {
  if (text === undefined) return fallback;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer`);
  return n;
};

const settings: BenchSettings = {
  runs: positiveInt("runs", values.runs, values.quick ? 1 : 3),
  durationMs: positiveInt("duration", values.duration, values.quick ? 500 : 2000),
  warmupMs: values.quick ? 200 : 500,
};

// --only engine,tcp: scenarios whose name or group contains any of the words.
const filters = values.only?.split(",").map((f) => f.trim().toLowerCase()) ?? [];
const chosen = SCENARIOS.filter(
  (s) => filters.length === 0 || filters.some((f) => s.name.includes(f) || s.group.includes(f)),
);
if (chosen.length === 0) throw new Error(`no scenario matches --only ${values.only}`);

const machine = describeMachine();
const results: ScenarioResult[] = [];
for (const scenario of chosen) {
  process.stderr.write(`running: ${scenario.name}\n`);
  results.push(await scenario.run(settings));
}

const report = renderReport(machine, settings, results);
process.stdout.write(`\n${report}`);
if (values.markdown) await writeFile(values.markdown, report);
if (values.json) {
  await writeFile(values.json, `${JSON.stringify({ machine, settings, results }, null, 2)}\n`);
}
```

- `--quick` (1 run of 0.5 s) for a fast look; the default (3 runs of 2 s) for numbers you
  publish.
- `--only engine,open` picks scenarios by name or group.
- Progress goes to **stderr** and the report to **stdout**, so
  `pnpm bench > results.md` captures only the report. This is the same stdout/stderr rule as
  the CLI (Stage 6).
- Skipping a leading `--`: `pnpm bench -- --quick` passes the `--` through to the program, and
  `parseArgs` rejects it as an unexpected argument. Running the README's own example found that.

### Part 2: the engine

### File 7: `engine/src/io.ts`

```ts
import { CorruptionError } from "./errors.js";
import { open, type FileHandle } from "node:fs/promises";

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

/** How much a SequentialReader or BufferedWriter moves per system call. */
export const CHUNK_SIZE = 1024 * 1024;

/**
 * Reads a file front to back in large chunks, handing out small pieces from memory.
 *
 * Every `file.read` is a round trip through Node's thread pool, roughly 10–20 µs whatever its
 * size. Reading a 120-byte record with two reads (header, then body) made opening 200,000 small
 * records take 7 seconds (Stage 7 benchmarks); one read per 1 MiB makes it a fraction of that.
 */
export class SequentialReader {
  readonly #file: FileHandle;
  readonly #fileSize: number;
  /** The bytes currently held, and the file offset of their first byte. */
  #chunk = Buffer.alloc(0);
  #chunkStart = 0;

  constructor(file: FileHandle, fileSize: number) {
    this.#file = file;
    this.#fileSize = fileSize;
  }

  /**
   * Returns `length` bytes starting at `offset`, which must lie inside the file. Offsets may skip
   * forward but should not go back (going back works, but rereads).
   *
   * The result is a view into a chunk that later calls stop using but never overwrite, so it
   * stays valid; copy what you keep, or the whole 1 MiB chunk stays in memory with it.
   */
  async read(offset: number, length: number): Promise<Buffer> {
    if (offset < 0 || offset + length > this.#fileSize) {
      throw new RangeError(`read of ${length} bytes at ${offset} is outside the file`);
    }
    const start = offset - this.#chunkStart;
    if (start >= 0 && start + length <= this.#chunk.length) {
      return this.#chunk.subarray(start, start + length);
    }
    // A new chunk from `offset`: at least CHUNK_SIZE (or the whole record if it is bigger), but
    // never past the end of the file.
    const size = Math.min(Math.max(CHUNK_SIZE, length), this.#fileSize - offset);
    const chunk = Buffer.allocUnsafe(size); // every byte is filled by readExactly
    await readExactly(this.#file, chunk, offset);
    this.#chunk = chunk;
    this.#chunkStart = offset;
    return chunk.subarray(0, length);
  }
}

/**
 * Collects small writes in memory and writes them to the end of `file` in large chunks. Call
 * `flush()` before relying on the data (or before fsync).
 */
export class BufferedWriter {
  readonly #file: FileHandle;
  #parts: Buffer[] = [];
  #buffered = 0;

  constructor(file: FileHandle) {
    this.#file = file;
  }

  async write(data: Buffer): Promise<void> {
    this.#parts.push(data);
    this.#buffered += data.length;
    if (this.#buffered >= CHUNK_SIZE) await this.flush();
  }

  async flush(): Promise<void> {
    if (this.#buffered === 0) return;
    const data = this.#parts.length === 1 ? this.#parts[0]! : Buffer.concat(this.#parts);
    this.#parts = [];
    this.#buffered = 0;
    await writeAll(this.#file, data);
  }
}
```

**`SequentialReader`.** Recovery and compaction read a file **front to back**. Instead of asking
the OS for each 120-byte record, the reader asks for 1 MiB at once and hands out views into it:

- **Hit:** the requested range lies inside the current chunk. Return a `subarray`, a view with no
  copy and no system call. That is about 8,000 records per chunk.
- **Miss:** read a new chunk **starting at the requested offset**. A record that straddles the
  old chunk's end is simply read again at the start of the new chunk, so no special
  "straddling" code exists.
- **A record bigger than a chunk** (up to 1 MiB of value plus header) gets a chunk exactly its
  size: `Math.max(CHUNK_SIZE, length)`.
- **Never past the file's end:** `Math.min(…, fileSize - offset)`. Callers check that a record
  fits before asking (`readStep` does), and `read` throws `RangeError` otherwise.
- **Views stay valid.** A new chunk is a **new** Buffer; the old one is never overwritten. So a
  view handed out earlier still shows the right bytes. That matters because compaction's
  writer holds views until it flushes. The cost: a kept view keeps its whole 1 MiB chunk
  alive. Recovery's callers copy the key into a string (`mapKey`) and keep nothing.
- **`Buffer.allocUnsafe`** skips zero-filling, because `readExactly` overwrites every byte. That
  saves 1 MiB of memset per chunk.

**`BufferedWriter`.** It collects small writes into a list, and when 1 MiB has accumulated,
joins them and writes once. The caller **must** call `flush()` at the end, and before `fsync`:
data still in the buffer is in the program's memory, not even in the OS's. A mutation test
removes that `flush()`, and the compaction tests catch it.

**Why the chunk size is 1 MiB.** Large enough that the ~20 µs per call is negligible (about 2%
at ~100 MiB/s), and small enough not to matter for memory. Going to 8 MiB would gain almost
nothing.

### File 8: `engine/src/recovery.ts`

```ts
import type { FileHandle } from "node:fs/promises";
import { CorruptionError } from "./errors.js";
import { SequentialReader, isZeroRange } from "./io.js";
import { HEADER_SIZE, type RecordType, decodeHeader, expectedCrc } from "./record.js";

/** One valid record found while replaying a segment. */
export interface LogRecord {
  type: RecordType;
  /** A view into a shared read buffer (SequentialReader). Copy it if you keep it. */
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
  // Reads 1 MiB at a time: one system call per record made opening a large log very slow.
  const reader = new SequentialReader(file, size);
  let offset = 0;

  while (offset < size) {
    const step = await readStep(reader, offset, size);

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
async function readStep(reader: SequentialReader, offset: number, size: number): Promise<Step> {
  if (size - offset < HEADER_SIZE) {
    return { kind: "damaged", reason: "truncated header", restStartsAt: size };
  }
  const header = await reader.read(offset, HEADER_SIZE);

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

  const body = await reader.read(offset + HEADER_SIZE, keyLength + valueLength);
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

The **logic is unchanged** from Stage 3, which is why every recovery and crash test still passes
untouched:

- the torn-tail rules;
- "damage followed by real data is corruption";
- checking the checksum.

Only the source of bytes changed: `readStep` asks the reader instead of calling `readExactly`
twice. The header and body are now views, not fresh Buffers. That's safe because `LogRecord.key`
was already documented as "copy it if you keep it", and both callers (`open` and compaction)
copy the key into a string. `isZeroRange` still reads on its own; it only runs once, after
damage is found.

### File 9: `engine/src/compaction.ts`

```ts
import { open as openFile, rm } from "node:fs/promises";
import { CorruptionError } from "./errors.js";
import { BufferedWriter, SequentialReader } from "./io.js";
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
    // Records are visited in file order, so each input can be read front to back in large
    // chunks, and the output written in large chunks: two system calls per MiB, not per record.
    const readers = new Map(inputs.map((s) => [s.id, new SequentialReader(s.file, s.size)]));
    const writer = new BufferedWriter(output);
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

      const bytes = await readers.get(record.segment.id)!.read(record.offset, record.size);
      decodeRecord(bytes, record.offset); // verify the checksum: never copy damaged data
      await writer.write(bytes);
      if (move) moves.push(move);
      size += record.size;
    }
    await writer.flush();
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

- **Reading.** `records` is sorted by segment, then offset, so each input file is visited front
  to back. That is exactly what a `SequentialReader` needs. Skipping dead records is a forward
  jump, which the reader handles: the next live record is usually in the same chunk.
- **Writing.** `writer.write(bytes)` instead of `writeAll` per record, and `writer.flush()`
  before `output.sync()`. The order "everything written, then fsync, then rename" from Stage 4 is
  unchanged.
- **Verification is unchanged:** every copied record's checksum is still checked
  (`decodeRecord`) before it's written.

### File 10: `engine/src/kv.ts`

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
/** Group commit writes at most about this much per batch; the rest waits for the next one. */
const MAX_BATCH_BYTES = 4 * 1024 * 1024;

/** A set or delete waiting for the next group commit. */
interface PendingWrite {
  kind: "set" | "delete";
  /** The key, as an index key. */
  k: string;
  /** The encoded record: the value for a set, a tombstone for a delete. */
  record: Buffer;
  /** For a set: where the value starts inside `record`, and its size. */
  valueStart: number;
  valueSize: number;
  /** A set resolves with true; a delete with whether the key existed. */
  resolve(result: boolean): void;
  reject(error: unknown): void;
}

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

export interface CommitStats {
  /** Group commits that wrote something, since open (each one write call and at most one fsync). */
  batches: number;
  /** Sets and deletes they wrote. writes / batches is the average batch size. */
  writes: number;
}

export interface KVStats {
  keys: number;
  totalBytes: number;
  liveBytes: number;
  /** Oldest first. */
  segments: SegmentStats[];
  commits: CommitStats;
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
  /** Tasks that change the files (group commits, compaction swaps) run one at a time. */
  #queue: Promise<unknown> = Promise.resolve();
  /** Writes waiting for the next group commit, in call order. */
  #pending: PendingWrite[] = [];
  /** True while a group commit is queued but hasn't taken its batch yet. */
  #flushQueued = false;
  readonly #commits: CommitStats = { batches: 0, writes: 0 };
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
    await this.#submit("set", k, record, HEADER_SIZE + key.length, value.length);
  }

  async delete(key: Buffer): Promise<boolean> {
    this.#ensureOpen();
    validateKey(key);
    const k = mapKey(key);
    const tombstone = encodeRecord(RecordType.Delete, key, Buffer.alloc(0));
    return this.#submit("delete", k, tombstone, 0, 0);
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
      commits: { ...this.#commits },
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

  /**
   * Adds a write to the next group commit (ADR-0010). Writes that arrive while a commit is
   * writing and fsyncing all wait together, and the next commit handles them with one write and
   * one fsync. Each still resolves only once its record is durable.
   */
  #submit(
    kind: PendingWrite["kind"],
    k: string,
    record: Buffer,
    valueStart: number,
    valueSize: number,
  ): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this.#pending.push({ kind, k, record, valueStart, valueSize, resolve, reject });
      if (!this.#flushQueued) {
        this.#flushQueued = true;
        // #flush settles every write itself; it never rejects.
        void this.#enqueue(() => this.#flush());
      }
    });
  }

  /** One group commit: takes the writes waiting now, writes them, fsyncs once, updates the index. */
  async #flush(): Promise<void> {
    // Take a batch of at most MAX_BATCH_BYTES (always at least one write).
    let take = 0;
    let bytes = 0;
    while (take < this.#pending.length && (take === 0 || bytes < MAX_BATCH_BYTES)) {
      bytes += this.#pending[take]!.record.length;
      take++;
    }
    const batch = this.#pending.splice(0, take);
    if (this.#pending.length > 0) {
      void this.#enqueue(() => this.#flush()); // the rest goes in the next commit
    } else {
      this.#flushQueued = false; // the next write starts a new commit
    }

    // Decide what each write does, in call order, as if they ran one after another. A delete
    // must see the sets and deletes before it in the same batch, which aren't in the index yet.
    const existsAfter = new Map<string, boolean>();
    const toWrite: PendingWrite[] = [];
    const noops: PendingWrite[] = [];
    for (const write of batch) {
      if (write.kind === "delete" && !(existsAfter.get(write.k) ?? this.#index.has(write.k))) {
        noops.push(write); // deleting a key that doesn't exist writes nothing
        continue;
      }
      existsAfter.set(write.k, write.kind === "set");
      toWrite.push(write);
    }
    for (const write of noops) write.resolve(false);

    let locations: Array<{ segment: number; offset: number }>;
    try {
      locations = await this.#appendMany(toWrite.map((write) => write.record));
    } catch (err) {
      for (const write of toWrite) write.reject(err);
      return;
    }

    if (toWrite.length > 0) {
      this.#commits.batches++;
      this.#commits.writes += toWrite.length;
    }
    // Durable now. Update the index in call order, so the last write of a key wins.
    toWrite.forEach((write, i) => {
      const { segment, offset } = locations[i]!;
      if (write.kind === "set") {
        this.#index.set(write.k, {
          segment,
          valueOffset: offset + write.valueStart,
          valueSize: write.valueSize,
        });
      } else {
        this.#index.delete(write.k);
      }
    });
    for (const write of toWrite) write.resolve(true);
  }

  /**
   * Appends records in order with as few writes as possible and one fsync (if configured).
   * Returns where each was written.
   */
  async #appendMany(records: Buffer[]): Promise<Array<{ segment: number; offset: number }>> {
    if (records.length === 0) return [];
    if (this.#failure) throw this.#failure;
    try {
      const locations: Array<{ segment: number; offset: number }> = [];
      let parts: Buffer[] = [];
      let partsBytes = 0;
      const writeParts = async (): Promise<void> => {
        if (partsBytes === 0) return;
        await writeAll(this.#active.file, parts.length === 1 ? parts[0]! : Buffer.concat(parts));
        this.#active.size += partsBytes;
        parts = [];
        partsBytes = 0;
      };

      for (const record of records) {
        const end = this.#active.size + partsBytes;
        // Never split a record across files. An empty segment takes any record, even a huge one.
        if (end > 0 && end + record.length > this.#maxSegmentBytes) {
          await writeParts();
          await this.#roll(); // fsyncs the full segment
        }
        locations.push({ segment: this.#active.id, offset: this.#active.size + partsBytes });
        parts.push(record);
        partsBytes += record.length;
      }
      await writeParts();
      if (this.#sync === "always") await this.#active.file.sync();
      return locations;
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

**How group commit works, step by step.**

1. **`set` and `delete` no longer queue a task each.** They call `#submit`, which pushes a
   `PendingWrite` onto `#pending` and returns a promise that the commit will settle.
2. **The first write queues one commit** (`#flushQueued`). Later writes just join `#pending`.
   That is the whole batching mechanism, and there are no timers. While a commit is busy with
   its write and fsync (~0.5–1 ms), every new write piles up in `#pending`, and the **next**
   commit takes them all.
3. **`#flush` takes a batch** of up to 4 MiB, so a burst of large values can't build one giant
   buffer. If more is pending, it queues the next commit straight away.
4. **It decides every write's outcome before writing anything,** in call order. Only `delete`
   can be a no-op, when its key doesn't exist. But "exists" must include the batch's own earlier
   writes, which aren't in the index yet: `set a` then `delete a` in one batch must delete. The
   `existsAfter` map holds each key's state as of the previous write in the batch. A test checks
   exactly this, and a mutation that ignores it is caught.
5. **`#appendMany` writes every record with one `write` and one `fsync`**:
   - `parts` collects the records for the current segment.
   - If a record would overflow the segment, the parts so far are written, the segment is rolled
     (and fsynced, as since Stage 4), and the record starts the new one. A batch can span
     segments, but a record never does.
   - Each record's location is computed **before** writing: the segment's size plus the parts
     ahead of it.
6. **Only after the fsync** is the index updated, in call order so the last write of a key wins,
   and is every caller's promise resolved. A test holds the fsync open and checks that nobody
   has been told "done".
7. **On failure**, every write in the batch is rejected, and `#failure` makes the database
   read-only, as before.

**Things that did not change.**

- The `#queue` itself. Commits are tasks in it, and so is compaction's swap, so a swap never
  happens in the middle of a commit.
- `close()` still waits for `#queue`, so pending writes are committed before the files close.
- Durability. `sync: "none"` batches too (fewer `write` calls), but has no fsync to share.

**`stats().commits`.** `batches` and `writes`: `writes / batches` is the average batch size.
That number explained the TCP result below, and the dashboard can show it.

**The other changes:**

- `index.ts` exports `crc32` (for the benchmark) and the `CommitStats` type.
- `vitest.config.ts` raises the engine's test timeout (see "What building it taught us").

### Part 3: the server

### File 11: `server/src/histogram.ts`

```ts
/** Each bucket is this much wider than the one before: percentiles are within 10%. */
const GROWTH = 1.1;
const LOG_GROWTH = Math.log(GROWTH);
/** Buckets 1..N-1 cover 1 µs up to about 66 seconds; bucket N takes anything bigger. */
const BUCKETS = 190;

export interface HistogramSnapshot {
  count: number;
  /** Microseconds. Exact: computed from the sum, not from the buckets. */
  mean: number;
  /** Percentiles, in microseconds: the upper edge of the bucket holding that rank. */
  p50: number;
  p90: number;
  p99: number;
  p999: number;
  /** The largest value recorded, exact. */
  max: number;
  /**
   * The non-empty buckets as [upper edge in µs, count]; the last bucket's edge is
   * Number.MAX_VALUE, meaning "anything bigger". Counts only grow, so the difference
   * between two snapshots is the histogram of what happened in between (Stage 8 uses this for
   * "the last few seconds", the same way a rate is computed from two readings of a counter).
   */
  buckets: Array<[number, number]>;
}

/**
 * A latency histogram with logarithmic buckets (concept 3). Memory is fixed, however many values
 * are recorded: a server can keep one per command for months.
 *
 * Bucket 0 holds values below 1 µs. Bucket i (1 ≤ i ≤ BUCKETS) holds values from GROWTH^(i-1)
 * up to GROWTH^i µs. The last bucket also takes anything bigger.
 */
export class Histogram {
  // Float64, not Uint32: counts stay exact up to 2^53, far beyond 4 billion.
  readonly #counts = new Float64Array(BUCKETS + 1);
  #count = 0;
  #sum = 0;
  #max = 0;

  record(micros: number): void {
    if (!(micros >= 0)) return; // ignore NaN and negatives (a clock glitch)
    this.#counts[bucketOf(micros)]!++;
    this.#count++;
    this.#sum += micros;
    if (micros > this.#max) this.#max = micros;
  }

  get count(): number {
    return this.#count;
  }

  /**
   * The value at percentile `p` (0–100): the upper edge of the bucket that holds that rank, but
   * never more than the true maximum. Erring upwards means it never makes latency look better
   * than it was.
   */
  percentile(p: number): number {
    if (this.#count === 0) return Number.NaN;
    const rank = Math.max(1, Math.ceil((p / 100) * this.#count));
    let seen = 0;
    for (let i = 0; i < this.#counts.length; i++) {
      seen += this.#counts[i]!;
      if (seen >= rank) return Math.min(upperEdge(i), this.#max);
    }
    return this.#max;
  }

  snapshot(): HistogramSnapshot {
    const buckets: Array<[number, number]> = [];
    this.#counts.forEach((n, i) => {
      if (n > 0) buckets.push([round(upperEdge(i)), n]);
    });
    return {
      count: this.#count,
      mean: this.#count === 0 ? Number.NaN : round(this.#sum / this.#count),
      p50: round(this.percentile(50)),
      p90: round(this.percentile(90)),
      p99: round(this.percentile(99)),
      p999: round(this.percentile(99.9)),
      max: round(this.#max),
      buckets,
    };
  }
}

function bucketOf(micros: number): number {
  if (micros < 1) return 0;
  // A value exactly on an edge (GROWTH^k) belongs to bucket k, whose upper edge it is.
  return Math.min(BUCKETS, Math.max(1, Math.ceil(Math.log(micros) / LOG_GROWTH)));
}

/**
 * The highest value a bucket can hold. The last bucket also takes everything bigger, so it has
 * no real upper edge: Number.MAX_VALUE stands for "unbounded" (JSON can't hold Infinity), and
 * percentile() then falls back to the true maximum instead of reporting about 66 s.
 */
function upperEdge(bucket: number): number {
  if (bucket === 0) return 1;
  if (bucket === BUCKETS) return Number.MAX_VALUE;
  return GROWTH ** bucket;
}

/** Two decimals: enough for microseconds, and keeps the JSON short. */
function round(n: number): number {
  return Math.round(n * 100) / 100;
}
```

- **`bucketOf`:** `log(µs) / log(1.1)` is "how many times do I multiply 1 by 1.1 to reach this
  value". Rounding up gives the bucket whose upper edge is at or above the value. Below 1 µs
  goes to bucket 0; beyond the range goes to the last bucket. Each recording costs one
  logarithm and an array increment, with no allocation.
- **`percentile`** walks the counts until it has passed `rank` values, and returns that bucket's
  **upper** edge, capped at the true maximum. Upper, not lower, so the answer is never better
  than reality. A test generates 20,000 latency-like values and checks every percentile lies
  between the exact value and 10% above it.
- **The last bucket**, which takes everything bigger, has no real upper edge, so its edge is
  `Number.MAX_VALUE`, and `percentile` falls back to the exact max. The first version used
  1.1^190 ≈ 73 s, and a test recording 10¹² µs caught it reporting 73 s. The error direction
  was "better than reality", exactly what this histogram promises never to do.
- **`Float64Array` for counts:** exact integers up to 2^53. A `Uint32Array` would wrap around
  after 4.3 billion: at 50,000 requests a second, after a day.
- **`snapshot().buckets`** lists only the non-empty buckets. Counts only grow, so subtracting two
  snapshots gives the histogram of the interval between them. That is how Stage 8 can show
  "p99 over the last 10 seconds" from a server that only keeps totals; a test does the
  subtraction.

### File 12: `server/src/metrics.ts`

```ts
import { Histogram, type HistogramSnapshot } from "./histogram.js";

export interface CommandMetrics {
  /** How many times it ran. */
  calls: number;
  /** How many of those got an error reply. */
  errors: number;
  /** Time spent running it in the server, µs (not network or queueing time). */
  latency: HistogramSnapshot;
}

/** Everything METRICS returns, apart from the engine's stats. */
export interface ServerMetricsSnapshot {
  uptimeSeconds: number;
  connections: {
    /** Open right now (a gauge). */
    open: number;
    /** Accepted since start (a counter). */
    accepted: number;
  };
  /** Counters since start. */
  bytes: { received: number; sent: number };
  /** Connections closed for sending something that isn't valid RESP. */
  protocolErrors: number;
  /** Per command, for the commands that have run at least once. */
  commands: Record<string, CommandMetrics>;
}

/**
 * The server's live metrics (concept 7): counters, gauges and latency histograms. Everything is
 * a total since start; whoever reads it computes rates from the difference between two reads.
 */
export class ServerMetrics {
  readonly #startedAt = Date.now();
  readonly #known: ReadonlySet<string>;
  readonly #commands = new Map<string, { calls: number; errors: number; latency: Histogram }>();
  #accepted = 0;
  #received = 0;
  #sent = 0;
  #protocolErrors = 0;

  /** `known`: the command names to track one by one. */
  constructor(known: Iterable<string>) {
    this.#known = new Set(known);
  }

  connectionAccepted(): void {
    this.#accepted++;
  }

  bytesReceived(n: number): void {
    this.#received += n;
  }

  bytesSent(n: number): void {
    this.#sent += n;
  }

  protocolError(): void {
    this.#protocolErrors++;
  }

  /**
   * Records one command. Names the server doesn't know are all counted as "UNKNOWN": a client
   * sending millions of made-up names must not make this map grow without limit.
   */
  commandRan(name: string, micros: number, failed: boolean): void {
    const key = this.#known.has(name) ? name : "UNKNOWN";
    let entry = this.#commands.get(key);
    if (entry === undefined) {
      entry = { calls: 0, errors: 0, latency: new Histogram() };
      this.#commands.set(key, entry);
    }
    entry.calls++;
    if (failed) entry.errors++;
    entry.latency.record(micros);
  }

  snapshot(openConnections: number): ServerMetricsSnapshot {
    const commands: Record<string, CommandMetrics> = {};
    for (const [name, entry] of [...this.#commands].sort(([a], [b]) => a.localeCompare(b))) {
      commands[name] = {
        calls: entry.calls,
        errors: entry.errors,
        latency: entry.latency.snapshot(),
      };
    }
    return {
      uptimeSeconds: Math.round((Date.now() - this.#startedAt) / 1000),
      connections: { open: openConnections, accepted: this.#accepted },
      bytes: { received: this.#received, sent: this.#sent },
      protocolErrors: this.#protocolErrors,
      commands,
    };
  }
}
```

- **Counters, a gauge and histograms** (concept 7). `connections.open` is a gauge, passed in
  because the server owns the connection set. Everything else is a total since start.
- **`UNKNOWN`.** Metrics keyed by user input are a classic memory leak and attack: a client
  sending `AAAA`, `AAAB`, … would create one histogram per name, forever. Only the names in the
  command table are tracked separately. Real monitoring systems call this keeping
  **cardinality** bounded.
- **Sorted output**, so two snapshots list commands in the same order.

### File 13: `server/src/commands.ts`

```ts
import { type KV, KVError } from "@kvdb/engine";
import type { RespValue } from "@kvdb/protocol";

/** What a command may need besides the database. */
export interface CommandContext {
  /** The server's metrics, with the engine's stats (METRICS). */
  metrics(): unknown;
}

export interface CommandResult {
  reply: RespValue;
  /** Close the connection once the reply is sent (QUIT). */
  close?: boolean;
}

interface Command {
  /** How many arguments it takes, not counting the command name. */
  minArgs: number;
  maxArgs: number;
  run(db: KV, args: Buffer[], context: CommandContext): Promise<CommandResult>;
}

const OK: CommandResult = { reply: { kind: "simple", value: "OK" } };

const integer = (value: number): CommandResult => ({ reply: { kind: "integer", value } });
const bulk = (value: Buffer | null): CommandResult => ({ reply: { kind: "bulk", value } });
const json = (value: unknown): CommandResult => bulk(Buffer.from(JSON.stringify(value)));
const error = (message: string): CommandResult => ({ reply: { kind: "error", message } });

/** Every command the server understands (ADR-0008). Names are matched in upper case. */
const COMMANDS = new Map<string, Command>([
  [
    "PING",
    {
      minArgs: 0,
      maxArgs: 1,
      run: async (_db, args) =>
        args[0] === undefined ? { reply: { kind: "simple", value: "PONG" } } : bulk(args[0]),
    },
  ],
  [
    "GET",
    { minArgs: 1, maxArgs: 1, run: async (db, args) => bulk((await db.get(args[0]!)) ?? null) },
  ],
  [
    "SET",
    {
      minArgs: 2,
      maxArgs: 2,
      run: async (db, args) => {
        await db.set(args[0]!, args[1]!);
        return OK;
      },
    },
  ],
  [
    "DEL",
    {
      minArgs: 1,
      maxArgs: Infinity,
      run: async (db, keys) => {
        let deleted = 0;
        for (const key of keys) if (await db.delete(key)) deleted++;
        return integer(deleted);
      },
    },
  ],
  [
    "EXISTS",
    {
      minArgs: 1,
      maxArgs: Infinity,
      run: async (db, keys) => {
        // The engine has no has(), so this reads each value: fine for now.
        let found = 0;
        for (const key of keys) if ((await db.get(key)) !== undefined) found++;
        return integer(found);
      },
    },
  ],
  ["STATS", { minArgs: 0, maxArgs: 0, run: async (db) => json(db.stats()) }],
  ["COMPACT", { minArgs: 0, maxArgs: 0, run: async (db) => json(await db.compact()) }],
  [
    "METRICS",
    { minArgs: 0, maxArgs: 0, run: async (_db, _args, context) => json(context.metrics()) },
  ],
  ["QUIT", { minArgs: 0, maxArgs: 0, run: async () => ({ ...OK, close: true }) }],
]);

/** The names of every command, upper case: metrics track these one by one. */
export const COMMAND_NAMES: readonly string[] = [...COMMANDS.keys()];

/**
 * Runs one request (the command name followed by its arguments) and returns the reply.
 * Never throws: every failure becomes an error reply, and the connection stays usable.
 */
export async function execute(
  db: KV,
  request: Buffer[],
  context: CommandContext,
): Promise<CommandResult> {
  const [nameBytes, ...args] = request;
  if (nameBytes === undefined) return error("ERR empty command");
  const name = nameBytes.toString("latin1").toUpperCase();
  const command = COMMANDS.get(name);
  if (command === undefined) return error(`ERR unknown command '${name.slice(0, 64)}'`);
  if (args.length < command.minArgs || args.length > command.maxArgs) {
    return error(`ERR wrong number of arguments for '${name}'`);
  }

  try {
    return await command.run(db, args, context);
  } catch (err) {
    // Engine errors carry a stable code (INVALID_KEY, STORAGE_FAILED...): it becomes the first
    // word of the error, as in Redis, so clients can tell them apart.
    if (err instanceof KVError) return error(`${err.code} ${err.message}`);
    // Anything else is a bug in the server. Log it, but don't kill every other client.
    console.error("kvdb: command failed", err);
    return error("ERR internal error");
  }
}
```

- **`CommandContext`.** `METRICS` needs more than the database: the server's counters and the
  connection count. Rather than give every command the whole server, commands get a small
  interface with exactly what they may use. Tests or other servers can provide their own.
- **`COMMAND_NAMES`** comes from the same table the commands run from, so the metrics' "known"
  list can't drift from the real commands.

### File 14: `server/src/connection.ts`

```ts
import type { Socket } from "node:net";
import { performance } from "node:perf_hooks";
import type { KV } from "@kvdb/engine";
import { ProtocolError, RespDecoder, type RespValue, encode } from "@kvdb/protocol";
import { type CommandContext, type CommandResult, execute } from "./commands.js";
import type { ServerMetrics } from "./metrics.js";

export interface ConnectionLimits {
  maxBulkLength: number;
  maxArrayLength: number;
  /** Stop reading a client's commands while this many of them are waiting or running. */
  maxPending: number;
}

/** A snapshot of one connection, for tests and (later) the dashboard. */
export interface ConnectionInfo {
  id: number;
  remoteAddress: string;
  /** Commands finished so far. */
  commands: number;
  /** Commands received and not finished yet. */
  pending: number;
  /** True while the server has stopped reading from this client (backpressure). */
  paused: boolean;
  /** Reply bytes written but not yet handed to the OS: what a slow reader costs us. */
  bufferedBytes: number;
}

/** How long a closing connection may take before it's cut off. */
const SHUTDOWN_TIMEOUT_MS = 5000;

/**
 * One client. Commands run one at a time in the order they arrived, so replies go out in
 * that order too, and a command always sees the effects of the ones before it.
 */
export class Connection {
  readonly id: number;
  readonly #socket: Socket;
  readonly #db: KV;
  readonly #decoder: RespDecoder;
  readonly #maxPending: number;
  readonly #metrics: ServerMetrics;
  readonly #context: CommandContext;
  /** Resolves when the socket is fully closed. */
  readonly closed: Promise<void>;
  /** Each command waits for this promise: the previous command. */
  #queue: Promise<void> = Promise.resolve();
  #pending = 0;
  #commands = 0;
  /** No new commands are taken (protocol error, QUIT, or the server is shutting down). */
  #stopped = false;
  /** A reply asked to close the connection: commands still queued are skipped. */
  #closing = false;
  /** The client has finished sending (half-close). Its commands still get their replies. */
  #inputEnded = false;

  constructor(
    id: number,
    socket: Socket,
    db: KV,
    limits: ConnectionLimits,
    metrics: ServerMetrics,
    context: CommandContext,
  ) {
    this.id = id;
    this.#socket = socket;
    this.#db = db;
    this.#metrics = metrics;
    this.#context = context;
    this.#decoder = new RespDecoder(limits);
    this.#maxPending = limits.maxPending;
    this.closed = new Promise((resolve) => socket.once("close", () => resolve()));

    socket.on("data", (chunk: Buffer) => {
      this.#metrics.bytesReceived(chunk.length);
      if (this.#stopped) return; // ignore anything sent after QUIT or a protocol error
      this.#decoder.push(chunk);
      this.#readCommands();
    });
    socket.on("end", () => {
      this.#inputEnded = true;
      this.#readCommands();
      this.#maybeEnd();
    });
    socket.on("drain", () => this.#updateFlow());
    // Without an "error" listener, one client's ECONNRESET would crash the whole server.
    // Node destroys the socket after the error; "close" follows.
    socket.on("error", () => undefined);
  }

  info(): ConnectionInfo {
    return {
      id: this.id,
      remoteAddress: `${this.#socket.remoteAddress}:${this.#socket.remotePort}`,
      commands: this.#commands,
      pending: this.#pending,
      paused: this.#socket.isPaused(),
      bufferedBytes: this.#socket.writableLength,
    };
  }

  /** Graceful close: finish the commands already received, send their replies, then close. */
  async shutdown(): Promise<void> {
    this.#stopped = true;
    this.#maybeEnd();
    const timer = setTimeout(() => this.#socket.destroy(), SHUTDOWN_TIMEOUT_MS);
    await this.closed;
    clearTimeout(timer);
  }

  /** Takes complete commands from the decoder, as long as there is room in the queue. */
  #readCommands(): void {
    while (!this.#stopped && this.#pending < this.#maxPending) {
      let request: Buffer[];
      try {
        const value = this.#decoder.next();
        if (value === undefined) break; // need more bytes
        request = toRequest(value);
      } catch (err) {
        if (!(err instanceof ProtocolError)) throw err;
        this.#metrics.protocolError();
        // We no longer know where the next command starts: reply (after the replies already
        // owed), then close.
        this.#stopped = true;
        const reply: RespValue = { kind: "error", message: `ERR protocol error: ${err.message}` };
        this.#enqueue(async () => ({ reply, close: true }));
        break;
      }
      this.#enqueue(() => this.#run(request));
    }
    this.#updateFlow();
  }

  /** Runs one command and records it in the metrics: its time in the server, and the outcome. */
  async #run(request: Buffer[]): Promise<CommandResult> {
    const start = performance.now();
    const result = await execute(this.#db, request, this.#context);
    const name = request[0]?.toString("latin1").toUpperCase() ?? "";
    this.#metrics.commandRan(
      name,
      (performance.now() - start) * 1000,
      result.reply.kind === "error",
    );
    return result;
  }

  #enqueue(run: () => Promise<CommandResult>): void {
    this.#pending++;
    this.#queue = this.#queue
      .then(async () => {
        // Commands already received would keep producing replies even while the socket is
        // paused. So don't start the next one while the client is behind on reading.
        await this.#repliesFlushed();
        if (this.#closing) return;
        const { reply, close } = await run();
        this.#commands++;
        if (this.#socket.writable) {
          const bytes = encode(reply);
          this.#metrics.bytesSent(bytes.length);
          this.#socket.write(bytes);
        }
        if (close) {
          this.#closing = true;
          this.#stopped = true;
        }
      })
      .catch((err: unknown) => {
        // execute() never throws, so this is a bug: drop the client rather than the server.
        console.error("kvdb: connection failed", err);
        this.#socket.destroy();
      })
      .finally(() => {
        this.#pending--;
        this.#readCommands(); // there is room in the queue again
        this.#maybeEnd();
      });
  }

  /** Resolves when the replies sent so far are flushed to the OS (or the socket is closed). */
  #repliesFlushed(): Promise<void> {
    const socket = this.#socket;
    if (!socket.writableNeedDrain || socket.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        socket.off("drain", done);
        socket.off("close", done);
        resolve();
      };
      socket.on("drain", done);
      socket.on("close", done);
    });
  }

  /** Pauses reading while the client is ahead of us; resumes when it isn't any more. */
  #updateFlow(): void {
    if (this.#socket.destroyed) return;
    // writableNeedDrain: write() returned false and "drain" hasn't fired yet, so the client is
    // not reading its replies fast enough.
    const busy = this.#pending >= this.#maxPending || this.#socket.writableNeedDrain;
    if (busy) this.#socket.pause();
    else if (this.#socket.isPaused()) this.#socket.resume();
  }

  /** Ends our side of the connection once nothing is left to do. */
  #maybeEnd(): void {
    if (this.#pending > 0 || this.#socket.writableEnded) return;
    if (this.#stopped || this.#inputEnded) this.#socket.end();
  }
}

/** A request must be an array of bulk strings: the command name, then its arguments. */
function toRequest(value: RespValue): Buffer[] {
  if (value.kind !== "array" || value.items === null) {
    throw new ProtocolError("a request must be an array of bulk strings");
  }
  return value.items.map((item) => {
    if (item.kind !== "bulk" || item.value === null) {
      throw new ProtocolError("a request must be an array of bulk strings");
    }
    return item.value;
  });
}
```

- **`#run`** times `execute` with `performance.now()`. What it measures is the time **in the
  server**: the engine, plus argument checks. It doesn't include the time a command waited
  behind earlier ones on its connection, or the network. A client sees more; the dashboard can
  show both (Stage 8).
- **The name** is taken from the request itself (upper-cased); `ServerMetrics` maps unknown
  ones to `UNKNOWN`.
- **Bytes** are counted where they pass: every received chunk, and every encoded reply before it
  is written.
- **Protocol errors** are counted where the decoder throws.
- A `METRICS` command doesn't see itself: it is recorded **after** it runs, so its own call
  appears in the next snapshot.

### File 15: `server/src/server.ts`

```ts
import { type AddressInfo, type Server, type Socket, createServer } from "node:net";
import { type KV, type KVStats, MAX_VALUE_SIZE } from "@kvdb/engine";
import { COMMAND_NAMES, type CommandContext } from "./commands.js";
import { Connection, type ConnectionInfo, type ConnectionLimits } from "./connection.js";
import { ServerMetrics, type ServerMetricsSnapshot } from "./metrics.js";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 7379;

export interface ServerOptions {
  /** Default 127.0.0.1: only programs on this machine can connect. */
  host?: string;
  /** Default 7379. 0 picks a free port (tests). */
  port?: number;
  /** Default 1,000. */
  maxPendingPerConnection?: number;
}

/** What METRICS returns: the server's metrics and the engine's stats, in one JSON object. */
export interface MetricsReport extends ServerMetricsSnapshot {
  engine: KVStats;
}

/** A TCP server that gives clients access to one open database (ADR-0008). */
export class KVServer {
  readonly #db: KV;
  readonly #limits: ConnectionLimits;
  readonly #server: Server;
  readonly #connections = new Set<Connection>();
  readonly #metrics = new ServerMetrics(COMMAND_NAMES);
  readonly #context: CommandContext = { metrics: () => this.metrics() };
  #nextId = 1;

  private constructor(db: KV, limits: ConnectionLimits) {
    this.#db = db;
    this.#limits = limits;
    // allowHalfOpen: when a client finishes sending, keep our side open until its replies are
    // sent. Otherwise `printf "..." | nc` style clients would lose their last replies.
    this.#server = createServer({ allowHalfOpen: true }, (socket) => this.#accept(socket));
  }

  /** Starts listening. The database stays owned by the caller: close it after `close()`. */
  static async start(db: KV, options: ServerOptions = {}): Promise<KVServer> {
    const server = new KVServer(db, {
      maxBulkLength: MAX_VALUE_SIZE,
      maxArrayLength: 1024,
      maxPending: options.maxPendingPerConnection ?? 1000,
    });
    await server.#listen(options.port ?? DEFAULT_PORT, options.host ?? DEFAULT_HOST);
    return server;
  }

  /** The port it listens on (useful with port 0). */
  get port(): number {
    return (this.#server.address() as AddressInfo).port;
  }

  connections(): ConnectionInfo[] {
    return [...this.#connections].map((connection) => connection.info());
  }

  /** The live metrics (ADR-0010), also available to clients as the METRICS command. */
  metrics(): MetricsReport {
    return { ...this.#metrics.snapshot(this.#connections.size), engine: this.#db.stats() };
  }

  /**
   * Graceful shutdown: stop accepting connections, let every client's received commands
   * finish and get their replies, then close the connections.
   */
  async close(): Promise<void> {
    const stopped = new Promise<void>((resolve) => this.#server.close(() => resolve()));
    await Promise.all([...this.#connections].map((connection) => connection.shutdown()));
    await stopped;
  }

  #listen(port: number, host: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#server.once("error", reject); // e.g. EADDRINUSE: the port is taken
      this.#server.listen(port, host, () => {
        this.#server.off("error", reject);
        resolve();
      });
    });
  }

  #accept(socket: Socket): void {
    // Send small replies at once instead of waiting to batch them (Nagle's algorithm).
    socket.setNoDelay(true);
    this.#metrics.connectionAccepted();
    const connection = new Connection(
      this.#nextId++,
      socket,
      this.#db,
      this.#limits,
      this.#metrics,
      this.#context,
    );
    this.#connections.add(connection);
    void connection.closed.then(() => this.#connections.delete(connection));
  }
}
```

- The server owns one `ServerMetrics` and hands it to every connection.
- `#context.metrics` is an arrow function, so it runs `this.metrics()` at the moment `METRICS`
  executes, with fresh numbers.
- `metrics()` adds `db.stats()` under `engine`. One request gives the dashboard everything.
- `MetricsReport` is the shape, exported for TypeScript users (Stage 8).

### File 16: `server/src/index.ts`

```ts
export {
  KVServer,
  DEFAULT_HOST,
  DEFAULT_PORT,
  type MetricsReport,
  type ServerOptions,
} from "./server.js";
export { Histogram, type HistogramSnapshot } from "./histogram.js";
export type { CommandMetrics, ServerMetricsSnapshot } from "./metrics.js";
export type { ConnectionInfo } from "./connection.js";
```

### Part 4: client and CLI

`client/src/client.ts` gains one method, beside `stats()`:

```ts
  /** The server's live metrics and engine stats (Stage 7). Untrusted JSON, like stats(). */
  async metrics(): Promise<unknown> {
    return jsonReply(await this.command("METRICS"));
  }
```

In the CLI:

- `format.ts`: `METRICS` joins `STATS` and `COMPACT` in `JSON_COMMANDS`, so it is pretty-printed.
- `help.ts`: one line, `{ name: "METRICS", args: "", summary: "Show live metrics: commands,
latency, connections." }`.

That `help` and tab completion pick it up from one table entry is the payoff of Stage 6's "one
table, two uses".

### The tests

The whole project now has **226 tests**, all passing, four full runs in a row.

**`engine/test/group-commit.test.ts`**: group commit's promises, one test each.

```ts
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KV, StorageError } from "../src/index.js";
import { b, makeTempDir, removeDir } from "./helpers.js";

/** The prototype every FileHandle shares, so a spy sees the database's own file calls. */
async function fileHandlePrototype(
  dir: string,
): Promise<{ sync(): Promise<void>; write(...args: unknown[]): Promise<unknown> }> {
  const handle = await open(path.join(dir, "probe"), "w");
  await handle.close();
  return Object.getPrototypeOf(handle) as never;
}

describe("group commit", () => {
  let dir: string;
  let db: KV | undefined;

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db?.close();
    db = undefined;
    await removeDir(dir);
  });

  it("covers many concurrent writes with one write and one fsync", async () => {
    db = await KV.open(dir, { sync: "always" });
    const proto = await fileHandlePrototype(dir);
    const syncs = vi.spyOn(proto, "sync");
    const writes = vi.spyOn(proto, "write");

    await Promise.all(Array.from({ length: 50 }, (_, i) => db!.set(b(`k${i}`), b(`v${i}`))));

    expect(syncs).toHaveBeenCalledTimes(1);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(db.stats().commits).toEqual({ batches: 1, writes: 50 });
    for (let i = 0; i < 50; i++) expect((await db.get(b(`k${i}`)))?.toString()).toBe(`v${i}`);
  });

  it("batches the writes that arrive while an fsync is running", async () => {
    db = await KV.open(dir, { sync: "always" });
    const proto = await fileHandlePrototype(dir);
    const realSync = proto.sync;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    vi.spyOn(proto, "sync").mockImplementation(async function (this: unknown) {
      calls++;
      if (calls === 1) await gate; // the first commit's fsync is slow
      return realSync.call(this);
    });

    const first = db.set(b("first"), b("1"));
    await vi.waitUntil(() => calls === 1); // the first commit is in its fsync
    const later = Array.from({ length: 20 }, (_, i) => db!.set(b(`k${i}`), b("x")));
    let laterDone = false;
    void Promise.all(later).then(() => (laterDone = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(laterDone).toBe(false); // nobody hears "done" before their fsync

    release();
    await Promise.all([first, ...later]);
    expect(calls).toBe(2); // the 20 later writes shared the second fsync
  });

  it("applies a batch in call order: deletes see the sets before them", async () => {
    db = await KV.open(dir, { sync: "none" });
    const results = await Promise.all([
      db.set(b("a"), b("1")),
      db.delete(b("a")), // a exists: set just before it in the same batch
      db.delete(b("a")), // already deleted by the previous one
      db.set(b("k"), b("first")),
      db.set(b("k"), b("second")),
      db.delete(b("never")),
    ]);
    expect(results).toEqual([undefined, true, false, undefined, undefined, false]);
    expect(await db.get(b("a"))).toBeUndefined();
    expect((await db.get(b("k")))?.toString()).toBe("second");

    await db.close();
    db = await KV.open(dir); // and the log on disk says the same
    expect(await db.get(b("a"))).toBeUndefined();
    expect((await db.get(b("k")))?.toString()).toBe("second");
  });

  it("splits a batch across segments without splitting a record", async () => {
    db = await KV.open(dir, { sync: "always", maxSegmentBytes: 100 });
    const value = Buffer.alloc(30, 7); // records of 11 + 3 + 30 = 44 bytes: two per segment
    await Promise.all(Array.from({ length: 9 }, (_, i) => db!.set(b(`k${i}`), value)));
    const logs = (await readdir(dir)).filter((name) => name.endsWith(".log"));
    expect(logs.length).toBe(5);
    for (const name of logs)
      expect((await stat(path.join(dir, name))).size).toBeLessThanOrEqual(100);

    await db.close();
    db = await KV.open(dir, { maxSegmentBytes: 100 });
    for (let i = 0; i < 9; i++) expect(await db.get(b(`k${i}`))).toEqual(value);
  });

  it("fails every write of a batch when the write fails, and stays read-only", async () => {
    db = await KV.open(dir, { sync: "always" });
    await db.set(b("before"), b("ok"));
    const proto = await fileHandlePrototype(dir);
    vi.spyOn(proto, "write").mockRejectedValueOnce(new Error("disk full"));

    const results = await Promise.allSettled([db.set(b("x"), b("1")), db.set(b("y"), b("2"))]);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(StorageError);
    }
    expect(await db.get(b("x"))).toBeUndefined(); // never acknowledged, never visible
    await expect(db.set(b("z"), b("3"))).rejects.toThrow(/read-only/);
    expect((await db.get(b("before")))?.toString()).toBe("ok");
  });
});
```

How it counts system calls: every `FileHandle` shares one prototype. `fileHandlePrototype`
opens a throwaway file to get it, and `vi.spyOn(proto, "sync")` then sees the database's own
fsyncs. The "batches the writes that arrive while an fsync is running" test replaces `sync`
with a version that waits on a gate for its first call. That holds the first commit open
while 20 more writes arrive, and lets the test check that none of them is acknowledged early.

**`engine/test/io.test.ts`**: the chunked reader and writer, and recovery of logs bigger than one
chunk.

```ts
import { randomBytes } from "node:crypto";
import { appendFile, open, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CorruptionError, KV, MAX_VALUE_SIZE } from "../src/index.js";
import { BufferedWriter, CHUNK_SIZE, SequentialReader } from "../src/io.js";
import { b, makeTempDir, removeDir } from "./helpers.js";

describe("SequentialReader and BufferedWriter", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    await removeDir(dir);
  });

  it("hands out any range, including ones that cross chunk boundaries", async () => {
    const data = randomBytes(CHUNK_SIZE * 2 + 1234);
    const file = path.join(dir, "data");
    await writeFile(file, data);
    const handle = await open(file, "r");
    try {
      const reader = new SequentialReader(handle, data.length);
      // Pieces of awkward sizes, front to back, some straddling a chunk edge, one skip forward.
      const pieces: Array<[number, number]> = [
        [0, 11],
        [11, 100],
        [CHUNK_SIZE - 5, 10],
        [CHUNK_SIZE + 5, CHUNK_SIZE + 100], // bigger than a chunk
        [data.length - 7, 7],
      ];
      for (const [offset, length] of pieces) {
        expect(await reader.read(offset, length)).toEqual(data.subarray(offset, offset + length));
      }
      await expect(reader.read(data.length - 1, 2)).rejects.toThrow(RangeError);
    } finally {
      await handle.close();
    }
  });

  it("reads each chunk once when going front to back", async () => {
    const data = randomBytes(CHUNK_SIZE * 3);
    const file = path.join(dir, "data");
    await writeFile(file, data);
    const handle = await open(file, "r");
    const spy = vi.spyOn(handle, "read");
    try {
      const reader = new SequentialReader(handle, data.length);
      for (let offset = 0; offset + 120 <= data.length; offset += 120)
        await reader.read(offset, 120);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(4); // 3 chunks (+1 for a straddle)
    } finally {
      await handle.close();
    }
  });

  it("writes small pieces in large chunks, and everything after flush", async () => {
    const file = path.join(dir, "out");
    const handle = await open(file, "w");
    const spy = vi.spyOn(handle, "write");
    const pieces = Array.from({ length: 30_000 }, (_, i) => Buffer.from(`piece ${i};`));
    try {
      const writer = new BufferedWriter(handle);
      for (const piece of pieces) await writer.write(piece);
      await writer.flush();
      expect(spy.mock.calls.length).toBeLessThan(5);
    } finally {
      await handle.close();
    }
    expect(await readFile(file)).toEqual(Buffer.concat(pieces));
  });
});

// Several MiB of data per test: slow when every package's tests run at once, or on CI.
describe("recovery of a log bigger than one chunk", { timeout: 30_000 }, () => {
  let dir: string;
  let db: KV | undefined;
  const logPath = (): string => path.join(dir, "000001.log");

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    await db?.close();
    db = undefined;
    await removeDir(dir);
  });

  /** About 3 MiB of records of many sizes (some bigger than a chunk), so they cross chunk edges. */
  async function writeMany(): Promise<Map<string, Buffer>> {
    const expected = new Map<string, Buffer>();
    const writer = await KV.open(dir, { sync: "none" });
    // Not awaited one by one: group commit writes them in a few large batches, in this order.
    const writes: Promise<void>[] = [];
    for (let i = 0; i < 400; i++) {
      const value = randomBytes((i * 7919) % 20_000);
      expected.set(`k${i}`, value);
      writes.push(writer.set(b(`k${i}`), value));
    }
    const huge = randomBytes(MAX_VALUE_SIZE); // its record is bigger than one chunk
    expected.set("huge", huge);
    writes.push(writer.set(b("huge"), huge));
    for (let i = 400; i < 500; i++) {
      expected.set(`k${i}`, randomBytes(i));
      writes.push(writer.set(b(`k${i}`), expected.get(`k${i}`)!));
    }
    await Promise.all(writes);
    await writer.close();
    expect((await stat(logPath())).size).toBeGreaterThan(3 * CHUNK_SIZE);
    return expected;
  }

  it("finds every record", async () => {
    const expected = await writeMany();
    db = await KV.open(dir);
    expect(db.recovery.truncatedBytes).toBe(0);
    for (const [key, value] of expected) expect(await db.get(b(key))).toEqual(value);
  });

  it("still cuts a torn tail", async () => {
    const expected = await writeMany();
    const sizeBefore = (await stat(logPath())).size;
    await appendFile(logPath(), Buffer.from([1, 2, 3, 4, 5, 6, 7])); // half a header
    db = await KV.open(dir);
    expect(db.recovery.truncatedBytes).toBe(7);
    expect((await stat(logPath())).size).toBe(sizeBefore);
    expect(await db.get(b("k499"))).toEqual(expected.get("k499"));
  });

  it("still refuses damage in the middle, in a later chunk", async () => {
    await writeMany();
    const handle = await open(logPath(), "r+");
    await handle.write(Buffer.from([0xff]), 0, 1, CHUNK_SIZE + 12_345);
    await handle.close();
    await expect(KV.open(dir)).rejects.toThrow(CorruptionError);
  });
});
```

The existing recovery tests use logs of a few hundred bytes, which fit in a single chunk. So they
can't catch a chunk-boundary bug. These tests write ~3 MiB, including a 1 MiB value whose record
is bigger than a chunk, and check:

- every record is found;
- a torn tail is still cut;
- damage in the **second** chunk is still refused.

**`engine/test/segments.test.ts`** gained one line in its `stats()` test:
`commits: { batches: 3, writes: 3 }`. Each `set` there is awaited before the next, so each is
its own commit.

**`server/test/histogram.test.ts`**:

```ts
import { describe, expect, it } from "vitest";
import { Histogram } from "../src/histogram.js";

/** The exact nearest-rank percentile, to compare against. */
function exact(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(1, Math.ceil((p / 100) * sorted.length)) - 1]!;
}

describe("Histogram", () => {
  it("is empty at first", () => {
    const h = new Histogram();
    expect(h.count).toBe(0);
    expect(h.percentile(50)).toBeNaN();
    expect(h.snapshot()).toMatchObject({ count: 0, buckets: [] });
  });

  it("keeps the count, mean and max exact", () => {
    const h = new Histogram();
    for (const v of [10, 20, 30, 1000]) h.record(v);
    expect(h.snapshot()).toMatchObject({ count: 4, mean: 265, max: 1000 });
  });

  it("gives percentiles within 10% above the exact value, never below", () => {
    const h = new Histogram();
    const values: number[] = [];
    // Latency-like data: mostly around 100 µs, with a long tail up to seconds.
    for (let i = 0; i < 20_000; i++) {
      const v = Math.exp(4.6 + Math.random() * 2 + (Math.random() < 0.01 ? 6 : 0));
      values.push(v);
      h.record(v);
    }
    for (const p of [50, 90, 99, 99.9]) {
      const truth = exact(values, p);
      const estimate = h.percentile(p);
      expect(estimate).toBeGreaterThanOrEqual(truth);
      expect(estimate).toBeLessThanOrEqual(truth * 1.1 + 1e-9);
    }
    expect(h.percentile(100)).toBe(Math.max(...values));
  });

  it("puts values on a bucket edge into the bucket that edge closes", () => {
    const h = new Histogram();
    h.record(1.1 ** 10);
    expect(h.percentile(50)).toBeCloseTo(1.1 ** 10, 9);
  });

  it("handles tiny, huge and invalid values", () => {
    const h = new Histogram();
    h.record(0.2); // below 1 µs: bucket 0
    h.record(1e12); // far beyond the last edge: the last bucket
    h.record(Number.NaN);
    h.record(-5);
    expect(h.count).toBe(2);
    expect(h.percentile(50)).toBeLessThanOrEqual(1);
    expect(h.percentile(100)).toBe(1e12); // capped at the true max
  });

  it("uses fixed memory: the number of buckets doesn't grow with the values", () => {
    const h = new Histogram();
    for (let i = 0; i < 100_000; i++) h.record(Math.random() * 1e8);
    expect(h.snapshot().buckets.length).toBeLessThanOrEqual(191);
  });

  it("lets two snapshots be subtracted, bucket by bucket", () => {
    const h = new Histogram();
    for (let i = 0; i < 100; i++) h.record(50);
    const before = new Map(h.snapshot().buckets);
    for (let i = 0; i < 10; i++) h.record(5000);
    const after = h.snapshot().buckets;
    const between = after
      .map(([edge, n]) => [edge, n - (before.get(edge) ?? 0)] as const)
      .filter(([, n]) => n > 0);
    expect(between).toHaveLength(1);
    expect(between[0]![1]).toBe(10);
    expect(between[0]![0]).toBeGreaterThanOrEqual(5000);
  });
});
```

**`server/test/metrics.test.ts`**: `METRICS` over a real connection.

```ts
import { KVClient, ServerError } from "@kvdb/client";
import { KV } from "@kvdb/engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KVServer, type MetricsReport } from "../src/index.js";
import { connectRaw, makeTempDir, removeDir, waitUntil } from "./helpers.js";

describe("METRICS", () => {
  let dir: string;
  let db: KV;
  let server: KVServer;
  let client: KVClient;

  beforeEach(async () => {
    dir = await makeTempDir();
    db = await KV.open(dir, { sync: "none" });
    server = await KVServer.start(db, { port: 0 });
    client = await KVClient.connect({ port: server.port });
  });

  afterEach(async () => {
    await client.close();
    await server.close();
    await db.close();
    await removeDir(dir);
  });

  const metrics = async (): Promise<MetricsReport> => (await client.metrics()) as MetricsReport;

  it("counts each command, its errors and its latency", async () => {
    await client.set("a", "1");
    await client.set("b", "2");
    await client.get("a");
    await client.get("").catch(() => undefined); // INVALID_KEY: an error reply

    const m = await metrics();
    expect(m.commands.SET).toMatchObject({ calls: 2, errors: 0 });
    expect(m.commands.GET).toMatchObject({ calls: 2, errors: 1 });
    expect(m.commands.GET!.latency.count).toBe(2);
    expect(m.commands.GET!.latency.p50).toBeGreaterThan(0);
    expect(m.commands.DEL).toBeUndefined(); // only commands that have run
  });

  it("counts every made-up command name as UNKNOWN", async () => {
    for (const name of ["FOO", "BAR", "BAZ"]) {
      await expect(client.command(name)).rejects.toThrow(ServerError);
    }
    const m = await metrics();
    expect(m.commands.UNKNOWN).toMatchObject({ calls: 3, errors: 3 });
    expect(Object.keys(m.commands)).not.toContain("FOO");
  });

  it("reports connections, bytes and protocol errors", async () => {
    const raw = await connectRaw(server.port);
    raw.socket.write("garbage\r\n"); // not RESP: the server replies with an error and closes
    await raw.closed;
    await waitUntil(() => server.metrics().connections.open === 1);

    const m = await metrics();
    expect(m.connections).toEqual({ open: 1, accepted: 2 });
    expect(m.protocolErrors).toBe(1);
    expect(m.bytes.received).toBeGreaterThan(0);
    expect(m.bytes.sent).toBeGreaterThan(0);
  });

  it("includes the engine's stats, with the group commit counters", async () => {
    await Promise.all([client.set("x", "1"), client.set("y", "2")]);
    const m = await metrics();
    expect(m.engine.keys).toBe(2);
    expect(m.engine.commits.writes).toBe(2);
    expect(m.uptimeSeconds).toBeGreaterThanOrEqual(0);
  });

  it("is the same data the server object reports in-process", async () => {
    await client.ping();
    const viaServer = server.metrics();
    expect(viaServer.commands.PING?.calls).toBe(1);
  });
});
```

**`bench/test/bench.test.ts`**: the statistics, the load generator, and a tiny real run of two
scenarios.

```ts
import { describe, expect, it } from "vitest";
import { runLoad } from "../src/harness.js";
import { describeMachine } from "../src/machine.js";
import { formatNumber, renderReport } from "../src/report.js";
import { SCENARIOS } from "../src/scenarios.js";
import { median, percentile, summarize } from "../src/stats.js";

describe("percentile (nearest rank)", () => {
  const hundred = Float64Array.from({ length: 100 }, (_, i) => i + 1); // 1..100

  it("returns real samples at the expected ranks", () => {
    expect(percentile(hundred, 50)).toBe(50);
    expect(percentile(hundred, 99)).toBe(99);
    expect(percentile(hundred, 99.9)).toBe(100);
    expect(percentile(hundred, 100)).toBe(100);
    expect(percentile(hundred, 0)).toBe(1);
  });

  it("works for tiny inputs", () => {
    expect(percentile([7], 50)).toBe(7);
    expect(percentile([1, 2], 50)).toBe(1);
    expect(percentile([], 50)).toBeNaN();
  });
});

describe("summarize", () => {
  it("shows what an average hides", () => {
    // 99 fast requests and one very slow one.
    const samples = [...Array.from({ length: 99 }, () => 1000), 1_000_000];
    const s = summarize(samples);
    expect(s.mean).toBeCloseTo(10_990, 5); // describes no request at all
    expect(s.p50).toBe(1000);
    expect(s.p99).toBe(1000);
    expect(s.max).toBe(1_000_000);
  });

  it("sorts numerically, not as text", () => {
    expect(summarize([9, 10, 100]).p50).toBe(10);
  });
});

describe("median", () => {
  it("handles odd and even counts", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

describe("runLoad", () => {
  it("runs callers concurrently and records every measured operation", async () => {
    let running = 0;
    let maxRunning = 0;
    const result = await runLoad(
      async () => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        await new Promise((resolve) => setTimeout(resolve, 2));
        running--;
      },
      { concurrency: 4, durationMs: 100, warmupMs: 20 },
    );
    expect(maxRunning).toBe(4);
    expect(result.latency.count).toBe(result.operations);
    expect(result.operations).toBeGreaterThan(0); // how many depends on how busy the machine is
    expect(result.latency.p50).toBeGreaterThanOrEqual(1500); // ≥ ~2 ms, in µs
  });
});

describe("report", () => {
  it("formats numbers for reading", () => {
    expect(formatNumber(12345.6)).toBe("12,346");
    expect(formatNumber(3.21)).toBe("3.2");
    expect(formatNumber(Number.NaN)).toBe("–");
  });

  it("renders every scenario of a quick run", async () => {
    const settings = { runs: 1, durationMs: 50, warmupMs: 10 };
    const quick = SCENARIOS.filter(
      (s) => s.name.startsWith("engine set, sync none") || s.name === "tcp PING, 1 client",
    );
    const results = [];
    for (const s of quick) results.push(await s.run(settings));
    const report = renderReport(describeMachine(), settings, results);
    expect(report).toMatch(/\| engine set, sync none, 1 caller \| [\d,.]+ \|/);
    expect(report).toMatch(/\| tcp PING, 1 client \|/);
  });
});
```

The client and CLI got one test each: `metrics()` parses the JSON reply (fake server), and
`formatHuman` pretty-prints a `METRICS` reply.

**Mutation checks.** Each was applied alone, then the package's tests were run:

| Mutation                                          | Caught by                                                    |
| ------------------------------------------------- | ------------------------------------------------------------ |
| Callers resolved before the fsync finishes        | "batches the writes that arrive while an fsync is running"   |
| No batching: one write per commit                 | "covers many concurrent writes with one write and one fsync" |
| A delete ignores the earlier writes in its batch  | "applies a batch in call order"                              |
| Index updated in reverse order                    | "applies a batch in call order" (`k` = "first")              |
| Records before a segment roll not written first   | "splits a batch across segments…"                            |
| Only the first write of a failed batch rejected   | "fails every write of a batch…"                              |
| Commit counter not kept                           | `stats()` and group-commit tests                             |
| `SequentialReader` forgets where its chunk starts | io tests and every recovery test                             |
| Compaction output never flushed                   | compaction tests                                             |
| Histogram reports the lower bucket edge           | "within 10% above the exact value, never below"              |
| Last bucket edge bounded again                    | "handles tiny, huge and invalid values"                      |
| Unknown command names tracked one by one          | "counts every made-up command name as UNKNOWN"               |
| Bytes sent not counted                            | "reports connections, bytes and protocol errors"             |
| Benchmark percentile rank rounded down            | "returns real samples at the expected ranks"                 |

All 14 caught.

## Results

Old and new code, built side by side and run alternately under the same conditions (full
tables in `docs/benchmarks/RESULTS.md`). The unchanged CRC32 is the control.

| Scenario                              | Old            | New              | Old p50    | New p50 |
| ------------------------------------- | -------------- | ---------------- | ---------- | ------- |
| Engine `set`, sync always, 1 caller   | ~1,150–1,370/s | ~1,130–1,160/s   | 0.6–0.8 ms | 0.8 ms  |
| Engine `set`, sync always, 16 callers | ~1,170–1,270/s | ~18,300–18,550/s | 13 ms      | 0.8 ms  |
| Engine `set`, sync always, 64 callers | ~1,190–1,450/s | ~67,900–69,150/s | 41–54 ms   | 0.9 ms  |
| TCP `SET`, sync always, 16 clients    | ~1,110–1,150/s | ~10,850–10,890/s | 13.7 ms    | 1.3 ms  |
| `open()`, 200,000 × 100 B             | 11.7–17.3 s    | 0.42–0.43 s      |            |         |
| `compact()`, 44 MiB                   | 33.9–34.2 s    | 1.22–1.27 s      |            |         |
| Control: CRC32, 128 B                 | 144 MiB/s      | 145 MiB/s        |            |         |

Group commit doesn't just raise throughput: it **cuts latency** under load, from 13 ms to under
1 ms with 16 callers. Without it, each caller waited for every other caller's fsync in turn.

## What building it taught us

**1. The predicted bottleneck was the wrong one.** Covered above: start-up was slow per system
call, not per byte. The fix was 40 lines of chunked I/O, not a new file format. Hint files stay
unbuilt, with the numbers that justify that recorded in ADR-0010.

**2. Over TCP, group commit batches half as much.** With 16 TCP clients, durable throughput rose
≈10×, not ≈15× as in-process. The commit counters gave the reason: an average of **7.9** writes
per commit, not 16.

- In-process, all 16 callers resubmit in the same instant the previous commit resolves them.
- Over TCP, each reply travels to its client and the next command travels back, so commands
  trickle in. The first to arrive starts a commit before the others are there.
- And this benchmark's clients run in the server's process, so they share its one thread.

The textbook remedy is to wait a few hundred microseconds before committing, to gather more
(PostgreSQL's `commit_delay`). It trades a little latency for throughput, and it's not done.

**3. The machine changes under you.** The first full "after" run showed `PING`, untouched code,
at a third of its earlier speed: other programs were busy. Later, on a quiet machine, everything
was ~35% slower than in the morning, **including our CRC32**. That is pure CPU code that hadn't
changed, so the CPU itself had slowed (heat or power plan). A morning "before" against an
afternoon "after" would have credited or blamed the code for the machine.

The fix is the **A/B with a control**:

- build the old code from `main` in a `git worktree`;
- run old, new, old, new;
- include something that didn't change.

The control stayed flat (144–145 MiB/s), so the differences are real.

**4. A histogram bug in the one direction that matters.** The last bucket reported ~73 s for any
larger value: a percentile **better** than reality, which the design forbids. A test with an
absurd value (10¹² µs) caught it. Tests at the extremes of a range find what tests in the middle
don't.

**5. Parallel tests share one disk.** After this stage, `pnpm test` runs ~226 tests across six
packages at once, many doing real `fsync`s, on a laptop also running a browser. Tests that take
0.2 s alone sometimes took over 5 s, the default limit. The engine's limit is now 20 s, with a
comment saying why. The bench test no longer asserts a minimum throughput, which depends on the
machine, only that the load generator behaves correctly.

## Questions and answers

**Q7.1** _"Your benchmark shows an average latency of 0.2 ms. Why isn't that enough to say the
database is fast?"_

_Answer:_ Because an average describes no actual request, and it hides exactly the requests
that hurt.

- **The tail hides in the mean.** 99 requests at 1 ms and one at 1 s average 11 ms, a number
  nobody experienced. Our bench test pins this example. What users feel is the distribution: p50
  for the typical request, p99 and p99.9 for the unlucky ones, and max.
- **The tail gets amplified.** A page that makes 100 database calls waits for the slowest. With a
  1% chance each of hitting the p99, about 63% of page loads hit it. So I report p50, p90, p99,
  p99.9 and max, from exact samples, for every scenario.
- **"Fast" needs a condition.** At what load, with how many concurrent callers, on what machine,
  and with what durability? Our durable writes take 0.8 ms at p50 whether 1 or 64 callers are
  writing, but throughput differs 60×. `sync: "none"` is 40× faster than `"always"`, and
  meaningless without saying so. Each result needs its scenario, its machine, and its method
  (closed-loop, warm-up, runs and spread) next to it.
- **The method can flatter the tail.** A closed-loop benchmark under-reports stalls (coordinated
  omission, Q7.3).

**Q7.2** _"What is group commit? What does it trade, and why doesn't it weaken durability?"_

_Answer:_ Group commit lets many writes share one `fsync`.

**What it is.** An `fsync` costs about a millisecond here, far more than the write itself.
Before Stage 7, each durable `set` did its own write and its own fsync, one after another, so
the engine managed ~1,200 durable writes a second **however many clients were waiting**. With 64
callers, each waited for 63 other fsyncs: p50 around 50 ms.

**How ours works.** Writes go into a pending list. The first one queues a commit. While that
commit is writing and fsyncing, new writes pile up. The next commit takes all of them, writes
them with **one** `write` call and covers them with **one** `fsync`. There are no timers: the
batch is "whatever arrived during the previous fsync", so it grows with the load by itself.
Measured on the same machine: 16 callers went from ~1,200 to ~18,400 writes/s, and 64 callers
from ~1,300 to ~68,500/s. p50 fell from 13–54 ms to under 1 ms.

**Why durability is unchanged.** The promise to the caller is the same: `set` resolves only after
**its** record is on disk. A write may now be acknowledged by an fsync that covers others too,
but it is never acknowledged **before** an fsync that covers it. A test holds the fsync open and
checks that no caller has been told "done". If the write or fsync fails, every write in the
batch is rejected, and none of them was acknowledged.

**What it trades.**

- **Latency for a lone write:** nothing. With one caller there's nothing to batch, and our
  numbers didn't change.
- **Under load, a little minimum latency for a lot of throughput.** A write that arrives just
  after a commit started waits for that commit, then its own. In practice this **lowered**
  latency here, because the queue stopped growing.
- **Code complexity.** Within a batch, a `delete` must see the `set` before it, which isn't in
  the index yet. Records must be assigned locations, and possibly segments, before the write.
  Each of these has a test and a mutation that the test catches.
- **Batching less over the network.** Over TCP our commits average ~8 writes, not 16, because
  commands trickle in. Waiting a few hundred microseconds to gather more (PostgreSQL's
  `commit_delay`) would trade latency for throughput; we didn't.

**Q7.3** _"What is coordinated omission, and does your benchmark suffer from it?"_

_Answer:_ It's a way for a load generator to accidentally hide a system's worst moments. **Yes,
ours does,** and it says so.

**How it happens.** A **closed-loop** generator sends a request, waits for the reply, then sends
the next. Suppose the server stalls for 1 second while the generator normally sends every 1 ms.
Real users, who arrive whenever they like, would send ~1,000 requests during that second, all
waiting, with latencies from 1 s down to 1 ms. The closed-loop generator sends **one**, waits the
whole second, and records **one** slow sample. The tool has "coordinated" with the stalled
system and omitted the 999 bad samples real users would have had. So p99 looks far better than
users would see.

**Ours.** `runLoad` is closed-loop: each of N callers waits for its reply before sending again.
That fits the question "what latency do N busy callers see?", the right model for, say, 16
application servers each with one connection. It understates "what happens at 20,000 requests
a second when something stalls?". The harness's comment and every report's header say
"closed-loop". The max column still shows the stalls that were sampled.

**The honest alternative** is an **open-loop** generator. It schedules requests at a fixed rate
regardless of replies, and measures each from when it **should** have been sent, not when it
actually was. Tools like wrk2 and HdrHistogram's correction do this. It needs as many requests
in flight as the stall produces. It would be the next step if this benchmark had to support a
latency promise ("p99 under 2 ms at 10,000 requests/s").

# 11. Stage 8 — Dashboard

**Status:** Done (22 Dec 2026). 265 / 265 tests, `pnpm check` and `pnpm build` green. Questions
answered with model answers.

## Goal

A web page to watch the database live and talk to it:

- **Live view:** operations per second, latency percentiles, connections, keys, disk usage,
  group commit batch sizes, and segments with their live and dead bytes.
- **Console:** type commands, see replies.
- **Actions:** compaction at the click of a button.

It comes in two parts. `apps/dashboard-api` is a small web server that is a **client** of the
database server. `apps/dashboard-web` is the page itself.

## Concepts

### 1. Why the browser can't talk to the database directly

A browser can only speak HTTP and WebSocket. It cannot open a plain TCP connection to port 7379
and speak RESP. So something must translate. That is the **dashboard API**, a pattern called
**backend for frontend** (BFF): a server made for one front end.

It earns its place in four ways:

- **Translation:** RESP replies, including binary values, become JSON the page can use.
- **Fan-out:** ten open browser tabs don't mean ten connections polling the database. The API
  asks once per second and sends the answer to everyone.
- **Computation:** rates and recent percentiles are computed once, in one place (concept 3).
- **A boundary:** the database's address stays on the server. Later, this is where
  authentication would go.

### 2. Pull or push: polling and WebSockets

- **Polling (pull):** the page asks "anything new?" every second over HTTP. It's simple, but
  every request carries full HTTP headers, and the page only learns news at its next poll.
- **WebSocket (push):** one long-lived connection, started as HTTP and then **upgraded**. Either
  side can send messages at any time. The API pushes a snapshot each second to every connected
  page.

Dashboards, chats and live feeds use WebSockets, or a simpler one-way cousin, Server-Sent Events.

### 3. From totals to rates and windows

The server keeps only **totals since start** (Stage 7). The API turns two readings into "now":

- **Rate:** `(calls now − calls 1 s ago) / elapsed seconds` is the operations per second.
- **Recent latency:** each histogram snapshot lists its buckets' counts. Subtracting the counts
  of 10 seconds ago from today's gives a histogram of **only the last 10 seconds**, and its p99
  is the recent p99. A p99 "since start" would barely move after an hour of traffic, so it would
  hide a problem that started a minute ago.
- **Restarts:** if the server restarts, its totals start again from zero, and a difference would
  come out negative. The API notices, because uptime or the accepted-connections total went
  **down**, and starts over instead of drawing nonsense.

Monitoring systems such as Prometheus work the same way: store counters, compute rates when
reading.

### 4. The same-origin policy, CORS, and why "only on localhost" isn't safe enough

The dashboard API will listen on `127.0.0.1`, so other machines can't reach it. But **your
browser** can, and your browser also runs pages from any website you visit. Could
`evil.example` make your browser send `POST http://127.0.0.1:7380/api/command` with
`{"line":"DEL important"}`?

- **The same-origin policy** stops a page from **reading** responses from another origin. An
  origin is scheme + host + port. **CORS** is how a server opts in to sharing responses with
  other origins.
- But some requests are **sent** anyway, before the browser decides whether the page may read
  the answer. These are "simple" requests, such as a form `POST` with `text/plain`. The command
  would **run**. That is **CSRF** (cross-site request forgery).
- **WebSockets aren't covered by the same-origin policy at all.** Any page can open
  `ws://127.0.0.1:7380` unless the server checks the `Origin` header. This is
  **cross-site WebSocket hijacking**.

Two defences, used together (the code adds two more: a `Host` check against DNS rebinding, and
no type coercion of bodies; see File 4):

1. **Accept only JSON bodies** (`Content-Type: application/json`). A cross-site page can't send
   that without the browser first asking the server's permission (a **preflight**), which ours
   refuses.
2. **Check the `Origin` header** on every request that changes something, and on every
   WebSocket upgrade. The browser sets it and pages can't forge it. Only the dashboard's own
   origin passes.

The same applies to many local developer tools, which is why several have had exactly this
security bug.

### 5. Next.js: what runs where

Next.js builds React applications. In its App Router:

- **Server components** render on the server (or at build time).
- **Client components** (marked `"use client"`) run in the browser and can hold state, react to
  clicks and keep a WebSocket open.

Charts and the console are interactive, so they are client components.

Next can also **export** a site as plain static files: HTML, JavaScript and CSS, with no Next
server needed to serve them. The dashboard API can then serve those files itself, so one
process and one port serve both the page and its data.

### 6. The browser's own limits

- **Charts:** keep a fixed window of points, such as the last 5 minutes at 1 per second. Memory
  stays bounded however long the page is open. This is the same idea as the server's
  fixed-memory histogram.
- **Binary values:** a value may not be text. The console shows it the way the CLI does
  (`"\xff\x00"`), escaped, never raw, and for the same reasons (Q6.1).
- **Monaco** is the editor that powers VS Code. It brings syntax colouring, history and
  keyboard shortcuts, but weighs several megabytes. By default it would be loaded from a
  public CDN. It should be bundled with the app instead, so the dashboard works offline and
  doesn't tell a third party when it's used.

### 7. Testing a web API

Fastify can **inject** fake requests straight into the app, with no real network: fast and
exact. The WebSocket, the origin checks and the rate maths are tested this way. The rate maths
is a pure function from two snapshots to numbers, so it is tested without any server at all.

## Decisions made

Decided 22 Dec 2026, recorded in full in ADR-0011.

| #   | Question  | Decision                                                                                                   |
| --- | --------- | ---------------------------------------------------------------------------------------------------------- |
| 1   | Shape     | One process, one port: the dashboard API serves the static Next.js export on `127.0.0.1:7380`              |
| 2   | Live data | WebSocket push; the API reads `METRICS` once a second and computes rates and 10 s percentiles              |
| 3   | Page      | Overview tiles, three charts, segments with a Compact button, and a Monaco console; Monaco bundled locally |
| 4   | Console   | Any command except QUIT, defended: loopback only, JSON bodies only, `Origin` check, `Host` check           |

## What the dashboard looks like

Both screenshots come from the real build, with three clients writing and reading in a loop. In
the console you can see:

- a value with a zero byte and a `0xff` byte, shown escaped;
- QUIT, refused;
- the completion of `GET` as it's typed.

The mouse is resting on the first chart, so its tooltip is showing.

![The dashboard in light mode](images/stage8-dashboard-light.png)

![The same page in dark mode](images/stage8-dashboard-dark.png)

Some things to notice:

- **The GET line is hidden under the SET line.** In this load every client does a SET, then a GET
  of the same key, so the two rates are identical. The tooltip and the table still show both.
  The chart isn't wrong; the traffic is.
- **On disk 31.7 MiB, 1% live.** The load overwrites the same 1,500 keys again and again, so
  nearly everything in the log is dead. This is exactly the case compaction exists for (Stage 4).
- **Writes per commit 2.5.** Group commit (Stage 7) is at work: with 6 clients writing, each
  fsync covers 2.5 writes on average.
- **p99 4.4–4.8 ms, p50 1.5 ms**, over the last 10 seconds only. These are durable writes
  (`sync: always`) on a laptop disk.

## Code walkthrough

| Part | File                                | Purpose                                                               |
| ---- | ----------------------------------- | --------------------------------------------------------------------- |
| API  | `dashboard-api/src/live.ts`         | Totals → rates and window percentiles (pure functions)                |
| API  | `dashboard-api/src/poller.ts`       | Reads `METRICS` every second, keeps 5 minutes of history, fans out    |
| API  | `dashboard-api/src/console.ts`      | Runs one typed command line, with the CLI's quoting and display rules |
| API  | `dashboard-api/src/app.ts`          | The Fastify app: defences, routes, WebSocket, static files            |
| API  | `dashboard-api/src/main.ts`         | `kvdb-dashboard`: command-line options, start, stop                   |
| Web  | `dashboard-web/next.config.ts` etc. | Static export, Tailwind, TypeScript, the Monaco copy script           |
| Web  | `dashboard-web/lib/*.ts`            | Formatting, chart rows, the live feed, the command API, history       |
| Web  | `dashboard-web/components/*.tsx`    | Header, tiles, charts, segments, console                              |
| Repo | ESLint, Prettier, CI, PDF script    | `.tsx` linted, generated files ignored, CI builds, journal images     |

### Part 1: the dashboard API (`apps/dashboard-api`)

A new folder, `apps/`, holds things you **run** rather than import. `packages/` holds libraries.
The workspace (`pnpm-workspace.yaml`) already included `apps/*` from Stage 0.

```json
{
  "name": "@kvdb/dashboard-api",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "bin": {
    "kvdb-dashboard": "./dist/main.js"
  },
  "exports": {
    ".": {
      "@kvdb/source": "./src/index.ts",
      "types": "./dist/index.d.ts",
      "default": "./dist/index.js"
    }
  },
  "scripts": {
    "build": "tsc -p tsconfig.build.json",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "start": "node dist/main.js"
  },
  "dependencies": {
    "@fastify/static": "^11.0.0",
    "@fastify/websocket": "^11.3.8",
    "@kvdb/cli": "workspace:*",
    "@kvdb/client": "workspace:*",
    "@kvdb/protocol": "workspace:*",
    "fastify": "^5.12.10"
  },
  "devDependencies": {
    "@kvdb/engine": "workspace:*",
    "@kvdb/server": "workspace:*",
    "@types/ws": "^8.18.2",
    "ws": "^8.23.4"
  }
}
```

- **Dependencies:**
  - `fastify`, the web server;
  - `@fastify/websocket`, which adds WebSocket routes;
  - `@fastify/static`, which serves the built page;
  - our own `@kvdb/client`, used to talk to the database;
  - `@kvdb/cli`, whose tokenizer and display rules are reused;
  - `@kvdb/protocol`, for the reply types.
- **Dev dependencies:** `@kvdb/engine` and `@kvdb/server`, so tests run a real database in the
  same process, and `ws`, the WebSocket library that Fastify's test helper uses.
- `exports` has the same `@kvdb/source` condition as every package (Stage 5). The web app uses it
  to import this package's **types**.

`tsconfig.json`, `tsconfig.build.json` and `vitest.config.ts` are copies of the server package's.

### File 1: `dashboard-api/src/live.ts`

```ts
import type { MetricsReport } from "@kvdb/server";

/**
 * One METRICS reading and when it was taken. Everything in it is a total since the server
 * started (Stage 7); this file turns consecutive readings into "what is happening now".
 */
export interface Reading {
  /** Milliseconds since the epoch, on the dashboard API's clock. */
  at: number;
  metrics: MetricsReport;
}

/** Latency of the recent window, in microseconds. */
export interface WindowLatency {
  /** Commands in the window. */
  count: number;
  p50: number | null;
  p99: number | null;
}

/** One point on the dashboard's charts: the state of the server at one moment. */
export interface LivePoint {
  at: number;
  uptimeSeconds: number;
  /** Commands per second since the previous reading, all commands together (METRICS excluded). */
  opsPerSecond: number;
  /** The same, per command. */
  opsByCommand: Record<string, number>;
  errorsPerSecond: number;
  bytesInPerSecond: number;
  bytesOutPerSecond: number;
  /** Latency over the last `windowSeconds` (METRICS excluded). */
  latency: WindowLatency;
  /** The same, per command. */
  latencyByCommand: Record<string, WindowLatency>;
  /** How many seconds `latency` actually covers (less just after start or a restart). */
  windowSeconds: number;
  connections: number;
  keys: number;
  totalBytes: number;
  liveBytes: number;
  segments: MetricsReport["engine"]["segments"];
  /** Group commits per second, and the average writes per commit, over the window. */
  commitsPerSecond: number;
  writesPerCommit: number | null;
}

/**
 * The dashboard's own METRICS calls (one a second) would show up as traffic. They are left out
 * of every total and chart, so watching doesn't change what is shown.
 */
const OWN_COMMAND = "METRICS";

/** A bucket list as the server sends it: [upper edge in µs, count], edges ascending. */
type Buckets = Array<[number, number]>;

/** `later − earlier`, bucket by bucket: the histogram of what happened between two readings. */
export function subtractBuckets(later: Buckets, earlier: Buckets | undefined): Buckets {
  const before = new Map(earlier ?? []);
  const out: Buckets = [];
  for (const [edge, count] of later) {
    const n = count - (before.get(edge) ?? 0);
    if (n > 0) out.push([edge, n]);
  }
  return out;
}

/** Adds bucket lists together (e.g. every command's), keeping edges ascending. */
export function addBuckets(lists: Buckets[]): Buckets {
  const sum = new Map<number, number>();
  for (const list of lists) for (const [edge, n] of list) sum.set(edge, (sum.get(edge) ?? 0) + n);
  return [...sum].sort(([a], [b]) => a - b);
}

/**
 * The value at percentile `p` of a bucket list: the upper edge of the bucket holding that rank,
 * as the server's own histogram does (never below the truth, at most 10% above). The last bucket
 * has no upper edge (Number.MAX_VALUE); for it, `max` (the largest value ever seen) is the best
 * honest answer.
 */
export function bucketPercentile(buckets: Buckets, p: number, max: number): number | null {
  const total = buckets.reduce((sum, [, n]) => sum + n, 0);
  if (total === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * total));
  let seen = 0;
  for (const [edge, n] of buckets) {
    seen += n;
    if (seen >= rank) return edge === Number.MAX_VALUE ? max : edge;
  }
  return max;
}

/**
 * Turns METRICS readings into chart points. Keeps the last `windowSeconds` of readings: rates
 * use the previous reading, recent latency uses the oldest one in the window.
 */
export class LiveTracker {
  readonly #windowMs: number;
  #readings: Reading[] = [];

  constructor(windowSeconds = 10) {
    this.#windowMs = windowSeconds * 1000;
  }

  /** Forget everything, e.g. after losing the connection to the server. */
  reset(): void {
    this.#readings = [];
  }

  add(reading: Reading): LivePoint {
    const previous = this.#readings[this.#readings.length - 1];
    // The server restarted: its totals began again from zero. Differences against older
    // readings would be negative, so start over from this reading.
    if (previous && restarted(previous.metrics, reading.metrics)) this.#readings = [];

    this.#readings.push(reading);
    // Keep the newest reading at least windowMs old (the window's start), drop older ones.
    while (this.#readings.length > 2 && reading.at - this.#readings[1]!.at >= this.#windowMs) {
      this.#readings.shift();
    }
    const last = this.#readings[this.#readings.length - 2]; // undefined for the first reading
    const oldest = this.#readings[0]!;
    return toPoint(reading, last, oldest === reading ? undefined : oldest);
  }
}

function restarted(before: MetricsReport, after: MetricsReport): boolean {
  if (after.uptimeSeconds < before.uptimeSeconds) return true;
  // Also catch a restart within the same second: a total that went down.
  return after.connections.accepted < before.connections.accepted;
}

function toPoint(
  now: Reading,
  previous: Reading | undefined,
  windowStart: Reading | undefined,
): LivePoint {
  const m = now.metrics;
  const seconds = previous ? (now.at - previous.at) / 1000 : 0;
  const rate = (current: number, before: number | undefined): number =>
    previous && seconds > 0 ? Math.max(0, current - (before ?? 0)) / seconds : 0;

  const opsByCommand: Record<string, number> = {};
  let ops = 0;
  let errors = 0;
  for (const [name, c] of Object.entries(m.commands)) {
    if (name === OWN_COMMAND) continue;
    const before = previous?.metrics.commands[name];
    opsByCommand[name] = rate(c.calls, before?.calls);
    ops += opsByCommand[name];
    errors += rate(c.errors, before?.errors);
  }

  // Recent latency: histogram now, minus the histogram at the start of the window.
  const latencyByCommand: Record<string, WindowLatency> = {};
  const recent: Buckets[] = [];
  let max = 0;
  for (const [name, c] of Object.entries(m.commands)) {
    if (name === OWN_COMMAND) continue;
    const diff = windowStart
      ? subtractBuckets(c.latency.buckets, windowStart.metrics.commands[name]?.latency.buckets)
      : c.latency.buckets;
    latencyByCommand[name] = windowLatency(diff, c.latency.max);
    recent.push(diff);
    max = Math.max(max, c.latency.max);
  }

  const commits = m.engine.commits;
  const startCommits = windowStart?.metrics.engine.commits ?? { batches: 0, writes: 0 };
  const batches = commits.batches - startCommits.batches;
  const writes = commits.writes - startCommits.writes;
  const windowSeconds = windowStart ? (now.at - windowStart.at) / 1000 : m.uptimeSeconds;

  return {
    at: now.at,
    uptimeSeconds: m.uptimeSeconds,
    opsPerSecond: ops,
    opsByCommand,
    errorsPerSecond: errors,
    bytesInPerSecond: rate(m.bytes.received, previous?.metrics.bytes.received),
    bytesOutPerSecond: rate(m.bytes.sent, previous?.metrics.bytes.sent),
    latency: windowLatency(addBuckets(recent), max),
    latencyByCommand,
    windowSeconds,
    connections: m.connections.open,
    keys: m.engine.keys,
    totalBytes: m.engine.totalBytes,
    liveBytes: m.engine.liveBytes,
    segments: m.engine.segments,
    commitsPerSecond: windowSeconds > 0 ? batches / windowSeconds : 0,
    writesPerCommit: batches > 0 ? writes / batches : null,
  };
}

function windowLatency(buckets: Buckets, max: number): WindowLatency {
  return {
    count: buckets.reduce((sum, [, n]) => sum + n, 0),
    p50: bucketPercentile(buckets, 50, max),
    p99: bucketPercentile(buckets, 99, max),
  };
}
```

This is concept 3 as code, and it has no I/O at all: readings in, points out. That's why it can
be tested with made-up numbers.

- **`Reading`** is a `METRICS` report plus the time it arrived, on the API's own clock. Rates
  divide by the time **between arrivals**, not by an assumed "1 second". If a poll is late (a
  slow COMPACT, a busy laptop), the rate is still right.
- **`subtractBuckets(later, earlier)`** is the histogram of what happened **between** two
  snapshots. Both lists are `[upper edge, count]` pairs. The edges are the same in every
  snapshot, because the server's buckets are fixed (Stage 7), so subtracting edge by edge is
  exact. Only positive differences are kept, because an empty bucket isn't sent.
- **`addBuckets`** merges every command's window into one histogram, for the overall p50 and p99.
- **`bucketPercentile`** walks the buckets until the running count reaches the rank. It reports
  that bucket's upper edge, the same rule as the server's own histogram: never below the truth,
  at most 10% above it. The last bucket has no upper edge (`Number.MAX_VALUE`, Stage 7's
  finding); for it, the command's maximum is reported.
- **`OWN_COMMAND = "METRICS"`.** The dashboard reads `METRICS` once a second. Without this line,
  an idle database would show "1 command/s", and the reading would change what it measures.
- **`LiveTracker.add`** keeps a short list of readings, one window long.
  - Rates use the **previous** reading.
  - Window figures (latency, commits) use the **oldest** reading in the window.
  - The `while` loop keeps one reading that is at least `windowSeconds` old, so the window
    covers the full 10 seconds once there's enough history.
  - Just after start, the window is shorter, and `windowSeconds` says how long it really is. The
    tile shows "last 4 s" rather than pretending.
- **`restarted`**: if uptime went down, or the accepted-connections total went down, the server
  restarted. Its totals began again from zero, so the old readings are thrown away. The second
  test catches a restart within the same second, when uptime alone hasn't changed.
- **`toPoint`**:
  - **Rates** are `max(0, now − before) / seconds`. The `max(0, …)` is a last guard; restart
    detection is the real fix.
  - **Commits per second and writes per commit** come from `db.stats().commits` over the window:
    Stage 7's group commit counters, now visible live.
  - **`writesPerCommit` is `null`** when there were no commits. The page shows "—", because
    "0 writes per commit" would be a lie.

### File 2: `dashboard-api/src/poller.ts`

```ts
import { KVClient } from "@kvdb/client";
import type { MetricsReport } from "@kvdb/server";
import { type LivePoint, LiveTracker } from "./live.js";

/** Whether the dashboard can reach the database server right now. */
export type ServerStatus =
  { connected: true; address: string } | { connected: false; address: string; error: string };

/** What the poller tells its subscribers (and the WebSocket sends to pages). */
export type LiveEvent =
  | { type: "point"; point: LivePoint; status: ServerStatus }
  | { type: "status"; status: ServerStatus };

export interface PollerOptions {
  host: string;
  port: number;
  /** How often to read METRICS. Default 1000 ms. */
  intervalMs?: number;
  /** Points kept for pages that connect later: default 300 (5 minutes at 1 per second). */
  historySize?: number;
}

/**
 * Reads METRICS from the database server on a timer, turns the readings into points
 * (LiveTracker), keeps a bounded history, and tells every subscriber. However many pages are
 * open, the database gets one request per interval (fan-out, concept 1).
 */
export class MetricsPoller {
  readonly #host: string;
  readonly #port: number;
  readonly #intervalMs: number;
  readonly #historySize: number;
  readonly #tracker = new LiveTracker();
  readonly #listeners = new Set<(event: LiveEvent) => void>();
  #history: LivePoint[] = [];
  #client: KVClient | undefined;
  #status: ServerStatus;
  #timer: NodeJS.Timeout | undefined;
  #running = false;
  /** The tick in progress, so stop() can wait for it. */
  #tick: Promise<void> = Promise.resolve();

  constructor(options: PollerOptions) {
    this.#host = options.host;
    this.#port = options.port;
    this.#intervalMs = options.intervalMs ?? 1000;
    this.#historySize = options.historySize ?? 300;
    this.#status = { connected: false, address: this.#address(), error: "not started" };
  }

  get status(): ServerStatus {
    return this.#status;
  }

  /** The most recent points, oldest first. */
  get history(): readonly LivePoint[] {
    return this.#history;
  }

  /** Calls `listener` for every new point and status change. Returns the unsubscribe function. */
  subscribe(listener: (event: LiveEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#schedule(0);
  }

  async stop(): Promise<void> {
    this.#running = false;
    clearTimeout(this.#timer);
    await this.#tick;
    await this.#client?.close().catch(() => undefined);
    this.#client = undefined;
  }

  /**
   * The next tick starts `delay` ms after the previous one FINISHED (setTimeout, not
   * setInterval), so a slow server can never pile up overlapping requests.
   */
  #schedule(delay: number): void {
    this.#timer = setTimeout(() => {
      this.#tick = this.#poll().finally(() => {
        if (this.#running) this.#schedule(this.#intervalMs);
      });
    }, delay);
  }

  async #poll(): Promise<void> {
    try {
      if (!this.#client?.isOpen) {
        this.#client = await KVClient.connect({ host: this.#host, port: this.#port });
      }
      const metrics = checkMetrics(await this.#client.metrics());
      const point = this.#tracker.add({ at: Date.now(), metrics });
      this.#history.push(point);
      if (this.#history.length > this.#historySize) this.#history.shift();
      this.#setStatus({ connected: true, address: this.#address() }, false);
      this.#emit({ type: "point", point, status: this.#status });
    } catch (err) {
      // Lost or never had the server: rates across the gap would be meaningless.
      this.#tracker.reset();
      const error = err instanceof Error ? err.message : String(err);
      this.#setStatus({ connected: false, address: this.#address(), error }, true);
    }
  }

  #setStatus(status: ServerStatus, announce: boolean): void {
    const changed =
      status.connected !== this.#status.connected ||
      (!status.connected && !this.#status.connected && status.error !== this.#status.error);
    this.#status = status;
    if (changed && announce) this.#emit({ type: "status", status });
  }

  #emit(event: LiveEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // One broken subscriber must not stop the others.
      }
    }
  }

  #address(): string {
    return `${this.#host}:${this.#port}`;
  }
}

/**
 * METRICS is JSON from the network: check the fields the dashboard relies on before trusting
 * it, so a wrong server (or a future format change) gives a clear error, not a crash later.
 */
export function checkMetrics(value: unknown): MetricsReport {
  const m = value as Partial<MetricsReport> | null;
  const ok =
    typeof m === "object" &&
    m !== null &&
    typeof m.uptimeSeconds === "number" &&
    typeof m.commands === "object" &&
    m.commands !== null &&
    typeof m.connections?.open === "number" &&
    typeof m.bytes?.received === "number" &&
    typeof m.engine?.keys === "number" &&
    Array.isArray(m.engine.segments) &&
    typeof m.engine.commits?.batches === "number";
  if (!ok) throw new Error("METRICS reply is not in the expected format");
  return m as MetricsReport;
}
```

- **One connection, one request per second, however many pages.** That is the fan-out of
  concept 1. Each page subscribes; the poller calls every subscriber with each new point.
- **`setTimeout` chained, not `setInterval`.** The next poll is scheduled when the previous one
  **finishes**. With `setInterval`, a server that takes 3 s to answer would have three requests
  waiting on one connection, and they'd all come back at once.
- **`stop()` waits for the tick in progress** (`#tick`) before closing the client. Otherwise a
  poll could still be running after `app.close()` and touch a closed connection: in tests, that
  shows up as an error after the test has finished.
- **On any failure:**
  - the tracker is reset, because a rate across a gap of unknown length would be meaningless;
  - the status becomes "not connected" with the error message.

  The next tick tries to connect again, so when the server comes back the dashboard recovers
  by itself. A test stops the server and starts it again on the same port.

- **`#setStatus(…, announce)`**: a `status` event is only sent when the status **changes**.
  "Still down, same error" once a second is noise. While connected, every `point` event carries
  the status anyway.
- **One broken subscriber can't stop the others** (`try`/`catch` in `#emit`).
- **`checkMetrics`.** The reply is JSON from the network. If the port belongs to some other
  program, or a future server changes the format, the dashboard reports "not in the expected
  format" rather than crashing on `undefined.open` three functions later. Validate at the
  boundary; trust inside it.

### File 3: `dashboard-api/src/console.ts`

```ts
import { TokenizeError, formatHuman, tokenize } from "@kvdb/cli";
import { ConnectionError, KVClient, ServerError } from "@kvdb/client";
import type { RespValue } from "@kvdb/protocol";

/** A reply, ready for the page: how to show it, and the raw bytes of a value. */
export interface ConsoleReply {
  kind: RespValue["kind"];
  /** As kvdb-cli shows it at a terminal: labelled, with non-printable bytes escaped. */
  display: string;
  /** For a value: its exact bytes, base64-encoded (for copying or downloading). */
  base64?: string;
}

export type ConsoleResult =
  | { ok: true; command: string; reply: ConsoleReply }
  /** `sent`: whether the command may have reached the server (see Stage 6, Q6.3). */
  | { ok: false; error: string; sent: "no" | "maybe"; status: 400 | 502 };

/** Commands the console refuses, and why. */
const REFUSED: Readonly<Record<string, string>> = {
  QUIT: "QUIT would only close the dashboard's own connection to the server",
};

/**
 * Runs commands typed in the dashboard's console, over its own connection to the database
 * server. Separate from the metrics poller's connection, so a slow command (COMPACT on a big
 * database) can't delay the charts: replies on one connection come back in order.
 */
export class ConsoleRunner {
  readonly #host: string;
  readonly #port: number;
  #client: KVClient | undefined;
  /** A connection being opened: commands arriving meanwhile share it instead of opening more. */
  #connecting: Promise<KVClient> | undefined;

  constructor(host: string, port: number) {
    this.#host = host;
    this.#port = port;
  }

  /** Runs one line, typed with the CLI's quoting rules (Stage 6). */
  async run(line: string): Promise<ConsoleResult> {
    let args: Buffer[];
    try {
      args = tokenize(line);
    } catch (err) {
      if (!(err instanceof TokenizeError)) throw err;
      return { ok: false, error: err.message, sent: "no", status: 400 };
    }
    if (args.length === 0) return { ok: false, error: "empty command", sent: "no", status: 400 };
    const name = args[0]!.toString("utf8").toUpperCase();
    const refused = REFUSED[name];
    if (refused) return { ok: false, error: refused, sent: "no", status: 400 };

    let client: KVClient;
    try {
      client = await this.#connected();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: `could not connect to ${this.#host}:${this.#port}: ${reason}; the command was not sent`,
        sent: "no",
        status: 502,
      };
    }

    let reply: RespValue;
    try {
      reply = await client.command(...args);
    } catch (err) {
      if (err instanceof ServerError) {
        reply = { kind: "error", message: err.message };
      } else if (err instanceof ConnectionError) {
        return {
          ok: false,
          error: `connection lost: ${err.message}. The command may or may not have run`,
          sent: "maybe",
          status: 502,
        };
      } else {
        throw err;
      }
    }
    return { ok: true, command: name, reply: toConsoleReply(reply, name) };
  }

  /** The open connection, opening one if needed (reconnects after the server restarts). */
  async #connected(): Promise<KVClient> {
    if (this.#client?.isOpen) return this.#client;
    if (this.#connecting === undefined) {
      this.#connecting = KVClient.connect({ host: this.#host, port: this.#port });
      this.#connecting
        .then((client) => (this.#client = client))
        .catch(() => undefined)
        .finally(() => (this.#connecting = undefined));
    }
    return this.#connecting;
  }

  async close(): Promise<void> {
    await this.#client?.close().catch(() => undefined);
    this.#client = undefined;
  }
}

export function toConsoleReply(reply: RespValue, command: string): ConsoleReply {
  const out: ConsoleReply = { kind: reply.kind, display: formatHuman(reply, command) };
  if (reply.kind === "bulk" && reply.value !== null) out.base64 = reply.value.toString("base64");
  return out;
}
```

- **The CLI's tokenizer and display rules are reused** (`tokenize`, `formatHuman` from
  `@kvdb/cli`). So `SET k "a b"` means exactly what it means in `kvdb-cli`, and a reply looks the
  same. Binary values are escaped (`"a\x00\xffb"`) for the reasons of Q6.1. The exact bytes come
  along as base64.
- **A separate connection from the poller.** Replies on one connection come back in order. A
  COMPACT on a large database typed into the console would otherwise hold back the next METRICS
  reading, and the charts would freeze.
- **`#connecting` is shared.** If two commands arrive while the connection is being opened, both
  wait for the same connection rather than opening two.
- **`sent: "no" | "maybe"`**, Stage 6's rule (Q6.3) carried over:
  - an error **before** sending (bad quoting, no connection) means the command certainly didn't
    run;
  - a connection lost **after** sending means it may have run.

  The page tells the user which, so they don't blindly retry a SET or DEL.

- **QUIT is refused.** It would close the console's own connection to the server, which is
  confusing and useless here. Everything else is allowed, decision 4.
- **Status codes:** 400 for the user's mistake, 502 ("bad gateway") when the database couldn't
  be reached. 502 is the standard code for "I'm a proxy and the thing behind me failed".

### File 4: `dashboard-api/src/app.ts`

```ts
import { existsSync } from "node:fs";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { ConsoleRunner } from "./console.js";
import { type LiveEvent, MetricsPoller } from "./poller.js";

export interface DashboardOptions {
  /** The database server to watch. */
  serverHost: string;
  serverPort: number;
  /**
   * The origins (scheme://host:port) whose pages may use this API, e.g. the dashboard's own
   * address. Requests from any other origin are refused (concept 4).
   */
  allowedOrigins: readonly string[];
  /** The built web app (apps/dashboard-web/out), served at "/". Optional: API only without it. */
  webRoot?: string;
  /** How often to read METRICS. Default 1000 ms. */
  pollIntervalMs?: number;
  /** Fastify's request log. Default off. */
  logger?: boolean;
}

/** The longest console line accepted, in characters. Values are limited to 1 MiB anyway. */
const MAX_LINE = 1024 * 1024;

/**
 * The dashboard's web server (ADR-0011): the page, its JSON API and its WebSocket, on one origin.
 * It is a client of the database server, like kvdb-cli.
 */
export async function buildApp(options: DashboardOptions): Promise<FastifyInstance> {
  const allowedOrigins = new Set(options.allowedOrigins);
  // The Host header a browser sends for each allowed origin ("127.0.0.1:7380").
  const allowedHosts = new Set([...allowedOrigins].map((origin) => new URL(origin).host));

  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: MAX_LINE + 1024,
    // By default Fastify "coerces" body fields to the schema's types: { line: 5 } would become
    // "5" and run. An API that executes commands should refuse wrong input, not repair it.
    ajv: { customOptions: { coerceTypes: false } },
  });

  // Fastify accepts text/plain bodies by default. A cross-site page can POST text/plain without
  // asking permission first (a "simple" request), so only JSON is accepted (concept 4).
  app.removeContentTypeParser("text/plain");

  app.addHook("onRequest", async (request, reply) => {
    // Origin: set by the browser on cross-site requests, POSTs and WebSocket upgrades; pages
    // can't fake it. A foreign origin is refused before anything runs. (No Origin at all means
    // a non-browser client such as curl, which can't be tricked into anything by a website.)
    const origin = request.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin)) {
      return reply.code(403).send({ error: `origin ${origin} is not allowed` });
    }
    // Host: defends against DNS rebinding, where a hostile domain is pointed at 127.0.0.1 so
    // the browser thinks its requests are same-origin (and sends no Origin header on GETs).
    const host = request.headers.host;
    if (host === undefined || !allowedHosts.has(host)) {
      return reply.code(403).send({ error: `host ${host ?? "(none)"} is not allowed` });
    }
  });

  const poller = new MetricsPoller({
    host: options.serverHost,
    port: options.serverPort,
    ...(options.pollIntervalMs !== undefined ? { intervalMs: options.pollIntervalMs } : {}),
  });
  const runner = new ConsoleRunner(options.serverHost, options.serverPort);
  app.addHook("onReady", async () => poller.start());
  app.addHook("onClose", async () => {
    await poller.stop();
    await runner.close();
  });

  app.get("/api/health", async () => ({ ok: true, server: poller.status }));

  /** Everything a page needs to draw itself at once: status and the recent history. */
  app.get("/api/live", async () => ({ status: poller.status, history: poller.history }));

  app.post<{ Body: { line: string } }>(
    "/api/command",
    {
      schema: {
        body: {
          type: "object",
          required: ["line"],
          additionalProperties: false,
          properties: { line: { type: "string", maxLength: MAX_LINE } },
        },
      },
    },
    async (request, reply) => {
      const result = await runner.run(request.body.line);
      if (!result.ok) return reply.code(result.status).send(result);
      return result;
    },
  );

  // Live updates. On connect: the status and history; then every new point or status change.
  await app.register(fastifyWebsocket);
  app.get("/api/live/ws", { websocket: true }, (socket) => {
    const send = (message: unknown): void => {
      // Skip a client that is behind on reading (over 1 MiB queued) instead of buffering more.
      if (socket.readyState === socket.OPEN && socket.bufferedAmount < 1024 * 1024) {
        socket.send(JSON.stringify(message));
      }
    };
    send({ type: "hello", status: poller.status, history: poller.history });
    const unsubscribe = poller.subscribe((event: LiveEvent) => send(event));
    socket.on("close", unsubscribe);
    socket.on("error", unsubscribe);
  });

  if (options.webRoot !== undefined && existsSync(options.webRoot)) {
    await app.register(fastifyStatic, { root: options.webRoot, prefix: "/" });
  } else {
    app.get("/", async (_request, reply) =>
      reply
        .type("text/plain")
        .send("kvdb dashboard API. Build the web app (pnpm build) to get the page here.\n"),
    );
  }

  return app;
}
```

`buildApp` creates the Fastify app without listening on a port. Tests use it through `inject`
(concept 7); `main.ts` calls `listen`.

**The defences, in order (concept 4, ADR-0011):**

1. **`coerceTypes: false`.** Fastify validates bodies with a JSON schema, and by default it
   "helpfully" converts types: `{"line": 5}` became the string `"5"` and **ran**. This was
   found by a test written to check that a wrong type is refused. An API that executes commands
   should refuse bad input, not repair it.
2. **`removeContentTypeParser("text/plain")`.** Fastify parses `text/plain` out of the box. That
   is exactly the content type a page on **another** site can send with a plain HTML form,
   without the browser asking anyone's permission first. Without a parser, such a request gets
   **415 Unsupported Media Type** before any route runs.
3. **The `Origin` check, on every request** (`onRequest` runs before any handler, including
   the WebSocket upgrade):
   - Browsers add `Origin` to cross-site requests, to every POST and to WebSocket handshakes,
     and page scripts can't change it.
   - A foreign origin gets 403 before anything runs.
   - **No `Origin` at all is allowed.** That is curl, a script, a test: programs the user ran
     themselves. A website can't make the browser leave the header out.
4. **The `Host` check, against DNS rebinding:**
   - An attacker's domain `evil.example` first resolves to their server, which serves a page.
     Then they switch its DNS to `127.0.0.1`.
   - The page's requests to `evil.example:7380` now reach **our** API. The browser thinks they
     are same-origin, so a GET may carry no `Origin` header.
   - The `Host` header still says `evil.example:7380`, so the API compares it with its own
     names. `allowedHosts` is derived from `allowedOrigins`, so the two lists can't disagree.

**The routes:**

| Route                   | What it does                                                                     |
| ----------------------- | -------------------------------------------------------------------------------- |
| `GET /api/health`       | `{ ok, server }`: is the API up, and can it reach the database                   |
| `GET /api/live`         | The status and the whole history, for anything that prefers polling              |
| `POST /api/command`     | `{ "line": "SET a 1" }` → `ConsoleResult`, validated by the schema               |
| `GET /api/live/ws`      | WebSocket: a `hello` with status and history, then every point and status change |
| `/` and everything else | The built page (`@fastify/static`), or a short text note if it hasn't been built |

- **`bufferedAmount < 1 MiB`.** A page in a background tab, or on a slow link, may not read its
  WebSocket. Sending anyway would queue data in the API's memory without limit. This is the same
  backpressure lesson as Stage 5, on a different socket. The page loses a point, and the next
  `hello` (after a reconnect) gives it the full history back.
- **`socket.on("close", unsubscribe)`**: without it, every page ever opened would stay
  subscribed. That would leak memory and add work every second.
- **`onReady` starts the poller, `onClose` stops it** and the console's connection. Tests call
  `app.close()` and nothing is left running.

### File 5: `dashboard-api/src/main.ts`

```ts
#!/usr/bin/env node
// Runs the dashboard: node apps/dashboard-api/dist/main.js [--port 7380] [--server-port 7379]
// then open http://127.0.0.1:7380
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildApp } from "./app.js";

const { values } = parseArgs({
  options: {
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "7380" },
    "server-host": { type: "string", default: "127.0.0.1" },
    "server-port": { type: "string", default: "7379" },
    // The built page. Default: the web app's export next to this package in the repository.
    web: { type: "string" },
    // Extra origins allowed to use the API, e.g. http://localhost:3000 for `next dev`.
    "allow-origin": { type: "string", multiple: true, default: [] },
  },
});

function port(name: string, text: string): number {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`--${name} must be a number from 1 to 65535, got "${text}"`);
  }
  return n;
}

const listenPort = port("port", values.port);
const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = values.web ?? path.resolve(here, "../../dashboard-web/out");

// The page's own origin, by both names a browser may use for this machine.
const host = values.host;
const allowedOrigins = [
  `http://${host}:${listenPort}`,
  ...(host === "127.0.0.1" ? [`http://localhost:${listenPort}`] : []),
  ...values["allow-origin"],
];

if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
  console.warn(
    `warning: listening on ${host}. The dashboard has no login: anyone who can reach this ` +
      `address can run commands on the database.`,
  );
}

const app = await buildApp({
  serverHost: values["server-host"],
  serverPort: port("server-port", values["server-port"]),
  allowedOrigins,
  webRoot,
});
await app.listen({ host, port: listenPort });
console.log(`kvdb dashboard on http://${host}:${listenPort}`);
console.log(`watching kvdb server at ${values["server-host"]}:${values["server-port"]}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
```

- **Defaults:** listens on `127.0.0.1:7380` and watches `127.0.0.1:7379`, so with a local server,
  `node apps/dashboard-api/dist/main.js` is all you need.
- **Allowed origins:** the address it listens on, plus `localhost` under the same port, because
  a browser may call this machine either name, and they are different origins. Extra origins
  are added with `--allow-origin` (for `next dev`, see Part 2).
- **It warns when told to listen on anything but loopback.** There is no login: anyone who can
  reach the port can run commands. Making that loud is cheaper than adding authentication in
  this stage (ADR-0011, consequences).
- **The page is found next to the API** (`../../dashboard-web/out` from `dist/`), or wherever
  `--web` says.
- **SIGINT and SIGTERM close the app cleanly**: the poller stops, connections close. Docker
  (Stage 9) stops containers with SIGTERM.

### File 6: `dashboard-api/src/index.ts`

```ts
export { buildApp, type DashboardOptions } from "./app.js";
export { ConsoleRunner, type ConsoleReply, type ConsoleResult, toConsoleReply } from "./console.js";
export {
  LiveTracker,
  type LivePoint,
  type Reading,
  type WindowLatency,
  addBuckets,
  bucketPercentile,
  subtractBuckets,
} from "./live.js";
export { MetricsPoller, type LiveEvent, type ServerStatus, checkMetrics } from "./poller.js";
```

The web app imports these **types** (`LivePoint`, `LiveEvent`, `ServerStatus`, `ConsoleResult`).
If the API's message shape changes, the page stops type-checking, instead of silently drawing
`undefined`.

### Part 2: the web app (`apps/dashboard-web`)

```json
{
  "name": "@kvdb/dashboard-web",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "node scripts/copy-monaco.mjs && next dev",
    "build": "node scripts/copy-monaco.mjs && next build",
    "typecheck": "tsc -p tsconfig.json --noEmit"
  },
  "dependencies": {
    "@monaco-editor/react": "4.7.0",
    "monaco-editor": "0.58.0",
    "next": "16.5.3",
    "react": "19.3.1",
    "react-dom": "19.3.1",
    "recharts": "3.11.3"
  },
  "devDependencies": {
    "@kvdb/dashboard-api": "workspace:*",
    "@tailwindcss/postcss": "4.3.5",
    "@types/react": "19.3.4",
    "@types/react-dom": "^19.3.0",
    "tailwindcss": "4.3.5"
  }
}
```

- **Versions are pinned exactly** (no `^`): `next` 16.5.3, `react` 19.3.1, `recharts` 3.11.3,
  `monaco-editor` 0.58.0, `tailwindcss` 4.3.5. A front-end build pulls in hundreds of
  transitive packages, and an exact pin plus the lockfile makes the export reproducible.
- **`build` copies Monaco first, then runs `next build`.** `dev` does the same, so the editor
  works in development too.
- **`@kvdb/dashboard-api` is a dev dependency for its types only.** Nothing from it is bundled
  into the page: every import of it is `import type`, which TypeScript erases.
- `pnpm install` prints a warning that it can't create the `kvdb-dashboard` command for this
  package until the API is built. That is harmless: the web app never runs it.

### File 7: `dashboard-web/next.config.ts`

```ts
import type { NextConfig } from "next";

/** Where `next dev` forwards /api while developing (the dashboard API's default address). */
const API_ORIGIN = process.env.KVDB_DASHBOARD_API ?? "http://127.0.0.1:7380";

const config: NextConfig = {
  // `next build` writes plain HTML, CSS and JS to out/. The dashboard API serves those files
  // itself, so the whole dashboard is one process on one port (ADR-0011).
  output: "export",
  // Static files have no server to add security headers, and nothing here needs Next's
  // image optimiser (it needs a server).
  images: { unoptimized: true },
  reactStrictMode: true,
  poweredByHeader: false,
  // next dev would otherwise write an AGENTS.md (notes for AI coding tools) into this folder.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

// Rewrites need a Next server, so they only exist in `next dev`: there the page is served on
// port 3000 and its /api calls are forwarded to the API, keeping them same-origin.
if (process.env.NODE_ENV === "development") {
  config.rewrites = async () => [
    { source: "/api/:path*", destination: `${API_ORIGIN}/api/:path*` },
  ];
}

export default config;
```

- **`output: "export"`** (concept 5): `next build` writes HTML, CSS and JS into `out/`. There is
  no Next server in production; Fastify serves the files.
- **`images: { unoptimized: true }`**: Next's image optimiser needs a server. There are no images
  besides the icon anyway.
- **Rewrites only in `next dev`.** In development the page is served by Next on port 3000 with
  hot reload. Its `/api/command` calls are forwarded to the API on 7380, so they are still
  same-origin from the browser's point of view. The API must accept the dev origin, so it's
  started with `--allow-origin http://localhost:3000`. The WebSocket goes to the API directly
  (`NEXT_PUBLIC_API_ORIGIN`). The README has the two commands.
- **`agentRules: false`**: `next dev` writes an `AGENTS.md` (notes for AI coding tools) into the
  app folder unless told not to. It is generated, not ours, so it's switched off.

### File 8: `dashboard-web/tsconfig.json`, `postcss.config.mjs`, `vitest.config.ts`

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    // The browser, not Node: DOM types, JSX, and a bundler (Next) doing module resolution.
    "lib": ["ES2023", "DOM", "DOM.Iterable"],
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "jsx": "react-jsx",
    "noEmit": true,
    "declaration": false,
    "sourceMap": false,
    "allowJs": false,
    "resolveJsonModule": true,
    "incremental": true,
    // Types only: the page imports the wire format (LivePoint, ConsoleResult...) from the
    // dashboard API's source, so the two can't drift apart. Nothing from it is bundled.
    "customConditions": ["@kvdb/source"],
    "types": ["node"],
    "plugins": [{ "name": "next" }]
  },
  "include": ["next-env.d.ts", "app", "components", "lib", "test", ".next/types/**/*.ts"],
  "exclude": ["node_modules", "out"]
}
```

The base config is for Node. The browser needs:

- `DOM` types (`window`, `WebSocket`, `MessageEvent`);
- `jsx: "react-jsx"`;
- `moduleResolution: "Bundler"`. Next resolves imports like a bundler, so `./lib/format` without
  `.js` is fine here, unlike in the Node packages.

Every strict flag of the base, including `exactOptionalPropertyTypes`, still applies. It forced
one change: Recharts' tooltip props had to be typed with Recharts' own type rather than a
narrower one.

The `next` plugin and `.next/types` give type-checking of Next's own conventions. A fresh clone
has neither `next-env.d.ts` nor `.next/` (both generated). `pnpm typecheck` was run in exactly
that state to make sure CI passes before anything is built.

```js
export default {
  plugins: { "@tailwindcss/postcss": {} },
};
```

Tailwind 4 is a PostCSS plugin. There is no `tailwind.config.js` any more: the theme lives in
CSS (`@theme`, File 10).

```ts
import { defineProject } from "vitest/config";

export default defineProject({
  // Only the pure helpers in lib/ are tested here (formatting, chart series). The components
  // are checked by hand in a browser against a running server (see the journal, Stage 8).
  test: {
    name: "dashboard-web",
    include: ["test/**/*.test.ts"],
  },
});
```

Only `lib/` is unit-tested. Components were checked in a real browser against a real server
(Results, below).

### File 9: `dashboard-web/scripts/copy-monaco.mjs` and `.gitignore`

```js
// Copies Monaco's prebuilt files into public/monaco/vs, so the console's editor loads from the
// dashboard itself and never from a CDN: the dashboard works offline, and no third-party
// script runs on a page that can send commands to the database (ADR-0011).
import { cp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const app = join(dirname(fileURLToPath(import.meta.url)), "..");
// monaco-editor is a direct dependency, so pnpm links it into this app's node_modules. (Its
// package.json "exports" hides package.json itself, so require.resolve can't be used to find it.)
const source = join(app, "node_modules", "monaco-editor", "min", "vs");
const target = join(app, "public", "monaco", "vs");

await rm(target, { recursive: true, force: true });
await cp(source, target, { recursive: true });
console.log("copied monaco-editor/min/vs to public/monaco/vs");
```

Monaco is 18 MiB of JavaScript, CSS, fonts and language workers. `@monaco-editor/react` loads it
at run time with an AMD loader, by default from the jsDelivr CDN.

- **Pointing it at `/monaco/vs`** (File 21, `loader.config`) and copying the files there keeps
  the dashboard working **offline**.
- It also keeps **third-party code off a page that can run database commands.** A compromised
  CDN file would run with the page's origin, and the Origin check would let it through.
- The copy runs before every build and every `next dev`. The 18 MiB stays out of git.
- Monaco's `package.json` `exports` field hides `package.json` itself, so
  `require.resolve("monaco-editor/package.json")` fails. The script finds the package through
  the app's own `node_modules` link instead.

```
# Build output and the copied editor files (scripts/copy-monaco.mjs makes them).
out/
public/monaco/
next-env.d.ts
```

### File 10: `dashboard-web/app/globals.css`

```css
@import "tailwindcss";

/*
 * Design tokens. Every colour on the page is one of these roles, so light and dark mode swap in
 * one place. Values: the dataviz reference palette (categorical slots 1-4, validated for colour-
 * blind separation in both modes, in this order), its chart chrome and its status steps.
 * Dark mode is its own selected steps, not an automatic inversion.
 */
:root {
  color-scheme: light;
  --page: #f9f9f9;
  --surface: #ffffff;
  --ink: #191919;
  --ink-2: #666666;
  --grid: #e7e7e7;
  --axis: #c2c2c2;
  --border: rgba(11, 11, 11, 0.1);
  --series-1: #257de0;
  --series-2: #f47230;
  --series-3: #00b894;
  --series-4: #f2a600;
  --good: #0aac23;
  --warning: #fbb315;
  --critical: #dc3c3d;
  --dead: #c2c2c2;
}

@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --page: #0b0b0b;
    --surface: #191919;
    --ink: #efefef;
    --ink-2: #9c9c9c;
    --grid: #303030;
    --axis: #474747;
    --border: rgba(255, 255, 255, 0.1);
    --series-1: #338ced;
    --series-2: #e76624;
    --series-3: #00a888;
    --series-4: #d28e05;
    --good: #0aac23;
    --warning: #fbb315;
    --critical: #dc3c3d;
    --dead: #474747;
  }
}

@theme inline {
  --color-page: var(--page);
  --color-surface: var(--surface);
  --color-ink: var(--ink);
  --color-ink-2: var(--ink-2);
  --color-grid: var(--grid);
  --color-line: var(--border);
  --color-series-1: var(--series-1);
  --color-series-2: var(--series-2);
  --color-good: var(--good);
  --color-warning: var(--warning);
  --color-critical: var(--critical);
  --color-dead: var(--dead);
  --font-sans: system-ui, -apple-system, "Segoe UI", sans-serif;
  --font-mono: ui-monospace, "Cascadia Mono", Consolas, monospace;
}

body {
  background: var(--page);
  color: var(--ink);
}
```

Every colour on the page is a **role** (surface, ink, grid, series 1–4, good, critical), defined
once for light and once for dark.

- **Series 1–4** are the first four slots of the dataviz reference palette: blue, orange, aqua,
  yellow. They were chosen and **validated** so neighbouring series stay distinguishable for the
  common kinds of colour blindness, in both modes.
- **Dark mode is chosen, not computed.** Each dark colour is its own step, tuned for the dark
  surface. Inverting the light colours would give muddy or glaring results.
- **Status colours (good, warning, critical) are separate** from the series colours. A red
  "critical" never looks like a data series, and a status is always shown with an icon and a
  label too (File 14).
- **`@theme inline`** turns the roles into Tailwind classes (`bg-surface`, `text-ink-2`,
  `bg-series-1`). Components never contain a hex code. Recharts gets the same roles as
  `var(--series-1)`, so the charts switch modes with the page.

### File 11: `dashboard-web/app/layout.tsx` and `app/page.tsx`

```tsx
import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "kvdb dashboard",
  description: "Live view of a kvdb server: traffic, latency, storage and a command console.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="font-sans antialiased">{children}</body>
    </html>
  );
}
```

```tsx
"use client";

import { Console } from "../components/Console";
import { Charts } from "../components/Charts";
import { Header } from "../components/Header";
import { Segments } from "../components/Segments";
import { Tiles } from "../components/Tiles";
import { useLive } from "../lib/live";

/**
 * The whole dashboard is this one page. It is exported as static HTML; everything live comes in
 * over the WebSocket after it loads (useLive), so the page itself never changes.
 */
export default function Page() {
  const live = useLive();
  const latest = live.points.at(-1);
  return (
    <main className="mx-auto flex max-w-7xl flex-col gap-6 p-6">
      <Header link={live.link} status={live.status} latest={latest} />
      <Tiles latest={latest} />
      <Charts points={live.points} />
      <div className="grid gap-6 lg:grid-cols-2">
        <Segments latest={latest} />
        <Console />
      </div>
    </main>
  );
}
```

- **`"use client"`**: the page holds state and a WebSocket, so it runs in the browser (concept 5).
  At build time Next still renders it once to HTML (the empty state: "—" everywhere), so the
  page shows its layout immediately while the JavaScript loads.
- **The whole page has one source of data**, `useLive()`, passed down as props. Tiles, charts
  and segments always show the same moment. Only the console and the Compact button make their
  own requests.
- `app/icon.svg` is the tab icon. Next turns it into a `<link rel="icon">` (without it, the first smoke test
  logged one 404 on every load, gone once the icon was added).

### File 12: `dashboard-web/lib/format.ts`

```ts
/**
 * How numbers are written on the dashboard. Pure functions, so they are unit-tested
 * (test/format.test.ts) and the page, the tiles and the chart tooltips all agree.
 */

/** Shown wherever there is no value yet (no traffic in the window, server down). */
export const NO_VALUE = "—";

/** 0.4 → "0.4", 950 → "950", 18_412 → "18.4k", 2_500_000 → "2.5M". */
export function formatCount(n: number): string {
  if (!Number.isFinite(n)) return NO_VALUE;
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${trim(n / 1e9)}G`;
  if (abs >= 1e6) return `${trim(n / 1e6)}M`;
  if (abs >= 1e3) return `${trim(n / 1e3)}k`;
  if (abs >= 100 || Number.isInteger(n)) return String(Math.round(n));
  return trim(n);
}

/** Bytes in binary units, as the engine's own sizes (4 MiB batches, 64 MiB segments). */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n)) return NO_VALUE;
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = n;
  let unit = 0;
  while (Math.abs(value) >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${Math.round(value)} B` : `${trim(value)} ${units[unit]}`;
}

/** A latency in microseconds (the server's histogram unit): "830 µs", "1.25 ms", "2.1 s". */
export function formatMicros(us: number | null): string {
  if (us === null || !Number.isFinite(us)) return NO_VALUE;
  if (us < 1000) return `${Math.round(us)} µs`;
  if (us < 1e6) return `${trim(us / 1000, us < 10_000 ? 2 : 1)} ms`;
  return `${trim(us / 1e6)} s`;
}

/** Uptime, two largest units: "42s", "5m 3s", "2h 5m", "3d 4h". */
export function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return NO_VALUE;
  const s = Math.floor(seconds);
  const days = Math.floor(s / 86_400);
  const hours = Math.floor((s % 86_400) / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

/** part / whole as a whole-number percentage; NO_VALUE when whole is 0. */
export function formatPercent(part: number, whole: number): string {
  if (whole <= 0 || !Number.isFinite(part / whole)) return NO_VALUE;
  return `${Math.round((part / whole) * 100)}%`;
}

/** A clock time for chart axes and tooltips: "14:03:27". */
export function formatClock(at: number): string {
  const d = new Date(at);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

/** At most `digits` decimals, without trailing zeros: 18.40 → "18.4", 2.00 → "2". */
function trim(n: number, digits = 1): string {
  return String(Number(n.toFixed(digits)));
}
```

- **One place for number formatting**, so a tile, a chart axis and a tooltip can never disagree
  about what "1.2k" means.
- **`formatBytes` uses binary units** (KiB, MiB): the engine's limits are binary (1 MiB values,
  4 MiB batches, 64 MiB segments). "4 MB" for 4,194,304 bytes would be off by 5%.
- **`formatMicros`** receives microseconds, the server's histogram unit. Below 10 ms it shows two
  decimals ("1.25 ms"), because the difference between 1.2 and 1.25 ms matters there. Above, one.
- **`NO_VALUE` ("—")** for anything not measured yet. Showing `0` for "no data" is a classic
  dashboard lie: an empty latency window doesn't mean commands took 0 µs.

### File 13: `dashboard-web/lib/series.ts`

```ts
import type { LivePoint } from "@kvdb/dashboard-api";

/**
 * Turns the live points into the rows the charts draw. Pure functions: tested in
 * test/series.test.ts.
 */

/**
 * The command series on the ops/s chart. Each command keeps its colour for good (colour follows
 * the entity, never its rank), so the three that carry the data have their own line and every
 * other command (PING, EXISTS, STATS, COMPACT, unknown names) is folded into "Other".
 */
export const COMMAND_SERIES = ["GET", "SET", "DEL", "Other"] as const;
export type CommandSeries = (typeof COMMAND_SERIES)[number];

export type OpsRow = { at: number } & Record<CommandSeries, number>;

export function opsRows(points: readonly LivePoint[]): OpsRow[] {
  return points.map((point) => {
    const row: OpsRow = { at: point.at, GET: 0, SET: 0, DEL: 0, Other: 0 };
    for (const [command, rate] of Object.entries(point.opsByCommand)) {
      const series: CommandSeries =
        command === "GET" || command === "SET" || command === "DEL" ? command : "Other";
      row[series] += rate;
    }
    return row;
  });
}

/** Types, not interfaces: a chart takes any row of numbers, which only a type alias satisfies. */

/** Latency in µs; null where the window had no commands (drawn as a gap, not as zero). */
export type LatencyRow = {
  at: number;
  p50: number | null;
  p99: number | null;
};

export function latencyRows(points: readonly LivePoint[]): LatencyRow[] {
  return points.map((point) => ({ at: point.at, p50: point.latency.p50, p99: point.latency.p99 }));
}

export type TrafficRow = {
  at: number;
  in: number;
  out: number;
};

export function trafficRows(points: readonly LivePoint[]): TrafficRow[] {
  return points.map((point) => ({
    at: point.at,
    in: point.bytesInPerSecond,
    out: point.bytesOutPerSecond,
  }));
}
```

- **GET, SET, DEL, Other.** The server has nine command names. Nine lines on one small chart is
  spaghetti, and the palette's validated order guarantees distinct colours only for the first
  few. The three that carry the data get their own line; PING, EXISTS, STATS, COMPACT and
  unknown names are added into **Other**.
- **The colour follows the command, never its rank.** GET is always blue, even in a minute with
  no GETs. If colours were assigned by "busiest first", a chart could repaint GET orange when SET
  overtook it, and the reader would misread the change.
- **`null` stays `null`** in latency rows. Recharts draws a **gap**, and a gap correctly says
  "no commands in this window". A zero would draw a line at 0 µs that never happened.
- **`type`, not `interface`**, for the row shapes. The chart component accepts "any object of
  numbers" (an index signature). A type alias satisfies that, but an interface doesn't. This
  was found by the compiler.

### File 14: `dashboard-web/lib/live.ts`

```ts
"use client";

import { useEffect, useState } from "react";
import type { LiveEvent, LivePoint, ServerStatus } from "@kvdb/dashboard-api";

/** Points kept in the page: 5 minutes at one a second, the same as the API's history. */
export const HISTORY_SIZE = 300;

/** What the API sends on the WebSocket: a hello with the history, then live events. */
type Message = { type: "hello"; status: ServerStatus; history: LivePoint[] } | LiveEvent;

/** The page's link to the dashboard API (not the API's link to the database: that's `status`). */
export type Link = "connecting" | "open" | "closed";

export interface LiveState {
  link: Link;
  /** The database server as the API last saw it; null until the first message. */
  status: ServerStatus | null;
  /** Oldest first, at most HISTORY_SIZE. */
  points: LivePoint[];
}

/** Adds one message to the state. Pure, so it is tested without a WebSocket. */
export function applyMessage(state: LiveState, message: Message): LiveState {
  switch (message.type) {
    case "hello":
      return { ...state, status: message.status, points: message.history.slice(-HISTORY_SIZE) };
    case "point":
      return {
        ...state,
        status: message.status,
        points: [...state.points, message.point].slice(-HISTORY_SIZE),
      };
    case "status":
      return { ...state, status: message.status };
  }
}

/**
 * The WebSocket's address. Same origin by default, so in production it goes to the process that
 * served the page. NEXT_PUBLIC_API_ORIGIN points it elsewhere, for `next dev` (see README).
 */
function socketUrl(): string {
  const origin = process.env.NEXT_PUBLIC_API_ORIGIN ?? window.location.origin;
  const url = new URL("/api/live/ws", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

/**
 * Subscribes to the live feed. Reconnects after a drop, waiting 1 s, then 2 s, up to 10 s; the
 * hello on reconnect brings the history back, so nothing is stitched together by hand.
 */
export function useLive(): LiveState {
  const [state, setState] = useState<LiveState>({ link: "connecting", status: null, points: [] });

  useEffect(() => {
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    let stopped = false;

    const connect = () => {
      setState((s) => ({ ...s, link: "connecting" }));
      socket = new WebSocket(socketUrl());
      socket.onopen = () => {
        delay = 1000;
        setState((s) => ({ ...s, link: "open" }));
      };
      socket.onmessage = (event: MessageEvent<string>) => {
        const message = JSON.parse(event.data) as Message;
        setState((s) => applyMessage(s, message));
      };
      socket.onclose = () => {
        if (stopped) return;
        setState((s) => ({ ...s, link: "closed" }));
        retry = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 10_000);
      };
    };

    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      socket?.close();
    };
  }, []);

  return state;
}
```

- **`applyMessage` is pure**, so it is tested without a WebSocket:
  - `hello` **replaces** the points, so a reconnect brings the full history without stitching
    old and new together by hand;
  - `point` appends;
  - `status` changes only the status.
- **`HISTORY_SIZE = 300`** caps memory, however long the tab stays open (concept 6). It matches
  the API's own history.
- **`useLive`** opens the WebSocket in a `useEffect` and closes it in the cleanup.
  - **Reconnects** wait 1 s, then 2, 4, 8, and at most 10 s: **exponential backoff**. If the API
    is down, hundreds of open tabs don't hammer it every second.
  - **`link` is separate from `status`.** "I can't reach the dashboard API" and "the API can't
    reach the database" are different problems with different fixes. The header names the
    right one.
- **In development, React runs every effect twice** (Strict Mode), to catch effects that don't
  clean up. The first WebSocket is closed before it opens, and the browser logs a warning about
  it. That is expected, and doesn't happen in the production build.

### File 15: `dashboard-web/lib/api.ts`

```ts
import type { ConsoleResult } from "@kvdb/dashboard-api";

/**
 * Runs one command line through the dashboard API. Always resolves: a failure to reach the API
 * comes back as an error result too, so the console has one shape to show.
 *
 * The body is JSON (Content-Type application/json). That is part of the defence against other
 * websites (ADR-0011): a page on another site can only send JSON here after a CORS preflight,
 * which this API never approves.
 */
export async function runCommand(line: string): Promise<ConsoleResult> {
  try {
    const response = await fetch("/api/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ line }),
    });
    const body = (await response.json()) as ConsoleResult | { error: string; message?: string };
    if ("ok" in body) return body;
    // Fastify's own errors (validation, 403, 413) have no `ok`: the command was not run.
    return { ok: false, error: body.message ?? body.error, sent: "no", status: 400 };
  } catch (error) {
    return {
      ok: false,
      error: `dashboard API unreachable: ${(error as Error).message}`,
      sent: "maybe",
      status: 502,
    };
  }
}
```

- **`Content-Type: application/json`** is what keeps the defence of `app.ts` from getting in our
  own way. Our page sends JSON from the same origin, so no preflight is needed, and the API
  accepts it.
- **Every outcome comes back as a `ConsoleResult`**, so the console has a single shape to
  display:
  - Fastify's own errors (schema, 403, 413) have no `ok` field. They are turned into "not run".
  - A `fetch` that throws means the API itself is unreachable: "maybe sent".

### File 16: `dashboard-web/lib/commands.ts`

```ts
/**
 * The server's commands, for the console's highlighting and completion (the server's own list
 * is in packages/server/src/commands.ts). QUIT is left out: the dashboard refuses it.
 */
export const COMMANDS = [
  "PING",
  "GET",
  "SET",
  "DEL",
  "EXISTS",
  "STATS",
  "COMPACT",
  "METRICS",
] as const;

/** Splits what was typed into the lines to run: blank lines skipped, order kept. */
export function commandLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * Command history, as a shell keeps it: Up goes back, Down comes forward, and coming forward past
 * the newest entry gives back what was being typed before Up was first pressed.
 */
export class History {
  readonly #entries: string[] = [];
  readonly #limit: number;
  /** Position while browsing: entries.length means "not browsing". */
  #cursor = 0;
  #draft = "";

  constructor(limit = 100) {
    this.#limit = limit;
  }

  /** Records a line that was run (repeats of the previous line are kept once). */
  add(line: string): void {
    if (this.#entries.at(-1) !== line) this.#entries.push(line);
    if (this.#entries.length > this.#limit) this.#entries.shift();
    this.#cursor = this.#entries.length;
    this.#draft = "";
  }

  /** The older entry, or undefined at the oldest. `current` is what the editor holds now. */
  back(current: string): string | undefined {
    if (this.#cursor === 0) return undefined;
    if (this.#cursor === this.#entries.length) this.#draft = current;
    this.#cursor--;
    return this.#entries[this.#cursor];
  }

  /** The newer entry; past the newest, the draft. Undefined when not browsing. */
  forward(): string | undefined {
    if (this.#cursor >= this.#entries.length) return undefined;
    this.#cursor++;
    return this.#cursor === this.#entries.length ? this.#draft : this.#entries[this.#cursor];
  }
}
```

- **`COMMANDS`** is a short list for highlighting and completion. It is a copy of the server's
  list, which is a small duplication. Importing `@kvdb/cli` into the browser instead would pull
  in Node's `net` and `readline`.
- **`commandLines`**: Shift+Enter makes several lines, and each line is one command, run in
  order. Blank lines are skipped.
- **`History`** behaves like a shell's:
  - Up goes back, and Down comes forward.
  - The line you were typing before pressing Up (the **draft**) comes back when you go forward
    past the newest entry.
  - Repeating the same command twice records it once, and the list is capped at 100.

### File 17: `dashboard-web/components/Card.tsx`, `StatusBadge.tsx`, `Header.tsx`

```tsx
import type { ReactNode } from "react";

/** The panel every section sits in: surface colour, hairline border, a title and an aside. */
export function Card(props: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-lg border border-line bg-surface p-4">
      <div className="mb-3 flex items-baseline justify-between gap-4">
        <h2 className="text-sm font-semibold">{props.title}</h2>
        {props.aside !== undefined && <div className="text-xs text-ink-2">{props.aside}</div>}
      </div>
      {props.children}
    </section>
  );
}
```

```tsx
/**
 * A state shown as icon + label, never colour alone: the icon's shape differs per state
 * (filled dot, hollow ring, cross), so the badge reads the same without colour vision.
 */
export type State = "good" | "pending" | "critical";

const ICON: Record<State, { glyph: string; color: string }> = {
  good: { glyph: "●", color: "text-good" },
  pending: { glyph: "○", color: "text-warning" },
  critical: { glyph: "✕", color: "text-critical" },
};

export function StatusBadge(props: { state: State; label: string }) {
  const icon = ICON[props.state];
  return (
    <span className="inline-flex items-center gap-1.5 text-sm">
      <span aria-hidden className={icon.color}>
        {icon.glyph}
      </span>
      <span>{props.label}</span>
    </span>
  );
}
```

**Icon + label, never colour alone.** About 1 in 12 men has some colour vision deficiency, and a
green dot and a red dot can look identical to them. Each state has its own **shape** (●, ○, ✕)
and words. The colour helps but isn't needed.

```tsx
import type { LivePoint, ServerStatus } from "@kvdb/dashboard-api";
import { formatUptime } from "../lib/format";
import type { Link } from "../lib/live";
import { StatusBadge } from "./StatusBadge";

/**
 * Two links can fail, and the header says which: page → dashboard API (the WebSocket), and
 * dashboard API → database server (`status`, from the poller).
 */
export function Header(props: {
  link: Link;
  status: ServerStatus | null;
  latest: LivePoint | undefined;
}) {
  const { link, status, latest } = props;
  let badge;
  if (link !== "open" || status === null) {
    badge =
      link === "closed" ? (
        <StatusBadge state="critical" label="Dashboard API unreachable, retrying" />
      ) : (
        <StatusBadge state="pending" label="Connecting to the dashboard API" />
      );
  } else if (status.connected) {
    badge = <StatusBadge state="good" label={`Connected to ${status.address}`} />;
  } else {
    badge = <StatusBadge state="critical" label={`${status.address} down: ${status.error}`} />;
  }

  return (
    <header className="flex flex-wrap items-baseline justify-between gap-3">
      <h1 className="text-xl font-semibold">kvdb</h1>
      <div className="flex flex-wrap items-baseline gap-4">
        {badge}
        {status?.connected === true && latest !== undefined && (
          <span className="text-sm text-ink-2">up {formatUptime(latest.uptimeSeconds)}</span>
        )}
      </div>
    </header>
  );
}
```

The header shows one of four messages, from the two links of `lib/live.ts`:

- connecting to the dashboard API;
- API unreachable, retrying;
- connected to the database, with its address;
- the database is down, with the error.

Uptime is shown only while connected. An uptime from before a disconnect would be stale.

### File 18: `dashboard-web/components/Tiles.tsx`

```tsx
import type { LivePoint } from "@kvdb/dashboard-api";
import { NO_VALUE, formatBytes, formatCount, formatMicros, formatPercent } from "../lib/format";

/** A headline number: label, value, and one line of context. */
function Tile(props: { label: string; value: string; detail: string }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <div className="text-xs text-ink-2">{props.label}</div>
      <div className="mt-1 text-2xl font-semibold">{props.value}</div>
      <div className="mt-1 text-xs text-ink-2">{props.detail}</div>
    </div>
  );
}

/** The KPI row: what is happening right now, one number each. */
export function Tiles(props: { latest: LivePoint | undefined }) {
  const p = props.latest;
  const window = p === undefined ? "" : `last ${Math.round(p.windowSeconds)} s`;
  return (
    <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
      <Tile
        label="Commands / s"
        value={p ? formatCount(p.opsPerSecond) : NO_VALUE}
        detail={p ? `${formatCount(p.errorsPerSecond)} errors / s` : NO_VALUE}
      />
      <Tile
        label="p99 latency"
        value={p ? formatMicros(p.latency.p99) : NO_VALUE}
        detail={p ? `p50 ${formatMicros(p.latency.p50)}, ${window}` : NO_VALUE}
      />
      <Tile
        label="Connections"
        value={p ? formatCount(p.connections) : NO_VALUE}
        detail="open now"
      />
      <Tile label="Keys" value={p ? formatCount(p.keys) : NO_VALUE} detail="live in the index" />
      <Tile
        label="On disk"
        value={p ? formatBytes(p.totalBytes) : NO_VALUE}
        detail={p ? `${formatPercent(p.liveBytes, p.totalBytes)} live` : NO_VALUE}
      />
      <Tile
        label="Writes per commit"
        value={p?.writesPerCommit != null ? p.writesPerCommit.toFixed(1) : NO_VALUE}
        detail={p ? `${formatCount(p.commitsPerSecond)} commits / s, ${window}` : NO_VALUE}
      />
    </div>
  );
}
```

A single current value is a **stat tile**, not a chart: label, number, one line of context. The
context matters as much as the number:

- p99 comes with p50 and the window it covers ("last 10 s");
- disk size comes with the live percentage, which tells you whether compaction would help;
- writes per commit comes with commits per second.

### File 19: `dashboard-web/components/TimeChart.tsx` and `Charts.tsx`

```tsx
"use client";

import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  type TooltipContentProps,
  XAxis,
  YAxis,
} from "recharts";
import { formatClock } from "../lib/format";
import { Card } from "./Card";

export interface Series {
  key: string;
  label: string;
  /** A CSS colour, normally a categorical slot: "var(--series-1)". */
  color: string;
}

type Row = { at: number } & Record<string, number | null>;

/** A short stroke of the series colour: the key used in the legend and the tooltip. */
function LineKey(props: { color: string }) {
  return (
    <span
      aria-hidden
      className="inline-block h-0.5 w-3 rounded-full"
      style={{ background: props.color }}
    />
  );
}

/**
 * One line chart over time, as every chart on the page is drawn: one y axis, 2 px lines, no
 * dots, recessive grid, a legend of line keys, a crosshair tooltip listing every series at the
 * hovered time, and a table of the latest values (so nothing needs hovering to be read).
 */
export function TimeChart(props: {
  title: string;
  aside?: string;
  rows: Row[];
  series: Series[];
  format: (value: number) => string;
}) {
  const { rows, series, format } = props;

  const tooltip = ({ active, payload, label }: TooltipContentProps) => {
    if (active !== true || payload.length === 0) return null;
    return (
      <div className="rounded-md border border-line bg-surface px-3 py-2 text-xs shadow-sm">
        <div className="mb-1 text-ink-2">{formatClock(Number(label))}</div>
        {series.map((s) => {
          const value = payload.find((item) => item.dataKey === s.key)?.value;
          return (
            <div key={s.key} className="flex items-center gap-2">
              <LineKey color={s.color} />
              <span className="font-semibold">
                {typeof value === "number" ? format(value) : "—"}
              </span>
              <span className="text-ink-2">{s.label}</span>
            </div>
          );
        })}
      </div>
    );
  };

  const latest = rows.slice(-10).reverse();

  return (
    <Card title={props.title} aside={props.aside}>
      <div className="mb-2 flex flex-wrap gap-4 text-xs text-ink-2">
        {series.map((s) => (
          <span key={s.key} className="inline-flex items-center gap-1.5">
            <LineKey color={s.color} />
            {s.label}
          </span>
        ))}
      </div>
      <div className="h-56">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={rows} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
            <CartesianGrid vertical={false} stroke="var(--grid)" />
            <XAxis
              dataKey="at"
              type="number"
              scale="time"
              domain={["dataMin", "dataMax"]}
              tickFormatter={formatClock}
              tick={{ fill: "var(--ink-2)", fontSize: 11 }}
              stroke="var(--axis)"
              minTickGap={40}
            />
            <YAxis
              tickFormatter={format}
              tick={{ fill: "var(--ink-2)", fontSize: 11 }}
              stroke="var(--axis)"
              width={76}
              allowDecimals={false}
            />
            <Tooltip
              content={tooltip}
              cursor={{ stroke: "var(--axis)", strokeWidth: 1 }}
              isAnimationActive={false}
            />
            {series.map((s) => (
              <Line
                key={s.key}
                dataKey={s.key}
                name={s.label}
                stroke={s.color}
                strokeWidth={2}
                dot={false}
                activeDot={{ r: 4, stroke: "var(--surface)", strokeWidth: 2 }}
                isAnimationActive={false}
                connectNulls={false}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
      <details className="mt-2 text-xs">
        <summary className="cursor-pointer text-ink-2">Table (latest 10)</summary>
        <table className="mt-2 w-full tabular-nums">
          <thead className="text-ink-2">
            <tr>
              <th className="text-left font-normal">Time</th>
              {series.map((s) => (
                <th key={s.key} className="text-right font-normal">
                  {s.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {latest.map((row) => (
              <tr key={row.at}>
                <td>{formatClock(row.at)}</td>
                {series.map((s) => {
                  const value = row[s.key];
                  return (
                    <td key={s.key} className="text-right">
                      {typeof value === "number" ? format(value) : "—"}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </Card>
  );
}
```

All three charts are drawn by this one component, so they all follow the same rules:

- **One y axis per chart.** Commands per second, microseconds and bytes are different units.
  Putting two on one chart with two scales (a "dual axis") lets the reader see correlations that
  are only an artefact of how each axis was scaled. So: three charts.
- **2 px lines, no dots, light horizontal grid only.** The data is the ink; the frame recedes.
- **The legend uses short line strokes** (the same mark as the data), above the plot.
- **The tooltip follows a vertical crosshair** that snaps to the nearest second, and lists
  **every** series at that moment. You aim at a time, not at a 2-pixel line. Values come first in
  bold, names after: by the time you hover, you know the series and want the number.
- **"Table (latest 10)"** under each chart. Everything a tooltip shows is also readable without
  a mouse, for keyboards, screen readers, and anyone who wants exact numbers.
- **`isAnimationActive={false}`**: a chart that animates every second never settles.
- **`connectNulls={false}`**: gaps stay gaps (File 13).
- **`scale="time"`, `domain={["dataMin", "dataMax"]}`**: the x axis is real time, so a missing
  second (a slow poll) shows as a wider step, not a squeezed one.
- **Y axis `width={76}`.** It was 64 at first, and "781.3 KiB" wrapped onto two lines with the
  top one cut off. The journal's screenshot showed it, which is the reason to look at the result
  and not only at the tests.

```tsx
"use client";

import type { LivePoint } from "@kvdb/dashboard-api";
import { formatBytes, formatCount, formatMicros } from "../lib/format";
import { latencyRows, opsRows, trafficRows } from "../lib/series";
import { TimeChart } from "./TimeChart";

/**
 * The three charts over the last 5 minutes. Each has one y axis: ops, latency and bytes are
 * different units, so they are three charts, never one chart with two scales.
 */
export function Charts(props: { points: readonly LivePoint[] }) {
  const { points } = props;
  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <TimeChart
        title="Commands per second"
        aside="by command, METRICS excluded"
        rows={opsRows(points)}
        series={[
          { key: "GET", label: "GET", color: "var(--series-1)" },
          { key: "SET", label: "SET", color: "var(--series-2)" },
          { key: "DEL", label: "DEL", color: "var(--series-3)" },
          { key: "Other", label: "Other", color: "var(--series-4)" },
        ]}
        format={formatCount}
      />
      <TimeChart
        title="Latency"
        aside="over the last 10 s"
        rows={latencyRows(points)}
        series={[
          { key: "p50", label: "p50", color: "var(--series-1)" },
          { key: "p99", label: "p99", color: "var(--series-2)" },
        ]}
        format={formatMicros}
      />
      <TimeChart
        title="Network"
        aside="bytes per second"
        rows={trafficRows(points)}
        series={[
          { key: "in", label: "In", color: "var(--series-1)" },
          { key: "out", label: "Out", color: "var(--series-2)" },
        ]}
        format={formatBytes}
      />
    </div>
  );
}
```

### File 20: `dashboard-web/components/Segments.tsx`

```tsx
"use client";

import { useState } from "react";
import type { LivePoint } from "@kvdb/dashboard-api";
import { runCommand } from "../lib/api";
import { formatBytes, formatPercent } from "../lib/format";
import { Card } from "./Card";

type Outcome = { state: "idle" } | { state: "running" } | { state: "done"; text: string };

/** The result COMPACT sends back (Stage 4), shown after the button is pressed. */
interface CompactionResult {
  segmentsCompacted: number;
  bytesBefore: number;
  bytesAfter: number;
}

/**
 * The engine's segment files: size, and how much of each is still live (dead bytes are
 * overwritten or deleted records that compaction would reclaim). The Compact button runs COMPACT
 * through the same console endpoint as a typed command.
 */
export function Segments(props: { latest: LivePoint | undefined }) {
  const [outcome, setOutcome] = useState<Outcome>({ state: "idle" });
  const segments = props.latest?.segments ?? [];
  const largest = Math.max(1, ...segments.map((s) => s.bytes));

  async function compact() {
    setOutcome({ state: "running" });
    const result = await runCommand("COMPACT");
    if (!result.ok) {
      setOutcome({ state: "done", text: `Failed: ${result.error}` });
    } else if (result.reply.kind === "error") {
      setOutcome({ state: "done", text: result.reply.display });
    } else {
      const r = JSON.parse(result.reply.display) as CompactionResult;
      setOutcome({
        state: "done",
        text:
          r.segmentsCompacted === 0
            ? "Nothing to compact: only the active segment exists."
            : `Compacted ${r.segmentsCompacted} segment(s): ${formatBytes(r.bytesBefore)} → ${formatBytes(r.bytesAfter)}`,
      });
    }
  }

  return (
    <Card
      title="Segments"
      aside={
        <button
          type="button"
          onClick={() => void compact()}
          disabled={outcome.state === "running" || props.latest === undefined}
          className="rounded-md border border-line px-3 py-1 text-xs font-medium text-ink hover:bg-grid disabled:opacity-50"
        >
          {outcome.state === "running" ? "Compacting…" : "Compact"}
        </button>
      }
    >
      <div className="mb-2 flex gap-4 text-xs text-ink-2">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-sm bg-series-1" />
          Live
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-sm bg-dead" />
          Dead
        </span>
      </div>
      <table className="w-full text-sm tabular-nums">
        <thead className="text-xs text-ink-2">
          <tr>
            <th className="text-left font-normal">Segment</th>
            <th className="text-right font-normal">Size</th>
            <th className="text-right font-normal">Live</th>
            <th className="w-1/2 font-normal" />
          </tr>
        </thead>
        <tbody>
          {segments.map((s) => {
            const live = (s.liveBytes / largest) * 100;
            const dead = ((s.bytes - s.liveBytes) / largest) * 100;
            return (
              <tr key={s.id}>
                <td className="py-1">
                  {s.id}
                  {s.active && <span className="ml-2 text-xs text-ink-2">active</span>}
                </td>
                <td className="text-right">{formatBytes(s.bytes)}</td>
                <td className="text-right">{formatPercent(s.liveBytes, s.bytes)}</td>
                <td className="pl-4">
                  {/* Live then dead, scaled to the largest segment, with a 2 px gap between. */}
                  <div className="flex h-2.5 gap-0.5" title={`${formatBytes(s.liveBytes)} live`}>
                    {live > 0 && (
                      <div className="rounded-sm bg-series-1" style={{ width: `${live}%` }} />
                    )}
                    {dead > 0 && (
                      <div className="rounded-sm bg-dead" style={{ width: `${dead}%` }} />
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {segments.length === 0 && <p className="text-sm text-ink-2">No data yet.</p>}
      {outcome.state === "done" && <p className="mt-3 text-xs text-ink-2">{outcome.text}</p>}
    </Card>
  );
}
```

- **One row per segment file:** its size, its live percentage, and a bar. The bars are scaled to
  the **largest** segment, so their lengths are comparable between rows. Live is blue, dead is
  grey, with a 2 px gap between them.
- **Compact** runs `COMPACT` through the same `/api/command` as the console, so it goes through
  the same defences and there's no second code path.
- The reply is the engine's `CompactionResult` as JSON (Stage 4), shown as a sentence:
  - "Compacted 3 segment(s): 120 MiB → 2 MiB";
  - or "Nothing to compact: only the active segment exists". Compaction never touches the
    segment being written (Stage 4), so a database with a single segment has nothing to compact,
    however dead it is.

### File 21: `dashboard-web/components/Console.tsx`

```tsx
"use client";

import Editor, { type Monaco, type OnMount, loader } from "@monaco-editor/react";
import type { ConsoleResult } from "@kvdb/dashboard-api";
import type * as MonacoApi from "monaco-editor";
import { useEffect, useRef, useState } from "react";
import { runCommand } from "../lib/api";
import { COMMANDS, History, commandLines } from "../lib/commands";
import { Card } from "./Card";

// Load the editor from this site (public/monaco, copied by scripts/copy-monaco.mjs), never from
// a CDN: no third-party script on a page that can run database commands (ADR-0011).
loader.config({ paths: { vs: "/monaco/vs" } });

interface Entry {
  id: number;
  input: string;
  result: ConsoleResult | "running";
}

/** A minimal language for the editor: the command word highlighted, quoted strings coloured. */
function registerLanguage(monaco: Monaco): void {
  if (monaco.languages.getLanguages().some((l: { id: string }) => l.id === "kvdb")) return;
  monaco.languages.register({ id: "kvdb" });
  monaco.languages.setMonarchTokensProvider("kvdb", {
    ignoreCase: true,
    keywords: [...COMMANDS],
    tokenizer: {
      root: [
        [/^\s*[a-z]+/, { cases: { "@keywords": "keyword", "@default": "identifier" } }],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'[^']*'/, "string"],
      ],
    },
  });
  monaco.languages.registerCompletionItemProvider("kvdb", {
    provideCompletionItems: (model: MonacoApi.editor.ITextModel, position: MonacoApi.Position) => {
      const word = model.getWordUntilPosition(position);
      const before = model.getLineContent(position.lineNumber).slice(0, word.startColumn - 1);
      if (before.trim() !== "") return { suggestions: [] }; // commands only as the first word
      const range = {
        startLineNumber: position.lineNumber,
        endLineNumber: position.lineNumber,
        startColumn: word.startColumn,
        endColumn: word.endColumn,
      };
      return {
        suggestions: COMMANDS.map((name) => ({
          label: name,
          kind: monaco.languages.CompletionItemKind.Keyword,
          insertText: name,
          range,
        })),
      };
    },
  });
}

/**
 * Editor themes: Monaco's own, with the background set to the card's surface colour
 * (globals.css), so the editor sits in the page instead of on a grey box.
 */
function defineThemes(monaco: Monaco): void {
  monaco.editor.defineTheme("kvdb-light", {
    base: "vs",
    inherit: true,
    rules: [],
    colors: { "editor.background": "#ffffff" },
  });
  monaco.editor.defineTheme("kvdb-dark", {
    base: "vs-dark",
    inherit: true,
    rules: [],
    colors: { "editor.background": "#191919" },
  });
}

/** Follows the system's light or dark setting, as the rest of the page does. */
function useEditorTheme(): string {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    setDark(query.matches);
    const onChange = (event: MediaQueryListEvent) => setDark(event.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return dark ? "kvdb-dark" : "kvdb-light";
}

/**
 * The command console. Enter runs (Shift+Enter adds a line; each line is one command, run in
 * order), Up and Down walk the history. Replies are shown as kvdb-cli shows them: labelled, with
 * unprintable bytes escaped. React puts them in the page as text, never as HTML.
 */
export function Console() {
  const theme = useEditorTheme();
  const [entries, setEntries] = useState<Entry[]>([]);
  const history = useRef(new History());
  const nextId = useRef(0);
  const log = useRef<HTMLDivElement>(null);

  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight });
  }, [entries]);

  async function run(text: string): Promise<void> {
    for (const line of commandLines(text)) {
      history.current.add(line);
      const id = nextId.current++;
      setEntries((all) => [...all, { id, input: line, result: "running" }]);
      const result = await runCommand(line);
      setEntries((all) => all.map((e) => (e.id === id ? { ...e, result } : e)));
      // The API or the server is unreachable: the next lines would fail the same way.
      if (!result.ok && result.status === 502) break;
    }
  }

  const onMount: OnMount = (editor, monaco) => {
    registerLanguage(monaco);
    const model = editor.getModel();
    if (model) monaco.editor.setModelLanguage(model, "kvdb");
    editor.focus();

    const setText = (text: string) => {
      editor.setValue(text);
      const last = editor.getModel()?.getLineCount() ?? 1;
      editor.setPosition({
        lineNumber: last,
        column: editor.getModel()?.getLineMaxColumn(last) ?? 1,
      });
    };
    // Every key binding waits while the completion list is open: there Enter and the arrows
    // belong to the list.
    const precondition = "!suggestWidgetVisible";
    editor.addAction({
      id: "kvdb.run",
      label: "Run",
      keybindings: [monaco.KeyCode.Enter],
      precondition,
      run: () => {
        const text = editor.getValue();
        if (commandLines(text).length === 0) return;
        editor.setValue("");
        void run(text);
      },
    });
    editor.addAction({
      id: "kvdb.historyBack",
      label: "Previous command",
      keybindings: [monaco.KeyCode.UpArrow],
      precondition,
      run: () => {
        if ((editor.getPosition()?.lineNumber ?? 1) > 1) {
          editor.trigger("keyboard", "cursorUp", null);
          return;
        }
        const previous = history.current.back(editor.getValue());
        if (previous !== undefined) setText(previous);
      },
    });
    editor.addAction({
      id: "kvdb.historyForward",
      label: "Next command",
      keybindings: [monaco.KeyCode.DownArrow],
      precondition,
      run: () => {
        const line = editor.getPosition()?.lineNumber ?? 1;
        if (line < (editor.getModel()?.getLineCount() ?? 1)) {
          editor.trigger("keyboard", "cursorDown", null);
          return;
        }
        const next = history.current.forward();
        if (next !== undefined) setText(next);
      },
    });
  };

  return (
    <Card
      title="Console"
      aside={
        <button type="button" onClick={() => setEntries([])} className="hover:text-ink">
          Clear
        </button>
      }
    >
      <div
        ref={log}
        className="mb-3 h-64 overflow-auto rounded-md border border-line p-3 font-mono text-xs"
        aria-live="polite"
      >
        {entries.length === 0 && (
          <p className="text-ink-2">
            Type a command, for example SET greeting &quot;hello world&quot;, and press Enter.
          </p>
        )}
        {entries.map((entry) => (
          <div key={entry.id} className="mb-2">
            <div className="text-ink-2">&gt; {entry.input}</div>
            <Reply result={entry.result} />
          </div>
        ))}
      </div>
      <div className="overflow-hidden rounded-md border border-line">
        <Editor
          height="72px"
          defaultLanguage="plaintext"
          theme={theme}
          beforeMount={defineThemes}
          onMount={onMount}
          loading={<div className="p-2 text-xs text-ink-2">Loading editor…</div>}
          options={{
            minimap: { enabled: false },
            lineNumbers: "off",
            glyphMargin: false,
            folding: false,
            lineDecorationsWidth: 8,
            scrollBeyondLastLine: false,
            renderLineHighlight: "none",
            overviewRulerLanes: 0,
            wordWrap: "on",
            fontSize: 13,
            automaticLayout: true,
            ariaLabel: "Command input",
          }}
        />
      </div>
      <p className="mt-2 text-xs text-ink-2">Enter runs · Shift+Enter new line · ↑ ↓ history</p>
    </Card>
  );
}

function Reply(props: { result: Entry["result"] }) {
  const { result } = props;
  if (result === "running") return <div className="text-ink-2">…</div>;
  if (!result.ok) {
    const note =
      result.sent === "maybe" ? " (it may have reached the server: check before retrying)" : "";
    return (
      <div>
        <span aria-hidden className="text-critical">
          ✕{" "}
        </span>
        {result.error}
        <span className="text-ink-2">{note}</span>
      </div>
    );
  }
  if (result.reply.kind === "error") {
    return (
      <div>
        <span aria-hidden className="text-critical">
          ✕{" "}
        </span>
        {result.reply.display}
      </div>
    );
  }
  return <pre className="whitespace-pre-wrap break-all">{result.reply.display}</pre>;
}
```

- **`loader.config({ paths: { vs: "/monaco/vs" } })`**: the editor comes from our own files
  (File 9).
- **`registerLanguage`** teaches Monaco a tiny language with a **Monarch** tokenizer (Monaco's
  syntax-colouring rules, written as regular expressions):
  - the first word of a line is a keyword if it's a known command;
  - quoted strings are strings.

  The completion provider suggests commands only for the first word: after `SET`, the next word
  is your key, not a command.

- **Key bindings with `precondition: "!suggestWidgetVisible"`.** When the completion list is
  open, Enter must pick the suggestion and Up and Down must move through it. Without the
  precondition, typing `GE`, seeing `GET` suggested and pressing Enter would run `GE`.
- **Up and Down only walk the history from the first and last line.** Inside a multi-line input
  they move the cursor as usual (`editor.trigger("keyboard", "cursorUp")`).
- **Themes:** Monaco's own light and dark themes, with the background set to the card's surface
  colour, so the editor doesn't sit on a grey box. The theme follows the system setting.
- **Replies are rendered by React as text.** A value containing `<script>` is shown as those
  characters, never interpreted as HTML: React escapes text by default. On top of that, the
  server-side display already escapes unprintable bytes. The page never uses
  `dangerouslySetInnerHTML`.
- **A run stops at the first 502.** If the API or the database is unreachable, the following
  lines would fail the same way.

### Part 3: repository changes

- **`eslint.config.js`**:
  - TypeScript rules now apply to `**/*.{ts,tsx}`, so the components are linted, including
    `no-floating-promises`. That is why the code says `void run(text)` and
    `onClick={() => void compact()}`: the promise is deliberately not awaited, and the code says
    so.
  - Generated files are ignored: `out/`, `.next/`, `next-env.d.ts`, `public/monaco/`.
- **`.prettierignore`**: the same generated files. A pattern with a slash in the middle is
  relative to the ignore file, so the copied editor needs `**/public/monaco`; `public/monaco`
  matched nothing, and Prettier complained about three of Monaco's files.
- **CI** gains a `pnpm build` step after the tests. This compiles every package and runs
  `next build`, so a page that type-checks but doesn't export fails the build.
- **`scripts/build-journal-pdf.mjs`** inlines local images as data URIs, so the screenshots above
  appear in the PDF. The page is loaded with `setContent`, which has no base URL for relative
  paths.

### The tests

The whole project now has **265 tests** in 23 files, all passing. 39 of them are new:

- **`dashboard-api/test/live.test.ts`** (10): pure, no network.
- **`dashboard-api/test/app.test.ts`** (13): a real engine and a real server (port 0) in the
  test's process, and the app driven through Fastify's `inject` (no port at all).
- **`dashboard-web/test/format.test.ts`** and **`series.test.ts`** (16): the page's pure helpers.

```ts
import type { MetricsReport } from "@kvdb/server";
import { describe, expect, it } from "vitest";
import { LiveTracker, addBuckets, bucketPercentile, subtractBuckets } from "../src/live.js";

type Buckets = Array<[number, number]>;

/** A METRICS report with only the fields that matter here. */
function report(options: {
  uptime: number;
  accepted?: number;
  commands?: Record<string, { calls: number; errors?: number; buckets?: Buckets; max?: number }>;
  bytes?: [number, number];
  commits?: [number, number];
}): MetricsReport {
  const commands: MetricsReport["commands"] = {};
  for (const [name, c] of Object.entries(options.commands ?? {})) {
    commands[name] = {
      calls: c.calls,
      errors: c.errors ?? 0,
      latency: {
        count: c.calls,
        mean: 0,
        p50: 0,
        p90: 0,
        p99: 0,
        p999: 0,
        max: c.max ?? 0,
        buckets: c.buckets ?? [],
      },
    };
  }
  return {
    uptimeSeconds: options.uptime,
    connections: { open: 1, accepted: options.accepted ?? 1 },
    bytes: { received: options.bytes?.[0] ?? 0, sent: options.bytes?.[1] ?? 0 },
    protocolErrors: 0,
    commands,
    engine: {
      keys: 3,
      totalBytes: 100,
      liveBytes: 60,
      segments: [],
      commits: { batches: options.commits?.[0] ?? 0, writes: options.commits?.[1] ?? 0 },
    },
  };
}

describe("bucket arithmetic", () => {
  it("subtracts an older snapshot, keeping only what happened in between", () => {
    expect(
      subtractBuckets(
        [
          [10, 5],
          [20, 7],
          [30, 1],
        ],
        [
          [10, 5],
          [20, 3],
        ],
      ),
    ).toEqual([
      [20, 4],
      [30, 1],
    ]);
    expect(subtractBuckets([[10, 2]], undefined)).toEqual([[10, 2]]);
  });

  it("adds lists together in edge order", () => {
    expect(
      addBuckets([
        [
          [20, 1],
          [5, 2],
        ],
        [[20, 3]],
      ]),
    ).toEqual([
      [5, 2],
      [20, 4],
    ]);
  });

  it("reads percentiles as bucket upper edges, and the max for the open last bucket", () => {
    const buckets: Buckets = [
      [10, 98],
      [100, 1],
      [Number.MAX_VALUE, 1],
    ];
    expect(bucketPercentile(buckets, 50, 5e7)).toBe(10);
    expect(bucketPercentile(buckets, 99, 5e7)).toBe(100);
    expect(bucketPercentile(buckets, 100, 5e7)).toBe(5e7);
    expect(bucketPercentile([], 50, 1)).toBeNull();
  });
});

describe("LiveTracker", () => {
  it("turns totals into per-second rates", () => {
    const t = new LiveTracker();
    t.add({
      at: 0,
      metrics: report({ uptime: 10, commands: { GET: { calls: 100 } }, bytes: [1000, 5000] }),
    });
    const p = t.add({
      at: 2000,
      metrics: report({
        uptime: 12,
        commands: { GET: { calls: 300, errors: 4 }, SET: { calls: 50 } },
        bytes: [3000, 9000],
      }),
    });
    expect(p.opsByCommand).toEqual({ GET: 100, SET: 25 });
    expect(p.opsPerSecond).toBe(125);
    expect(p.errorsPerSecond).toBe(2);
    expect(p.bytesInPerSecond).toBe(1000);
    expect(p.bytesOutPerSecond).toBe(2000);
  });

  it("leaves the dashboard's own METRICS calls out of everything", () => {
    const t = new LiveTracker();
    t.add({ at: 0, metrics: report({ uptime: 1, commands: { METRICS: { calls: 1 } } }) });
    const p = t.add({
      at: 1000,
      metrics: report({ uptime: 2, commands: { METRICS: { calls: 2 } } }),
    });
    expect(p.opsPerSecond).toBe(0);
    expect(p.opsByCommand).toEqual({});
    expect(p.latency.count).toBe(0);
  });

  it("computes latency over the last window only, not since start", () => {
    const t = new LiveTracker(10);
    // An hour of fast requests...
    t.add({
      at: 0,
      metrics: report({ uptime: 3600, commands: { GET: { calls: 1e6, buckets: [[50, 1e6]] } } }),
    });
    // ...then 10 seconds of slow ones.
    const p = t.add({
      at: 10_000,
      metrics: report({
        uptime: 3610,
        commands: {
          GET: {
            calls: 1e6 + 1000,
            buckets: [
              [50, 1e6],
              [5000, 1000],
            ],
          },
        },
      }),
    });
    expect(p.latency).toEqual({ count: 1000, p50: 5000, p99: 5000 });
    expect(p.windowSeconds).toBe(10);
    // Since start, p99 would still say 50 µs: the slow window would be invisible.
  });

  it("slides the window forward as readings arrive", () => {
    const t = new LiveTracker(10);
    for (let s = 0; s <= 30; s++) {
      const p = t.add({
        at: s * 1000,
        metrics: report({
          uptime: s,
          commands: { GET: { calls: s * 10, buckets: [[50, s * 10]] } },
        }),
      });
      if (s >= 10) {
        expect(p.windowSeconds).toBe(10);
        expect(p.latency.count).toBe(100); // 10 seconds × 10 per second
      }
    }
  });

  it("starts over when the server restarts, instead of showing negative rates", () => {
    const t = new LiveTracker();
    t.add({
      at: 0,
      metrics: report({ uptime: 500, accepted: 9, commands: { GET: { calls: 5000 } } }),
    });
    const p = t.add({
      at: 1000,
      metrics: report({ uptime: 0, accepted: 1, commands: { GET: { calls: 3 } } }),
    });
    expect(p.opsPerSecond).toBe(0); // no previous reading since the restart: no rate yet
    const q = t.add({
      at: 2000,
      metrics: report({ uptime: 1, accepted: 1, commands: { GET: { calls: 13 } } }),
    });
    expect(q.opsPerSecond).toBe(10);
  });

  it("measures the window from the new server's zero after a restart", () => {
    // Rates alone can't show a missed restart (a negative difference is clamped to 0), but the
    // window's figures can: subtracted from the old server's totals, they come out wrong.
    const before = {
      uptime: 500,
      accepted: 9,
      commands: { GET: { calls: 5000, buckets: [[10, 5000]] as Buckets, max: 10 } },
      commits: [1000, 4000] as [number, number],
    };
    const after = {
      uptime: 0,
      accepted: 1,
      commands: { GET: { calls: 3, buckets: [[10, 3]] as Buckets, max: 10 } },
      commits: [2, 6] as [number, number],
    };
    const t = new LiveTracker();
    t.add({ at: 0, metrics: report(before) });
    const p = t.add({ at: 1000, metrics: report(after) });
    expect(p.latency.count).toBe(3); // the new server's 3 commands, not 3 − 5000
    expect(p.writesPerCommit).toBe(3); // 6 writes in 2 commits since the restart

    // A restart within the same second: uptime didn't go down, but the accepted count did.
    const u = new LiveTracker();
    u.add({ at: 0, metrics: report({ ...before, uptime: 0 }) });
    expect(u.add({ at: 500, metrics: report(after) }).latency.count).toBe(3);
  });

  it("reports group commits and the average batch over the window", () => {
    const t = new LiveTracker(10);
    t.add({ at: 0, metrics: report({ uptime: 1, commits: [100, 100] }) });
    const p = t.add({ at: 10_000, metrics: report({ uptime: 11, commits: [150, 500] }) });
    expect(p.commitsPerSecond).toBe(5);
    expect(p.writesPerCommit).toBe(8);
  });
});
```

- **"turns totals into per-second rates"** uses readings 2 s apart, so a rate that forgot to
  divide by the elapsed time would be off by 2×.
- **"measures the window from the new server's zero after a restart"** was added after a
  mutation check (below) showed that the first restart test could not fail.

```ts
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { KV } from "@kvdb/engine";
import { KVServer } from "@kvdb/server";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import type { LivePoint } from "../src/live.js";

const ORIGIN = "http://127.0.0.1:7380";
/** The headers a browser on the dashboard's own page sends. */
const OWN = { host: "127.0.0.1:7380", origin: ORIGIN };

describe("dashboard API", () => {
  let dir: string;
  let db: KV;
  let server: KVServer;
  let app: FastifyInstance;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "kvdb-dashboard-test-"));
    db = await KV.open(dir, { sync: "none" });
    server = await KVServer.start(db, { port: 0 });
    app = await buildApp({
      serverHost: "127.0.0.1",
      serverPort: server.port,
      allowedOrigins: [ORIGIN],
      pollIntervalMs: 20,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await server.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const command = (line: string, headers: Record<string, string> = OWN) =>
    app.inject({ method: "POST", url: "/api/command", headers, payload: { line } });

  describe("console", () => {
    it("runs commands with the CLI's quoting and display rules", async () => {
      const set = await command('SET greeting "hello world"');
      expect(set.statusCode).toBe(200);
      expect(set.json()).toMatchObject({ ok: true, command: "SET", reply: { display: "OK" } });

      const get = await command("GET greeting");
      expect(get.json().reply).toEqual({
        kind: "bulk",
        display: '"hello world"',
        base64: Buffer.from("hello world").toString("base64"),
      });
      expect((await command("GET nothing")).json().reply.display).toBe("(nil)");
      expect((await command("EXISTS greeting")).json().reply.display).toBe("(integer) 1");
    });

    it("shows binary values escaped, with the exact bytes alongside", async () => {
      await command('SET bin "\\x00\\xff\\x1b"');
      const reply = (await command("GET bin")).json().reply;
      expect(reply.display).toBe('"\\x00\\xff\\x1b"');
      expect(Buffer.from(reply.base64, "base64")).toEqual(Buffer.from([0, 0xff, 0x1b]));
    });

    it("returns error replies as replies, and bad input as 400", async () => {
      expect((await command('GET ""')).json().reply.display).toMatch(/^\(error\) INVALID_KEY/);
      const bad = await command('SET k "open');
      expect(bad.statusCode).toBe(400);
      expect(bad.json()).toMatchObject({ ok: false, sent: "no", error: 'unclosed " quote' });
      expect((await command("   ")).statusCode).toBe(400);
      expect((await command("quit")).json().error).toMatch(/QUIT/);
    });

    it("pretty-prints METRICS and STATS", async () => {
      expect((await command("STATS")).json().reply.display).toMatch(/^\{\n {2}"keys"/);
    });

    it("rejects a malformed body", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/command",
        headers: OWN,
        payload: { line: 5 },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe("defences (concept 4)", () => {
    it("refuses a request from another origin before running it", async () => {
      const res = await command("SET hacked 1", { host: OWN.host, origin: "https://evil.example" });
      expect(res.statusCode).toBe(403);
      expect(await db.get(Buffer.from("hacked"))).toBeUndefined();
    });

    it("refuses text/plain bodies, the kind a cross-site form can send without asking", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/command",
        headers: { ...OWN, "content-type": "text/plain" },
        payload: '{"line":"SET hacked 1"}',
      });
      expect(res.statusCode).toBe(415);
      expect(await db.get(Buffer.from("hacked"))).toBeUndefined();
    });

    it("refuses an unknown Host (DNS rebinding), even with no Origin", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/live",
        headers: { host: "evil.example:7380" },
      });
      expect(res.statusCode).toBe(403);
    });

    it("lets non-browser clients (no Origin header) in", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/health",
        headers: { host: OWN.host },
      });
      expect(res.statusCode).toBe(200);
    });

    it("refuses a WebSocket from another origin", async () => {
      await expect(
        app.injectWS("/api/live/ws", {
          headers: { host: OWN.host, origin: "https://evil.example" },
        }),
      ).rejects.toThrow();
    });
  });

  describe("live data", () => {
    it("reports the server as connected, with a growing history", async () => {
      await vi.waitUntil(async () => {
        const res = await app.inject({ method: "GET", url: "/api/live", headers: OWN });
        return res.json().history.length >= 3;
      });
      const live = (await app.inject({ method: "GET", url: "/api/live", headers: OWN })).json();
      expect(live.status).toEqual({ connected: true, address: `127.0.0.1:${server.port}` });
      expect(live.history.at(-1)).toMatchObject({ keys: 0, connections: 1 }); // the poller itself
    });

    it("pushes points over the WebSocket, starting with the history", async () => {
      const ws = await app.injectWS("/api/live/ws", { headers: OWN });
      const messages: Array<{ type: string; point?: LivePoint }> = [];
      ws.on("message", (data: Buffer) => messages.push(JSON.parse(data.toString())));
      await command("SET a 1");
      await vi.waitUntil(() => messages.some((m) => m.type === "point" && m.point!.keys === 1));
      ws.terminate();
    });

    it("reports a server that is down, then recovers when it is back", async () => {
      const port = server.port;
      await server.close();
      await vi.waitUntil(async () => {
        const res = await app.inject({ method: "GET", url: "/api/health", headers: OWN });
        return res.json().server.connected === false;
      });
      const down = (await command("PING")).json();
      expect(down).toMatchObject({ ok: false, sent: "no" });

      server = await KVServer.start(db, { port });
      await vi.waitUntil(async () => {
        const res = await app.inject({ method: "GET", url: "/api/health", headers: OWN });
        return res.json().server.connected === true;
      });
      expect((await command("PING")).json().reply.display).toBe("PONG");
    });
  });
});
```

- **The defence tests are written as attacks.** Each sends exactly what a hostile page would
  make the browser send:
  - a foreign `Origin`;
  - a `text/plain` body;
  - a rebinding `Host`;
  - a cross-origin WebSocket handshake (`injectWS`).

  Each checks the refusal, **and** that the key was not set. A 403 that still ran the command
  would pass a status-only test.

- **"reports a server that is down, then recovers when it is back"** closes the real server,
  waits for the API to notice, checks that a console command reports "not sent", restarts the
  server on the same port, and waits for recovery. `vi.waitUntil` polls instead of sleeping a
  fixed time, so the test is as fast as the code allows.

```ts
import { describe, expect, it } from "vitest";
import {
  NO_VALUE,
  formatBytes,
  formatClock,
  formatCount,
  formatMicros,
  formatPercent,
  formatUptime,
} from "../lib/format";

describe("formatCount", () => {
  it("keeps small numbers, trims decimals, and abbreviates large ones", () => {
    expect(formatCount(0)).toBe("0");
    expect(formatCount(0.4)).toBe("0.4");
    expect(formatCount(12.345)).toBe("12.3");
    expect(formatCount(950.6)).toBe("951");
    expect(formatCount(1000)).toBe("1k");
    expect(formatCount(18_412)).toBe("18.4k");
    expect(formatCount(2_500_000)).toBe("2.5M");
    expect(formatCount(3e9)).toBe("3G");
  });
  it("shows no value for NaN and infinity", () => {
    expect(formatCount(Number.NaN)).toBe(NO_VALUE);
    expect(formatCount(Infinity)).toBe(NO_VALUE);
  });
});

describe("formatBytes", () => {
  it("uses binary units", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1 KiB");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(4 * 1024 * 1024)).toBe("4 MiB");
    expect(formatBytes(64.25 * 1024 ** 3)).toBe("64.3 GiB");
  });
});

describe("formatMicros", () => {
  it("picks µs, ms or s", () => {
    expect(formatMicros(830.4)).toBe("830 µs");
    expect(formatMicros(1250)).toBe("1.25 ms");
    expect(formatMicros(13_400)).toBe("13.4 ms");
    expect(formatMicros(2_100_000)).toBe("2.1 s");
  });
  it("shows no value when the window was empty", () => {
    expect(formatMicros(null)).toBe(NO_VALUE);
  });
});

describe("formatUptime", () => {
  it("shows the two largest units", () => {
    expect(formatUptime(42.9)).toBe("42s");
    expect(formatUptime(303)).toBe("5m 3s");
    expect(formatUptime(2 * 3600 + 5 * 60 + 9)).toBe("2h 5m");
    expect(formatUptime(3 * 86_400 + 4 * 3600)).toBe("3d 4h");
    expect(formatUptime(-1)).toBe(NO_VALUE);
  });
});

describe("formatPercent and formatClock", () => {
  it("rounds, and has no value for an empty whole", () => {
    expect(formatPercent(1, 3)).toBe("33%");
    expect(formatPercent(5, 0)).toBe(NO_VALUE);
  });
  it("pads the clock", () => {
    expect(formatClock(new Date(2026, 0, 1, 4, 3, 7).getTime())).toBe("04:03:07");
  });
});
```

```ts
import type { LivePoint } from "@kvdb/dashboard-api";
import { describe, expect, it } from "vitest";
import { applyMessage, HISTORY_SIZE, type LiveState } from "../lib/live";
import { History, commandLines } from "../lib/commands";
import { latencyRows, opsRows, trafficRows } from "../lib/series";

function point(at: number, overrides: Partial<LivePoint> = {}): LivePoint {
  return {
    at,
    uptimeSeconds: 10,
    opsPerSecond: 0,
    opsByCommand: {},
    errorsPerSecond: 0,
    bytesInPerSecond: 0,
    bytesOutPerSecond: 0,
    latency: { count: 0, p50: null, p99: null },
    latencyByCommand: {},
    windowSeconds: 10,
    connections: 1,
    keys: 0,
    totalBytes: 0,
    liveBytes: 0,
    segments: [],
    commitsPerSecond: 0,
    writesPerCommit: null,
    ...overrides,
  };
}

describe("chart rows", () => {
  it("keeps GET, SET and DEL and folds every other command into Other", () => {
    const rows = opsRows([
      point(1, { opsByCommand: { GET: 10, SET: 5, PING: 2, EXISTS: 1, UNKNOWN: 0.5 } }),
    ]);
    expect(rows).toEqual([{ at: 1, GET: 10, SET: 5, DEL: 0, Other: 3.5 }]);
  });

  it("keeps an empty latency window as null (a gap, not a zero)", () => {
    const rows = latencyRows([point(1), point(2, { latency: { count: 5, p50: 100, p99: 900 } })]);
    expect(rows).toEqual([
      { at: 1, p50: null, p99: null },
      { at: 2, p50: 100, p99: 900 },
    ]);
  });

  it("maps traffic in and out", () => {
    expect(trafficRows([point(1, { bytesInPerSecond: 7, bytesOutPerSecond: 9 })])).toEqual([
      { at: 1, in: 7, out: 9 },
    ]);
  });
});

describe("applyMessage", () => {
  const empty: LiveState = { link: "open", status: null, points: [] };
  const status = { connected: true as const, address: "127.0.0.1:7379" };

  it("hello replaces the points; point appends; status only changes the status", () => {
    let state = applyMessage(empty, { type: "hello", status, history: [point(1), point(2)] });
    expect(state.points.map((p) => p.at)).toEqual([1, 2]);
    state = applyMessage(state, { type: "point", point: point(3), status });
    expect(state.points.map((p) => p.at)).toEqual([1, 2, 3]);
    const down = { connected: false as const, address: "127.0.0.1:7379", error: "ECONNREFUSED" };
    state = applyMessage(state, { type: "status", status: down });
    expect(state.status).toEqual(down);
    expect(state.points).toHaveLength(3);
    // A reconnect's hello brings the history back instead of adding to the old points.
    state = applyMessage(state, { type: "hello", status, history: [point(9)] });
    expect(state.points.map((p) => p.at)).toEqual([9]);
  });

  it("keeps at most HISTORY_SIZE points", () => {
    let state = applyMessage(empty, {
      type: "hello",
      status,
      history: Array.from({ length: HISTORY_SIZE }, (_, i) => point(i)),
    });
    state = applyMessage(state, { type: "point", point: point(HISTORY_SIZE), status });
    expect(state.points).toHaveLength(HISTORY_SIZE);
    expect(state.points[0]?.at).toBe(1);
    expect(state.points.at(-1)?.at).toBe(HISTORY_SIZE);
  });
});

describe("console helpers", () => {
  it("splits typed text into command lines", () => {
    expect(commandLines("SET a 1\r\n\n  GET a  \n")).toEqual(["SET a 1", "GET a"]);
    expect(commandLines("   \n")).toEqual([]);
  });

  it("walks history back and forward, restoring the draft", () => {
    const history = new History();
    history.add("SET a 1");
    history.add("GET a");
    history.add("GET a"); // a repeat is kept once
    expect(history.forward()).toBeUndefined(); // not browsing yet
    expect(history.back("DE")).toBe("GET a");
    expect(history.back("GET a")).toBe("SET a 1");
    expect(history.back("SET a 1")).toBeUndefined(); // at the oldest
    expect(history.forward()).toBe("GET a");
    expect(history.forward()).toBe("DE"); // the draft comes back
    expect(history.forward()).toBeUndefined();
  });

  it("drops the oldest entries past the limit", () => {
    const history = new History(2);
    history.add("a");
    history.add("b");
    history.add("c");
    expect(history.back("")).toBe("c");
    expect(history.back("")).toBe("b");
    expect(history.back("")).toBeUndefined();
  });
});
```

**Mutation checks.** Each mutation was applied alone, then that app's tests were run:

| Mutation                                          | Caught by                                                         |
| ------------------------------------------------- | ----------------------------------------------------------------- |
| Foreign `Origin` allowed                          | "refuses a request from another origin…", WebSocket test          |
| Any `Host` allowed (DNS rebinding)                | "refuses an unknown Host…"                                        |
| `text/plain` bodies accepted                      | "refuses text/plain bodies…"                                      |
| Body types coerced                                | "rejects a malformed body"                                        |
| QUIT not refused                                  | "returns error replies as replies, and bad input as 400"          |
| METRICS counted as traffic                        | "leaves the dashboard's own METRICS calls out of everything"      |
| Restart not detected (uptime)                     | "measures the window from the new server's zero…" (**new**)       |
| Same-second restart not detected (accepted count) | the same test, second half (**new**)                              |
| Last bucket reported as `Number.MAX_VALUE`        | "reads percentiles as bucket upper edges…"                        |
| Window latency computed from all-time totals      | "computes latency over the last window only…"                     |
| Rate not divided by elapsed time                  | "turns totals into per-second rates"                              |
| Other commands not folded into "Other"            | "keeps GET, SET and DEL and folds every other command into Other" |
| Page history grows without bound                  | "keeps at most HISTORY_SIZE points"                               |
| Empty latency window drawn as zero                | "keeps an empty latency window as null"                           |
| Draft lost after browsing history                 | "walks history back and forward, restoring the draft"             |
| Decimal byte units (1000)                         | "uses binary units"                                               |
| Microseconds shown as ms from 100 µs              | "picks µs, ms or s"                                               |

All 17 caught. The first run caught 15 of 16: "restart not detected" survived. Rates clamp a
negative difference to zero, so the first restart test passed even with detection removed. The
real damage of a missed restart is in the **window** figures: commits subtracted from the old
server's total go negative, and latency buckets subtracted from the old server's are lost. The
new test checks those, and the same-second case was added as its own mutation.

## Results

- **`pnpm check`**: format, lint, typecheck and **265 / 265 tests** green.
- **`pnpm build`**: every package, then the static export (`/` and `/_not-found`, both
  prerendered).
- **A smoke test against the real build**: a database server, the dashboard, a load generator
  (3 clients doing SET, GET, sometimes DEL), and headless Chrome (Puppeteer) driving the page.
  It checked:
  - the page and Monaco's files are served (200);
  - a JSON command runs; the same command with `Origin: https://evil.example` gets 403;
  - tiles, charts and segments update every second, with METRICS excluded;
  - console: `GET greeting` → `"hello world"`; `SET bin "a\x00b"` then `GET bin` →
    `"a\x00b"`, escaped; QUIT → refused with its reason; ↑ brings back the last command;
  - Compact on a single-segment database → "Nothing to compact: only the active segment
    exists";
  - dark mode, tooltips and the crosshair;
  - no failed requests and no page errors (after adding the icon).
- **Development mode**: `next dev` on 3000, with the API started with
  `--allow-origin http://localhost:3000`. A forwarded command passes both the Origin and Host
  checks, and the live feed connects.

## What building it taught us

**1. Framework defaults are written for convenience, not for an API that runs commands.**
Fastify does two helpful things by default:

- it accepts `text/plain` bodies;
- it converts `5` into `"5"` to fit the schema.

Both are fine for a typical API. Here the first is the exact door a cross-site form walks
through, and the second runs input that should have been refused. Neither was visible in the
code we wrote: they were found only because the tests were written as **attacks**, not as
examples of correct use.

**2. A test that can't fail proves nothing, and only a mutation shows it.** The restart test
looked right and passed. Removing the code it was meant to test left it passing, because a
second safety net (the clamp to zero) hid the bug in the numbers it checked. The fix was to check
the numbers the bug actually breaks.

**3. Look at the result, not only at the tests.** 265 green tests didn't notice:

- a y-axis label cut in half;
- a missing icon producing a 404 on every load.

A screenshot did. For a user interface, "it renders" and "it reads well" are separate checks, and
the second one needs eyes.

**4. Same-origin is not a firewall.** "It only listens on localhost" sounds safe, but the
browser on that machine is a bridge to every website the user visits. The four defences are cheap
(about 15 lines) and all of them are needed: each one blocks an attack the others don't.

**5. Two links, two failures.** Page → API and API → database fail independently, and a
dashboard that says only "disconnected" sends you to fix the wrong one. Keeping them as separate
states (`link` and `status`) cost a few lines and makes every error message actionable.

## Questions and answers

**Q8.1** _"Why does your dashboard need its own API server? Why can't the browser talk to the
database server directly?"_

_Answer:_ First, because it **can't**. A browser speaks HTTP and WebSocket only. It has no API to
open a raw TCP socket to port 7379 and speak RESP, deliberately, since a web page that could
open arbitrary sockets could attack every service on your network. Something has to translate.
That is a "backend for frontend": a small server made for one front end. Once it exists, it is
also the right place for four jobs:

- **Translation.** RESP replies, including binary values, become JSON. The display rules (escaped
  bytes, labelled types) are the CLI's own, reused, so the console and `kvdb-cli` agree.
- **Fan-out.** The API reads `METRICS` once a second and pushes the result to every open page
  over a WebSocket. Ten tabs cost the database one request per second, not ten, and the
  dashboard's own reads are left out of the numbers it shows.
- **Computation.** The server only keeps totals (Q8.3). Turning them into rates and 10-second
  percentiles is done once, in tested code, with history kept for pages that join later.
- **A boundary.** The database's address and protocol stay server-side. The API decides what a
  page may do: QUIT is refused, bodies are validated, foreign origins are rejected (Q8.2). Login
  would go here too.

The cost is one more process. It's kept small by also serving the page itself: one process, one
port, one origin, so no CORS configuration at all.

**Q8.2** _"Your dashboard API only listens on 127.0.0.1. How could a website on the internet
still make it run a command, and how did you prevent that?"_

_Answer:_ Through the user's own browser. Loopback stops other machines, but the browser on this
machine can reach 127.0.0.1, and it runs pages from any site the user visits. There are three
ways in:

1. **CSRF with a "simple" request.** A hidden form on `evil.example` POSTs `text/plain` to
   `http://127.0.0.1:7380/api/command`. The same-origin policy stops the page **reading** the
   reply, but the browser **sends** the request first, and the command would run.
2. **Cross-site WebSocket hijacking.** WebSockets aren't covered by the same-origin policy at all.
   Any page can open `ws://127.0.0.1:7380/api/live/ws` unless the server checks.
3. **DNS rebinding.** The attacker's domain resolves first to their server (which serves the
   page), then to `127.0.0.1`. Now the page's requests to `evil.example:7380` reach our API, and
   the browser considers them same-origin.

The defences, each closing a different door:

- **JSON bodies only.** Fastify's `text/plain` parser is removed, so form-style posts get 415. A
  cross-site page **can** send JSON with `fetch`, but only after a CORS preflight, and the API
  never answers with CORS headers, so the browser never sends the real request.
- **`Origin` check on every request and WebSocket handshake.** Browsers set it and pages can't
  forge it. Anything but the dashboard's own origins gets 403 before any handler runs. Requests
  with **no** `Origin` (curl, scripts) are allowed: a website can't make the browser drop it.
- **`Host` check.** Against rebinding, `Host` still says `evil.example:7380`, so it gets 403.
- **No type coercion**, so malformed input is refused rather than "repaired" into a command.

Each defence has a test written as the attack, checking both the refusal and that the key was
**not** set. Mutation checks confirm that removing any one makes a test fail. What remains is
deliberate: anyone who can reach the port can run commands, so `main.ts` warns loudly if asked to
listen beyond loopback, and real exposure would need authentication first.

**Q8.3** _"The database server only keeps totals since it started. How does the dashboard show
operations per second and the p99 of the last 10 seconds?"_

_Answer:_ By subtracting snapshots. It is the same approach Prometheus takes: the source keeps
counters, and whoever reads them computes rates.

- **Rates.** The API reads `METRICS` every second and records when each reply **arrived**. The
  ops/s is `(calls now − calls before) / seconds between the two readings`. It divides by the
  measured gap, not an assumed second, so a late poll doesn't distort the rate. The dashboard's
  own `METRICS` calls are excluded.
- **Window percentiles.** Each snapshot includes the histogram's non-empty buckets: fixed edges,
  10% apart, with counts since start. Subtracting the counts of the reading from 10 seconds ago,
  bucket by bucket, gives a histogram of **only the last 10 seconds**. Its p99 is the upper edge
  of the bucket holding the 99th-percentile rank: never below the truth, at most 10% above it.
  For the open last bucket, the exact maximum is used. Every command's window is added together
  for the overall figure.
- **Why not the server's own p99?** It covers everything since start. After an hour at 1 ms, a
  minute of 50 ms responses barely moves it. The window figure shows the problem within seconds.
  Averaging per-second p99s wouldn't work either, because percentiles don't average. Buckets
  **do** add and subtract, which is why the server sends them.
- **Edge cases:**
  - **A restart:** uptime or the accepted total goes down. The tracker starts over rather than
    subtracting across it, which would give negative counts.
  - **Just after start:** the window is shorter, and the page says how long ("last 4 s").
  - **A window with no commands:** `null`, drawn as a gap, never as zero.
  - **A lost connection:** history across the gap is discarded.

The same subtraction gives commits per second and writes per commit over the window, which makes
Stage 7's group commit visible live.

# 12. Stage 9 — Docker and CI hardening

**Status:** Done (22 Dec 2026). 280 / 280 tests, `pnpm check` and `pnpm build` green, and the Docker
image checked end to end in CI. Questions answered with model answers.

## Goal

Make kvdb something you can **run anywhere and trust in production-like conditions**:

- **Docker:** one command (`docker compose up`) starts the database and the dashboard, with data
  that survives restarts.
- **Server limits:** the two protections deferred from Stage 5 (ADR-0008): a cap on connections
  and idle timeouts.
- **Configuration** that works the same from a terminal and from a container.
- **CI hardening:** the pipeline tests what we ship (the image, a real crash), and is itself
  harder to attack.

## Concepts

### 1. Containers, images and layers

- A **container** is an ordinary process that the kernel isolates: it sees its own files, its
  own network and its own process list. It is not a virtual machine: there is no second operating
  system, so it starts in milliseconds and costs almost nothing.
- An **image** is the read-only file system a container starts from: Node, our compiled code,
  its dependencies. It is built from a `Dockerfile`, one instruction per **layer**.
- **Layers are cached.** If a layer's inputs didn't change, Docker reuses it. So the order
  matters: copy `package.json` and the lockfile, install dependencies, and only **then** copy
  the source. Editing a `.ts` file then doesn't reinstall 500 packages.
- **Multi-stage builds.** The first stage has compilers, dev dependencies and source; the final
  stage copies only what runs (`dist/`, production dependencies, the exported page). The image
  people pull is smaller and has less in it to attack.
- **`.dockerignore`** keeps `node_modules`, data files and `.git` out of the build context, like
  `.gitignore` does for commits.

### 2. A database in a container: volumes, signals and users

- **Volumes.** A container's own file system disappears with the container. The data directory
  must be a **volume**: storage that Docker keeps outside the container and mounts back in. Lose
  that and `docker compose down` deletes the database.
- **fsync through layers of virtualisation.** On Linux, a named volume is a plain directory on
  the host, and `fsync` means what it means. On Docker Desktop (Windows, macOS) the container runs
  inside a small Linux VM, and folders shared from the host go through a file-sharing layer whose
  durability promises are weaker. Named volumes live inside the VM's disk and are the safe choice.
- **PID 1 and signals.** `docker stop` sends **SIGTERM** to the container's first process, waits
  (10 s by default), then sends SIGKILL. Our server already shuts down cleanly on SIGTERM (Stage 5:
  finish received commands, flush, close). But only if the signal **reaches** Node:
  - in shell form (`CMD node main.js`), the first process is a shell that doesn't pass signals
    on, so every stop becomes a kill after 10 s;
  - PID 1 also has special duties (reaping finished child processes) that Node doesn't do.

  The usual fix is the **exec form** (`CMD ["node", "main.js"]`) plus a tiny init process
  (`tini`, or `docker run --init`) as PID 1.

- **Don't run as root.** If someone breaks into the process, root in a container is much closer
  to root on the host than it should be. Images create a plain user and switch to it.

### 3. Networking: what `127.0.0.1` means inside a container

Every container has its **own** loopback interface. A server listening on `127.0.0.1` inside a
container accepts connections only from **inside that same container**: not from the host, not
from the dashboard's container.

- So in a container the server must listen on `0.0.0.0` (all interfaces of the container).
- What the outside can reach is decided by **publishing** ports. `-p 7379:7379` publishes on all
  of the host's interfaces, so other machines on the network can connect (and on Linux, Docker's
  rules bypass the host firewall). `-p 127.0.0.1:7379:7379` publishes on the host's loopback only:
  the same safety as before, moved one level out.
- Containers in one **Compose** project share a private network and find each other by service
  name: the dashboard connects to `kvdb:7379`, a name Docker's internal DNS resolves.
- **The dashboard's Origin and Host checks** (Stage 8) compare against the address the
  **browser** uses (`localhost:7380`), not the address the container listens on (`0.0.0.0`). In
  a container, the dashboard has to be told its public address.

### 4. Health checks and start order

- A **health check** is a command Docker runs inside the container every few seconds. If it fails
  several times, the container is marked unhealthy (and orchestrators restart it).
- For a database, "the process is running" isn't enough: it may still be replaying a 1 GB log
  (Stage 3). A good check asks the real question: does `PING` get `PONG`?
- Compose's `depends_on: condition: service_healthy` starts the dashboard only once the database
  answers. (The dashboard copes with the database being away anyway, Stage 8, but starting in
  order avoids a burst of errors.)

### 5. Limits: why a healthy server still needs them

Every connection costs a file descriptor (the operating system's limit is often 1,024 or 65,536
per process), some memory for buffers, and a slot in our metrics. Without limits:

- **A buggy client** that opens a connection per request and never closes it eats all descriptors.
  Then `accept` fails for everyone, and in the worst case the engine can't open a new segment
  file: a client bug becomes a database outage.
- **Abandoned connections** (a laptop closed mid-session, a NAT router that forgot the mapping)
  stay open forever on the server side, because TCP sends nothing when nobody talks.
- **Slowloris-style attacks** open many connections and keep each one barely alive.

Two standard protections:

- **A connection cap.** Redis's `maxclients` (default 10,000) accepts the connection, sends
  `-ERR max number of clients reached` and closes it. Accept-then-refuse is better than not
  accepting: the client gets a clear error instead of a hang.
- **An idle timeout.** Close a connection that has sent nothing for N seconds. Redis's `timeout`
  defaults to 0 (off), because some applications keep idle pools; many proxies use minutes.
  A client that wants long idle periods sends `PING` now and then (a "keep-alive").

### 6. Configuration: flags, environment variables, defaults

The **twelve-factor app** guideline: configuration that changes between environments comes from
the **environment**. Containers are configured with environment variables (`KVDB_PORT=7379`),
people at a terminal prefer flags (`--port 7379`). The usual rule supports both, with a fixed
order: **flag, then environment variable, then default**. Invalid values fail at start-up with a
clear message, never later.

### 7. Hardening the pipeline itself

CI runs code from the repository with access to secrets and the ability to publish. It is an
attack surface:

- **Least privilege.** The `GITHUB_TOKEN` given to each run can, by default, write to the
  repository. A workflow that only reads should say `permissions: contents: read`.
- **Pin third-party actions to a commit SHA**, not a tag. A tag can be moved to malicious code by
  whoever controls the action's repository. In March 2025 a popular action (`tj-actions/changed-files`)
  was compromised exactly this way and leaked secrets from thousands of CI logs.
- **Dependabot** opens pull requests when dependencies or actions have updates, so pins don't rot
  into known vulnerabilities.
- **Hygiene:** a time limit per job (a hung test shouldn't burn six hours), and **concurrency**
  groups so a new push cancels the outdated run of the same branch.
- **Test what you ship.** CI so far tests the code; Stage 9 also builds the **image** and starts
  it, and runs a crash test against the real server: write over TCP, `kill -9` the server, start
  it again, and check that every acknowledged write is there. On Linux, as planned in section 1.

## Decisions made

Decided 22 Dec 2026, recorded in full in ADR-0012.

| #   | Question      | Decision                                                                                                          |
| --- | ------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1   | Docker        | One multi-stage image; `compose.yaml` runs two services from it (server, dashboard), named volume, loopback ports |
| 2   | Limits        | 1,000 connections (refused with an error), 5-minute idle timeout, TCP keep-alive; all configurable                |
| 3   | Configuration | Every option as a flag and a `KVDB_*` variable: flag, then variable, then default; mistakes stop start-up         |
| 4   | CI            | Build the image in CI and check it end to end (`scripts/docker-smoke.sh`)                                         |

Two other CI options were offered and not chosen: a `kill -9` crash test through the TCP server, and
pipeline security (a read-only token, SHA-pinned actions, Dependabot). They remain good follow-ups.

## Code walkthrough

| Part      | File                                | Purpose                                                        |
| --------- | ----------------------------------- | -------------------------------------------------------------- |
| Config    | `config/src/config.ts`              | Declare options once; read flag → variable → default; validate |
| Server    | `server/src/server.ts`              | Connection cap, keep-alive, the new options                    |
| Server    | `server/src/connection.ts`          | Idle timeout that ignores running commands                     |
| Server    | `server/src/metrics.ts`             | `rejected` and `idleClosed` counters                           |
| Server    | `server/src/main.ts`                | `kvdb-server` options via `@kvdb/config`, `--help`, `--sync`   |
| Client    | `client/src/client.ts`              | Keeps the server's reason when it closes the connection        |
| Dashboard | `dashboard-api/src/main.ts`         | Options via `@kvdb/config`; origins for a wildcard address     |
| Docker    | `Dockerfile`, `.dockerignore`       | The image                                                      |
| Docker    | `compose.yaml`                      | Two services, volume, health checks, loopback ports            |
| CI        | `scripts/docker-smoke.sh`, `ci.yml` | Build the image and check it end to end                        |

### Part 1: configuration (`packages/config`)

```json
{
  "name": "@kvdb/config",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": {
      "@kvdb/source": "./src/index.ts",
      "types": "./dist/index.d.ts",
      "default": "./dist/index.js"
    }
  },
  "scripts": {
    "build": "tsc -p tsconfig.build.json",
    "typecheck": "tsc -p tsconfig.json --noEmit"
  }
}
```

A library with no dependencies at all: it uses Node's own `parseArgs` (Stage 6 used it too).

### File 1: `config/src/config.ts`

```ts
import { parseArgs } from "node:util";

/**
 * One option of a program: its flag is `--<name>`, its environment variable `env`.
 * Where a value comes from, in order: the flag, then the environment variable, then the default
 * (journal concept 6). A value that is set but invalid is an error, never silently replaced.
 */
export type OptionSpec =
  | { type: "string"; env: string; default: string; help: string }
  | { type: "integer"; env: string; default: number; min: number; max: number; help: string }
  | { type: "choice"; env: string; default: string; choices: readonly string[]; help: string }
  /** Repeatable flag (`--x a --x b`); in the environment, comma-separated (`X=a,b`). */
  | { type: "list"; env: string; default: readonly string[]; help: string };

export type Spec = Record<string, OptionSpec>;

/** The values a spec produces: numbers for integers, lists for lists, strings otherwise. */
export type Config<S extends Spec> = {
  [K in keyof S]: S[K] extends { type: "integer" }
    ? number
    : S[K] extends { type: "list" }
      ? string[]
      : string;
};

/** A configuration mistake: the message names the flag or variable and what was wrong. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface Sources {
  /** Command-line arguments, without `node` and the script. Default `process.argv.slice(2)`. */
  argv?: readonly string[];
  /** Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
}

/** Reads every option of `spec` from flags, environment and defaults. Throws ConfigError. */
export function loadConfig<S extends Spec>(spec: S, sources: Sources = {}): Config<S> {
  const argv = sources.argv ?? process.argv.slice(2);
  const env = sources.env ?? process.env;

  let flags: Record<string, string | string[] | undefined>;
  try {
    const options: Record<string, { type: "string"; multiple?: boolean }> = {};
    for (const [name, option] of Object.entries(spec)) {
      options[name] =
        option.type === "list" ? { type: "string", multiple: true } : { type: "string" };
    }
    flags = parseArgs({ args: [...argv], options, strict: true, allowPositionals: false })
      .values as Record<string, string | string[] | undefined>;
  } catch (err) {
    // parseArgs explains unknown flags, missing values and stray words well; keep its words.
    throw new ConfigError(err instanceof Error ? err.message : String(err));
  }

  const out: Record<string, number | string | string[]> = {};
  for (const [name, option] of Object.entries(spec)) {
    const flag = flags[name];
    // An empty variable (KVDB_PORT=) counts as unset, as it does in most tools.
    const fromEnv = env[option.env] === "" ? undefined : env[option.env];

    if (option.type === "list") {
      if (Array.isArray(flag)) out[name] = flag;
      else if (fromEnv !== undefined) out[name] = splitList(fromEnv);
      else out[name] = [...option.default];
      continue;
    }

    let raw: string;
    let source: string;
    if (typeof flag === "string") {
      raw = flag;
      source = `--${name}`;
    } else if (fromEnv !== undefined) {
      raw = fromEnv;
      source = option.env;
    } else {
      out[name] = option.default;
      continue;
    }
    out[name] = parseValue(option, raw, source);
  }
  return out as Config<S>;
}

function parseValue(option: OptionSpec, raw: string, source: string): number | string {
  switch (option.type) {
    case "string":
      return raw;
    case "choice":
      if (!option.choices.includes(raw)) {
        throw new ConfigError(
          `${source} must be one of ${option.choices.join(", ")}, got "${raw}"`,
        );
      }
      return raw;
    case "integer": {
      // Number("") is 0 and Number("1e3") is 1000: accept plain digits only.
      const n = /^-?\d+$/.test(raw) ? Number(raw) : Number.NaN;
      if (!Number.isSafeInteger(n) || n < option.min || n > option.max) {
        throw new ConfigError(
          `${source} must be a whole number from ${option.min} to ${option.max}, got "${raw}"`,
        );
      }
      return n;
    }
    case "list":
      return raw; // handled by the caller
  }
}

function splitList(text: string): string[] {
  return text
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

/** `--help` text: one block per option, with its variable and default. */
export function formatHelp(usage: string, spec: Spec): string {
  const lines = [usage, "", "Options (flag, then environment variable, then default):"];
  for (const [name, option] of Object.entries(spec)) {
    const fallback =
      option.type === "list"
        ? option.default.length === 0
          ? "none"
          : option.default.join(",")
        : String(option.default);
    const choices = option.type === "choice" ? ` (${option.choices.join(" | ")})` : "";
    lines.push(`  --${name} <value>${choices}`);
    lines.push(`      ${option.help}`);
    lines.push(`      env ${option.env}, default ${fallback}`);
  }
  return lines.join("\n");
}
```

- **Declare once, use everywhere.** A program describes each option one time: type, environment
  variable, default, help text. Parsing, precedence, validation and `--help` all come from that
  single description, so they can't disagree. Before, the server checked its port by hand with
  slightly different words from the dashboard's check.
- **The types in `Config<S>`.** The spec is written `{ ... } satisfies Spec`, which keeps its exact
  literal types. `Config<typeof spec>` then maps each entry to its value type: `values.port` is a
  `number`, `values["allow-origin"]` a `string[]`. A typo such as `values.prot` doesn't compile.
- **Precedence: flag, then variable, then default** (concept 6). The most specific, deliberate
  choice wins: you typed the flag just now, the variable was set for the whole container, the
  default was chosen for everyone.
- **An empty variable is unset.** `KVDB_PORT=` usually means "I cleared it", not "port empty".
  Most tools behave this way, and the alternative is a confusing error.
- **Strict numbers.** `Number("")` is 0, `Number("1e3")` is 1000, `Number(" 7 ")` is 7.
  `parseInt("80abc")` is 80. A port setting is too important for guesses, so only plain digits
  pass, then the range is checked.
- **Every error names its source**: `--port must be…` or `KVDB_PORT must be…`. With three places
  a value can come from, "invalid port" alone would send you looking in the wrong one.
- **Lists**: a repeated flag (`--allow-origin a --allow-origin b`) or a comma-separated variable,
  trimmed. A flag list **replaces** the variable's list rather than adding to it, consistent
  with "the flag wins".
- `parseArgs`'s own errors (unknown flag, missing value, stray word) are wrapped as
  `ConfigError`, so the program handles one error type.
- **`--help` is handled before parsing** by each program: `strict` parsing would reject it as
  unknown.

```ts
export {
  ConfigError,
  type Config,
  type OptionSpec,
  type Spec,
  formatHelp,
  loadConfig,
} from "./config.js";
```

### Part 2: the server

### File 2: `server/src/server.ts`

```ts
import { type AddressInfo, type Server, type Socket, createServer } from "node:net";
import { type KV, type KVStats, MAX_VALUE_SIZE } from "@kvdb/engine";
import { COMMAND_NAMES, type CommandContext } from "./commands.js";
import { Connection, type ConnectionInfo, type ConnectionLimits } from "./connection.js";
import { encode } from "@kvdb/protocol";
import { ServerMetrics, type ServerMetricsSnapshot } from "./metrics.js";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 7379;
/** ADR-0012. */
export const DEFAULT_MAX_CONNECTIONS = 1000;
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
/** How long a silent peer goes before TCP starts probing whether it still exists. */
const KEEPALIVE_DELAY_MS = 60 * 1000;

export interface ServerOptions {
  /** Default 127.0.0.1: only programs on this machine can connect. */
  host?: string;
  /** Default 7379. 0 picks a free port (tests). */
  port?: number;
  /** Default 1,000. */
  maxPendingPerConnection?: number;
  /**
   * Connections open at once. One more is accepted, told `ERR max number of clients reached`,
   * and closed. Default 1,000.
   */
  maxConnections?: number;
  /**
   * Close a connection that has sent nothing and has no command running for this long, in ms.
   * 0 turns it off. Default 5 minutes.
   */
  idleTimeoutMs?: number;
}

/** What METRICS returns: the server's metrics and the engine's stats, in one JSON object. */
export interface MetricsReport extends ServerMetricsSnapshot {
  engine: KVStats;
}

/** A TCP server that gives clients access to one open database (ADR-0008). */
export class KVServer {
  readonly #db: KV;
  readonly #limits: ConnectionLimits;
  readonly #maxConnections: number;
  readonly #server: Server;
  readonly #connections = new Set<Connection>();
  readonly #metrics = new ServerMetrics(COMMAND_NAMES);
  readonly #context: CommandContext = { metrics: () => this.metrics() };
  #nextId = 1;

  private constructor(db: KV, limits: ConnectionLimits, maxConnections: number) {
    this.#db = db;
    this.#limits = limits;
    this.#maxConnections = maxConnections;
    // allowHalfOpen: when a client finishes sending, keep our side open until its replies are
    // sent. Otherwise `printf "..." | nc` style clients would lose their last replies.
    this.#server = createServer({ allowHalfOpen: true }, (socket) => this.#accept(socket));
  }

  /** Starts listening. The database stays owned by the caller: close it after `close()`. */
  static async start(db: KV, options: ServerOptions = {}): Promise<KVServer> {
    const server = new KVServer(
      db,
      {
        maxBulkLength: MAX_VALUE_SIZE,
        maxArrayLength: 1024,
        maxPending: options.maxPendingPerConnection ?? 1000,
        idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      },
      options.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
    );
    await server.#listen(options.port ?? DEFAULT_PORT, options.host ?? DEFAULT_HOST);
    return server;
  }

  /** The port it listens on (useful with port 0). */
  get port(): number {
    return (this.#server.address() as AddressInfo).port;
  }

  connections(): ConnectionInfo[] {
    return [...this.#connections].map((connection) => connection.info());
  }

  /** The live metrics (ADR-0010), also available to clients as the METRICS command. */
  metrics(): MetricsReport {
    return { ...this.#metrics.snapshot(this.#connections.size), engine: this.#db.stats() };
  }

  /**
   * Graceful shutdown: stop accepting connections, let every client's received commands
   * finish and get their replies, then close the connections.
   */
  async close(): Promise<void> {
    const stopped = new Promise<void>((resolve) => this.#server.close(() => resolve()));
    await Promise.all([...this.#connections].map((connection) => connection.shutdown()));
    await stopped;
  }

  #listen(port: number, host: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#server.once("error", reject); // e.g. EADDRINUSE: the port is taken
      this.#server.listen(port, host, () => {
        this.#server.off("error", reject);
        resolve();
      });
    });
  }

  #accept(socket: Socket): void {
    if (this.#connections.size >= this.#maxConnections) {
      // Full. Accept, explain, close: the client gets a clear error instead of a hang (Redis
      // does the same). Its file descriptor is released as soon as the reply is sent.
      this.#metrics.connectionRejected();
      socket.on("error", () => undefined);
      socket.end(encode({ kind: "error", message: "ERR max number of clients reached" }));
      return;
    }
    // Send small replies at once instead of waiting to batch them (Nagle's algorithm).
    socket.setNoDelay(true);
    // TCP keep-alive: if the peer vanishes (laptop closed, cable pulled) the OS finds out by
    // probing, and the socket closes instead of staying open forever.
    socket.setKeepAlive(true, KEEPALIVE_DELAY_MS);
    this.#metrics.connectionAccepted();
    const connection = new Connection(
      this.#nextId++,
      socket,
      this.#db,
      this.#limits,
      this.#metrics,
      this.#context,
    );
    this.#connections.add(connection);
    void connection.closed.then(() => this.#connections.delete(connection));
  }
}
```

- **The cap is checked when a connection arrives.** If 1,000 are open, the new one is still
  **accepted** by the OS, so it isn't left hanging in the queue. It gets one error reply and is
  closed. `socket.end(data)` writes the reply then half-closes, and the client sees an error,
  then end-of-stream. This is exactly what Redis does.
- **Why not refuse at the OS level** (stop calling `accept`, or `server.maxConnections`)? Then
  the client either waits in the kernel's queue until it times out, or is reset with no
  explanation. A clear message makes the problem diagnosable from the client side.
- **The refused socket gets its own `error` listener.** If the client resets it before our reply
  is written, an unhandled `error` event would crash the whole server, as Stage 5 learned for
  ordinary connections.
- **`setKeepAlive(true, 60 s)`.** After 60 s of silence the OS sends empty probe packets. If the
  peer is gone (laptop closed, network dropped), the probes go unanswered and the socket closes.
  The idle timeout would close it too, after 5 minutes. Keep-alive also covers anyone who turns
  the idle timeout off.
- **The defaults are exported constants** (`DEFAULT_MAX_CONNECTIONS`, `DEFAULT_IDLE_TIMEOUT_MS`),
  so `main.ts` shows the same numbers in `--help` as the server uses.

### File 3: `server/src/connection.ts`

```ts
import type { Socket } from "node:net";
import { performance } from "node:perf_hooks";
import type { KV } from "@kvdb/engine";
import { ProtocolError, RespDecoder, type RespValue, encode } from "@kvdb/protocol";
import { type CommandContext, type CommandResult, execute } from "./commands.js";
import type { ServerMetrics } from "./metrics.js";

export interface ConnectionLimits {
  maxBulkLength: number;
  maxArrayLength: number;
  /** Stop reading a client's commands while this many of them are waiting or running. */
  maxPending: number;
  /** Close the connection after this long with no traffic and no command running. 0: never. */
  idleTimeoutMs: number;
}

/** A snapshot of one connection, for tests and (later) the dashboard. */
export interface ConnectionInfo {
  id: number;
  remoteAddress: string;
  /** Commands finished so far. */
  commands: number;
  /** Commands received and not finished yet. */
  pending: number;
  /** True while the server has stopped reading from this client (backpressure). */
  paused: boolean;
  /** Reply bytes written but not yet handed to the OS: what a slow reader costs us. */
  bufferedBytes: number;
}

/** How long a closing connection may take before it's cut off. */
const SHUTDOWN_TIMEOUT_MS = 5000;

/**
 * One client. Commands run one at a time in the order they arrived, so replies go out in
 * that order too, and a command always sees the effects of the ones before it.
 */
export class Connection {
  readonly id: number;
  readonly #socket: Socket;
  readonly #db: KV;
  readonly #decoder: RespDecoder;
  readonly #maxPending: number;
  readonly #metrics: ServerMetrics;
  readonly #context: CommandContext;
  /** Resolves when the socket is fully closed. */
  readonly closed: Promise<void>;
  /** Each command waits for this promise: the previous command. */
  #queue: Promise<void> = Promise.resolve();
  #pending = 0;
  #commands = 0;
  /** No new commands are taken (protocol error, QUIT, or the server is shutting down). */
  #stopped = false;
  /** A reply asked to close the connection: commands still queued are skipped. */
  #closing = false;
  /** The client has finished sending (half-close). Its commands still get their replies. */
  #inputEnded = false;

  constructor(
    id: number,
    socket: Socket,
    db: KV,
    limits: ConnectionLimits,
    metrics: ServerMetrics,
    context: CommandContext,
  ) {
    this.id = id;
    this.#socket = socket;
    this.#db = db;
    this.#metrics = metrics;
    this.#context = context;
    this.#decoder = new RespDecoder(limits);
    this.#maxPending = limits.maxPending;
    this.closed = new Promise((resolve) => socket.once("close", () => resolve()));

    if (limits.idleTimeoutMs > 0) {
      // Node restarts this timer on every byte read or written, so "timeout" means: nothing
      // in either direction for idleTimeoutMs.
      socket.setTimeout(limits.idleTimeoutMs);
      socket.on("timeout", () => {
        // A long command (COMPACT on a big database) is not idleness: its reply will be
        // written when it finishes, and that write restarts the timer.
        if (this.#pending > 0 || this.#stopped) return;
        this.#metrics.connectionIdleClosed();
        void this.shutdown();
      });
    }

    socket.on("data", (chunk: Buffer) => {
      this.#metrics.bytesReceived(chunk.length);
      if (this.#stopped) return; // ignore anything sent after QUIT or a protocol error
      this.#decoder.push(chunk);
      this.#readCommands();
    });
    socket.on("end", () => {
      this.#inputEnded = true;
      this.#readCommands();
      this.#maybeEnd();
    });
    socket.on("drain", () => this.#updateFlow());
    // Without an "error" listener, one client's ECONNRESET would crash the whole server.
    // Node destroys the socket after the error; "close" follows.
    socket.on("error", () => undefined);
  }

  info(): ConnectionInfo {
    return {
      id: this.id,
      remoteAddress: `${this.#socket.remoteAddress}:${this.#socket.remotePort}`,
      commands: this.#commands,
      pending: this.#pending,
      paused: this.#socket.isPaused(),
      bufferedBytes: this.#socket.writableLength,
    };
  }

  /** Graceful close: finish the commands already received, send their replies, then close. */
  async shutdown(): Promise<void> {
    this.#stopped = true;
    this.#maybeEnd();
    const timer = setTimeout(() => this.#socket.destroy(), SHUTDOWN_TIMEOUT_MS);
    await this.closed;
    clearTimeout(timer);
  }

  /** Takes complete commands from the decoder, as long as there is room in the queue. */
  #readCommands(): void {
    while (!this.#stopped && this.#pending < this.#maxPending) {
      let request: Buffer[];
      try {
        const value = this.#decoder.next();
        if (value === undefined) break; // need more bytes
        request = toRequest(value);
      } catch (err) {
        if (!(err instanceof ProtocolError)) throw err;
        this.#metrics.protocolError();
        // We no longer know where the next command starts: reply (after the replies already
        // owed), then close.
        this.#stopped = true;
        const reply: RespValue = { kind: "error", message: `ERR protocol error: ${err.message}` };
        this.#enqueue(async () => ({ reply, close: true }));
        break;
      }
      this.#enqueue(() => this.#run(request));
    }
    this.#updateFlow();
  }

  /** Runs one command and records it in the metrics: its time in the server, and the outcome. */
  async #run(request: Buffer[]): Promise<CommandResult> {
    const start = performance.now();
    const result = await execute(this.#db, request, this.#context);
    const name = request[0]?.toString("latin1").toUpperCase() ?? "";
    this.#metrics.commandRan(
      name,
      (performance.now() - start) * 1000,
      result.reply.kind === "error",
    );
    return result;
  }

  #enqueue(run: () => Promise<CommandResult>): void {
    this.#pending++;
    this.#queue = this.#queue
      .then(async () => {
        // Commands already received would keep producing replies even while the socket is
        // paused. So don't start the next one while the client is behind on reading.
        await this.#repliesFlushed();
        if (this.#closing) return;
        const { reply, close } = await run();
        this.#commands++;
        if (this.#socket.writable) {
          const bytes = encode(reply);
          this.#metrics.bytesSent(bytes.length);
          this.#socket.write(bytes);
        }
        if (close) {
          this.#closing = true;
          this.#stopped = true;
        }
      })
      .catch((err: unknown) => {
        // execute() never throws, so this is a bug: drop the client rather than the server.
        console.error("kvdb: connection failed", err);
        this.#socket.destroy();
      })
      .finally(() => {
        this.#pending--;
        this.#readCommands(); // there is room in the queue again
        this.#maybeEnd();
      });
  }

  /** Resolves when the replies sent so far are flushed to the OS (or the socket is closed). */
  #repliesFlushed(): Promise<void> {
    const socket = this.#socket;
    if (!socket.writableNeedDrain || socket.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        socket.off("drain", done);
        socket.off("close", done);
        resolve();
      };
      socket.on("drain", done);
      socket.on("close", done);
    });
  }

  /** Pauses reading while the client is ahead of us; resumes when it isn't any more. */
  #updateFlow(): void {
    if (this.#socket.destroyed) return;
    // writableNeedDrain: write() returned false and "drain" hasn't fired yet, so the client is
    // not reading its replies fast enough.
    const busy = this.#pending >= this.#maxPending || this.#socket.writableNeedDrain;
    if (busy) this.#socket.pause();
    else if (this.#socket.isPaused()) this.#socket.resume();
  }

  /** Ends our side of the connection once nothing is left to do. */
  #maybeEnd(): void {
    if (this.#pending > 0 || this.#socket.writableEnded) return;
    if (this.#stopped || this.#inputEnded) this.#socket.end();
  }
}

/** A request must be an array of bulk strings: the command name, then its arguments. */
function toRequest(value: RespValue): Buffer[] {
  if (value.kind !== "array" || value.items === null) {
    throw new ProtocolError("a request must be an array of bulk strings");
  }
  return value.items.map((item) => {
    if (item.kind !== "bulk" || item.value === null) {
      throw new ProtocolError("a request must be an array of bulk strings");
    }
    return item.value;
  });
}
```

- **`socket.setTimeout(ms)`** is Node's built-in inactivity timer. Every byte read or written
  restarts it, and it costs nothing per byte: Node refreshes a single timer rather than creating
  one per chunk.
- **"Idle" means no traffic and nothing running.** A COMPACT on a large database can run for
  longer than the timeout with no bytes on the wire. When the timer fires during it, `#pending`
  is above 0, so nothing happens. When the reply is written, that write restarts the timer.
- **The close is `shutdown()`**, the graceful one from Stage 5. Nothing is pending (that's the
  condition), so in practice it ends the connection at once. The client sees end-of-stream with
  no message, as with Redis's `timeout`.

### File 4: `server/src/metrics.ts`

```ts
import { Histogram, type HistogramSnapshot } from "./histogram.js";

export interface CommandMetrics {
  /** How many times it ran. */
  calls: number;
  /** How many of those got an error reply. */
  errors: number;
  /** Time spent running it in the server, µs (not network or queueing time). */
  latency: HistogramSnapshot;
}

/** Everything METRICS returns, apart from the engine's stats. */
export interface ServerMetricsSnapshot {
  uptimeSeconds: number;
  connections: {
    /** Open right now (a gauge). */
    open: number;
    /** Accepted since start (a counter). */
    accepted: number;
    /** Refused since start because the server was full (a counter, ADR-0012). */
    rejected: number;
    /** Closed since start for being idle too long (a counter, ADR-0012). */
    idleClosed: number;
  };
  /** Counters since start. */
  bytes: { received: number; sent: number };
  /** Connections closed for sending something that isn't valid RESP. */
  protocolErrors: number;
  /** Per command, for the commands that have run at least once. */
  commands: Record<string, CommandMetrics>;
}

/**
 * The server's live metrics (concept 7): counters, gauges and latency histograms. Everything is
 * a total since start; whoever reads it computes rates from the difference between two reads.
 */
export class ServerMetrics {
  readonly #startedAt = Date.now();
  readonly #known: ReadonlySet<string>;
  readonly #commands = new Map<string, { calls: number; errors: number; latency: Histogram }>();
  #accepted = 0;
  #rejected = 0;
  #idleClosed = 0;
  #received = 0;
  #sent = 0;
  #protocolErrors = 0;

  /** `known`: the command names to track one by one. */
  constructor(known: Iterable<string>) {
    this.#known = new Set(known);
  }

  connectionAccepted(): void {
    this.#accepted++;
  }

  connectionRejected(): void {
    this.#rejected++;
  }

  connectionIdleClosed(): void {
    this.#idleClosed++;
  }

  bytesReceived(n: number): void {
    this.#received += n;
  }

  bytesSent(n: number): void {
    this.#sent += n;
  }

  protocolError(): void {
    this.#protocolErrors++;
  }

  /**
   * Records one command. Names the server doesn't know are all counted as "UNKNOWN": a client
   * sending millions of made-up names must not make this map grow without limit.
   */
  commandRan(name: string, micros: number, failed: boolean): void {
    const key = this.#known.has(name) ? name : "UNKNOWN";
    let entry = this.#commands.get(key);
    if (entry === undefined) {
      entry = { calls: 0, errors: 0, latency: new Histogram() };
      this.#commands.set(key, entry);
    }
    entry.calls++;
    if (failed) entry.errors++;
    entry.latency.record(micros);
  }

  snapshot(openConnections: number): ServerMetricsSnapshot {
    const commands: Record<string, CommandMetrics> = {};
    for (const [name, entry] of [...this.#commands].sort(([a], [b]) => a.localeCompare(b))) {
      commands[name] = {
        calls: entry.calls,
        errors: entry.errors,
        latency: entry.latency.snapshot(),
      };
    }
    return {
      uptimeSeconds: Math.round((Date.now() - this.#startedAt) / 1000),
      connections: {
        open: openConnections,
        accepted: this.#accepted,
        rejected: this.#rejected,
        idleClosed: this.#idleClosed,
      },
      bytes: { received: this.#received, sent: this.#sent },
      protocolErrors: this.#protocolErrors,
      commands,
    };
  }
}
```

Two counters join `connections`. Both are totals since start, like everything else in `METRICS`
(Stage 7), so the dashboard could chart them as rates later. A rising `rejected` means a client
is leaking connections. A rising `idleClosed` means clients are abandoning them.

### File 5: `server/src/main.ts`

```ts
#!/usr/bin/env node
// Runs the server: node packages/server/dist/main.js [--dir ./data] [--port 7379] [--help]
// Every option is also an environment variable (KVDB_PORT=7379): flags win (ADR-0012).
import path from "node:path";
import { ConfigError, type Spec, formatHelp, loadConfig } from "@kvdb/config";
import { KV } from "@kvdb/engine";
import {
  DEFAULT_HOST,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_PORT,
  KVServer,
} from "./server.js";

const spec = {
  dir: { type: "string", env: "KVDB_DIR", default: "./data", help: "Data directory." },
  host: {
    type: "string",
    env: "KVDB_HOST",
    default: DEFAULT_HOST,
    help: "Address to listen on. 0.0.0.0 accepts connections from other machines.",
  },
  port: {
    type: "integer",
    env: "KVDB_PORT",
    default: DEFAULT_PORT,
    min: 0,
    max: 65535,
    help: "Port to listen on (0: any free port).",
  },
  sync: {
    type: "choice",
    env: "KVDB_SYNC",
    default: "always",
    choices: ["always", "none"],
    help: "always: fsync before replying OK. none: faster, recent writes can be lost in a crash.",
  },
  "max-connections": {
    type: "integer",
    env: "KVDB_MAX_CONNECTIONS",
    default: DEFAULT_MAX_CONNECTIONS,
    min: 1,
    max: 1_000_000,
    help: "Connections open at once; more are refused with an error.",
  },
  "idle-timeout": {
    type: "integer",
    env: "KVDB_IDLE_TIMEOUT",
    default: DEFAULT_IDLE_TIMEOUT_MS / 1000,
    min: 0,
    max: 7 * 24 * 3600,
    help: "Seconds before a silent connection is closed (0: never).",
  },
} satisfies Spec;

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(formatHelp("usage: kvdb-server [options]", spec));
  process.exit(0);
}
let values;
try {
  values = loadConfig(spec, { argv });
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(`kvdb-server: ${err.message} (see --help)`);
  process.exit(2);
}

const db = await KV.open(values.dir, { sync: values.sync === "none" ? "none" : "always" });
if (db.recovery.truncatedBytes > 0) {
  console.log(`recovered from a crash: cut ${db.recovery.truncatedBytes} bytes of torn tail`);
}
const server = await KVServer.start(db, {
  host: values.host,
  port: values.port,
  maxConnections: values["max-connections"],
  idleTimeoutMs: values["idle-timeout"] * 1000,
});
console.log(`kvdb listening on ${values.host}:${server.port}, data in ${path.resolve(values.dir)}`);

let stopping = false;

async function shutdown(signal: string): Promise<void> {
  if (stopping) {
    console.log("second signal: exiting now");
    process.exit(1);
  }
  stopping = true;
  console.log(`${signal}: finishing requests, then closing`);
  await server.close(); // replies to everything already received
  await db.close(); // queued writes reach the disk
  console.log("closed");
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    shutdown(signal).catch((err: unknown) => {
      console.error("shutdown failed", err);
      process.exit(1);
    });
  });
}
```

- **New options:**
  - **`--sync`:** the engine always had `sync: "none"`, but the server couldn't be started with
    it. It's useful for benchmarks and throwaway data, and dangerous otherwise, as its help
    text says.
  - **`--max-connections`** and **`--idle-timeout`**, in seconds for people. The server takes
    milliseconds, because tests need 100 ms.
- **Exit code 2 for a configuration error**, the same convention as the CLI (Stage 6): 1 means
  "it ran and failed", 2 means "you used it wrong".
- `--help`:

```
usage: kvdb-server [options]

Options (flag, then environment variable, then default):
  --dir <value>
      Data directory.
      env KVDB_DIR, default ./data
  --host <value>
      Address to listen on. 0.0.0.0 accepts connections from other machines.
      env KVDB_HOST, default 127.0.0.1
  ...
```

### File 6: `client/src/client.ts`

```ts
import { type Socket, connect } from "node:net";
import { ProtocolError, RespDecoder, type RespValue, encodeCommand } from "@kvdb/protocol";

/** The server answered with an error reply. `code` is its first word, e.g. INVALID_KEY. */
export class ServerError extends Error {
  readonly code: string;
  constructor(message: string) {
    super(message);
    this.name = "ServerError";
    this.code = message.split(" ", 1)[0] ?? "ERR";
  }
}

/** The connection failed or was closed: the command may or may not have been run. */
export class ConnectionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConnectionError";
  }
}

export interface ClientOptions {
  /** Default 127.0.0.1. */
  host?: string;
  /** Default 7379. */
  port?: number;
}

/** A command sent and waiting for its reply. */
interface Waiting {
  resolve(value: RespValue): void;
  reject(error: Error): void;
}

type Key = string | Buffer;

/**
 * A client for the kvdb server. Commands may be sent without waiting for earlier ones
 * (pipelining): replies come back in order, and each is matched to the oldest waiting command.
 */
export class KVClient {
  readonly #socket: Socket;
  readonly #decoder = new RespDecoder();
  /** Commands sent, oldest first, waiting for their replies. */
  readonly #waiting: Waiting[] = [];
  readonly #closed: Promise<void>;
  /** Set once the connection is unusable: every later command fails with it. */
  #failure: ConnectionError | undefined;

  private constructor(socket: Socket) {
    this.#socket = socket;
    this.#closed = new Promise((resolve) => socket.once("close", () => resolve()));
    socket.on("data", (chunk: Buffer) => this.#onData(chunk));
    socket.on("error", (err) => this.#fail(new ConnectionError(err.message, { cause: err })));
    socket.on("close", () => this.#fail(new ConnectionError("connection closed")));
  }

  static connect(options: ClientOptions = {}): Promise<KVClient> {
    return new Promise((resolve, reject) => {
      const socket = connect({
        host: options.host ?? "127.0.0.1",
        port: options.port ?? 7379,
        noDelay: true,
      });
      socket.once("error", reject); // e.g. ECONNREFUSED: no server on that port
      socket.once("connect", () => {
        socket.off("error", reject);
        resolve(new KVClient(socket));
      });
    });
  }

  /**
   * False once the connection has failed or closed: every command will then fail with
   * ConnectionError, and the caller needs a new client.
   */
  get isOpen(): boolean {
    return this.#failure === undefined;
  }

  /** Sends any command. Resolves with the reply; an error reply rejects with ServerError. */
  command(...args: Key[]): Promise<RespValue> {
    if (this.#failure) return Promise.reject(this.#failure);
    return new Promise((resolve, reject) => {
      this.#waiting.push({ resolve, reject });
      this.#socket.write(encodeCommand(args));
    });
  }

  async ping(): Promise<string> {
    const reply = await this.command("PING");
    return reply.kind === "simple" ? reply.value : unexpected(reply);
  }

  async get(key: Key): Promise<Buffer | undefined> {
    const reply = await this.command("GET", key);
    return reply.kind === "bulk" ? (reply.value ?? undefined) : unexpected(reply);
  }

  async set(key: Key, value: Key): Promise<void> {
    const reply = await this.command("SET", key, value);
    if (reply.kind !== "simple") unexpected(reply);
  }

  /** Deletes keys. Returns how many existed. */
  async delete(...keys: Key[]): Promise<number> {
    return integerReply(await this.command("DEL", ...keys));
  }

  /** Returns how many of the keys exist. */
  async exists(...keys: Key[]): Promise<number> {
    return integerReply(await this.command("EXISTS", ...keys));
  }

  /** The server's `db.stats()`. Untrusted JSON from the network: check it before relying on it. */
  async stats(): Promise<unknown> {
    return jsonReply(await this.command("STATS"));
  }

  /** The server's live metrics and engine stats (Stage 7). Untrusted JSON, like stats(). */
  async metrics(): Promise<unknown> {
    return jsonReply(await this.command("METRICS"));
  }

  /** Runs `db.compact()` on the server and returns its result. */
  async compact(): Promise<unknown> {
    return jsonReply(await this.command("COMPACT"));
  }

  /** Waits for the replies already owed, then closes the connection. */
  async close(): Promise<void> {
    this.#socket.end();
    await this.#closed;
  }

  #onData(chunk: Buffer): void {
    this.#decoder.push(chunk);
    for (;;) {
      let reply: RespValue | undefined;
      try {
        reply = this.#decoder.next();
      } catch (err) {
        if (!(err instanceof ProtocolError)) throw err;
        this.#fail(new ConnectionError(`bad reply from server: ${err.message}`, { cause: err }));
        this.#socket.destroy();
        return;
      }
      if (reply === undefined) return;

      const waiting = this.#waiting.shift();
      if (waiting === undefined) {
        // An error nobody asked for is the server explaining why it is closing the connection
        // (e.g. "ERR max number of clients reached"): keep its words for every later command.
        const reason =
          reply.kind === "error"
            ? `server closed the connection: ${reply.message}`
            : "reply received for no command";
        this.#fail(new ConnectionError(reason));
        this.#socket.destroy();
        return;
      }
      if (reply.kind === "error") waiting.reject(new ServerError(reply.message));
      else waiting.resolve(reply);
    }
  }

  /** Marks the connection unusable and rejects every command still waiting. */
  #fail(error: ConnectionError): void {
    this.#failure ??= error;
    for (const waiting of this.#waiting.splice(0)) waiting.reject(this.#failure);
  }
}

function integerReply(reply: RespValue): number {
  return reply.kind === "integer" ? reply.value : unexpected(reply);
}

function jsonReply(reply: RespValue): unknown {
  return reply.kind === "bulk" && reply.value !== null
    ? JSON.parse(reply.value.toString("utf8"))
    : unexpected(reply);
}

function unexpected(reply: RespValue): never {
  throw new ProtocolError(`unexpected ${reply.kind} reply`);
}
```

One change, in `#onData`. Until now, a reply with no command waiting for it meant the server was
broken: "reply received for no command". Now there is one legitimate case: the server refusing a
connection, or one day shutting it down, says why in an error first. The client keeps those words
as its failure, so **every** later command reports
`server closed the connection: ERR max number of clients reached`. Without it, the user would
see a meaningless "connection closed".

If the client had already sent a command when the refusal arrived, that command simply receives
the error as its reply, which is also clear.

### Part 3: the dashboard

### File 7: `dashboard-api/src/main.ts`

```ts
#!/usr/bin/env node
// Runs the dashboard: node apps/dashboard-api/dist/main.js [--port 7380] [--server-port 7379]
// then open http://127.0.0.1:7380. Every option is also an environment variable (ADR-0012).
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, type Spec, formatHelp, loadConfig } from "@kvdb/config";
import { buildApp } from "./app.js";

const spec = {
  host: {
    type: "string",
    env: "KVDB_DASHBOARD_HOST",
    default: "127.0.0.1",
    help: "Address to listen on. The dashboard has no login: keep it on loopback.",
  },
  port: {
    type: "integer",
    env: "KVDB_DASHBOARD_PORT",
    default: 7380,
    min: 1,
    max: 65535,
    help: "Port to listen on.",
  },
  "server-host": {
    type: "string",
    env: "KVDB_SERVER_HOST",
    default: "127.0.0.1",
    help: "The kvdb server to watch.",
  },
  "server-port": {
    type: "integer",
    env: "KVDB_SERVER_PORT",
    default: 7379,
    min: 1,
    max: 65535,
    help: "The kvdb server's port.",
  },
  web: {
    type: "string",
    env: "KVDB_DASHBOARD_WEB",
    default: "",
    help: "The built page (apps/dashboard-web/out). Default: found next to this package.",
  },
  "allow-origin": {
    type: "list",
    env: "KVDB_DASHBOARD_ALLOW_ORIGIN",
    default: [],
    help: "Extra origins allowed to use the API, e.g. http://localhost:3000 for `next dev`.",
  },
} satisfies Spec;

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(formatHelp("usage: kvdb-dashboard [options]", spec));
  process.exit(0);
}
let values;
try {
  values = loadConfig(spec, { argv });
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(`kvdb-dashboard: ${err.message} (see --help)`);
  process.exit(2);
}

const { host, port } = values;
const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = values.web !== "" ? values.web : path.resolve(here, "../../dashboard-web/out");

const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
// "All interfaces" (in a container, 0.0.0.0 is how the published port reaches us).
const wildcard = host === "0.0.0.0" || host === "::";

// The page's own origin: what the browser's address bar will show. For a loopback or wildcard
// address that's this machine, by either of its names. Anything else (another published port,
// a reverse proxy) is added with --allow-origin.
const allowedOrigins = [
  ...(loopback || wildcard
    ? [`http://127.0.0.1:${port}`, `http://localhost:${port}`]
    : [`http://${host}:${port}`]),
  ...values["allow-origin"],
];

if (!loopback) {
  console.warn(
    `warning: listening on ${host}. The dashboard has no login: anyone who can reach this ` +
      `address can run commands on the database. In a container, publish the port on the ` +
      `host's 127.0.0.1 only.`,
  );
}

const app = await buildApp({
  serverHost: values["server-host"],
  serverPort: values["server-port"],
  allowedOrigins,
  webRoot,
});
await app.listen({ host, port });
console.log(`kvdb dashboard on http://${loopback ? host : "127.0.0.1"}:${port}`);
console.log(`watching kvdb server at ${values["server-host"]}:${values["server-port"]}`);
console.log(`allowed origins: ${allowedOrigins.join(", ")}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
```

- The same `@kvdb/config` treatment, with `KVDB_DASHBOARD_*` for its own address and
  `KVDB_SERVER_*` for the database it watches.
- **Wildcard addresses** (concept 3). In its container the dashboard listens on `0.0.0.0`.
  Stage 8's rule would have allowed the origin `http://0.0.0.0:7380`, which no browser ever
  uses. With a wildcard, the allowed origins are the machine's loopback names at that port.
  That matches a port published on `127.0.0.1`, which is what `compose.yaml` does. If you
  publish elsewhere, `KVDB_DASHBOARD_ALLOW_ORIGIN` adds it. The Host check (Stage 8) is derived
  from the same list, so it follows.
- It prints the allowed origins at start-up. When the page gets a 403, this line says why.
- The warning for non-loopback addresses now says what to do in a container.

### Part 4: Docker

### File 8: `Dockerfile`

```
# syntax=docker/dockerfile:1
# One image for the server, the CLI and the dashboard (ADR-0012). compose.yaml runs two
# containers from it. Build: docker build -t kvdb .   Run: docker compose up
ARG NODE_VERSION=24

# ---- Build stage: everything needed to compile. None of it ships. -----------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS build
ENV CI=true NEXT_TELEMETRY_DISABLED=1
RUN npm install --global pnpm@10.34.6
WORKDIR /app

# 1. Download every dependency into pnpm's store. This layer depends on the lockfile only, so
#    it is reused from the cache until a dependency changes, however often the code changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN pnpm fetch

# 2. The source, then install from the store (no network) and build every package and the page.
COPY . .
RUN pnpm install --offline --frozen-lockfile && pnpm build

# 3. Replace the dependencies with production ones, for the parts that run: the packages and the
#    dashboard API. The web app's own dependencies (Next, React, Monaco: hundreds of MiB) are not
#    needed at run time: its exported files are.
RUN rm -rf node_modules packages/*/node_modules apps/*/node_modules \
  && pnpm install --offline --frozen-lockfile --prod \
    --filter "./packages/*" --filter @kvdb/dashboard-api

# ---- Runtime stage: Node, the compiled code, production dependencies, the page. ---------------
FROM node:${NODE_VERSION}-bookworm-slim
ENV NODE_ENV=production \
    KVDB_HOST=0.0.0.0 \
    KVDB_DIR=/data
WORKDIR /app
COPY --from=build /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps/dashboard-api ./apps/dashboard-api
COPY --from=build /app/apps/dashboard-web/out ./apps/dashboard-web/out

# The data lives in a volume, owned by the unprivileged "node" user the base image provides.
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 7379 7380

# Exec form: node itself receives SIGTERM from `docker stop` and shuts down cleanly. (Run with
# --init, or `init: true` in compose, so a tiny init process is PID 1 and forwards signals.)
CMD ["node", "packages/server/dist/main.js"]
```

Read it top to bottom as two images.

**The build stage** has everything needed to compile:

1. `pnpm fetch` reads **only the lockfile** and downloads every package into pnpm's store. This
   layer's inputs are three small files, so Docker reuses it from cache until a dependency
   changes. Editing a `.ts` file skips straight to step 2.
2. `COPY . .` brings in the source (minus `.dockerignore`). `pnpm install --offline` links
   packages from the store without touching the network, and `pnpm build` compiles everything
   and exports the page.
3. `node_modules` is thrown away and reinstalled with `--prod`, **filtered** to the packages and
   the dashboard API. This is the stage's biggest saving. The web app needed Next, React,
   Tailwind and Monaco to **build**, hundreds of MiB, but at run time only its `out/` folder is
   used. The result is about 22 MiB of `node_modules`.

**The runtime stage** starts again from a clean `node:24-bookworm-slim` and copies only the
results. Compilers, dev dependencies, the pnpm store and the web app's source never reach it.

- **`ENV KVDB_HOST=0.0.0.0 KVDB_DIR=/data`**: the image's defaults, through Part 1's variables.
  Inside a container, `127.0.0.1` would make the server unreachable (concept 3).
- **`USER node`**: the base image has an unprivileged user with uid 1000. `/data` is created and
  given to it **before** switching, because afterwards it couldn't create the folder.
- **`VOLUME /data`** marks where state lives. Even a plain `docker run` without `-v` puts it in an
  anonymous volume rather than the container's throwaway layer.
- **`CMD ["node", ...]`**, the exec form. In the shell form, `/bin/sh` is PID 1 and doesn't
  forward SIGTERM, so `docker stop` would wait 10–30 s and then kill the database with SIGKILL.
- **pnpm is installed with `npm install --global pnpm@10.34.6`**, the exact version from
  `package.json`, rather than Corepack. Corepack has been removed from newer Node versions and
  has failed builds over rotated signing keys. One pinned line is simpler.

```
# Only the source goes into the build: dependencies and build output are made inside it, and
# local data or secrets must never end up in an image.
.git
**/node_modules
**/dist
**/.next
**/out
**/*.tsbuildinfo
apps/dashboard-web/public/monaco
apps/dashboard-web/next-env.d.ts
**/test
docs
data
**/*.seg
**/*.log
.env*
.github
```

The build context is everything Docker sends to the builder. Without this file it would include
`node_modules` (hundreds of MiB, and **Windows** binaries that would break a Linux build), `.git`,
local databases, and possibly `.env` secrets baked into a layer forever. Tests and docs aren't
needed to build.

### File 9: `compose.yaml`

```yaml
# kvdb and its dashboard: docker compose up --build, then open http://127.0.0.1:7380
# Data is kept in the "kvdb-data" volume: `docker compose down` keeps it, `down -v` deletes it.
name: kvdb

services:
  kvdb:
    build: .
    image: kvdb:local
    init: true # a tiny init as PID 1: forwards SIGTERM to node, reaps child processes
    # Inside the container the server listens on 0.0.0.0 (set in the image). The port is published
    # on the host's loopback only: other machines still can't connect (journal concept 3).
    ports:
      - "127.0.0.1:7379:7379"
    volumes:
      - kvdb-data:/data
    healthcheck:
      # Not "is the process running" but "does it answer": PING must get PONG.
      test: ["CMD", "node", "packages/cli/dist/main.js", "PING"]
      interval: 5s
      timeout: 3s
      retries: 5
      start_period: 60s # replaying a large log on start-up is not a failure
    stop_grace_period: 30s # time for SIGTERM's clean shutdown before SIGKILL
    restart: unless-stopped

  dashboard:
    build: .
    image: kvdb:local
    init: true
    command: ["node", "apps/dashboard-api/dist/main.js"]
    environment:
      KVDB_DASHBOARD_HOST: 0.0.0.0
      KVDB_SERVER_HOST: kvdb # the service name: Compose's internal DNS resolves it
      # The page is opened as 127.0.0.1:7380 or localhost:7380, which are allowed by default.
      # If you publish it on another port or name, add that origin here, e.g.:
      # KVDB_DASHBOARD_ALLOW_ORIGIN: http://localhost:8080
    ports:
      - "127.0.0.1:7380:7380"
    depends_on:
      kvdb:
        condition: service_healthy
    healthcheck:
      test:
        - CMD
        - node
        - -e
        - "fetch('http://127.0.0.1:7380/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
      interval: 10s
      timeout: 3s
      retries: 3
    restart: unless-stopped

volumes:
  kvdb-data:
```

- **Both services list `build: .` and `image: kvdb:local`.** One image, built once. The second
  build is entirely cached. Without `build` on the dashboard, Compose would try to **pull**
  `kvdb:local` from a registry.
- **`ports: "127.0.0.1:7379:7379"`**: published on the host's loopback only (concept 3). Plain
  `"7379:7379"` would publish on every interface of the host, and on Linux Docker's own firewall
  rules take precedence over `ufw`. That is a classic way databases end up on the internet.
- **The health check runs the real client**: `kvdb-cli PING`, exit code 0 only on `PONG`. The
  CLI connects to `127.0.0.1:7379` **inside** the container, where the server listens on all of
  the container's interfaces.
- **`start_period: 60s`**: failures during the first minute don't count. Opening a large log
  replays it (Stage 3; 0.4 s for 200,000 records, more for gigabytes).
- **`stop_grace_period: 30s`**: the time between SIGTERM and SIGKILL. A clean shutdown finishes
  the commands already received and flushes the engine; 10 s (the default) is tight for a big
  group-commit batch on a slow disk.
- **`depends_on: condition: service_healthy`**: the dashboard starts after the database answers
  `PING`.
- **The dashboard's health check uses Node's built-in `fetch`**: the slim image has no `curl`,
  and installing it for a health check would add a package to keep patched.
- **`restart: unless-stopped`**: restart after a crash or a reboot of Docker, but not if you
  stopped it on purpose.
- **`init: true`**: Docker's tiny init (`tini`) is PID 1. It forwards signals to Node and reaps
  zombie processes. Node as PID 1 would still get SIGTERM, because our code handles it, but it
  doesn't reap children.

### File 10: `scripts/docker-smoke.sh` and the CI job

```sh
#!/usr/bin/env bash
# Builds the image and checks what we ship (ADR-0012): run by CI on Linux, or by hand with
# `bash scripts/docker-smoke.sh` where Docker is installed. Leaves nothing behind.
set -euo pipefail
cd "$(dirname "$0")/.."

export COMPOSE_PROJECT_NAME=kvdb-smoke
step() { printf '\n== %s\n' "$*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }
cli() { docker compose exec -T kvdb node packages/cli/dist/main.js "$@"; }

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then docker compose logs --no-color || true; fi
  docker compose down --volumes --timeout 5 || true
  exit "$status"
}
trap cleanup EXIT

step "build and start; --wait returns once both health checks pass"
docker compose up --build --detach --wait --wait-timeout 180

step "the server answers, through the CLI inside its container"
[ "$(cli PING)" = "PONG" ] || fail "PING"
cli SET greeting "hello from docker" >/dev/null
[ "$(cli --raw GET greeting)" = "hello from docker" ] || fail "GET after SET"

step "the server runs as an unprivileged user"
[ "$(docker compose exec -T kvdb id -u)" != "0" ] || fail "running as root"

step "the dashboard serves the page, the editor and live data"
curl -fsS http://127.0.0.1:7380/ | grep -q "<title>kvdb dashboard</title>" || fail "page"
curl -fsS -o /dev/null http://127.0.0.1:7380/monaco/vs/loader.js || fail "monaco"
curl -fsS http://127.0.0.1:7380/api/health | grep -q '"connected":true' || fail "health"
reply=$(curl -fsS -H 'content-type: application/json' -H 'origin: http://127.0.0.1:7380' \
  -d '{"line":"GET greeting"}' http://127.0.0.1:7380/api/command)
echo "$reply" | grep -q 'hello from docker' || fail "console: $reply"

step "the dashboard refuses another website"
code=$(curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' \
  -H 'origin: https://evil.example' -d '{"line":"PING"}' http://127.0.0.1:7380/api/command)
[ "$code" = "403" ] || fail "foreign origin got $code"

step "docker stop is a clean shutdown (SIGTERM reaches node), not a kill after 30 s"
start=$(date +%s)
docker compose stop kvdb
took=$(( $(date +%s) - start ))
echo "stopped in ${took}s"
[ "$took" -lt 10 ] || fail "stop took ${took}s: SIGTERM did not reach the server"
docker compose logs --no-color kvdb | grep -q "SIGTERM: finishing requests" || fail "no clean shutdown"

step "the data survives a restart, and recreating the containers (named volume)"
docker compose start kvdb
docker compose up --detach --wait --wait-timeout 120
[ "$(cli --raw GET greeting)" = "hello from docker" ] || fail "lost after restart"
docker compose down --timeout 30
docker compose up --detach --wait --wait-timeout 120
[ "$(cli --raw GET greeting)" = "hello from docker" ] || fail "lost after down and up"

step "image size"
docker image ls kvdb:local --format '{{.Repository}}:{{.Tag}} {{.Size}}'

printf '\nAll Docker checks passed.\n'
```

- **`set -euo pipefail`**: stop at the first failing command, an unset variable, or a failure
  inside a pipe. Without it a shell script carries on after errors and reports success.
- **`trap cleanup EXIT`**: whatever happens, the containers and the volume are removed. On
  failure it first prints every container's log, so a red CI run explains itself.
- **`up --wait`** waits for the health checks instead of sleeping a guessed number of seconds.
- **The clean-shutdown check.** `docker compose stop` sends SIGTERM and waits up to 30 s. If
  SIGTERM reached Node, the server finishes in about a second. If it didn't (shell-form `CMD`,
  no handler), the stop takes the full 30 s and ends in SIGKILL. So the test measures the time
  (under 10 s) **and** looks for the shutdown message in the log.
- **Two persistence checks**: `stop`/`start` (same container), and `down` then `up` (new
  containers, same named volume). The second is the one that proves the data isn't stored in the
  container.

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:

jobs:
  check:
    name: ${{ matrix.os }}
    runs-on: ${{ matrix.os }}
    strategy:
      fail-fast: false
      matrix:
        # Both on purpose: file durability (fsync, rename) behaves differently.
        os: [ubuntu-latest, windows-latest]
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm format:check
      - run: pnpm lint
      - run: pnpm typecheck
      - run: pnpm test
      # Every package compiles, and the dashboard exports as static files (Stage 8).
      - run: pnpm build

  docker:
    # Builds the image we ship and checks it end to end (scripts/docker-smoke.sh, ADR-0012).
    # Linux only: that's where the containers run.
    name: docker
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
      - run: bash scripts/docker-smoke.sh
```

The `docker` job runs next to the two `check` jobs, on Linux only, because that is where the
containers run. `timeout-minutes: 20` stops a hung build from running for GitHub's default six
hours.

### The tests

The project now has **280 tests** in 25 files. 15 are new, and two existing ones changed:

- **`config/test/config.test.ts`** (8 tests);
- **`server/test/limits.test.ts`** (7 tests);
- `server/test/metrics.test.ts` and `dashboard-api/test/live.test.ts` include the two new
  counters.

```ts
import { describe, expect, it } from "vitest";
import { ConfigError, type Spec, formatHelp, loadConfig } from "../src/index.js";

const spec = {
  host: { type: "string", env: "T_HOST", default: "127.0.0.1", help: "Address to listen on." },
  port: { type: "integer", env: "T_PORT", default: 7379, min: 0, max: 65535, help: "Port." },
  sync: {
    type: "choice",
    env: "T_SYNC",
    default: "always",
    choices: ["always", "none"],
    help: "fsync.",
  },
  "allow-origin": { type: "list", env: "T_ORIGINS", default: [], help: "Extra origins." },
} satisfies Spec;

describe("loadConfig", () => {
  it("uses the defaults when nothing is set", () => {
    expect(loadConfig(spec, { argv: [], env: {} })).toEqual({
      host: "127.0.0.1",
      port: 7379,
      sync: "always",
      "allow-origin": [],
    });
  });

  it("takes the flag over the environment, and the environment over the default", () => {
    const env = { T_HOST: "0.0.0.0", T_PORT: "8000" };
    const config = loadConfig(spec, { argv: ["--port", "9000"], env });
    expect(config.port).toBe(9000); // flag beats env
    expect(config.host).toBe("0.0.0.0"); // env beats default
  });

  it("treats an empty variable as unset", () => {
    expect(loadConfig(spec, { argv: [], env: { T_PORT: "" } }).port).toBe(7379);
  });

  it("reads lists from repeated flags or a comma-separated variable", () => {
    expect(
      loadConfig(spec, { argv: [], env: { T_ORIGINS: "http://a:1, http://b:2," } })["allow-origin"],
    ).toEqual(["http://a:1", "http://b:2"]);
    const flags = ["--allow-origin", "http://c:3", "--allow-origin", "http://d:4"];
    expect(
      loadConfig(spec, { argv: flags, env: { T_ORIGINS: "http://a:1" } })["allow-origin"],
    ).toEqual(["http://c:3", "http://d:4"]);
  });

  it("refuses invalid numbers, naming where they came from", () => {
    for (const bad of ["", "abc", "1e3", "7.5", "70000", "-1", "0x10"]) {
      expect(() => loadConfig(spec, { argv: ["--port", bad], env: {} })).toThrow(ConfigError);
    }
    expect(() => loadConfig(spec, { argv: [], env: { T_PORT: "abc" } })).toThrow(
      'T_PORT must be a whole number from 0 to 65535, got "abc"',
    );
    expect(() => loadConfig(spec, { argv: ["--port", "abc"], env: {} })).toThrow(/^--port /);
  });

  it("refuses a value outside the choices", () => {
    expect(() => loadConfig(spec, { argv: ["--sync", "sometimes"], env: {} })).toThrow(
      '--sync must be one of always, none, got "sometimes"',
    );
  });

  it("refuses unknown flags and stray words as ConfigError", () => {
    expect(() => loadConfig(spec, { argv: ["--prot", "1"], env: {} })).toThrow(ConfigError);
    expect(() => loadConfig(spec, { argv: ["extra"], env: {} })).toThrow(ConfigError);
    expect(() => loadConfig(spec, { argv: ["--port"], env: {} })).toThrow(ConfigError);
  });
});

describe("formatHelp", () => {
  it("lists every option with its variable and default", () => {
    const text = formatHelp("usage: test [options]", spec);
    expect(text).toContain("--port <value>");
    expect(text).toContain("env T_PORT, default 7379");
    expect(text).toContain("--sync <value> (always | none)");
    expect(text).toContain("env T_ORIGINS, default none");
  });
});
```

The "invalid numbers" test lists the inputs that lenient parsing gets wrong: `""`, `"1e3"`,
`"7.5"`, `"0x10"`. Each one is a real bug in some program that used `Number()` or `parseInt()`.

```ts
import { ConnectionError, KVClient } from "@kvdb/client";
import { KV } from "@kvdb/engine";
import { encodeCommand } from "@kvdb/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KVServer, type ServerOptions } from "../src/index.js";
import { connectRaw, makeTempDir, removeDir, waitUntil } from "./helpers.js";

/** The connection cap and idle timeouts (ADR-0012, journal Stage 9 concept 5). */
describe("server limits", () => {
  let dir: string | undefined;
  let db: KV | undefined;
  let server: KVServer | undefined;
  const clients: KVClient[] = [];

  async function start(options: ServerOptions) {
    dir = await makeTempDir();
    db = await KV.open(dir, { sync: "none" });
    server = await KVServer.start(db, { port: 0, ...options });
    return server;
  }

  async function client(): Promise<KVClient> {
    const c = await KVClient.connect({ port: server!.port });
    clients.push(c);
    return c;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.allSettled(clients.splice(0).map((c) => c.close()));
    await server?.close();
    await db?.close();
    if (dir) await removeDir(dir);
    server = db = dir = undefined;
  });

  describe("maxConnections", () => {
    it("refuses one connection too many with an error, then closes it", async () => {
      await start({ maxConnections: 2 });
      const a = await client();
      const b = await client();

      const raw = await connectRaw(server!.port);
      await raw.closed; // the server closes it straight away...
      expect(raw.replies).toEqual([
        { kind: "error", message: "ERR max number of clients reached" }, // ...after saying why
      ]);

      // The two that got in are unaffected.
      expect(await a.ping()).toBe("PONG");
      expect(await b.ping()).toBe("PONG");
      const m = server!.metrics();
      expect(m.connections).toMatchObject({ open: 2, accepted: 2, rejected: 1 });
    });

    it("lets the client library report the reason", async () => {
      await start({ maxConnections: 1 });
      await client();
      const refused = await client();
      await waitUntil(() => !refused.isOpen);
      await expect(refused.ping()).rejects.toThrow(
        new ConnectionError("server closed the connection: ERR max number of clients reached"),
      );
    });

    it("makes room again when a connection closes", async () => {
      await start({ maxConnections: 1 });
      const first = await client();
      await first.close();
      await waitUntil(() => server!.metrics().connections.open === 0);
      expect(await (await client()).ping()).toBe("PONG");
    });
  });

  describe("idle timeout", () => {
    it("closes a connection that sends nothing", async () => {
      await start({ idleTimeoutMs: 100 });
      const raw = await connectRaw(server!.port);
      const started = Date.now();
      await raw.closed;
      expect(Date.now() - started).toBeGreaterThanOrEqual(90);
      expect(raw.replies).toEqual([]); // closed silently, as Redis does
      await waitUntil(() => server!.metrics().connections.open === 0);
      expect(server!.metrics().connections).toMatchObject({ open: 0, idleClosed: 1 });
    });

    it("keeps a connection that keeps talking", async () => {
      await start({ idleTimeoutMs: 150 });
      const c = await client();
      for (let i = 0; i < 6; i++) {
        await new Promise((resolve) => setTimeout(resolve, 60)); // 360 ms in all
        expect(await c.ping()).toBe("PONG");
      }
      expect(server!.metrics().connections.idleClosed).toBe(0);
    });

    it("doesn't count a long-running command as idle", async () => {
      await start({ idleTimeoutMs: 100 });
      // A GET that takes 300 ms, three idle periods, with nothing on the wire meanwhile.
      const realGet = db!.get.bind(db!);
      vi.spyOn(db!, "get").mockImplementation(async (key) => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return realGet(key);
      });
      const raw = await connectRaw(server!.port);
      raw.socket.write(encodeCommand(["GET", "k"]));
      await raw.waitForReplies(1);
      expect(raw.replies[0]).toEqual({ kind: "bulk", value: null });
      // Still a working connection: the next command is answered, not ignored.
      raw.socket.write(encodeCommand(["PING"]));
      await raw.waitForReplies(2);
      expect(raw.replies[1]).toEqual({ kind: "simple", value: "PONG" });
      // Once nothing more comes, the connection is idle and is closed.
      await raw.closed;
      expect(server!.metrics().connections.idleClosed).toBe(1);
    });

    it("can be turned off with 0", async () => {
      await start({ idleTimeoutMs: 0 });
      const raw = await connectRaw(server!.port);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(raw.socket.destroyed).toBe(false);
      raw.socket.end();
      await raw.closed;
    });
  });
});
```

- **The idle tests use a 100–150 ms timeout.** The behaviour is the same at 5 minutes, and the
  test runs in a fraction of a second.
- **"doesn't count a long-running command as idle"** makes `db.get` take 300 ms (three timeout
  periods) by wrapping the real method with `vi.spyOn`. During that time nothing crosses the
  wire. It then checks three things:
  1. the reply arrives;
  2. the **next** command is answered too (the part a mutation showed was needed, below);
  3. only afterwards is the connection closed as idle.
- **The cap tests** use a raw socket to see the exact error reply, and the client library to
  check the message a user would see.

**Mutation checks.** Each mutation was applied alone, then the package's tests were run:

| Mutation                                   | Caught by                                                         |
| ------------------------------------------ | ----------------------------------------------------------------- |
| Cap off by one (`>` instead of `>=`)       | "refuses one connection too many…"                                |
| Refused connection closed without a reason | "refuses one connection too many…", "lets the client library…"    |
| Rejections not counted                     | "refuses one connection too many…"                                |
| Idle timer never set                       | "closes a connection that sends nothing"                          |
| A running command counts as idle           | "doesn't count a long-running command as idle" (**strengthened**) |
| Idle closes not counted                    | "closes a connection that sends nothing"                          |
| Client loses the server's closing reason   | "lets the client library report the reason"                       |
| Environment beats the flag                 | "takes the flag over the environment…"                            |
| Empty variable counts as set               | "treats an empty variable as unset"                               |
| Lenient number parsing (`Number()`)        | "refuses invalid numbers…"                                        |
| Range not checked                          | "refuses invalid numbers…"                                        |
| Choices not checked                        | "refuses a value outside the choices"                             |
| List items not trimmed                     | "reads lists from repeated flags or a comma-separated variable"   |

All 13 caught, after one fix. On the first run, "a running command counts as idle" survived.
With the mutation, the idle timer fires during the slow GET and starts a graceful shutdown. A
graceful shutdown still finishes and answers the GET, so the test, which only checked that
reply, passed. What breaks is everything **after**: the connection has stopped taking commands.
The test now sends a PING right after the slow reply and expects PONG.

## Results

- **`pnpm check`**: format, lint, typecheck and **280 / 280 tests**. `pnpm build` green.
- **The Dockerfile's steps, run by hand on Windows** (Docker isn't installed on this machine):
  1. `pnpm fetch`, an offline frozen install, then `pnpm build`;
  2. the filtered production install: 81 packages, 22 MiB;
  3. the server and dashboard started from the result, configured **only** through `KVDB_*`
     variables: `PING`, `SET`/`GET`, the page, Monaco, `/api/health`, the console and the
     health-check command all worked;
  4. a foreign `Origin` got 403;
  5. `--port abc` and `KVDB_SYNC=sometimes` stopped start-up with exit code 2 and the messages
     shown above.
- **The image itself**, in CI on Linux (run 51049828122, all three jobs green): it built, both
  health checks passed, and every check in `scripts/docker-smoke.sh` passed. That covers the CLI
  and the dashboard inside the containers, the non-root user, the 403, a `docker stop` under 10 s
  with the clean-shutdown message, and the data surviving `stop`/`start` and `down`/`up`. It
  passed on the first run.
- **CI now also runs on `stage-*` branches.** It used to run only for `main` and pull requests, so
  pushing this branch started nothing. Each stage is now checked, image included, before it
  reaches `main`.

## What building it taught us

**1. Inside a container, "localhost" moves.** The safe default from Stage 5, listening on
`127.0.0.1`, makes a containerised server unreachable even from the host. The safety doesn't
disappear; it moves one level out: listen on everything **inside** the container, publish on
the host's loopback **outside**. The dashboard needed the same idea for its origin list. The
address it listens on and the address the browser uses are now different things.

**2. Graceful code can hide a bug from a test.** The idle-timeout mutation survived because the
shutdown it triggered was polite enough to answer the command in flight. The test checked the
thing that still worked. Asking "what would a user notice?" (their next command ignored) gave a
test that fails.

**3. The image is the product, so test the image.** 280 passing tests say nothing about a
shell-form `CMD` that turns every `docker stop` into a kill, a data directory owned by root, or a
missing volume. Each of those is invisible until a user loses data. They are checked by
observable behaviour: stop time, log line, `id -u`, data after `down` and `up`.

**4. One place for configuration.** Two programs with hand-written option parsing had already
drifted (different wording, different checks). Declaring options as data made the flags, the
environment variables, the validation, the error messages and `--help` agree by construction.

## Questions and answers

**Q9.1** _"Your database listens on 127.0.0.1 by default. Why does that stop working inside a
Docker container, and how do you expose it without exposing it to everyone?"_

_Answer:_ Because a container has its **own** network namespace, and with it its own loopback
interface. `127.0.0.1` inside the container is the container itself. A server listening there
accepts connections only from processes in that same container: not from the host, not from the
dashboard's container, not through a published port, since Docker forwards published ports to
the container's external interface.

So the fix has two halves:

- **Inside, listen on all interfaces**: `0.0.0.0`. Our image sets `KVDB_HOST=0.0.0.0`. Inside the
  container, that only means its private interface on Docker's network.
- **Outside, decide who can reach it, by publishing.**
  - `-p 7379:7379` publishes on every interface of the host, so anyone on the network can
    connect. On Linux, Docker's own firewall rules take effect before tools like `ufw`, so a
    host firewall you thought was protecting the port may not be.
  - We publish `127.0.0.1:7379:7379`: only programs on the host can connect. That is the same
    guarantee as the original default, enforced one level further out.
  - Containers in the same Compose project don't need publishing at all. The dashboard reaches
    the database as `kvdb:7379` over the project's private network.

The dashboard had the matching browser-side problem. It listens on `0.0.0.0`, but the browser
calls it `127.0.0.1:7380` or `localhost:7380`, and those are what its Origin and Host checks
must allow. Any other published address is added explicitly (`KVDB_DASHBOARD_ALLOW_ORIGIN`).

The rule: **"where it listens" and "who can reach it" are separate decisions**. Make the second
one explicitly, at the outermost layer.

**Q9.2** _"Nothing is attacking your server. Why does it need a connection limit and idle
timeouts?"_

_Answer:_ Because the usual threat is not an attacker but a **bug or an accident**, and without
limits a problem in one client becomes an outage for all of them.

- **Connections cost scarce resources.** Each one holds a file descriptor (a process typically
  gets 1,024 to 65,536), buffers, and work in our metrics. A client that opens a connection
  per request and forgets to close it, which is a common pooling mistake, will eventually use
  them all. Then `accept` fails for **every** client. Worse, the engine needs descriptors too:
  opening the next segment file would fail, and a client bug would become a database write
  failure.
- **Connections get abandoned silently.** A laptop lid closes, a NAT router forgets a mapping, a
  container is killed. TCP sends nothing when nobody talks, so the server's side stays open
  forever. Over weeks these accumulate.

What we built:

- **A cap of 1,000 connections.** The next one is **accepted**, told
  `ERR max number of clients reached`, and closed. This is what Redis does. The point is a
  **clear** failure: the leaking client sees exactly why, instead of a timeout. The client library
  keeps that message for every later command, and `METRICS` counts the rejections, so the
  dashboard can show who is leaking.
- **A 5-minute idle timeout**: no traffic and **no command running**. A long COMPACT isn't idle.
  Clients that really want long-lived quiet connections send `PING` now and then, or the
  operator raises or disables the timeout.
- **TCP keep-alive** (probes after 60 s of silence) detects peers that have vanished, even with
  the timeout off.

Limits also make behaviour **predictable**. You can state the server's worst case (1,000
connections, each with at most 1,000 queued commands, Stage 5) and size the machine for it.
Without them, the worst case is "whatever the clients do".

**Q9.3** _"What happens to in-flight writes when someone runs `docker stop` on your database
container? And when the container is killed instead?"_

_Answer:_ **`docker stop`** sends SIGTERM to the container's PID 1, waits for the grace period
(we set 30 s), then sends SIGKILL.

- Our PID 1 is Docker's tiny init (`init: true`). It forwards SIGTERM to Node, which receives it
  directly because `CMD` is in exec form, not wrapped in a shell. The server's Stage 5 handler then:
  1. stops accepting connections;
  2. finishes every command already received and sends its reply;
  3. closes the connections;
  4. closes the engine, which waits for the pending group-commit batch to be written and
     fsynced.
- Nothing acknowledged is lost, and nothing received is dropped. The CI smoke test checks that
  this really happens: the stop must take under 10 s (a missed SIGTERM would take the full 30 s
  and end in SIGKILL), and the log must show the shutdown message.

**Killed** (`docker kill`, the grace period running out, the OOM killer) means SIGKILL: the process
stops between two instructions, with no clean-up.

- **Acknowledged writes survive.** With `sync: always`, a client only hears OK after the record
  is written **and fsynced** (Stage 2; with group commit, Stage 7, the whole batch is fsynced
  before anyone in it is answered).
- **Unacknowledged writes may or may not be there**: the client got no reply, so it can't know
  (Stage 6's "maybe sent"). A record cut halfway is a **torn tail**. On the next start, recovery
  (Stage 3) finds it by its length and CRC, cuts it off, and reports how many bytes it cut.
- A subtlety: killing a **process** doesn't lose data the process already handed to the OS.
  The kernel's page cache still writes it out. Even `sync: none` survives `docker kill`. What
  fsync protects against is the **machine** stopping: power loss, a kernel crash, or Docker
  Desktop's VM dying.
- And the data has to be somewhere that outlives the container: the named volume. The smoke
  test proves it with `down` and `up`, which create new containers.

<div class="page-break"></div>

# 13. Addendum — The in-app guide ("the kvdb book")

**Status:** Done (22 Dec 2026). 286 / 286 tests, `pnpm check` and `pnpm build` green, checked in
a browser in light, dark and phone sizes.

## Goal

Someone opening the dashboard for the first time, me in six months or anyone else, should be
able to find out **from the page itself**:

- what kvdb is, and what it is not (it speaks Redis-style commands, not SQL or MongoDB queries);
- every command it understands, with examples they can try;
- how to write a command (quotes, escapes, key names);
- what the errors mean;
- how it works inside, what survives a crash, how fast it is, its limits;
- what it doesn't do yet, how to configure it, and where the project is going.

All of it sits in a **side panel on the left**, opened by a **Guide** button at the top left of
the header.

## What the user sees

- **Guide** button (book icon) at the top left. It becomes **Close guide** while the panel is
  open.
- **The panel** lists twelve chapters as chips at the top; a click scrolls the panel to that
  chapter. The chapters are Overview, Quick start, Commands, Writing commands, Errors, How it
  works, Durability, Performance, Limits, Not (yet) in kvdb, Configuration and Roadmap.
- **Commands** has a filter box and one card per command: syntax, what it does, the reply,
  examples, and notes. Commands that change data say so.
- **Try** buttons, next to every example, put the line in the console editor. They don't run it:
  the user reads the command and presses Enter. That matters for `DEL` and `COMPACT`. The
  examples in Errors have "See it" buttons, which show the error happening.
- **Esc** or the × closes the panel. Whether it was open is remembered for the next visit.
- **Wide screens (1024 px and up):** the panel sits beside the dashboard, which moves right to
  make room, so you can read and type at the same time.
- **Narrow screens:** the panel covers the page, over a dimmed backdrop; a click on the backdrop
  closes it. Pressing Try closes it too, so the console with the command in it is visible.

## Design decisions

**1. The content is data, not markup.** Commands, errors, limits, performance numbers, options
and the roadmap live in `lib/guide.ts` as typed arrays. The component only draws them. That gives
two things:

- the text can be **tested**: every command the server has must be documented, and every example
  must be a line the console can run (see Tests);
- editing the guide means editing a list, not hunting through JSX.

The explanations (How it works, Durability, Quick start) stay as prose in the component: they are
writing, not records.

**2. Try inserts, it doesn't run.** Running on click would be one click from deleting data
(`DEL`), and it would hide the most useful part of the lesson: the line in the editor is exactly
what you'd type.

**3. The console hands the page an `insert` function.** Monaco loads asynchronously, so the page
can't reach the editor directly. The console calls `onReady(insert)` from Monaco's `onMount`;
the page keeps the function in a ref and gives the guide a `tryLine` callback. The guide doesn't
know Monaco exists.

**4. Remembered with localStorage, read after the first render.** The page is a static export:
its HTML is built at build time, where there is no browser and no localStorage. If the first
render read localStorage, the browser's first render could differ from that HTML, and React
would report a hydration mismatch. So the first render always has the panel closed, and an
effect opens it if it was open last time.

**5. The test imports the real server and the real tokenizer.** The guide test compares
against the server's own command table (`COMMAND_NAMES`, now exported from `@kvdb/server`) and
splits every example with the CLI's `tokenize`. Both are dev dependencies of the web app, and the
web Vitest config gained the `@kvdb/source` condition the other packages use. Nothing from
them goes into the page bundle.

## Code walkthrough

### `apps/dashboard-web/lib/guide.ts` (new)

Everything the guide says that is a **record**: one entry per command, error, limit, number,
option or roadmap item. `CommandDoc.writes` marks commands that change data. `Fact` is a label
and a value, the shape shared by most chapters.

```ts
/**
 * The content of the dashboard's Guide ("the kvdb book"): what the database offers, every
 * command, how it works, how it performs. Kept as data, apart from the component that draws it,
 * so tests can check it against the server (test/guide.test.ts): every command the server knows
 * is documented, and every example is a line the console can run.
 */

export interface CommandDoc {
  name: string;
  /** How to write it. Words in <angle brackets> are placeholders. */
  syntax: string;
  summary: string;
  /** What comes back. */
  reply: string;
  /** Lines to try, exactly as typed in the console. */
  examples: string[];
  notes?: string[];
  /** Changes or removes data: the guide marks it so nobody runs it by accident. */
  writes?: boolean;
}

export const COMMAND_DOCS: CommandDoc[] = [
  {
    name: "SET",
    syntax: "SET <key> <value>",
    summary: "Stores a value under a key. If the key already has a value, it is replaced.",
    reply: "OK, once the value is safely on disk (fsynced, with the default sync mode).",
    examples: [
      "SET greeting hello",
      'SET user:1:name "Abhay Tiwari"',
      'SET config \'{"theme":"dark","lang":"en"}\'',
      'SET bytes "a\\x00\\xffb"',
    ],
    notes: [
      "Values are bytes: text, JSON, images, anything up to 1 MiB.",
      "Replacing a value doesn't free its old bytes on disk until COMPACT runs.",
    ],
    writes: true,
  },
  {
    name: "GET",
    syntax: "GET <key>",
    summary: "Reads the value stored under a key.",
    reply: 'The value, shown quoted ("hello"), or (nil) if the key doesn\'t exist.',
    examples: ["GET greeting", "GET user:1:name", "GET does-not-exist"],
    notes: [
      'Bytes that aren\'t printable text are shown escaped, e.g. "a\\x00\\xffb": the console never prints raw control bytes.',
      "Every read is checked against the record's CRC32 checksum: damaged data is reported, never returned.",
    ],
  },
  {
    name: "DEL",
    syntax: "DEL <key> [<key> ...]",
    summary: "Deletes one or more keys.",
    reply: "(integer) how many of the keys existed and were deleted.",
    examples: ["DEL greeting", "DEL user:1:name user:2:name"],
    notes: [
      "A delete is written to the log as a tombstone record, so it survives a restart.",
      "Deleting a key that doesn't exist isn't an error: it just isn't counted.",
    ],
    writes: true,
  },
  {
    name: "EXISTS",
    syntax: "EXISTS <key> [<key> ...]",
    summary: "Counts how many of the given keys exist.",
    reply: "(integer) the number of keys found.",
    examples: ["EXISTS greeting", "EXISTS user:1:name user:2:name user:3:name"],
  },
  {
    name: "PING",
    syntax: "PING [<message>]",
    summary: "Checks that the server is alive and answering.",
    reply: "PONG, or your message back.",
    examples: ["PING", "PING hello"],
    notes: [
      "Docker's health check runs exactly this. Clients that stay quiet for long use it to keep their connection open (idle timeout: 5 minutes).",
    ],
  },
  {
    name: "STATS",
    syntax: "STATS",
    summary: "Describes the storage: keys, bytes on disk, how much is live, the segment files.",
    reply:
      "JSON: keys, totalBytes, liveBytes, segments [{ id, bytes, liveBytes, active }], commits { batches, writes }.",
    examples: ["STATS"],
    notes: [
      "totalBytes − liveBytes is dead space: old values and deleted keys that COMPACT would reclaim.",
    ],
  },
  {
    name: "COMPACT",
    syntax: "COMPACT",
    summary:
      "Rewrites the closed segment files keeping only live records, then deletes the old files.",
    reply: "JSON: segmentsCompacted, bytesBefore, bytesAfter.",
    examples: ["COMPACT"],
    notes: [
      "The active segment (the one being written) is never compacted, so a database with a single segment has nothing to compact.",
      "Reads and writes keep working while it runs. It is crash-safe: the new file only replaces the old ones once it is complete and fsynced.",
      "The Compact button in the Segments panel runs this same command.",
    ],
    writes: true,
  },
  {
    name: "METRICS",
    syntax: "METRICS",
    summary:
      "Live counters from the server: uptime, connections, bytes, per-command calls, errors and latency histograms, plus STATS.",
    reply:
      "JSON. Everything is a total since the server started; this dashboard turns it into rates.",
    examples: ["METRICS"],
    notes: ["This dashboard calls it once a second, and leaves its own calls out of every chart."],
  },
  {
    name: "QUIT",
    syntax: "QUIT",
    summary: "Closes your connection (from kvdb-cli or your own client).",
    reply: "OK, then the server closes the connection.",
    examples: [],
    notes: [
      "The dashboard's console refuses it: it would only close the dashboard's own connection.",
    ],
  },
];

export interface ErrorDoc {
  code: string;
  meaning: string;
  example?: string;
}

/** Error replies start with a code, as in Redis, so programs can tell them apart. */
export const ERROR_DOCS: ErrorDoc[] = [
  {
    code: "ERR unknown command",
    meaning: "The command name isn't one of the commands above.",
    example: "HELLO",
  },
  {
    code: "ERR wrong number of arguments",
    meaning: "Too few or too many words for the command.",
    example: "GET",
  },
  { code: "INVALID_KEY", meaning: "The key is empty or longer than 1 KiB.", example: 'GET ""' },
  { code: "VALUE_TOO_LARGE", meaning: "The value is over 1 MiB." },
  {
    code: "STORAGE_FAILED",
    meaning:
      "A disk write or fsync failed. The database turns read-only to protect what is already stored; restart it once the disk is fixed.",
  },
  {
    code: "CORRUPTED",
    meaning:
      "A stored record failed its checksum: the data on disk was damaged. Nothing wrong is ever returned as a value.",
  },
  { code: "DB_CLOSED", meaning: "The server is shutting down." },
  {
    code: "ERR max number of clients reached",
    meaning:
      "The server already has its maximum number of connections (1,000 by default). Close unused connections, or raise --max-connections.",
  },
  {
    code: "ERR protocol error",
    meaning:
      "A client sent bytes that aren't valid RESP. The server replies once, then closes that connection.",
  },
];

export interface Fact {
  label: string;
  value: string;
}

export const LIMITS: Fact[] = [
  { label: "Key size", value: "1 byte to 1 KiB (any bytes, including binary)" },
  { label: "Value size", value: "0 bytes to 1 MiB (any bytes)" },
  { label: "Segment file size", value: "64 MiB, then a new segment starts" },
  { label: "Connections", value: "1,000 at once (--max-connections)" },
  {
    label: "Idle connections",
    value: "Closed after 5 minutes of silence (--idle-timeout; 0 = never)",
  },
  {
    label: "Commands queued per connection",
    value: "1,000; beyond that the server stops reading until it catches up",
  },
  {
    label: "Keys",
    value: "As many as fit in memory: every key, with its position on disk, is kept in RAM",
  },
];

/** Numbers from `pnpm bench` on a laptop (Stage 7, docs/benchmarks/RESULTS.md). */
export const PERFORMANCE: Fact[] = [
  { label: "Durable writes, 1 caller", value: "~1,150 / s, p50 0.8 ms" },
  { label: "Durable writes, 16 callers", value: "~18,400 / s, p50 0.8 ms (group commit)" },
  { label: "Durable writes, 64 callers", value: "~68,500 / s, p50 0.9 ms" },
  { label: "SET over TCP, 16 clients", value: "~10,900 / s, p50 1.3 ms" },
  { label: "Open a log of 200,000 records", value: "~0.4 s" },
  { label: "Compact 44 MiB", value: "~1.3 s" },
];

export interface OptionDoc {
  flag: string;
  env: string;
  fallback: string;
  meaning: string;
}

export const SERVER_OPTIONS: OptionDoc[] = [
  { flag: "--dir", env: "KVDB_DIR", fallback: "./data", meaning: "Where the data files live" },
  {
    flag: "--host",
    env: "KVDB_HOST",
    fallback: "127.0.0.1",
    meaning: "Address to listen on (only this machine by default)",
  },
  { flag: "--port", env: "KVDB_PORT", fallback: "7379", meaning: "TCP port" },
  {
    flag: "--sync",
    env: "KVDB_SYNC",
    fallback: "always",
    meaning:
      "always: fsync before OK. none: faster, recent writes can be lost if the machine crashes",
  },
  {
    flag: "--max-connections",
    env: "KVDB_MAX_CONNECTIONS",
    fallback: "1000",
    meaning: "Connections open at once",
  },
  {
    flag: "--idle-timeout",
    env: "KVDB_IDLE_TIMEOUT",
    fallback: "300",
    meaning: "Seconds before a silent connection is closed (0 = never)",
  },
];

/** Not available (yet): what someone used to SQL or Redis may look for. */
export const NOT_YET: Fact[] = [
  {
    label: "Queries (SQL, filters, ranges)",
    value:
      "Not available: you read a key by its exact name. A SQL-like language is planned (extra E5).",
  },
  {
    label: "Listing keys (KEYS, SCAN)",
    value:
      "Not available: keep your own index key, or name keys so you know them (user:1, user:2...).",
  },
  { label: "Expiry (TTL)", value: "Planned next (extra E1)." },
  { label: "Transactions", value: "Planned (extra E4). Each command is atomic on its own." },
  {
    label: "Data types (lists, hashes, numbers)",
    value: "Values are plain bytes. Store JSON if you need structure.",
  },
  {
    label: "Users and passwords",
    value: "None: keep the server on 127.0.0.1, as it is by default.",
  },
  { label: "Replication", value: "Single server. Planned (extra E6)." },
];

export const ROADMAP: Fact[] = [
  { label: "E1 TTL", value: "Keys that expire after a time" },
  { label: "E2 Live internals view", value: "Watch records being appended and compacted" },
  {
    label: "E3 LSM tree + Bloom filters",
    value: "A second engine design, for data bigger than memory",
  },
  { label: "E4 Transactions", value: "Several commands applied all-or-nothing" },
  { label: "E5 SQL-like queries", value: "Ask questions about values, not just keys" },
  { label: "E6 Replication", value: "Copies of the data on other servers" },
];
```

### `apps/dashboard-web/components/Guide.tsx` (new)

The panel. Points worth noticing:

- **Two effects, not one.** Focus moves to the close button once, when the panel opens
  (`[]` dependencies). Esc is a separate effect depending only on `onClose`, which the page
  keeps stable with `useCallback`. The first draft had a single effect depending on `props`. A
  new `props` object arrives on every render, and the page re-renders every second with live
  data, so focus would have been pulled back to the × every second, out of the console. The
  browser check confirms focus stays in the editor.
- **`jump` scrolls the panel, not the page.** `scrollIntoView` scrolls every scrollable ancestor,
  including the window. Using `scrollTo` on the panel's own scroll box, with the chapter's
  `offsetTop`, moves only the panel. The box is `relative` so `offsetTop` is measured from it.
- **The filter** matches the name, syntax, summary and examples, so "del" finds `DEL`, and also
  `COMPACT`, whose summary says it "deletes the old files".
- **`<Diagram>`** is an ordered list of four boxes with arrows: clients, TCP server, engine,
  disk. No canvas or SVG, so it follows the theme and reads well in a screen reader.

```tsx
"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  COMMAND_DOCS,
  type CommandDoc,
  ERROR_DOCS,
  type Fact,
  LIMITS,
  NOT_YET,
  PERFORMANCE,
  ROADMAP,
  SERVER_OPTIONS,
} from "../lib/guide";

/** The chapters, in reading order: id for the link, title for the nav. */
const CHAPTERS = [
  ["overview", "Overview"],
  ["start", "Quick start"],
  ["commands", "Commands"],
  ["writing", "Writing commands"],
  ["errors", "Errors"],
  ["inside", "How it works"],
  ["durability", "Durability"],
  ["performance", "Performance"],
  ["limits", "Limits"],
  ["not-yet", "Not (yet) in kvdb"],
  ["config", "Configuration"],
  ["roadmap", "Roadmap"],
] as const;

/**
 * "The kvdb book": a side panel on the left with everything a user needs to know about this
 * database: what it offers, every command with examples to try, how it works, how fast it is
 * and what it doesn't do. The content is in lib/guide.ts.
 */
export function Guide(props: { onClose: () => void; onTry: (line: string) => void }) {
  const [filter, setFilter] = useState("");
  const body = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);

  // Focus starts on the close button when the panel opens, so keyboard users land inside it.
  // Only on open: the page re-renders every second with live data, and focus must stay put.
  useEffect(() => {
    close.current?.focus();
  }, []);

  // Esc closes the panel.
  const { onClose } = props;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Scroll the panel only. scrollIntoView would also scroll the page behind it.
  const jump = (id: string) => {
    const chapter = body.current?.querySelector<HTMLElement>(`#guide-${id}`);
    if (chapter) body.current?.scrollTo({ top: chapter.offsetTop - 16, behavior: "smooth" });
  };

  const words = filter.trim().toLowerCase();
  const commands = COMMAND_DOCS.filter(
    (c) =>
      words === "" ||
      [c.name, c.syntax, c.summary, ...c.examples].some((t) => t.toLowerCase().includes(words)),
  );

  return (
    <aside
      id="kvdb-guide"
      aria-label="kvdb guide"
      className="fixed inset-y-0 left-0 z-40 flex w-full max-w-md flex-col lg:w-[28rem] lg:max-w-none border-r border-line bg-surface shadow-xl lg:shadow-none"
    >
      <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
        <div>
          <h2 className="text-base font-semibold">The kvdb book</h2>
          <p className="text-xs text-ink-2">What it does, every command, how it works</p>
        </div>
        <button
          ref={close}
          type="button"
          onClick={props.onClose}
          aria-label="Close the guide"
          className="rounded-md px-2 py-1 text-lg leading-none text-ink-2 hover:bg-grid hover:text-ink"
        >
          ×
        </button>
      </div>

      <nav aria-label="Chapters" className="flex flex-wrap gap-1.5 border-b border-line px-5 py-3">
        {CHAPTERS.map(([id, title]) => (
          <button
            key={id}
            type="button"
            onClick={() => jump(id)}
            className="rounded-full border border-line px-2.5 py-0.5 text-xs text-ink-2 hover:bg-grid hover:text-ink"
          >
            {title}
          </button>
        ))}
      </nav>

      <div ref={body} className="relative flex-1 overflow-y-auto px-5 py-4 text-sm leading-relaxed">
        <Chapter id="overview" title="What kvdb is">
          <P>
            kvdb is a <b>key-value database</b> written from scratch in TypeScript. You store a{" "}
            <b>value</b> under a <b>key</b> and get it back by that exact key, like a dictionary
            that lives on disk and survives restarts and crashes.
          </P>
          <P>
            It doesn&apos;t use SQL or MongoDB&apos;s query language. You send short <b>commands</b>{" "}
            in the style of Redis (<Code>SET</Code>, <Code>GET</Code>, <Code>DEL</Code>...) over
            TCP, using the Redis wire protocol (RESP).
          </P>
          <Facts
            facts={[
              { label: "Model", value: "Keys and values, both raw bytes" },
              {
                label: "Storage",
                value: "Append-only log on disk + index in memory (Bitcask design)",
              },
              { label: "Durability", value: "OK means fsynced to disk; crash recovery on start" },
              { label: "Access", value: "TCP port 7379: kvdb-cli, this dashboard, or any client" },
            ]}
          />
        </Chapter>

        <Chapter id="start" title="Quick start">
          <P>
            The easiest way to start is the <b>Console</b> on this page: type a command and press
            Enter. Every example in this guide has a <b>Try</b> button that puts it in the console
            for you; it runs only when you press Enter.
          </P>
          <Steps
            steps={[
              ["SET greeting hello", "store a value"],
              ["GET greeting", "read it back"],
              ["EXISTS greeting", "check it's there (1)"],
              ["DEL greeting", "delete it"],
              ["GET greeting", "now (nil)"],
            ]}
            onTry={props.onTry}
          />
          <P>From a terminal, the same commands work with the CLI:</P>
          <Pre>
            {`# interactive: type commands, Tab completes
node packages/cli/dist/main.js

# one command, then exit
node packages/cli/dist/main.js SET greeting hi

# the exact bytes, e.g. into a file
node packages/cli/dist/main.js --raw GET photo > p.jpg`}
          </Pre>
        </Chapter>

        <Chapter id="commands" title="Commands">
          <input
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Filter commands…"
            aria-label="Filter commands"
            className="mb-3 w-full rounded-md border border-line bg-surface px-3 py-1.5 text-sm placeholder:text-ink-2"
          />
          {commands.length === 0 && <P>No command matches “{filter}”.</P>}
          {commands.map((doc) => (
            <CommandCard key={doc.name} doc={doc} onTry={props.onTry} />
          ))}
        </Chapter>

        <Chapter id="writing" title="Writing commands">
          <P>
            A command is words separated by spaces. The first word is the command; case doesn&apos;t
            matter.
          </P>
          <Facts
            facts={[
              {
                label: '"double quotes"',
                value:
                  'Group words: SET name "Abhay Tiwari". Escapes work inside: \\n \\r \\t \\" \\\\ and \\xHH for any byte.',
              },
              {
                label: "'single quotes'",
                value: "Group words, everything literal: handy for JSON, SET doc '{\"a\":1}'.",
              },
              {
                label: "Key names",
                value:
                  "Any bytes. A common habit is parts joined by colons: user:42:email, order:2026:1001.",
              },
              {
                label: "Several lines",
                value: "Shift+Enter adds a line; Enter runs each line in order.",
              },
              { label: "History", value: "↑ and ↓ bring back earlier commands." },
            ]}
          />
          <Examples
            lines={[
              'SET quote "She said \\"hi\\""',
              'SET doc \'{"name":"kvdb","stars":5}\'',
              'SET tab "a\\tb"',
            ]}
            onTry={props.onTry}
          />
        </Chapter>

        <Chapter id="errors" title="Errors">
          <P>Errors are shown with ✕. The first word is a code that programs can check.</P>
          <dl className="space-y-2">
            {ERROR_DOCS.map((e) => (
              <div key={e.code}>
                <dt className="font-mono text-xs font-semibold">{e.code}</dt>
                <dd className="text-ink-2">
                  {e.meaning}
                  {e.example !== undefined && (
                    <>
                      {" "}
                      <TryButton
                        line={e.example}
                        onTry={props.onTry}
                        label={`See it: ${e.example}`}
                      />
                    </>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </Chapter>

        <Chapter id="inside" title="How it works">
          <Diagram />
          <P>
            <b>Writes append.</b> A SET never changes data in place: it adds a <b>record</b> to the
            end of the current log file (a <b>segment</b>). Each record is an 11-byte header (a
            CRC32 checksum, the type, the key and value lengths), then the key, then the value. A
            DEL appends a <b>tombstone</b> record. Appending is the fastest thing a disk does, and a
            crash can only damage the very end of the file.
          </P>
          <P>
            <b>The index is in memory.</b> The <b>keydir</b> maps every key to where its newest
            value is on disk: segment, position, size. A GET is one lookup in memory plus one read
            from disk, however big the database is.
          </P>
          <P>
            <b>Segments and compaction.</b> When a segment reaches 64 MiB a new one starts. Old
            values and deleted keys stay in the old files as dead bytes until <Code>COMPACT</Code>{" "}
            copies only the live records into a new file, swaps it in atomically, and deletes the
            old ones. The Segments panel shows live and dead bytes per file.
          </P>
          <P>
            <b>Group commit.</b> Writes arriving at the same time share one write and one fsync, so
            64 writers are about 60× faster than one at a time, and nobody is told OK before their
            data is on disk.
          </P>
          <P>
            <b>The server.</b> Clients talk RESP over TCP. Each connection runs its commands in
            order, can send many without waiting (pipelining), and is slowed down rather than
            buffered without limit if it stops reading replies (backpressure).
          </P>
        </Chapter>

        <Chapter id="durability" title="Durability: what survives what">
          <Facts
            facts={[
              {
                label: "OK received",
                value:
                  "The record was written and fsynced: it survives a crash or power cut (default --sync always).",
              },
              {
                label: "Crash mid-write",
                value:
                  "On start, recovery reads every segment, checks each record's checksum, and cuts off a half-written last record (a torn tail).",
              },
              {
                label: "Damage in the middle",
                value: "Refused with CORRUPTED instead of silently losing or inventing data.",
              },
              {
                label: "Clean stop (Ctrl+C, docker stop)",
                value: "Finishes the commands already received, replies, flushes, then exits.",
              },
              {
                label: "--sync none",
                value:
                  "Faster; survives a crash of kvdb itself, but writes from the last moments can be lost if the machine loses power.",
              },
            ]}
          />
        </Chapter>

        <Chapter id="performance" title="Performance">
          <P>
            Measured with <Code>pnpm bench</Code> on a laptop with durable writes (fsync before OK).
            The tiles and charts on this page show your own numbers live.
          </P>
          <Facts facts={PERFORMANCE} />
          <P>
            Rule of thumb: reads cost one disk read; durable writes cost one fsync per batch, so
            throughput grows with the number of concurrent writers.
          </P>
        </Chapter>

        <Chapter id="limits" title="Limits">
          <Facts facts={LIMITS} />
        </Chapter>

        <Chapter id="not-yet" title="Not (yet) in kvdb">
          <Facts facts={NOT_YET} />
        </Chapter>

        <Chapter id="config" title="Configuration">
          <P>
            Every server option is a flag or an environment variable; the flag wins.{" "}
            <Code>--help</Code> lists them all.
          </P>
          <table className="w-full text-xs">
            <thead className="text-ink-2">
              <tr>
                <th className="py-1 text-left font-normal">Flag / variable</th>
                <th className="py-1 text-left font-normal">Default</th>
              </tr>
            </thead>
            <tbody>
              {SERVER_OPTIONS.map((o) => (
                <tr key={o.flag} className="border-t border-line align-top">
                  <td className="py-1.5 pr-2">
                    <div className="font-mono">{o.flag}</div>
                    <div className="font-mono text-ink-2">{o.env}</div>
                    <div className="text-ink-2">{o.meaning}</div>
                  </td>
                  <td className="py-1.5 font-mono">{o.fallback}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <P>With Docker, one command starts the database and this dashboard:</P>
          <Pre>docker compose up --build</Pre>
        </Chapter>

        <Chapter id="roadmap" title="Roadmap">
          <Facts facts={ROADMAP} />
        </Chapter>
      </div>
    </aside>
  );
}

function Chapter(props: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={`guide-${props.id}`} className="mb-8 scroll-mt-4">
      <h3 className="mb-2 text-sm font-semibold">{props.title}</h3>
      {props.children}
    </section>
  );
}

function P(props: { children: ReactNode }) {
  return <p className="mb-3">{props.children}</p>;
}

function Code(props: { children: ReactNode }) {
  return <code className="rounded bg-grid px-1 py-0.5 font-mono text-xs">{props.children}</code>;
}

function Pre(props: { children: ReactNode }) {
  return (
    <pre className="mb-3 overflow-x-auto rounded-md border border-line p-3 font-mono text-xs">
      {props.children}
    </pre>
  );
}

function Facts(props: { facts: Fact[] }) {
  return (
    <dl className="mb-3 space-y-2">
      {props.facts.map((f) => (
        <div key={f.label}>
          <dt className="text-xs font-semibold">{f.label}</dt>
          <dd className="text-ink-2">{f.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function TryButton(props: { line: string; onTry: (line: string) => void; label?: string }) {
  return (
    <button
      type="button"
      onClick={() => props.onTry(props.line)}
      title="Put this in the console (press Enter there to run it)"
      className="rounded border border-line px-1.5 py-0.5 text-xs text-ink hover:bg-grid"
    >
      {props.label ?? "Try"}
    </button>
  );
}

function Examples(props: { lines: string[]; onTry: (line: string) => void }) {
  return (
    <ul className="mb-3 space-y-1.5">
      {props.lines.map((line) => (
        <li key={line} className="flex items-center justify-between gap-2">
          <code className="truncate font-mono text-xs">{line}</code>
          <TryButton line={line} onTry={props.onTry} />
        </li>
      ))}
    </ul>
  );
}

function Steps(props: { steps: [string, string][]; onTry: (line: string) => void }) {
  return (
    <ol className="mb-3 space-y-1.5">
      {props.steps.map(([line, what], i) => (
        <li key={i} className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate">
            <span className="text-ink-2">{i + 1}.</span>{" "}
            <code className="font-mono text-xs">{line}</code>{" "}
            <span className="text-xs text-ink-2">{what}</span>
          </span>
          <TryButton line={line} onTry={props.onTry} />
        </li>
      ))}
    </ol>
  );
}

function CommandCard(props: { doc: CommandDoc; onTry: (line: string) => void }) {
  const { doc } = props;
  return (
    <article className="mb-4 rounded-md border border-line p-3">
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <h4 className="font-mono text-sm font-semibold">{doc.name}</h4>
        {doc.writes === true && <span className="text-xs text-ink-2">changes data</span>}
      </div>
      <div className="mb-2 font-mono text-xs text-ink-2">{doc.syntax}</div>
      <p className="mb-2">{doc.summary}</p>
      <p className="mb-2 text-xs">
        <span className="font-semibold">Reply: </span>
        <span className="text-ink-2">{doc.reply}</span>
      </p>
      {doc.examples.length > 0 && <Examples lines={doc.examples} onTry={props.onTry} />}
      {doc.notes !== undefined && (
        <ul className="list-disc space-y-1 pl-4 text-xs text-ink-2">
          {doc.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
    </article>
  );
}

/** The layers a command goes through, top to bottom. */
function Diagram() {
  const layers: [string, string][] = [
    ["Clients", "kvdb-cli · this dashboard · your program"],
    ["TCP server :7379", "RESP protocol, one queue per connection"],
    ["Engine", "keydir in memory: key → segment, position, size"],
    ["Disk", "segment files: append-only records, CRC32 each"],
  ];
  return (
    <ol aria-label="Architecture" className="mb-4 flex flex-col items-stretch">
      {layers.map(([title, detail], i) => (
        <li key={title} className="flex flex-col items-center">
          {i > 0 && (
            <span aria-hidden className="text-ink-2">
              ↓
            </span>
          )}
          <div className="w-full rounded-md border border-line px-3 py-2 text-center">
            <div className="text-xs font-semibold">{title}</div>
            <div className="text-xs text-ink-2">{detail}</div>
          </div>
        </li>
      ))}
    </ol>
  );
}
```

### `apps/dashboard-web/app/page.tsx` (changed)

The page owns the panel's state and joins the guide to the console:

- `guideOpen` starts `false` and an effect restores the saved value (design decision 4);
- `insert` is a ref holding the console's insert function; `tryLine` calls it, closes the
  panel on narrow screens, and scrolls the console into view;
- on wide screens the content gets `lg:pl-[28rem]`, the panel's width, so nothing is hidden
  under it.

```tsx
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Console } from "../components/Console";
import { Charts } from "../components/Charts";
import { Guide } from "../components/Guide";
import { Header } from "../components/Header";
import { Segments } from "../components/Segments";
import { Tiles } from "../components/Tiles";
import { useLive } from "../lib/live";

const GUIDE_KEY = "kvdb.guideOpen";

export default function Page() {
  const live = useLive();
  const latest = live.points.at(-1);

  // The guide panel: open or closed, remembered across visits. Read after the first render,
  // because the static HTML is built without a browser and must match it.
  const [guideOpen, setGuideOpen] = useState(false);
  useEffect(() => {
    setGuideOpen(localStorage.getItem(GUIDE_KEY) === "1");
  }, []);
  const showGuide = useCallback((open: boolean) => {
    setGuideOpen(open);
    localStorage.setItem(GUIDE_KEY, open ? "1" : "0");
  }, []);
  const closeGuide = useCallback(() => showGuide(false), [showGuide]);

  // The console gives us its "put this text in the editor" function once Monaco has loaded.
  const insert = useRef<((text: string) => void) | null>(null);
  const onConsoleReady = useCallback((fn: (text: string) => void) => {
    insert.current = fn;
  }, []);
  const tryLine = useCallback(
    (line: string) => {
      insert.current?.(line);
      // On a small screen the guide covers the console: close it so the user sees the command.
      if (!window.matchMedia("(min-width: 1024px)").matches) showGuide(false);
      document.getElementById("console")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    },
    [showGuide],
  );

  return (
    <>
      {guideOpen && (
        <>
          {/* Small screens: the guide covers the page, and a click outside it closes it. */}
          <div
            aria-hidden
            onClick={closeGuide}
            className="fixed inset-0 z-30 bg-black/40 lg:hidden"
          />
          <Guide onClose={closeGuide} onTry={tryLine} />
        </>
      )}
      {/* Large screens: the guide sits beside the page, which moves right to make room. */}
      <div className={guideOpen ? "lg:pl-[28rem]" : undefined}>
        <main className="mx-auto flex max-w-7xl flex-col gap-6 p-6">
          <Header
            link={live.link}
            status={live.status}
            latest={latest}
            guideOpen={guideOpen}
            onGuide={() => showGuide(!guideOpen)}
          />
          <Tiles latest={latest} />
          <Charts points={live.points} />
          <div className="grid gap-6 lg:grid-cols-2">
            <Segments latest={latest} />
            <div id="console">
              <Console onReady={onConsoleReady} />
            </div>
          </div>
        </main>
      </div>
    </>
  );
}
```

### `apps/dashboard-web/components/Header.tsx` (changed)

The Guide button, on the left before the title. `aria-expanded` and `aria-controls` tell
assistive technology that it opens and closes the panel with id `kvdb-guide`.

```tsx
import type { LivePoint, ServerStatus } from "@kvdb/dashboard-api";
import { formatUptime } from "../lib/format";
import type { Link } from "../lib/live";
import { StatusBadge } from "./StatusBadge";

/**
 * Two links can fail, and the header says which: page → dashboard API (the WebSocket), and
 * dashboard API → database server (`status`, from the poller). On the left, the button that
 * opens the guide.
 */
export function Header(props: {
  link: Link;
  status: ServerStatus | null;
  latest: LivePoint | undefined;
  guideOpen: boolean;
  onGuide: () => void;
}) {
  const { link, status, latest } = props;
  let badge;
  if (link !== "open" || status === null) {
    badge =
      link === "closed" ? (
        <StatusBadge state="critical" label="Dashboard API unreachable, retrying" />
      ) : (
        <StatusBadge state="pending" label="Connecting to the dashboard API" />
      );
  } else if (status.connected) {
    badge = <StatusBadge state="good" label={`Connected to ${status.address}`} />;
  } else {
    badge = <StatusBadge state="critical" label={`${status.address} down: ${status.error}`} />;
  }

  return (
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={props.onGuide}
          aria-expanded={props.guideOpen}
          aria-controls="kvdb-guide"
          className="flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1 text-sm hover:bg-grid"
        >
          <BookIcon />
          {props.guideOpen ? "Close guide" : "Guide"}
        </button>
        <h1 className="text-xl font-semibold">kvdb</h1>
      </div>
      <div className="flex flex-wrap items-baseline gap-4">
        {badge}
        {status?.connected === true && latest !== undefined && (
          <span className="text-sm text-ink-2">up {formatUptime(latest.uptimeSeconds)}</span>
        )}
      </div>
    </header>
  );
}

function BookIcon() {
  return (
    <svg
      aria-hidden
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2 4h6a4 4 0 0 1 4 4v12a3 3 0 0 0-3-3H2z" />
      <path d="M22 4h-6a4 4 0 0 0-4 4v12a3 3 0 0 1 3-3h7z" />
    </svg>
  );
}
```

### `apps/dashboard-web/components/Console.tsx` (changed)

One new prop, `onReady`. In `onMount`, after `setText` is defined, the console passes the page
a function that sets the editor text (cursor at the end) and focuses the editor. Everything else
is unchanged from Stage 8.

```tsx
"use client";

import Editor, { type Monaco, type OnMount, loader } from "@monaco-editor/react";
import type { ConsoleResult } from "@kvdb/dashboard-api";
import type * as MonacoApi from "monaco-editor";
import { useEffect, useRef, useState } from "react";
import { runCommand } from "../lib/api";
import { COMMANDS, History, commandLines } from "../lib/commands";
import { Card } from "./Card";

// Load the editor from this site (public/monaco, copied by scripts/copy-monaco.mjs), never from
// a CDN: no third-party script on a page that can run database commands (ADR-0011).
loader.config({ paths: { vs: "/monaco/vs" } });

interface Entry {
  id: number;
  input: string;
  result: ConsoleResult | "running";
}

/** A minimal language for the editor: the command word highlighted, quoted strings coloured. */
function registerLanguage(monaco: Monaco): void {
  if (monaco.languages.getLanguages().some((l: { id: string }) => l.id === "kvdb")) return;
  monaco.languages.register({ id: "kvdb" });
  monaco.languages.setMonarchTokensProvider("kvdb", {
    ignoreCase: true,
    keywords: [...COMMANDS],
    tokenizer: {
      root: [
        [/^\s*[a-z]+/, { cases: { "@keywords": "keyword", "@default": "identifier" } }],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'[^']*'/, "string"],
      ],
    },
  });
  monaco.languages.registerCompletionItemProvider("kvdb", {
    provideCompletionItems: (model: MonacoApi.editor.ITextModel, position: MonacoApi.Position) => {
      const word = model.getWordUntilPosition(position);
      const before = model.getLineContent(position.lineNumber).slice(0, word.startColumn - 1);
      if (before.trim() !== "") return { suggestions: [] }; // commands only as the first word
      const range = {
        startLineNumber: position.lineNumber,
        endLineNumber: position.lineNumber,
        startColumn: word.startColumn,
        endColumn: word.endColumn,
      };
      return {
        suggestions: COMMANDS.map((name) => ({
          label: name,
          kind: monaco.languages.CompletionItemKind.Keyword,
          insertText: name,
          range,
        })),
      };
    },
  });
}

/**
 * Editor themes: Monaco's own, with the background set to the card's surface colour
 * (globals.css), so the editor sits in the page instead of on a grey box.
 */
function defineThemes(monaco: Monaco): void {
  monaco.editor.defineTheme("kvdb-light", {
    base: "vs",
    inherit: true,
    rules: [],
    colors: { "editor.background": "#ffffff" },
  });
  monaco.editor.defineTheme("kvdb-dark", {
    base: "vs-dark",
    inherit: true,
    rules: [],
    colors: { "editor.background": "#191919" },
  });
}

/** Follows the system's light or dark setting, as the rest of the page does. */
function useEditorTheme(): string {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    setDark(query.matches);
    const onChange = (event: MediaQueryListEvent) => setDark(event.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return dark ? "kvdb-dark" : "kvdb-light";
}

/**
 * The command console. Enter runs (Shift+Enter adds a line; each line is one command, run in
 * order), Up and Down walk the history. Replies are shown as kvdb-cli shows them: labelled, with
 * unprintable bytes escaped. React puts them in the page as text, never as HTML.
 */
export function Console(props: { onReady?: (insert: (text: string) => void) => void }) {
  const theme = useEditorTheme();
  const [entries, setEntries] = useState<Entry[]>([]);
  const history = useRef(new History());
  const nextId = useRef(0);
  const log = useRef<HTMLDivElement>(null);

  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight });
  }, [entries]);

  async function run(text: string): Promise<void> {
    for (const line of commandLines(text)) {
      history.current.add(line);
      const id = nextId.current++;
      setEntries((all) => [...all, { id, input: line, result: "running" }]);
      const result = await runCommand(line);
      setEntries((all) => all.map((e) => (e.id === id ? { ...e, result } : e)));
      // The API or the server is unreachable: the next lines would fail the same way.
      if (!result.ok && result.status === 502) break;
    }
  }

  const onMount: OnMount = (editor, monaco) => {
    registerLanguage(monaco);
    const model = editor.getModel();
    if (model) monaco.editor.setModelLanguage(model, "kvdb");
    editor.focus();

    const setText = (text: string) => {
      editor.setValue(text);
      const last = editor.getModel()?.getLineCount() ?? 1;
      editor.setPosition({
        lineNumber: last,
        column: editor.getModel()?.getLineMaxColumn(last) ?? 1,
      });
    };
    // Hand the page a way to put text in the editor (the guide's "Try" buttons). It doesn't
    // run: the user reads the command, then presses Enter.
    props.onReady?.((text) => {
      setText(text);
      editor.focus();
    });

    // Every key binding waits while the completion list is open: there Enter and the arrows
    // belong to the list.
    const precondition = "!suggestWidgetVisible";
    editor.addAction({
      id: "kvdb.run",
      label: "Run",
      keybindings: [monaco.KeyCode.Enter],
      precondition,
      run: () => {
        const text = editor.getValue();
        if (commandLines(text).length === 0) return;
        editor.setValue("");
        void run(text);
      },
    });
    editor.addAction({
      id: "kvdb.historyBack",
      label: "Previous command",
      keybindings: [monaco.KeyCode.UpArrow],
      precondition,
      run: () => {
        if ((editor.getPosition()?.lineNumber ?? 1) > 1) {
          editor.trigger("keyboard", "cursorUp", null);
          return;
        }
        const previous = history.current.back(editor.getValue());
        if (previous !== undefined) setText(previous);
      },
    });
    editor.addAction({
      id: "kvdb.historyForward",
      label: "Next command",
      keybindings: [monaco.KeyCode.DownArrow],
      precondition,
      run: () => {
        const line = editor.getPosition()?.lineNumber ?? 1;
        if (line < (editor.getModel()?.getLineCount() ?? 1)) {
          editor.trigger("keyboard", "cursorDown", null);
          return;
        }
        const next = history.current.forward();
        if (next !== undefined) setText(next);
      },
    });
  };

  return (
    <Card
      title="Console"
      aside={
        <button type="button" onClick={() => setEntries([])} className="hover:text-ink">
          Clear
        </button>
      }
    >
      <div
        ref={log}
        className="mb-3 h-64 overflow-auto rounded-md border border-line p-3 font-mono text-xs"
        aria-live="polite"
      >
        {entries.length === 0 && (
          <p className="text-ink-2">
            Type a command, for example SET greeting &quot;hello world&quot;, and press Enter.
          </p>
        )}
        {entries.map((entry) => (
          <div key={entry.id} className="mb-2">
            <div className="text-ink-2">&gt; {entry.input}</div>
            <Reply result={entry.result} />
          </div>
        ))}
      </div>
      <div className="overflow-hidden rounded-md border border-line">
        <Editor
          height="72px"
          defaultLanguage="plaintext"
          theme={theme}
          beforeMount={defineThemes}
          onMount={onMount}
          loading={<div className="p-2 text-xs text-ink-2">Loading editor…</div>}
          options={{
            minimap: { enabled: false },
            lineNumbers: "off",
            glyphMargin: false,
            folding: false,
            lineDecorationsWidth: 8,
            scrollBeyondLastLine: false,
            renderLineHighlight: "none",
            overviewRulerLanes: 0,
            wordWrap: "on",
            fontSize: 13,
            automaticLayout: true,
            ariaLabel: "Command input",
          }}
        />
      </div>
      <p className="mt-2 text-xs text-ink-2">Enter runs · Shift+Enter new line · ↑ ↓ history</p>
    </Card>
  );
}

function Reply(props: { result: Entry["result"] }) {
  const { result } = props;
  if (result === "running") return <div className="text-ink-2">…</div>;
  if (!result.ok) {
    const note =
      result.sent === "maybe" ? " (it may have reached the server: check before retrying)" : "";
    return (
      <div>
        <span aria-hidden className="text-critical">
          ✕{" "}
        </span>
        {result.error}
        <span className="text-ink-2">{note}</span>
      </div>
    );
  }
  if (result.reply.kind === "error") {
    return (
      <div>
        <span aria-hidden className="text-critical">
          ✕{" "}
        </span>
        {result.reply.display}
      </div>
    );
  }
  return <pre className="whitespace-pre-wrap break-all">{result.reply.display}</pre>;
}
```

### `apps/dashboard-web/test/guide.test.ts` (new)

The guide is a promise to its reader, and these tests keep it:

- the documented commands equal the server's `COMMAND_NAMES`, no more, no fewer, so a new
  command without docs fails the build;
- every command the console suggests is documented;
- no command is documented twice;
- every example splits into arguments with the CLI's real tokenizer and starts with its own
  command (a typo like `GTE` fails);
- every command but `QUIT` has an example;
- error examples tokenize.

```ts
import { TokenizeError, tokenize } from "@kvdb/cli";
import { COMMAND_NAMES } from "@kvdb/server";
import { describe, expect, it } from "vitest";
import { COMMANDS } from "../lib/commands";
import { COMMAND_DOCS, ERROR_DOCS } from "../lib/guide";

// The guide is a promise to the reader: "this is what kvdb understands". These tests keep that
// promise when commands are added or examples edited.

const documented = COMMAND_DOCS.map((d) => d.name);

/** The command name an example line starts with, as the server will see it. */
function commandOf(line: string): string {
  const args = tokenize(line);
  expect(args.length, `"${line}" has no command`).toBeGreaterThan(0);
  return Buffer.from(args[0]!).toString("latin1").toUpperCase();
}

describe("the guide", () => {
  it("documents every command the server understands, and no other", () => {
    expect([...documented].sort()).toEqual([...COMMAND_NAMES].sort());
  });

  it("documents every command the console suggests", () => {
    for (const name of COMMANDS) expect(documented).toContain(name);
  });

  it("documents each command once", () => {
    expect(new Set(documented).size).toBe(documented.length);
  });

  it("has examples that split into arguments and start with their own command", () => {
    for (const doc of COMMAND_DOCS) {
      for (const line of doc.examples) {
        expect(() => tokenize(line), line).not.toThrow(TokenizeError);
        expect(commandOf(line), line).toBe(doc.name);
      }
    }
  });

  it("gives every command except QUIT an example to try", () => {
    for (const doc of COMMAND_DOCS) {
      if (doc.name !== "QUIT") expect(doc.examples.length, doc.name).toBeGreaterThan(0);
    }
  });

  it("has error examples that are real commands", () => {
    for (const e of ERROR_DOCS) {
      if (e.example === undefined) continue;
      expect(() => tokenize(e.example!), e.example).not.toThrow();
    }
  });
});
```

### `apps/dashboard-web/vitest.config.ts` (changed)

```ts
import { defineProject } from "vitest/config";

export default defineProject({
  // Only the pure parts of lib/ are tested here (formatting, chart series, the guide's content).
  // The components are checked by hand in a browser against a running server (see the journal).
  // The guide test imports the server and the CLI: resolve them to their TypeScript source, as
  // the other packages' tests do. Setting conditions replaces Vite's defaults, so those are
  // listed too.
  ssr: { resolve: { conditions: ["@kvdb/source", "module", "node", "development|production"] } },
  test: {
    name: "dashboard-web",
    include: ["test/**/*.test.ts"],
  },
});
```

### `apps/dashboard-web/package.json` (changed)

`@kvdb/cli` and `@kvdb/server` added as dev dependencies, for the test only.

```json
{
  "name": "@kvdb/dashboard-web",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "node scripts/copy-monaco.mjs && next dev",
    "build": "node scripts/copy-monaco.mjs && next build",
    "typecheck": "tsc -p tsconfig.json --noEmit"
  },
  "dependencies": {
    "@monaco-editor/react": "4.7.0",
    "monaco-editor": "0.58.0",
    "next": "16.5.3",
    "react": "19.3.1",
    "react-dom": "19.3.1",
    "recharts": "3.11.3"
  },
  "devDependencies": {
    "@kvdb/cli": "workspace:*",
    "@kvdb/dashboard-api": "workspace:*",
    "@kvdb/server": "workspace:*",
    "@tailwindcss/postcss": "4.3.5",
    "@types/react": "19.3.4",
    "@types/react-dom": "^19.3.0",
    "tailwindcss": "4.3.5"
  }
}
```

### `packages/server/src/index.ts` (changed)

`COMMAND_NAMES` is exported, so the guide test can compare against the server's real command
table.

```ts
export {
  KVServer,
  DEFAULT_HOST,
  DEFAULT_PORT,
  type MetricsReport,
  type ServerOptions,
} from "./server.js";
export { COMMAND_NAMES } from "./commands.js";
export { Histogram, type HistogramSnapshot } from "./histogram.js";
export type { CommandMetrics, ServerMetricsSnapshot } from "./metrics.js";
export type { ConnectionInfo } from "./connection.js";
```

## Results

- **`pnpm check`:** format, lint, typecheck and **286 / 286 tests** (6 new). `pnpm build` is
  green.
- **Browser check** in headless Chrome against a real server and dashboard:
  - focus lands on the close button when the panel opens;
  - Try put `SET greeting hello` in the editor, Enter ran it (`OK`), the Keys tile went to 1;
  - after 3.5 s of live updates, focus was still in the editor;
  - the filter "del" left `DEL` and `COMPACT`;
  - Esc closed the panel;
  - after a reload the open panel was remembered;
  - light, dark and a 420 px phone width all looked right;
  - no console errors.
- **Mutation checks**, both caught:
  - delete the `METRICS` entry → 2 tests fail (server commands, console commands);
  - change an example to `GTE does-not-exist` → the example test fails.

- **CI found an old flaky test.** On the push, one Ubuntu run timed out in Stage 5's
  `close() finishes the commands already received`, while the run for `main` on the same commit
  passed. The test polled every 5 ms for "the server has commands queued", but on a fast Linux
  disk all 20 SETs could finish between two polls: the condition was never seen and the wait
  timed out. The server was right; the test could miss the moment it waited for. Fix: wait for
  the **first reply**, an event that can't be missed and proves the batch has arrived, and send
  200 commands so most are still queued when `close()` runs. It passed 10 runs out of 10, and a
  mutation that makes `close()` drop queued commands still fails it (2 replies of 200).

The fixed test, in `packages/server/test/server.test.ts`:

```ts
it("finishes the commands already received before closing", async () => {
  const { port, db, server } = await start({}, { sync: "always" });
  const raw = await connectRaw(port);
  const n = 200;
  raw.socket.write(
    Buffer.concat(Array.from({ length: n }, (_, i) => encodeCommand(["SET", `k${i}`, "v"]))),
  );
  // The first reply proves the server has received the batch; most of it is still queued.
  // (Polling for `pending > 0` could miss the moment on a fast disk: all of it can finish
  // between two polls, and the wait then times out.)
  await raw.waitForReplies(1);
  await server.close();

  await raw.closed;
  expect(raw.replies).toHaveLength(n);
  for (let i = 0; i < n; i++) expect(await db.get(Buffer.from(`k${i}`))).toEqual(Buffer.from("v"));
});
```

## What building it taught us

**1. A component that re-renders every second must not do work "on change".** Live dashboards
re-render constantly. An effect keyed on `props`, an object that is new every render, runs every
second. Here that would have stolen focus from the console while the user typed. Effects should
depend on the specific stable values they use.

**2. Documentation drifts unless something checks it.** Docs written once describe the code at
that moment. Putting the guide's facts in data and testing them against the server means adding
a command without documenting it fails CI, not a reader.

**3. Small scroll details are visible.** `scrollIntoView` also scrolls the page behind a fixed
panel. Nobody would file a bug, but the page jumped a little on every chapter click. Scrolling the
container that actually needs to move fixes it.

## Questions and answers

**QG.1** _"Why does the dashboard read the 'guide open' setting in an effect instead of during
the first render?"_

_Answer:_ The page is pre-rendered to static HTML at build time, where `localStorage` doesn't
exist. React's first render in the browser must produce the same HTML (hydration). If it read
`localStorage` and opened the panel, the browser's first render would differ from the server's
HTML: a hydration mismatch, which React reports and repairs by re-rendering. Rendering "closed"
first and opening in an effect, which runs only in the browser after hydration, keeps both
renders identical. The cost is a panel that appears a frame later, which no one notices.

**QG.2** _"How do you keep documentation from going out of date?"_

_Answer:_ Make the parts that can be checked into data, and check them in CI. The guide's list of
commands is compared with the server's command table, and every example is run through the
same tokenizer the console uses. A new server command, a renamed one, or an example with a typo
or an unclosed quote fails the build. Prose can't be checked like that, so it stays short and
describes design (append-only log, keydir, group commit) that changes rarely; numbers that do
change (benchmarks) say how they were measured, so they can be re-measured.

**QG.3** _"Why does 'Try' put the command in the editor instead of running it?"_

_Answer:_ Safety and teaching. Some examples change or remove data (`DEL`, `COMPACT`); running
them on one click would make it easy to lose data while just reading. And the point of the guide
is to learn the language: seeing the exact line appear in the editor, then pressing Enter, is
the same thing the user will do on their own next time. The guide marks commands that change
data for the same reason.
