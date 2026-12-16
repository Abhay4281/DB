import { describe, expect, it } from "vitest";
import { ENGINE_VERSION } from "../src/index.js";

// Placeholder so CI has something to run. Delete once Stage 1 tests exist.
describe("engine package", () => {
  it("loads", () => {
    expect(ENGINE_VERSION).toBe("0.0.0");
  });
});
