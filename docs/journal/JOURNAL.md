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
| 2     | Append-only log            | **In progress** |
| 3     | Crash recovery             | Not started     |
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

**Q0.6 — (Open, to be answered by the end of Stage 3)** _"Your `set()` returned success to the
client. Then the power went out. Is the data there? What exactly did your code do to guarantee
that, and what did it cost?"_

_Answer:_ Open.

<div class="page-break"></div>

# 4. Stage 1 — Engine API (in-memory)

**Status:** Done (16 Dec 2026). 23 / 23 tests, `pnpm check` green. Q1.1–Q1.3 carried over as open
questions.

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

**Q1.1 — (Open, carried over)** _"Why is your API async when the data is in a Map? Isn't that slower?"_
Follow-up: _"Fine. What's the actual cost of an `await` on a value that's already available?"_

_Answer:_ Open.

**Q1.2 — (Open, carried over)** _"What happens if you store your data in a `Map<Buffer, Buffer>`? Try it:
`set` a key, then `get` it with a different Buffer containing the same bytes."_

_Answer:_ Open.

**Q1.3 — (Open, carried over)** _"You picked copy-in and copy-out. Show me a case where copy-in alone is not
enough, and tell me what copy-out costs per call."_

_Answer:_ Open.
