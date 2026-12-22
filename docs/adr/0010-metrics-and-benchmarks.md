# ADR-0010: Metrics, benchmarks and the optimisations they justified

- **Status:** Accepted
- **Date:** 2026-12-22
- **Stage:** 7

## Context

Earlier stages deferred several decisions "until they can be measured":

- group commit (ADR-0005);
- hint files (ADR-0007);
- our CRC32 against `zlib.crc32` (ADR-0005);
- the cost of verified reads (ADR-0006);
- one `write` call per record in compaction (Stage 4 journal).

The dashboard (Stage 8) will also need live numbers from the running server.

## Decisions

### 1. Benchmarks: our own harness in `packages/bench`

- `pnpm bench` builds everything and runs every scenario. Options:
  - `--quick`
  - `--only <words>`
  - `--runs <n>`
  - `--duration <ms>`
  - `--markdown <file>`
  - `--json <file>`
- Load scenarios use **closed-loop** callers, and the report says so (coordinated omission,
  journal concept 5). There are four groups of scenarios:
  - engine `set` and `get` in-process;
  - TCP `PING`, `SET` and `GET` through a real server, with one connection per caller;
  - start-up and compaction time;
  - checksum speed.
- **Warm-up** before measuring.
- **Three runs per scenario**; the report shows the median run and the spread.
- **A fresh database for every run**, so one run's files can't speed up or slow down the next.
- **Exact percentiles** (nearest rank) from every sample.
- **A description of the machine** goes with every report.
- **Why our own harness:** the scenarios need concurrent callers, TCP clients and one-off timings,
  which function-level benchmark libraries don't model. Its percentile maths is small, tested
  code.

### 2. Optimisations: measured first, built only where the numbers showed a problem

| Deferred item               | Measured                                                                                   | Decision                                 |
| --------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------- |
| Group commit                | Durable writes flat (~1,200–2,250/s) for 1, 16 or 64 callers; p50 28–54 ms at 64 callers   | **Built**                                |
| Start-up (`open()`)         | 7–17 s for 200,000 small records: 1–3 MiB/s. The cost was per record, not per byte         | **Fixed by chunked reading**             |
| Compaction                  | 21–34 s for 44 MiB: one read and one write call per record                                 | **Fixed by chunked reading and writing** |
| Hint files                  | After the fix, `open()` of 200,000 keys takes 0.3–0.4 s; a hint file would save part of it | **Not built**                            |
| CRC32: ours vs `zlib.crc32` | zlib is ~7× faster, but ours costs ~0.6 µs per 128-byte record, ~4% of a read              | **Kept ours** (a one-line switch)        |
| Verified reads              | The checksum is ~4% of a `get`; the file read dominates                                    | **Kept**                                 |

**Group commit.**

- `set` and `delete` add their write to a pending list. If no commit is queued, they queue one in
  the existing write queue.
- A commit takes everything pending (up to 4 MiB) and decides each write's outcome in call
  order. A `delete` sees the sets and deletes before it in the same batch.
- It writes all the records with **one** `write` call and **one** `fsync`. Only then does it
  update the index and resolve every caller.
- A batch may cross a segment boundary: the full segment is written and fsynced before rolling,
  as before.
- If the write fails, every write in the batch is rejected and the database becomes read-only,
  as before.
- Durability is unchanged: nobody hears "done" before their record is on disk.
- `stats().commits` counts batches and writes, so the average batch size is visible.

**Chunked I/O.**

- `SequentialReader` reads a file front to back in 1 MiB chunks and hands out views. Recovery
  and compaction use it.
- `BufferedWriter` collects compaction's output into 1 MiB writes.
- The torn-tail and corruption rules of recovery are unchanged. New tests cover records that
  cross chunk boundaries and records bigger than a chunk.

### 3. Live metrics: a `METRICS` command

`METRICS` returns JSON. `KVServer.metrics()` gives the same data in-process.

| Field            | Kind              | Meaning                                              |
| ---------------- | ----------------- | ---------------------------------------------------- |
| `uptimeSeconds`  | gauge             | Time since the server started                        |
| `connections`    | gauge and counter | `open` now, `accepted` since start                   |
| `bytes`          | counters          | `received` and `sent`                                |
| `protocolErrors` | counter           | Connections closed for invalid RESP                  |
| `commands`       | per command       | `calls`, `errors` and a `latency` histogram snapshot |
| `engine`         | snapshot          | `db.stats()`, including the group commit counters    |

- Latency is the time spent **in the server** running the command. It excludes the network and
  the time a command waits behind earlier ones on its connection.
- Command names the server doesn't know are all counted as `UNKNOWN`. Otherwise a client could
  grow the map without limit by sending made-up names.
- Everything is a total since start. A reader computes rates, and recent latency, from the
  difference between two snapshots. This is why each histogram snapshot includes its non-empty
  buckets.
- `KVClient.metrics()` and the CLI (`METRICS`, pretty-printed) expose it.

### 4. Histogram: logarithmic buckets

- 190 buckets. Each is 10% wider than the one before; together they cover 1 µs to about 66 s,
  and the last bucket takes anything bigger.
- **Fixed memory**, whatever the number of values recorded.
- A percentile is the upper edge of the bucket holding that rank, capped at the exact maximum.
  It is never below the true value and at most 10% above it, so it can't make latency look
  better than it was.
- The count, mean and maximum are exact.

## Found during implementation

- **The predicted bottleneck wasn't the real one.** Hint files were meant to speed up start-up by
  reading fewer **bytes**. The benchmark showed start-up was slow because of the number of
  **system calls**: two per record. Chunked reading made it about 30× faster, which removed the
  reason for hint files at this scale.
- **Group commit over TCP batches less than in-process.** With 16 TCP clients, the average
  commit holds 7.9 writes, not 16. Commands arrive spread out in time, and a commit starts as
  soon as the first one arrives. The cycle also includes network work: the benchmark's clients
  share the server's process and thread. Waiting a few hundred microseconds to gather more
  writes (PostgreSQL's `commit_delay`) would trade latency for throughput. Not done.
- **The histogram's last bucket under-reported.** Values above the last edge were reported as the
  edge (about 66 s). A test with a 10⁶-second value caught it. The last bucket's edge is now
  "unbounded", so the result falls back to the exact maximum.
- **Benchmarks on a laptop are noisy, so "before" and "after" were run as an A/B.** One full
  run, while other programs were busy, showed unchanged paths at a third of their speed. Later,
  on a quiet machine, everything, even our unchanged CRC32, was 35% slower than in the morning:
  the CPU itself had slowed (heat or power plan). So the final comparison builds the old code from
  `main` in a git worktree and runs old and new **alternately**, with the unchanged CRC32 as a
  control (`docs/benchmarks/RESULTS.md`). The control stayed at 144–145 MiB/s throughout.
- **Tests that do real fsyncs need room when run in parallel.** The engine's test timeout is now
  20 s.

## Consequences

- Durable writes scale with concurrency. Same conditions, old → new: 16 callers ~1,200 →
  ~18,400/s, 64 callers ~1,300 → ~68,500/s, 16 TCP clients ~1,130 → ~10,870/s. One caller is
  unchanged. Full table: `docs/benchmarks/RESULTS.md`.
- Start-up is ≈30× faster for many small records (11.7–17.3 s → 0.43 s for 200,000), and
  compaction ≈27× faster (34 s → 1.25 s for 44 MiB).
- Numbers are machine-specific. Anyone can rerun `pnpm bench` and compare on their own machine.
- No hint files, so start-up time still grows with the log's size: roughly 50–120 MiB/s on this
  machine, depending on record size. Revisit if logs reach gigabytes.
