# ADR-0012: Docker image, connection limits, configuration, and testing the image in CI

- **Status:** Accepted
- **Date:** 2026-12-22
- **Stage:** 9

## Context

- kvdb could only be run from a checkout, with Node and pnpm installed and three packages built.
- The server accepted any number of connections and kept silent ones open forever. Stage 5
  deferred both limits to this stage (ADR-0008).
- Options were flags only, each program parsing its own. Containers are configured with
  environment variables.
- CI tested the code, not what a user would run.

## Decisions

### 1. One image, two Compose services

- A multi-stage `Dockerfile` builds everything in a `build` stage and ships a slim runtime stage:
  Node 24 (Debian slim), the compiled packages, production dependencies, and the dashboard's
  exported page.
  - **Layer caching:** `pnpm fetch` downloads dependencies from the lockfile alone, before the
    source is copied. A code change reuses the dependency layer.
  - **Production dependencies only**, and only for the parts that run: the packages and the
    dashboard API. The web app's build dependencies (Next.js, React, Monaco) are left out;
    its exported files are copied. The runtime's `node_modules` is about 22 MiB.
  - **Runs as the unprivileged `node` user.** Data lives in `/data`, a volume owned by that
    user.
  - **Exec-form `CMD`**, so `node` receives SIGTERM itself. Compose sets `init: true`, so a
    tiny init process is PID 1.
- `compose.yaml` runs two containers from the image:
  - **`kvdb`:** the server, listening on `0.0.0.0` **inside** the container. Its port is
    published on the **host's** `127.0.0.1` only. Data is in the named volume `kvdb-data`. A
    health check runs `kvdb-cli PING`, with a 60 s start period for log replay. The stop grace
    period is 30 s.
  - **`dashboard`:** the dashboard API with the page. It reaches the server as `kvdb:7379`
    through Compose's network, and is published on `127.0.0.1:7380`. It starts only once
    `kvdb` is healthy, and has its own health check (`/api/health`).
- **Why one image:** the same build and the same versions for both programs, and one thing to
  build and scan. The cost: the server container carries the dashboard's few files, and the
  other way round.

### 2. Connection cap and idle timeout, on by default

| Option           | Default    | Behaviour                                                                                   |
| ---------------- | ---------- | ------------------------------------------------------------------------------------------- |
| `maxConnections` | 1,000      | One more is accepted, told `-ERR max number of clients reached`, and closed (as Redis does) |
| `idleTimeoutMs`  | 5 minutes  | No bytes either way **and no command running** for that long: closed silently. 0 = off      |
| TCP keep-alive   | 60 s delay | The OS probes silent peers, so a vanished client's socket closes                            |

- **A long command isn't idle.** A COMPACT that runs past the timeout is left alone. Its reply
  restarts the timer, and the connection keeps accepting commands.
- New counters in `METRICS`: `connections.rejected` and `connections.idleClosed`.
- **The client library keeps the server's words.** An error reply that answers no command is the
  server explaining why it's closing. Every later command fails with
  `server closed the connection: ERR max number of clients reached`, not "reply received for no
  command".
- Our own clients are unaffected by the idle timeout: the CLI's REPL reconnects on the next
  command (Stage 6), the dashboard polls every second, and its console reconnects.

### 3. Configuration: flags and `KVDB_*` environment variables

- A new package, `@kvdb/config`. A program declares its options once (type, variable, default,
  help), and `loadConfig` reads each one: **flag, then environment variable, then default.**
- **Types:**
  - string;
  - whole number with a range (plain digits only: `1e3` and `0x10` are refused);
  - choice from a list;
  - list (repeated flag, or a comma-separated variable).

  An empty variable counts as unset.

- **Every mistake stops the program at start-up**: exit code 2 and a message naming the flag or
  variable, e.g. `KVDB_SYNC must be one of always, none, got "sometimes"`. `--help` lists every
  option with its variable and default.

