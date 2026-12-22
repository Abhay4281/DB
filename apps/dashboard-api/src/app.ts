import { existsSync } from "node:fs";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { ConsoleRunner } from "./console.js";
import { type LiveEvent, MetricsPoller } from "./poller.js";

export interface DashboardOptions {
  /** The database server to watch. */
  serverHost: string;
  serverPort: number;
  /**
   * The origins (scheme://host:port) whose pages may use this API, e.g. the dashboard's own
   * address. Requests from any other origin are refused (concept 4).
   */
  allowedOrigins: readonly string[];
  /** The built web app (apps/dashboard-web/out), served at "/". Optional: API only without it. */
  webRoot?: string;
  /** How often to read METRICS. Default 1000 ms. */
  pollIntervalMs?: number;
  /** Fastify's request log. Default off. */
  logger?: boolean;
}

/** The longest console line accepted, in characters. Values are limited to 1 MiB anyway. */
const MAX_LINE = 1024 * 1024;

/**
 * The dashboard's web server (ADR-0011): the page, its JSON API and its WebSocket, on one origin.
 * It is a client of the database server, like kvdb-cli.
 */
export async function buildApp(options: DashboardOptions): Promise<FastifyInstance> {
  const allowedOrigins = new Set(options.allowedOrigins);
  // The Host header a browser sends for each allowed origin ("127.0.0.1:7380").
  const allowedHosts = new Set([...allowedOrigins].map((origin) => new URL(origin).host));

  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: MAX_LINE + 1024,
    // By default Fastify "coerces" body fields to the schema's types: { line: 5 } would become
    // "5" and run. An API that executes commands should refuse wrong input, not repair it.
    ajv: { customOptions: { coerceTypes: false } },
  });

  // Fastify accepts text/plain bodies by default. A cross-site page can POST text/plain without
  // asking permission first (a "simple" request), so only JSON is accepted (concept 4).
  app.removeContentTypeParser("text/plain");

  app.addHook("onRequest", async (request, reply) => {
    // Origin: set by the browser on cross-site requests, POSTs and WebSocket upgrades; pages
    // can't fake it. A foreign origin is refused before anything runs. (No Origin at all means
    // a non-browser client such as curl, which can't be tricked into anything by a website.)
    const origin = request.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin)) {
      return reply.code(403).send({ error: `origin ${origin} is not allowed` });
    }
    // Host: defends against DNS rebinding, where a hostile domain is pointed at 127.0.0.1 so
    // the browser thinks its requests are same-origin (and sends no Origin header on GETs).
    const host = request.headers.host;
    if (host === undefined || !allowedHosts.has(host)) {
      return reply.code(403).send({ error: `host ${host ?? "(none)"} is not allowed` });
    }
  });

  const poller = new MetricsPoller({
    host: options.serverHost,
    port: options.serverPort,
    ...(options.pollIntervalMs !== undefined ? { intervalMs: options.pollIntervalMs } : {}),
  });
  const runner = new ConsoleRunner(options.serverHost, options.serverPort);
  app.addHook("onReady", async () => poller.start());
  app.addHook("onClose", async () => {
    await poller.stop();
    await runner.close();
  });

  app.get("/api/health", async () => ({ ok: true, server: poller.status }));

  /** Everything a page needs to draw itself at once: status and the recent history. */
  app.get("/api/live", async () => ({ status: poller.status, history: poller.history }));

  app.post<{ Body: { line: string } }>(
    "/api/command",
    {
      schema: {
        body: {
          type: "object",
          required: ["line"],
          additionalProperties: false,
          properties: { line: { type: "string", maxLength: MAX_LINE } },
        },
      },
    },
    async (request, reply) => {
      const result = await runner.run(request.body.line);
      if (!result.ok) return reply.code(result.status).send(result);
      return result;
    },
  );

  // Live updates. On connect: the status and history; then every new point or status change.
  await app.register(fastifyWebsocket);
  app.get("/api/live/ws", { websocket: true }, (socket) => {
    const send = (message: unknown): void => {
      // Skip a client that is behind on reading (over 1 MiB queued) instead of buffering more.
      if (socket.readyState === socket.OPEN && socket.bufferedAmount < 1024 * 1024) {
        socket.send(JSON.stringify(message));
      }
    };
    send({ type: "hello", status: poller.status, history: poller.history });
    const unsubscribe = poller.subscribe((event: LiveEvent) => send(event));
    socket.on("close", unsubscribe);
    socket.on("error", unsubscribe);
  });

  if (options.webRoot !== undefined && existsSync(options.webRoot)) {
    await app.register(fastifyStatic, { root: options.webRoot, prefix: "/" });
  } else {
    app.get("/", async (_request, reply) =>
      reply
        .type("text/plain")
        .send("kvdb dashboard API. Build the web app (pnpm build) to get the page here.\n"),
    );
  }

  return app;
}
