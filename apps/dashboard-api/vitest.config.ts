import { defineProject } from "vitest/config";

export default defineProject({
  // Tests run on the Node side ("ssr" in Vite terms). Resolve the other @kvdb packages to their
  // TypeScript source, not to dist/, so they don't have to be built first. Setting conditions
  // replaces Vite's defaults, so those are listed too.
  ssr: { resolve: { conditions: ["@kvdb/source", "module", "node", "development|production"] } },
  test: {
    name: "dashboard-api",
    include: ["test/**/*.test.ts"],
  },
});
