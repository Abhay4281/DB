import { randomBytes } from "node:crypto";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { crc32 } from "../src/crc32.js";

describe("crc32", () => {
  it("gives the standard check value for '123456789'", () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
  });

  it("is 0 for empty input", () => {
    expect(crc32(Buffer.alloc(0))).toBe(0);
  });

  it("matches Node's built-in zlib.crc32 on random data", () => {
    for (let i = 0; i < 200; i++) {
      const data = randomBytes(i * 7);
      expect(crc32(data)).toBe(zlib.crc32(data));
    }
  });

  it("can be continued across buffers", () => {
    const a = randomBytes(100);
    const c = randomBytes(37);
    expect(crc32(c, crc32(a))).toBe(crc32(Buffer.concat([a, c])));
  });

  it("changes when a single bit flips", () => {
    const data = randomBytes(64);
    const before = crc32(data);
    data[10]! ^= 0b0000_0100;
    expect(crc32(data)).not.toBe(before);
  });
});
