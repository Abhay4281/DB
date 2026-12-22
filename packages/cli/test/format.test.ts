import { randomBytes } from "node:crypto";
import type { RespItem, RespValue } from "@kvdb/protocol";
import { describe, expect, it } from "vitest";
import { formatHuman, formatRaw, quoteBytes } from "../src/format.js";
import { complete, helpText } from "../src/help.js";
import { tokenize } from "../src/tokenize.js";

const bulk = (value: string | Buffer | null): RespItem => ({
  kind: "bulk",
  value: typeof value === "string" ? Buffer.from(value) : value,
});

describe("quoteBytes", () => {
  it("shows printable ASCII as it is", () => {
    expect(quoteBytes(Buffer.from("hello world 123"))).toBe('"hello world 123"');
  });

  it("escapes quotes, backslashes and control characters", () => {
    expect(quoteBytes(Buffer.from('a"b\\c\nd\re\tf'))).toBe('"a\\"b\\\\c\\nd\\re\\tf"');
  });

  it("escapes every other byte as \\xHH, so nothing reaches the terminal raw", () => {
    // ESC [ 2 J would clear the screen if printed as it is.
    expect(quoteBytes(Buffer.from([0x1b, 0x5b, 0x32, 0x4a]))).toBe('"\\x1b[2J"');
    expect(quoteBytes(Buffer.from("é"))).toBe('"\\xc3\\xa9"');
    expect(quoteBytes(Buffer.from([0x00, 0x7f, 0xff]))).toBe('"\\x00\\x7f\\xff"');
  });

  it("gives text that tokenize reads back as the same bytes, for any bytes", () => {
    for (let i = 0; i < 500; i++) {
      const bytes = randomBytes(i % 64);
      expect(tokenize(quoteBytes(bytes))).toEqual([bytes]);
    }
    const every = Buffer.from(Array.from({ length: 256 }, (_, b) => b));
    expect(tokenize(quoteBytes(every))).toEqual([every]);
  });
});

describe("formatHuman", () => {
  it("labels each kind of reply so they can't be confused", () => {
    expect(formatHuman({ kind: "simple", value: "OK" })).toBe("OK");
    expect(formatHuman({ kind: "error", message: "ERR nope" })).toBe("(error) ERR nope");
    expect(formatHuman({ kind: "integer", value: 1 })).toBe("(integer) 1");
    expect(formatHuman(bulk("1"))).toBe('"1"');
    expect(formatHuman(bulk(""))).toBe('""');
    expect(formatHuman(bulk(null))).toBe("(nil)");
  });

  it("pretty-prints the JSON of STATS, COMPACT and METRICS", () => {
    expect(formatHuman(bulk('{"keys":2}'), "STATS")).toBe('{\n  "keys": 2\n}');
    expect(formatHuman(bulk('{"open":1}'), "METRICS")).toBe('{\n  "open": 1\n}');
    expect(formatHuman(bulk('{"keys":2}'), "GET")).toBe('"{\\"keys\\":2}"'); // a value: quoted
    expect(formatHuman(bulk("not json"), "STATS")).toBe('"not json"');
  });

  it("numbers the items of an array", () => {
    const reply: RespValue = { kind: "array", items: [bulk("a"), { kind: "integer", value: 2 }] };
    expect(formatHuman(reply)).toBe('1) "a"\n2) (integer) 2');
    expect(formatHuman({ kind: "array", items: [] })).toBe("(empty array)");
    expect(formatHuman({ kind: "array", items: null })).toBe("(nil)");
  });
});

describe("formatRaw", () => {
  it("prints bare values, byte for byte", () => {
    expect(formatRaw({ kind: "simple", value: "OK" })).toEqual(Buffer.from("OK"));
    expect(formatRaw({ kind: "integer", value: -3 })).toEqual(Buffer.from("-3"));
    expect(formatRaw({ kind: "error", message: "ERR x" })).toEqual(Buffer.from("ERR x"));
    expect(formatRaw(bulk(Buffer.from([0, 255])))).toEqual(Buffer.from([0, 255]));
    expect(formatRaw(bulk(null))).toEqual(Buffer.alloc(0));
  });
});

describe("help", () => {
  it("lists every command, or one", () => {
    expect(helpText()).toMatch(/SET key value/);
    expect(helpText()).toMatch(/exit/);
    expect(helpText("del")).toMatch(/^DEL key \[key \.\.\.\]\n/);
    expect(helpText("nope")).toBe("no such command: nope");
  });

  it("completes the command name in the case typed", () => {
    expect(complete("GE")).toEqual([["GET"], "GE"]);
    expect(complete("ge")).toEqual([["get"], "ge"]);
    expect(complete("e")[0]).toEqual(["exists", "exit"]);
    expect(complete("GET k")).toEqual([[], "GET k"]);
  });
});
