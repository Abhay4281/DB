# kvdb

A persistent key-value database written from scratch in TypeScript, as a way to learn how storage
engines work inside. No existing database or storage libraries are used in the engine.

> Status: **Stage 6 complete**: storage engine, TCP server, client library and CLI.
> Metrics and benchmarks are next.

## Components

| Component         | Path                 | Status      |
| ----------------- | -------------------- | ----------- |
| Storage engine    | `packages/engine`    | Done        |
| Wire protocol     | `packages/protocol`  | Done        |
| TCP server        | `packages/server`    | Done        |
| Client library    | `packages/client`    | Done        |
| CLI               | `packages/cli`       | Done        |
| Dashboard API     | `apps/dashboard-api` | Not started |
| Dashboard web app | `apps/dashboard-web` | Not started |

## Roadmap

1. Engine API, in-memory version
2. Append-only log with binary records and CRC checksums
3. Crash recovery
4. Segments and compaction
5. TCP server and protocol
6. CLI
7. Metrics and benchmarks
8. Dashboard
9. Docker and CI hardening

Extras: TTL, live internals view, LSM tree with Bloom filters, transactions, SQL-like queries,
replication.

## Design decisions

Every significant decision is recorded as an ADR in [`docs/adr`](docs/adr).

| ADR                                                      | Decision                                                         |
| -------------------------------------------------------- | ---------------------------------------------------------------- |
| [0001](docs/adr/0001-pnpm-monorepo.md)                   | pnpm workspaces monorepo                                         |
| [0002](docs/adr/0002-buffer-keys-and-values.md)          | Keys and values are Buffers                                      |
| [0003](docs/adr/0003-log-structured-hash-index-first.md) | Start with append-only log + hash index                          |
| [0004](docs/adr/0004-engine-api.md)                      | Engine public API (async, KV.open, copies, limits, errors)       |
| [0005](docs/adr/0005-append-only-log-format.md)          | Append-only log: record format, fsync policy, write queue        |
| [0006](docs/adr/0006-crash-recovery.md)                  | Crash recovery: torn-tail truncation, verified reads, dir fsync  |
| [0007](docs/adr/0007-segments-and-compaction.md)         | Segments and compaction: crash-safe swap, compare-and-swap index |
| [0008](docs/adr/0008-tcp-server-and-protocol.md)         | TCP server: RESP subset, commands, packages, backpressure        |
| [0009](docs/adr/0009-cli.md)                             | CLI: quoting, output formats, modes, reconnecting                |

## Project journal

A stage-by-stage record of what was built, decisions, problems and interview-style Q&A lives in
[`docs/journal/JOURNAL.md`](docs/journal/JOURNAL.md), with a PDF version at
[`docs/journal/kvdb-journal.pdf`](docs/journal/kvdb-journal.pdf). Regenerate the PDF with
`pnpm journal:pdf` (needs Chrome or Edge installed).

## Try it

```sh
pnpm install
pnpm build
node packages/server/dist/main.js --dir ./data      # listens on 127.0.0.1:7379
node packages/cli/dist/main.js                      # interactive; type help
node packages/cli/dist/main.js SET greeting "hello" # one command
printf 'SET a 1\nGET a\n' | node packages/cli/dist/main.js
```

## Development

Requires Node 22+ and pnpm.

```sh
pnpm install
pnpm check   # format, lint, typecheck, tests
pnpm test:watch
```

CI runs on Linux and Windows, because file durability (`fsync`, `rename`) behaves differently on
each.
