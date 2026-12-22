# ADR-0008: TCP server and protocol

- **Status:** Accepted
- **Date:** 2026-12-17
- **Stage:** 5

## Context

The engine is a library: only code in the same process can use it. The CLI (Stage 6) and the
dashboard (Stage 8) need to reach it over the network. TCP delivers a stream of bytes with no
message boundaries, so we need a protocol with framing, a server that handles many clients,
pipelining and slow readers, and a client library.

## Decisions

### 1. Protocol: a subset of RESP2 (the Redis protocol)

- **Requests** are RESP arrays of bulk strings: `*<count>\r\n` then, for each argument,
  `$<length>\r\n<bytes>\r\n`. The length prefix makes it **binary-safe**: keys and values may
  contain any bytes, including `\r\n`.
- **Replies** use five RESP2 types:

  | Type          | Wire form           | Used for                            |
  | ------------- | ------------------- | ----------------------------------- |
  | Simple string | `+OK\r\n`           | `OK`, `PONG`                        |
  | Error         | `-CODE message\r\n` | Every error                         |
  | Integer       | `:3\r\n`            | Counts (`DEL`, `EXISTS`)            |
  | Bulk string   | `$5\r\nhello\r\n`   | Values; JSON for `STATS`, `COMPACT` |
  | Null bulk     | `$-1\r\n`           | `GET` of a missing key              |

- **Error codes:** the first word of an error is a code, as in Redis. Engine errors use their
  `KVErrorCode` (`INVALID_KEY`, `VALUE_TOO_LARGE`, `STORAGE_FAILED`, ...); everything else is `ERR`.
- **Not supported:** RESP3, inline commands (plain `PING\r\n` typed into telnet) and anything
  beyond the commands below. Unsupported commands get an `ERR unknown command` reply.
- **Why:** binary-safe, well documented, readable in a packet capture, and `redis-cli` and every
  Redis client library can talk to our server. That's a free test tool and a strong demo.
- **Rejected:** a custom binary format (every tool would have to be written by us) and text lines
  with base64 values (33% bigger, unusual).

### 2. Commands

| Command                | Reply                                           |
| ---------------------- | ----------------------------------------------- |
| `PING`                 | `+PONG`                                         |
| `SET key value`        | `+OK`                                           |
| `GET key`              | Bulk string, or null if missing                 |
| `DEL key [key ...]`    | Integer: how many keys existed and were deleted |
| `EXISTS key [key ...]` | Integer: how many of the keys exist             |
| `STATS`                | Bulk string: `db.stats()` as JSON               |
| `COMPACT`              | Bulk string: `db.compact()`'s result as JSON    |
| `QUIT`                 | `+OK`, then the server closes the connection    |

Command names are case-insensitive, as in Redis. A wrong number of arguments is an `ERR` reply.
Listing keys (`KEYS`/`SCAN`) is left out: it needs a new engine API to iterate the index safely
while it changes.

### 3. Packages

```
packages/protocol  encode and decode RESP: pure functions, no network
packages/server    the TCP server, and a runnable entry point
packages/client    KVClient: a promise-based client (tests, CLI, dashboard)
```

`server` depends on `engine` and `protocol`; `client` depends on `protocol` only. The engine
does not change.

### 4. Limits and backpressure

- **Size limits.** A bulk string may be at most `MAX_VALUE_SIZE` (1 MiB) and an array at most
  1,024 elements. Anything bigger, and any malformed input, is a **protocol error**: the server
  replies `-ERR protocol error: ...` and closes the connection, because it can no longer know
  where the next message starts.
- **Backpressure.** The server stops reading from a connection (`socket.pause()`) while either:
  - its replies are backed up: `socket.write()` returned `false`; or
  - it has too many requests in progress (more than 1,000).

  It resumes on `"drain"`, once the backlog is small again. TCP flow control then slows the
  client down.

- **And it doesn't start the next command while replies are backed up.** Pausing the socket only
  stops new bytes; commands already received would keep producing replies. A client that never
  reads its replies costs about one reply of memory.

- **Not now:** idle timeouts and a cap on connections (Stage 9).

### 5. Reply order and shutdown

- **A connection's commands run one at a time, in arrival order.** Replies therefore go out in
  request order, and each command sees the effects of the ones before it. Different connections
  still run concurrently.
- `SIGINT`/`SIGTERM`: stop accepting connections, finish requests already received, close the
  connections, then `db.close()`. A second signal exits immediately.
- Listens on **`127.0.0.1:7379`** by default: only local programs can connect. There is no
  authentication and no TLS yet; exposing the port to a network is unsafe.

## Found during implementation

1. **Pipelined commands can't simply be started in arrival order.** The first plan was to start
   each command as soon as it arrived and only send the replies in order. But the engine's
   `get()` doesn't wait for writes in the queue: in `SET k new` + `GET k` sent together, the
   `GET` read the index before the `SET` had updated it, and returned the old value. So a
   connection now runs its commands one at a time. The test "a GET sees the SET before it" fails
   otherwise.
2. **Pausing the socket is not enough backpressure.** 2,000 `GET`s of a 32 KiB value arrived in
   one chunk; the socket was paused, but every command already received still ran, and 64 MiB of
   replies piled up in memory. The command queue now waits for `"drain"` before running the next
   command while replies are backed up.

## Consequences

- Any Redis tool works for the supported commands, which helps testing and demos.
- The protocol package is pure, so its decoder can be tested exhaustively (every split point).
- No authentication: the server must not be exposed beyond the local machine until there is.
