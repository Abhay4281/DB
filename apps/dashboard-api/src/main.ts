#!/usr/bin/env node
// Runs the dashboard: node apps/dashboard-api/dist/main.js [--port 7380] [--server-port 7379]
// then open http://127.0.0.1:7380. Every option is also an environment variable (ADR-0012).
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, type Spec, formatHelp, loadConfig } from "@kvdb/config";
import { buildApp } from "./app.js";

const spec = {
  host: {
    type: "string",
    env: "KVDB_DASHBOARD_HOST",
    default: "127.0.0.1",
    help: "Address to listen on. The dashboard has no login: keep it on loopback.",
  },
  port: {
    type: "integer",
    env: "KVDB_DASHBOARD_PORT",
    default: 7380,
    min: 1,
    max: 65535,
    help: "Port to listen on.",
  },
  "server-host": {
    type: "string",
    env: "KVDB_SERVER_HOST",
    default: "127.0.0.1",
    help: "The kvdb server to watch.",
  },
  "server-port": {
    type: "integer",
    env: "KVDB_SERVER_PORT",
    default: 7379,
    min: 1,
    max: 65535,
    help: "The kvdb server's port.",
  },
  web: {
    type: "string",
    env: "KVDB_DASHBOARD_WEB",
    default: "",
    help: "The built page (apps/dashboard-web/out). Default: found next to this package.",
  },
  "allow-origin": {
    type: "list",
    env: "KVDB_DASHBOARD_ALLOW_ORIGIN",
    default: [],
    help: "Extra origins allowed to use the API, e.g. http://localhost:3000 for `next dev`.",
  },
} satisfies Spec;

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(formatHelp("usage: kvdb-dashboard [options]", spec));
  process.exit(0);
}
let values;
try {
  values = loadConfig(spec, { argv });
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(`kvdb-dashboard: ${err.message} (see --help)`);
  process.exit(2);
}

const { host, port } = values;
const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = values.web !== "" ? values.web : path.resolve(here, "../../dashboard-web/out");

const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
// "All interfaces" (in a container, 0.0.0.0 is how the published port reaches us).
const wildcard = host === "0.0.0.0" || host === "::";

// The page's own origin: what the browser's address bar will show. For a loopback or wildcard
// address that's this machine, by either of its names. Anything else (another published port,
// a reverse proxy) is added with --allow-origin.
const allowedOrigins = [
  ...(loopback || wildcard
    ? [`http://127.0.0.1:${port}`, `http://localhost:${port}`]
    : [`http://${host}:${port}`]),
  ...values["allow-origin"],
];

if (!loopback) {
  console.warn(
    `warning: listening on ${host}. The dashboard has no login: anyone who can reach this ` +
      `address can run commands on the database. In a container, publish the port on the ` +
      `host's 127.0.0.1 only.`,
  );
}

const app = await buildApp({
  serverHost: values["server-host"],
  serverPort: values["server-port"],
  allowedOrigins,
  webRoot,
});
await app.listen({ host, port });
console.log(`kvdb dashboard on http://${loopback ? host : "127.0.0.1"}:${port}`);
console.log(`watching kvdb server at ${values["server-host"]}:${values["server-port"]}`);
console.log(`allowed origins: ${allowedOrigins.join(", ")}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
