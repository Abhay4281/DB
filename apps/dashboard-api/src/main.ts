#!/usr/bin/env node
// Runs the dashboard: node apps/dashboard-api/dist/main.js [--port 7380] [--server-port 7379]
// then open http://127.0.0.1:7380
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildApp } from "./app.js";

const { values } = parseArgs({
  options: {
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "7380" },
    "server-host": { type: "string", default: "127.0.0.1" },
    "server-port": { type: "string", default: "7379" },
    // The built page. Default: the web app's export next to this package in the repository.
    web: { type: "string" },
    // Extra origins allowed to use the API, e.g. http://localhost:3000 for `next dev`.
    "allow-origin": { type: "string", multiple: true, default: [] },
  },
});

function port(name: string, text: string): number {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`--${name} must be a number from 1 to 65535, got "${text}"`);
  }
  return n;
}

const listenPort = port("port", values.port);
const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = values.web ?? path.resolve(here, "../../dashboard-web/out");

// The page's own origin, by both names a browser may use for this machine.
const host = values.host;
const allowedOrigins = [
  `http://${host}:${listenPort}`,
  ...(host === "127.0.0.1" ? [`http://localhost:${listenPort}`] : []),
  ...values["allow-origin"],
];

if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
  console.warn(
    `warning: listening on ${host}. The dashboard has no login: anyone who can reach this ` +
      `address can run commands on the database.`,
  );
}

const app = await buildApp({
  serverHost: values["server-host"],
  serverPort: port("server-port", values["server-port"]),
  allowedOrigins,
  webRoot,
});
await app.listen({ host, port: listenPort });
console.log(`kvdb dashboard on http://${host}:${listenPort}`);
console.log(`watching kvdb server at ${values["server-host"]}:${values["server-port"]}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
