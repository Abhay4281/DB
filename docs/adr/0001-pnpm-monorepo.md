# ADR-0001: pnpm workspaces monorepo

- **Status:** Accepted
- **Date:** 2026-12-16
- **Stage:** 0

## Context

The project has several parts that ship separately but share code: the storage engine, the wire
protocol, the TCP server, the CLI and the dashboard (API and web). The engine must not depend on
any of the others.

## Options considered

1. **Single package.** Simplest, but nothing stops the engine from importing server or UI code.
2. **npm workspaces.** No extra tool; dependencies are hoisted, so a package can import something
   it never declared and it still works locally.
3. **pnpm workspaces.** Strict `node_modules`: a package can only import what it declares. Faster
   installs.

## Decision

pnpm workspaces, with `packages/*` (engine, protocol, server, cli) and `apps/*` (dashboard).

## Consequences

- Package boundaries are enforced by the tooling, not by convention.
- Contributors need pnpm (pinned through `packageManager` in `package.json`).
