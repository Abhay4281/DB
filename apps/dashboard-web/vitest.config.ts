import { defineProject } from "vitest/config";

export default defineProject({
  // Only the pure helpers in lib/ are tested here (formatting, chart series). The components
  // are checked by hand in a browser against a running server (see the journal, Stage 8).
  test: {
    name: "dashboard-web",
    include: ["test/**/*.test.ts"],
  },
});
