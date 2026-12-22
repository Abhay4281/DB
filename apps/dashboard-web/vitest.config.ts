import { defineProject } from "vitest/config";

export default defineProject({
  // Only the pure parts of lib/ are tested here (formatting, chart series, the guide's content).
  // The components are checked by hand in a browser against a running server (see the journal).
  // The guide test imports the server and the CLI: resolve them to their TypeScript source, as
  // the other packages' tests do. Setting conditions replaces Vite's defaults, so those are
  // listed too.
  ssr: { resolve: { conditions: ["@kvdb/source", "module", "node", "development|production"] } },
  test: {
    name: "dashboard-web",
    include: ["test/**/*.test.ts"],
  },
});
