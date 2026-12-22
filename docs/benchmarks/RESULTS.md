# Benchmark results

Produced by `pnpm bench` (`packages/bench`, ADR-0010). All numbers come from one laptop, so they
describe **this machine**; rerun on yours to compare. Load is **closed-loop**: each caller sends
its next operation only after the previous reply, so stalls are under-reported (coordinated
omission). Values are 100 bytes unless stated.

## Stage 7: before and after (A/B)

The old code (`main` at `39ebe1e`, Stage 6) and the new code (Stage 7) were built side by side
and run **alternately**: old, new, old, new. Two rounds, two runs each, all on 22 Dec 2026. Our
CRC32, which neither version changed and which is pure CPU work, is the **control**. It measured
144–145 MiB/s on both sides in both rounds, so differences below come from the code, not from
the machine.

| Scenario                              | Old: throughput   | New: throughput     | Old: p50     | New: p50 |
| ------------------------------------- | ----------------- | ------------------- | ------------ | -------- |
| Engine `set`, sync always, 1 caller   | 1,158–1,373 ops/s | 1,125–1,156 ops/s   | 0.58–0.82 ms | 0.82 ms  |
| Engine `set`, sync always, 16 callers | 1,171–1,271 ops/s | 18,310–18,552 ops/s | 12.9–13.3 ms | 0.83 ms  |
| Engine `set`, sync always, 64 callers | 1,188–1,449 ops/s | 67,910–69,149 ops/s | 40.9–53.8 ms | 0.87 ms  |
| TCP `SET`, sync always, 16 clients    | 1,114–1,149 ops/s | 10,849–10,890 ops/s | 13.6–13.7 ms | 1.29 ms  |
| `open()`, 200,000 keys × 100 B        | 11.7–17.3 s       | 0.42–0.43 s         |              |          |
| `open()`, 5,000 keys × 10 KiB         | 0.73–0.75 s       | 0.41–0.42 s         |              |          |
| `compact()`, 44 MiB → 21 MiB          | 33.9–34.2 s       | 1.22–1.27 s         |              |          |
| Control: CRC32 (ours), 128 B          | 144 MiB/s         | 145 MiB/s           |              |          |

- **Group commit** changes nothing for one caller, because there is nothing to batch. It
  multiplies durable throughput by about the number of waiting callers (≈15× for 16, ≈50× for
  64), and it **lowers** latency: with no batching every caller queues behind every other
  caller's fsync.
- Over TCP the gain is ≈10×, not ≈15×: commits average about 8 writes instead of 16 (ADR-0010).
- **Chunked reading** made start-up ≈30× faster for many small records and ≈1.8× for large ones.
  The cost had been per record (system calls), not per byte.
- **Chunked reading and writing** made compaction ≈27× faster.

## Why the A/B and not two separate runs

The first full run (morning) and a later one (afternoon) disagreed by about 35% on code that
hadn't changed. Even the CRC32 control fell from 553 to 361 MiB/s: the laptop's CPU was running
slower, probably from heat or the power plan. Comparing a morning "before" with an afternoon
"after" would have mixed the machine's change into the code's. Running both versions alternately,
with a control, removes that.

## Full run, new code (22 Dec 2026, afternoon: CPU throttled, see above)

### Machine

Intel(R) Core(TM) 5 120U, 12 logical cores, 16 GiB RAM; Windows_NT 10.0.26300 (win32/x64); Node v24.21.0; 2026-12-22.

3 run(s) per scenario; load scenarios: 500 ms warm-up, 2000 ms measured.
Load is closed-loop (each caller waits for its reply before sending again). 100-byte values, 10,000 keys.

### Throughput and latency

Throughput is the median run (slowest–fastest run). Latency in µs, from the median run.

| Scenario                            | ops/s                  | p50   | p90   | p99   | p99.9 | max    |
| ----------------------------------- | ---------------------- | ----- | ----- | ----- | ----- | ------ |
| engine set, sync none, 1 caller     | 29,220 (26,920–29,526) | 29.8  | 32.6  | 84    | 717   | 25,966 |
| engine set, sync always, 1 caller   | 1,257 (1,177–1,319)    | 784   | 962   | 1,869 | 5,532 | 17,115 |
| engine set, sync always, 16 callers | 17,908 (17,046–18,041) | 841   | 1,043 | 1,695 | 2,563 | 5,997  |
| engine set, sync always, 64 callers | 65,550 (63,037–66,315) | 907   | 1,228 | 1,902 | 6,910 | 8,569  |
| engine get, 1 caller                | 30,062 (29,218–30,465) | 30.3  | 31.7  | 72.7  | 576   | 15,470 |
| engine get, 16 callers              | 84,245 (83,691–87,715) | 188   | 282   | 452   | 1,258 | 2,836  |
| tcp PING, 1 client                  | 29,431 (29,218–29,448) | 29.8  | 38.5  | 91.6  | 464   | 7,408  |
| tcp SET, sync none, 1 client        | 11,222 (11,133–11,248) | 78.3  | 99.4  | 243   | 1,137 | 9,568  |
| tcp SET, sync none, 16 clients      | 23,258 (21,891–23,404) | 620   | 821   | 2,280 | 4,792 | 7,545  |
| tcp GET, 16 clients                 | 16,715 (16,355–16,946) | 840   | 1,146 | 2,905 | 9,137 | 30,588 |
| tcp SET, sync always, 16 clients    | 11,491 (11,440–11,540) | 1,261 | 1,658 | 3,698 | 6,689 | 6,923  |

### Measurements

| Scenario                                      | Result                    | Notes                                                                                    |
| --------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------- |
| open(): 200,000 keys × 100 B                  | 424 (410–440) ms          | log size 23.0 MiB, read at 54 MiB/s; a hint file would be about 4.5 MiB (19% of the log) |
| open(): 5,000 keys × 10,240 B                 | 404 (386–405) ms          | log size 48.9 MiB, read at 121 MiB/s; a hint file would be about 0.1 MiB (0% of the log) |
| compact(): 200,000 keys written twice × 100 B | 1,268 (1,239–1,279) ms    | 44.0 MiB → 21.0 MiB                                                                      |
| crc32 ours, 128 B buffers                     | 146 (145–147) MiB/s       | 839 ns per buffer                                                                        |
| crc32 zlib, 128 B buffers                     | 882 (750–890) MiB/s       | 138 ns per buffer                                                                        |
| crc32 ours, 1 MiB buffers                     | 361 (361–362) MiB/s       | 2,767,237 ns per buffer                                                                  |
| crc32 zlib, 1 MiB buffers                     | 3,742 (3,721–4,313) MiB/s | 267,257 ns per buffer                                                                    |
