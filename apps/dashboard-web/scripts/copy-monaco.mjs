// Copies Monaco's prebuilt files into public/monaco/vs, so the console's editor loads from the
// dashboard itself and never from a CDN: the dashboard works offline, and no third-party
// script runs on a page that can send commands to the database (ADR-0011).
import { cp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const app = join(dirname(fileURLToPath(import.meta.url)), "..");
// monaco-editor is a direct dependency, so pnpm links it into this app's node_modules. (Its
// package.json "exports" hides package.json itself, so require.resolve can't be used to find it.)
const source = join(app, "node_modules", "monaco-editor", "min", "vs");
const target = join(app, "public", "monaco", "vs");

await rm(target, { recursive: true, force: true });
await cp(source, target, { recursive: true });
console.log("copied monaco-editor/min/vs to public/monaco/vs");