**Server** (`kvdb-server`):

| Flag                | Variable               | Default     |
| ------------------- | ---------------------- | ----------- |
| `--dir`             | `KVDB_DIR`             | `./data`    |
| `--host`            | `KVDB_HOST`            | `127.0.0.1` |
| `--port`            | `KVDB_PORT`            | `7379`      |
| `--sync`            | `KVDB_SYNC`            | `always`    |
| `--max-connections` | `KVDB_MAX_CONNECTIONS` | `1000`      |
| `--idle-timeout`    | `KVDB_IDLE_TIMEOUT`    | `300` (s)   |

**Dashboard** (`kvdb-dashboard`):

| Flag             | Variable                      | Default             |
| ---------------- | ----------------------------- | ------------------- |
| `--host`         | `KVDB_DASHBOARD_HOST`         | `127.0.0.1`         |
| `--port`         | `KVDB_DASHBOARD_PORT`         | `7380`              |
| `--server-host`  | `KVDB_SERVER_HOST`            | `127.0.0.1`         |
| `--server-port`  | `KVDB_SERVER_PORT`            | `7379`              |
| `--web`          | `KVDB_DASHBOARD_WEB`          | next to the package |
| `--allow-origin` | `KVDB_DASHBOARD_ALLOW_ORIGIN` | none                |

- When the dashboard listens on a wildcard address (`0.0.0.0`, as in its container), it allows
  the `127.0.0.1` and `localhost` origins at its port. Those are the addresses a browser uses
  for a port published on the host's loopback. Any other published address is added with
  `--allow-origin`.
- The image sets `KVDB_HOST=0.0.0.0` and `KVDB_DIR=/data`.

### 4. CI builds and checks the image

A new `docker` job (Ubuntu, 20-minute limit) runs `scripts/docker-smoke.sh`. It:

1. builds the image and starts both services, then waits until both health checks pass;
2. checks `PING`, `SET` and `GET` through the CLI inside the container;
3. checks that the server does not run as root;
4. checks that the dashboard serves the page, Monaco, `/api/health` and the console;
5. checks that a foreign `Origin` gets 403;
6. checks that `docker stop` takes under 10 s and the log shows the clean SIGTERM shutdown;
7. checks that the data survives a restart, and survives `down` then `up`, thanks to the volume.

On failure it prints the containers' logs. It always removes the containers and the volume.

The other CI hardening steps discussed (SHA-pinned actions, a least-privilege token,
Dependabot, a `kill -9` crash test through the TCP server) were **not chosen** for this stage.

## Found during implementation

- **A mutation check found a weak idle test.** Treating a running command as idle still let the
  slow command get its reply, because shutdown is graceful, so the first test passed. The harm
  is that the connection stops taking commands. The test now sends another command right after
  the slow one.
- **Simulating the image on Windows needs care.** Copying a pnpm install with `cp -r` follows
  its links, and the copy breaks (`Cannot find module 'glob'`). Docker's `COPY` keeps symlinks.
  The production install was checked where pnpm made it, and the image itself is checked by CI.
- **Docker isn't installed on the development machine**, so the Dockerfile's commands were run
  by hand there. They are: `pnpm fetch`, an offline frozen install, the build, and the
  filtered production install. The page, editor, console, health check and origin check were
  then exercised from the result. The image itself is built and tested in CI on Linux.

## Consequences

- `docker compose up --build` gives a working database and dashboard on loopback ports, with
  durable data. `docker compose down -v` deletes the data.
- A client that leaks connections now gets clear errors at 1,000, instead of taking down the
  database at the OS's file-descriptor limit.
- Applications that keep idle connections for more than 5 minutes must send `PING`, or raise or
  disable the timeout.
- Configuration has one implementation, with tests, for both programs.
- The CLI doesn't read `KVDB_*` variables. In the server's container they describe the server
  (`KVDB_HOST=0.0.0.0`), not where a client should connect.
