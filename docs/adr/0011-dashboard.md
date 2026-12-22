# ADR-0011: Dashboard: one process, live push, and a console defended against other websites

- **Status:** Accepted
- **Date:** 2026-12-22
- **Stage:** 8

## Context

Stage 7 gave the server a `METRICS` command: totals since start, histogram buckets and the
engine's `stats()`. Stage 8 adds a web page that shows those numbers live, lets you type
commands and can start a compaction.

A browser can't open a TCP connection and speak RESP, so something between the page and the
database has to translate. That something can run commands on the database. It will be reachable
from the browser, and the browser also runs pages from every website the user visits.

## Decisions

### 1. One process, one port: `apps/dashboard-api` serves `apps/dashboard-web`

- `apps/dashboard-api` is a Fastify server. It is a **client** of the database server, like
  `kvdb-cli`. Its job is "backend for frontend": translate RESP to JSON, fan one stream of
  readings out to every open page, and compute the rates.
- `apps/dashboard-web` is a Next.js App Router app with `output: "export"`. `next build` writes
  plain HTML, CSS and JavaScript to `out/`, and the API serves those files with
  `@fastify/static`.
- Run it with `node apps/dashboard-api/dist/main.js`, then open `http://127.0.0.1:7380`.
  - Defaults: it listens on `127.0.0.1:7380` and watches `127.0.0.1:7379`.
  - Options: `--host`, `--port`, `--server-host`, `--server-port`, `--web` and `--allow-origin`.
- **Development:** run `next dev` on port 3000.
  - Rewrites forward `/api/*` to the API.
  - The WebSocket connects to the API directly (`NEXT_PUBLIC_API_ORIGIN`).
  - The API is started with `--allow-origin http://localhost:3000`.
- **Why:** one origin means no CORS configuration at all, one thing to run, and one port to put
  in a container in Stage 9.

### 2. Live data: pushed over a WebSocket; rates computed in the API

- The API reads `METRICS` once a second on its own connection. The next read is scheduled when
  the previous one finishes, so a slow server never piles up requests. However many pages are
  open, the database gets one request per second.
- `LiveTracker` turns consecutive readings into a point:
  - **Rates** come from the difference between two readings, divided by the time between them.
  - **Recent latency (p50, p99)** comes from the histogram buckets now, minus the buckets 10 s
    ago. That is the histogram of the last 10 seconds only.
  - **Commits per second** and **writes per commit** cover the same 10 s window.
  - The dashboard's own `METRICS` calls are left out of every number, so watching changes
    nothing.
  - **A server restart** shows as uptime or the accepted-connections total going **down**. The
    tracker then starts over instead of subtracting across the restart.
- The API keeps the last 300 points (5 minutes). A page that connects gets `hello` with the
  history, then each new point and every change of the server's status.
- A page that isn't reading its WebSocket fast enough (over 1 MiB queued) is skipped for that
  point rather than buffered without limit.

### 3. The page: tiles, three charts, segments, console

- **Tiles:**
  - commands per second;
  - p99 latency, with p50 below it;
  - connections;
  - keys;
  - bytes on disk, with the live percentage;
  - writes per commit.
- **Charts** (Recharts, last 5 minutes):
  - commands per second, split into GET, SET, DEL and Other;
  - p50 and p99 latency;
  - network bytes in and out.

  Each chart has a legend, a crosshair tooltip and a "latest 10" table. Each has a single y
  axis: never two scales on one chart.

- **Segments:** each segment file's size and its live and dead bytes, with a Compact button.
- **Console:** Monaco, the editor that powers VS Code.
  - Keys: Enter runs, Shift+Enter starts a new line, and Up and Down walk the history.
  - Commands are completed as you type.
  - Replies are shown exactly as `kvdb-cli` shows them: labelled, with unprintable bytes escaped.
- **Colours:** the categorical palette from the dataviz guidelines, which was checked for
  colour-blind separation. Light and dark modes each have their own selected steps. A command
  keeps its colour (GET is always blue), whatever is drawn beside it. States are shown as icon +
  label, never colour alone.
- **Monaco is served by the dashboard** (`public/monaco`, copied from the npm package at build
  time), never from a CDN. The dashboard works offline, and no third-party script runs on a
  page that can run database commands.

### 4. The console runs any command except QUIT, and the API defends itself

The console runs commands on its own connection, separate from the metrics poller's, so a slow
`COMPACT` can't delay the charts. QUIT is refused, because it would only close the dashboard's
own connection.

Listening on `127.0.0.1` stops other machines, but not other **websites**: the user's browser
can reach `127.0.0.1`. Four defences:

| Attack                                                                                            | Defence                                                                                    |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Cross-site form POST (`text/plain`, sent without a preflight)                                     | Only JSON bodies are parsed; `text/plain` gets **415**                                     |
| Cross-site `fetch` with JSON                                                                      | The browser must preflight it; the API never answers with CORS headers, so it's never sent |
| Any request or WebSocket from a page on another origin (WebSockets ignore the same-origin policy) | `Origin` must be one of the dashboard's own origins, or absent (curl): else **403**        |
| DNS rebinding: a hostile name pointed at 127.0.0.1, so the browser thinks it's same-origin        | `Host` must be the dashboard's own host: else **403**                                      |

- Bodies are checked against a schema with **type coercion off**: `{"line": 5}` is refused,
  not run as `"5"`.
- `main.ts` warns when told to listen on anything but loopback: there is no login.

## Found during implementation

- **Fastify coerces body types by default.** `{"line": 5}` became `"5"` and ran. Turned off.
- **Fastify parses `text/plain` by default**, which is exactly the content type a cross-site form
  can send without a preflight. Its parser is removed.
- **A restart test that couldn't fail.** Rates clamp negative differences to zero, so removing
  restart detection still passed the first test. The damage shows in the **window** figures (a
  negative commit count, latency buckets subtracted from the old server's). The test now checks
  those, and the same-second restart (caught by the accepted count).
- **`next dev` writes `AGENTS.md`** into the app folder by default. Turned off in
  `next.config.ts` (`agentRules: false`).
- **Monaco's package hides its `package.json`** behind `exports`, so the copy script finds it
  through the app's `node_modules` instead of `require.resolve`.
- **Screenshots taken with Puppeteer's `fullPage` option** sometimes captured the charts mid
  resize. Not a bug in the page: viewport screenshots are correct.

## Consequences

- One command starts the dashboard, and it works offline.
- The page imports its data types (`LivePoint`, `ConsoleResult`) from the API's source, so the
  two can't drift apart. Nothing from the API is bundled into the page.
- The API holds 5 minutes of points in memory (300 points of well under 10 KB each). Nothing is stored on disk:
  history starts again when the API restarts.
- Anyone who can reach the dashboard's port can run any command. That is fine on 127.0.0.1;
  exposing it needs authentication first (Stage 9 or later).
- `next build` adds about 20 seconds and 18 MiB (Monaco) to `pnpm build`.
