import { TokenizeError, tokenize } from "@kvdb/cli";
import { COMMAND_NAMES } from "@kvdb/server";
import { describe, expect, it } from "vitest";
import { COMMANDS } from "../lib/commands";
import { COMMAND_DOCS, ERROR_DOCS } from "../lib/guide";

// The guide is a promise to the reader: "this is what kvdb understands". These tests keep that
// promise when commands are added or examples edited.

const documented = COMMAND_DOCS.map((d) => d.name);

/** The command name an example line starts with, as the server will see it. */
function commandOf(line: string): string {
  const args = tokenize(line);
  expect(args.length, `"${line}" has no command`).toBeGreaterThan(0);
  return Buffer.from(args[0]!).toString("latin1").toUpperCase();
}

describe("the guide", () => {
  it("documents every command the server understands, and no other", () => {
    expect([...documented].sort()).toEqual([...COMMAND_NAMES].sort());
  });

  it("documents every command the console suggests", () => {
    for (const name of COMMANDS) expect(documented).toContain(name);
  });

  it("documents each command once", () => {
    expect(new Set(documented).size).toBe(documented.length);
  });

  it("has examples that split into arguments and start with their own command", () => {
    for (const doc of COMMAND_DOCS) {
      for (const line of doc.examples) {
        expect(() => tokenize(line), line).not.toThrow(TokenizeError);
        expect(commandOf(line), line).toBe(doc.name);
      }
    }
  });

  it("gives every command except QUIT an example to try", () => {
    for (const doc of COMMAND_DOCS) {
      if (doc.name !== "QUIT") expect(doc.examples.length, doc.name).toBeGreaterThan(0);
    }
  });

  it("has error examples that are real commands", () => {
    for (const e of ERROR_DOCS) {
      if (e.example === undefined) continue;
      expect(() => tokenize(e.example!), e.example).not.toThrow();
    }
  });
});
