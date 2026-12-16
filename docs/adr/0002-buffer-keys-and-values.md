# ADR-0002: Keys and values are Buffers

- **Status:** Accepted
- **Date:** 2026-12-16
- **Stage:** 0

## Context

The engine writes keys and values to disk in a binary format. We must choose the type the engine
API accepts.

## Options considered

1. **`string`.** Convenient, but the byte length depends on the encoding, and binary data
   (images, serialized structs) needs an extra encoding layer such as base64.
2. **`Buffer`.** Arbitrary bytes. The length on disk is exactly `buf.length`. This is what real
   key-value stores (LevelDB, RocksDB, Bitcask) do.

## Decision

The engine API uses `Buffer` for keys and values. Clients such as the CLI convert strings at the
edge.

## Consequences

- The engine never has to think about text encodings.
- Key comparison means byte comparison (`Buffer.compare`), which matters later for sorted
  structures (LSM, range scans).
- Callers must not mutate a Buffer after handing it to the engine (or the engine must copy it).
  To be decided in Stage 1.
