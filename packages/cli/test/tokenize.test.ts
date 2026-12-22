import { describe, expect, it } from "vitest";
import { TokenizeError, tokenize } from "../src/tokenize.js";

/** The arguments as strings, for readable expectations. */
const words = (line: string): string[] => tokenize(line).map((b) => b.toString("utf8"));

describe("tokenize", () => {
  it("splits on spaces and tabs, ignoring extra ones", () => {
    expect(words("SET  key\tvalue")).toEqual(["SET", "key", "value"]);
    expect(words("   GET k   ")).toEqual(["GET", "k"]);
  });

  it("returns nothing for an empty or blank line", () => {
    expect(tokenize("")).toEqual([]);
    expect(tokenize("  \t ")).toEqual([]);
  });

  it("groups words in double quotes", () => {
    expect(words('SET greeting "hello world"')).toEqual(["SET", "greeting", "hello world"]);
  });

  it("groups words in single quotes, with no escapes", () => {
    expect(words("SET k 'a \\n \" b'")).toEqual(["SET", "k", 'a \\n " b']);
  });

  it("keeps an empty quoted argument", () => {
    expect(words('SET k ""')).toEqual(["SET", "k", ""]);
    expect(words("SET k ''")).toEqual(["SET", "k", ""]);
  });

  it("joins quoted and bare parts that touch", () => {
    expect(words(`a"b c"'d e'f`)).toEqual(["ab cd ef"]);
  });

  it("reads escapes inside double quotes", () => {
    expect(words('"a\\nb\\rc\\td\\"e\\\\f"')).toEqual(['a\nb\rc\td"e\\f']);
  });

  it("reads \\xHH as one byte, including bytes that aren't valid UTF-8", () => {
    expect(tokenize('"\\x00\\xff\\x41\\xAb"')).toEqual([Buffer.from([0x00, 0xff, 0x41, 0xab])]);
  });

  it("treats a backslash outside quotes as an ordinary character", () => {
    expect(words("C:\\data\\x41")).toEqual(["C:\\data\\x41"]);
  });

  it("encodes other characters as UTF-8", () => {
    expect(tokenize("héllo 😀")).toEqual([Buffer.from("héllo"), Buffer.from("😀")]);
  });

  it.each([
    ['"open', /unclosed " quote/],
    ["'open", /unclosed ' quote/],
    ['"\\q"', /unknown escape \\q/],
    ['"\\', /unknown escape at end of line/],
    ['"\\x4"', /two hex digits/],
    ['"\\xzz"', /two hex digits/],
  ])("rejects %s", (line, message) => {
    expect(() => tokenize(line)).toThrow(TokenizeError);
    expect(() => tokenize(line)).toThrow(message);
  });
});
