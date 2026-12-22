# syntax=docker/dockerfile:1
# One image for the server, the CLI and the dashboard (ADR-0012). compose.yaml runs two
# containers from it. Build: docker build -t kvdb .   Run: docker compose up
ARG NODE_VERSION=24

# ---- Build stage: everything needed to compile. None of it ships. -----------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS build
ENV CI=true NEXT_TELEMETRY_DISABLED=1
RUN npm install --global pnpm@10.34.6
WORKDIR /app

# 1. Download every dependency into pnpm's store. This layer depends on the lockfile only, so
#    it is reused from the cache until a dependency changes, however often the code changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN pnpm fetch

# 2. The source, then install from the store (no network) and build every package and the page.
COPY . .
RUN pnpm install --offline --frozen-lockfile && pnpm build

# 3. Replace the dependencies with production ones, for the parts that run: the packages and the
#    dashboard API. The web app's own dependencies (Next, React, Monaco: hundreds of MiB) are not
#    needed at run time: its exported files are.
RUN rm -rf node_modules packages/*/node_modules apps/*/node_modules \
  && pnpm install --offline --frozen-lockfile --prod \
    --filter "./packages/*" --filter @kvdb/dashboard-api

# ---- Runtime stage: Node, the compiled code, production dependencies, the page. ---------------
FROM node:${NODE_VERSION}-bookworm-slim
ENV NODE_ENV=production \
    KVDB_HOST=0.0.0.0 \
    KVDB_DIR=/data
WORKDIR /app
COPY --from=build /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps/dashboard-api ./apps/dashboard-api
COPY --from=build /app/apps/dashboard-web/out ./apps/dashboard-web/out

# The data lives in a volume, owned by the unprivileged "node" user the base image provides.
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 7379 7380

# Exec form: node itself receives SIGTERM from `docker stop` and shuts down cleanly. (Run with
# --init, or `init: true` in compose, so a tiny init process is PID 1 and forwards signals.)
CMD ["node", "packages/server/dist/main.js"]
