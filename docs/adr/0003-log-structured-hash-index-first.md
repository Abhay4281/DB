# ADR-0003: Start with an append-only log and in-memory hash index

- **Status:** Accepted
- **Date:** 2026-12-16
- **Stage:** 0

## Context

We need a first on-disk design that we can make fully correct, including crash recovery and
compaction, before adding more complex structures.

## Options considered

1. **Append-only log + in-memory hash index (Bitcask model).** Every write is appended to a log
   file; an in-memory map points each key to its latest record's position. Simple, fast writes,
   one disk seek per read.
2. **LSM tree from the start.** Sorted on-disk tables support range scans and data larger than
   RAM, but there are far more moving parts to get right at once.
3. **B-tree.** In-place page updates; needs a page cache and careful crash handling for partial
   page writes.

## Decision

Start with option 1. Revisit when the extras need range scans or datasets larger than memory.

## Consequences

- Known limits, accepted on purpose: every key must fit in RAM, and there are no range scans.
- These limits are the planned reason to move to an LSM tree (extra 3).
