import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "engine",
    include: ["test/**/*.test.ts"],
    // These tests do real writes and fsyncs. Alone each takes well under a second, but `pnpm test`
    // runs every package's test files at once, all fsyncing to the same disk, and then a test
    // can wait several seconds for its turn. The default 5 s limit made them fail at random.
    testTimeout: 20_000,
  },
});
