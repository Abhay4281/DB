# kvdb

A persistent key-value database written from scratch in TypeScript, as a way to learn how storage
engines work inside. No existing database or storage libraries are used in the engine.

> Status: **Stage 9 complete**: storage engine, TCP server, client library, CLI, live metrics,
> benchmarks, a web dashboard, and a Docker image tested in CI. The extras (TTL first) are next.

## Components

| Component         | Path                 | Status |
| ----------------- | -------------------- | ------ |
| Storage engine    | `packages/engine`    | Done   |
| Wire protocol     | `packages/protocol`  | Done   |
| TCP server        | `packages/server`    | Done   |
| Client library    | `packages/client`    | Done   |
| CLI               | `packages/cli`       | Done   |
| Benchmarks        | `packages/bench`     | Done   |
| Configuration     | `packages/config`    | Done   |
| Dashboard API     | `apps/dashboard-api` | Done   |
| Dashboard web app | `apps/dashboard-web` | Done   |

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
| [0010](docs/adr/0010-metrics-and-benchmarks.md)          | Benchmarks, group commit, chunked I/O, METRICS and histograms    |
| [0011](docs/adr/0011-dashboard.md)                       | Dashboard: one process, live push, defended console              |
| [0012](docs/adr/0012-docker-limits-config.md)            | Docker image, connection limits, flags and env vars, image in CI |

## Project journal

A stage-by-stage record of what was built, decisions, problems and interview-style Q&A lives in
[`docs/journal/JOURNAL.md`](docs/journal/JOURNAL.md), with a PDF version at
[`docs/journal/kvdb-journal.pdf`](docs/journal/kvdb-journal.pdf). Regenerate the PDF with
`pnpm journal:pdf` (needs Chrome or Edge installed).

## Try it

With Docker, nothing else needed:

```sh
docker compose up --build    # database on 127.0.0.1:7379, dashboard on http://127.0.0.1:7380
docker compose exec kvdb node packages/cli/dist/main.js SET greeting "hello"
docker compose down          # data stays in the kvdb-data volume (down -v deletes it)
```

Or from a checkout, with Node 22+ and pnpm:

```sh
pnpm install
pnpm build
node packages/server/dist/main.js --dir ./data      # listens on 127.0.0.1:7379
node packages/cli/dist/main.js                      # interactive; type help
node packages/cli/dist/main.js SET greeting "hello" # one command
printf 'SET a 1\nGET a\n' | node packages/cli/dist/main.js
node packages/cli/dist/main.js METRICS             # live counters and latency
node apps/dashboard-api/dist/main.js               # dashboard: open http://127.0.0.1:7380
```

The dashboard shows live traffic, latency, storage and segments, and has a command console. The
**Guide** button (top left) opens _the kvdb book_: what kvdb is, every command with examples you
can put in the console with one click, how it works inside, durability, performance, limits,
what it doesn't do yet, and configuration. kvdb speaks Redis-style commands (`SET`, `GET`,
`DEL`...), not SQL or MongoDB queries. The dashboard listens on 127.0.0.1 only and has no login
(ADR-0011). To work on the page with hot reload:

```sh
node apps/dashboard-api/dist/main.js --allow-origin http://localhost:3000
cd apps/dashboard-web && NEXT_PUBLIC_API_ORIGIN=http://127.0.0.1:7380 pnpm dev   # port 3000
```

Every option is a flag and an environment variable; the flag wins. `--help` lists them all:

| Server flag         | Variable               | Default     |
| ------------------- | ---------------------- | ----------- |
| `--dir`             | `KVDB_DIR`             | `./data`    |
| `--host`            | `KVDB_HOST`            | `127.0.0.1` |
| `--port`            | `KVDB_PORT`            | `7379`      |
| `--sync`            | `KVDB_SYNC`            | `always`    |
| `--max-connections` | `KVDB_MAX_CONNECTIONS` | `1000`      |
| `--idle-timeout`    | `KVDB_IDLE_TIMEOUT`    | `300` (s)   |

The dashboard's options are in [ADR-0012](docs/adr/0012-docker-limits-config.md).

## Performance

Measured with `pnpm bench` (`pnpm bench --quick` for a short run) on a laptop; full tables
and method in [`docs/benchmarks/RESULTS.md`](docs/benchmarks/RESULTS.md).

| Durable writes (`fsync` before "OK") | Throughput | p50    |
| ------------------------------------ | ---------- | ------ |
| 1 caller                             | ~1,150/s   | 0.8 ms |
| 16 callers (group commit)            | ~18,400/s  | 0.8 ms |
| 64 callers (group commit)            | ~68,500/s  | 0.9 ms |
| 16 TCP clients                       | ~10,900/s  | 1.3 ms |

Opening a log of 200,000 records takes about 0.4 s; compacting 44 MiB about 1.3 s.

## Development

Requires Node 22+ and pnpm.

```sh
pnpm install
pnpm check   # format, lint, typecheck, tests
pnpm test:watch
```

CI runs on Linux and Windows, because file durability (`fsync`, `rename`) behaves differently on
each. A third job builds the Docker image and checks it end to end (`scripts/docker-smoke.sh`).
