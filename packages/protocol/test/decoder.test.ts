import { describe, expect, it, vi } from "vitest";
import {
  ProtocolError,
  RespDecoder,
  type RespItem,
  type RespValue,
  encode,
  encodeCommand,
} from "../src/index.js";

const b = (s: string): Buffer => Buffer.from(s, "latin1");

/** Feeds `chunks` to a fresh decoder and returns every value it produces. */
function decodeAll(chunks: Buffer[], decoder = new RespDecoder()): RespValue[] {
  const values: RespValue[] = [];
  for (const chunk of chunks) {
    decoder.push(chunk);
    for (let value = decoder.next(); value !== undefined; value = decoder.next()) {
      values.push(value);
    }
  }
  return values;
}

const bulk = (s: string | null): RespItem => ({
  kind: "bulk",
  value: s === null ? null : b(s),
});

describe("RespDecoder", () => {
  describe("each kind of value", () => {
    const cases: [string, string, RespValue][] = [
      ["simple string", "+OK\r\n", { kind: "simple", value: "OK" }],
      ["error", "-ERR boom\r\n", { kind: "error", message: "ERR boom" }],
      ["integer", ":42\r\n", { kind: "integer", value: 42 }],
      ["negative integer", ":-7\r\n", { kind: "integer", value: -7 }],
      ["bulk string", "$5\r\nhello\r\n", bulk("hello")],
      ["empty bulk string", "$0\r\n\r\n", bulk("")],
      ["null bulk string", "$-1\r\n", bulk(null)],
      ["null array", "*-1\r\n", { kind: "array", items: null }],
      ["empty array", "*0\r\n", { kind: "array", items: [] }],
    ];
    for (const [name, wire, expected] of cases) {
      it(`decodes a ${name}`, () => {
        expect(decodeAll([b(wire)])).toEqual([expected]);
      });
    }

    it("decodes a command (an array of bulk strings)", () => {
      expect(decodeAll([b("*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$5\r\nhello\r\n")])).toEqual([
        { kind: "array", items: [bulk("SET"), bulk("k"), bulk("hello")] },
      ]);
    });

    it("is binary-safe: a bulk string may contain \\r\\n and any byte", () => {
      const value = Buffer.from([0, 13, 10, 255, 13, 10, 36, 42]);
      const [decoded] = decodeAll([encodeCommand(["SET", "k", value])]);
      expect(decoded).toEqual({
        kind: "array",
        items: [bulk("SET"), bulk("k"), { kind: "bulk", value }],
      });
    });
  });

  describe("a stream cut anywhere (TCP keeps no message boundaries)", () => {
    // Three values, one of them with \r\n inside a bulk string.
    const stream = Buffer.concat([
      encodeCommand(["SET", "key", "a\r\nb"]),
      encode({ kind: "integer", value: 12 }),
      encodeCommand(["GET", "key"]),
    ]);
    const expected = decodeAll([stream]);

    it("finds all the values in one chunk", () => {
      expect(expected).toHaveLength(3);
    });

    it("gives the same values for every split into two chunks", () => {
      for (let cut = 0; cut <= stream.length; cut++) {
        const values = decodeAll([stream.subarray(0, cut), stream.subarray(cut)]);
        expect(values, `cut at ${cut}`).toEqual(expected);
      }
    });

    it("gives the same values when fed one byte at a time", () => {
      const bytes = [...stream].map((byte) => Buffer.from([byte]));
      expect(decodeAll(bytes)).toEqual(expected);
    });

    it("returns undefined, not an error, while a value is incomplete", () => {
      const decoder = new RespDecoder();
      decoder.push(stream.subarray(0, 10));
      expect(decoder.next()).toBeUndefined();
      expect(decoder.next()).toBeUndefined();
    });

    it("joins a large value's chunks once, not once per chunk", () => {
      const wire = encodeCommand(["SET", "k", Buffer.alloc(1024 * 1024, 7)]);
      const decoder = new RespDecoder();
      const concat = vi.spyOn(Buffer, "concat");
      try {
        for (let i = 0; i < wire.length; i += 1024) {
          decoder.push(wire.subarray(i, i + 1024));
          decoder.next();
        }
        // Once the header said "1 MiB follows", it waited for all of it: one join, not 1,024.
        expect(concat).toHaveBeenCalledTimes(1);
      } finally {
        concat.mockRestore();
      }
    });
  });

  describe("protocol errors", () => {
    const bad: [string, string][] = [
      ["an unknown type byte (inline commands are not supported)", "PING\r\n"],
      ["a length that is not a number", "$abc\r\n"],
      ["a length with extra characters", "$5x\r\nhello\r\n"],
      ["a negative length other than -1", "$-2\r\n"],
      ["a bulk string not followed by \\r\\n", "$3\r\nabcXY"],
      ["a nested array", "*1\r\n*0\r\n"],
      ["an integer that is not one", ":1.5\r\n"],
    ];
    for (const [name, wire] of bad) {
      it(`rejects ${name}`, () => {
        expect(() => decodeAll([b(wire)])).toThrow(ProtocolError);
      });
    }

    it("rejects a bulk string longer than the limit, before receiving it", () => {
      const decoder = new RespDecoder({ maxBulkLength: 10 });
      decoder.push(b("$11\r\n"));
      expect(() => decoder.next()).toThrow(/too long/);
    });

    it("rejects an array with too many items", () => {
      const decoder = new RespDecoder({ maxArrayLength: 2 });
      decoder.push(b("*3\r\n"));
      expect(() => decoder.next()).toThrow(/too long/);
    });

    it("rejects a line that never ends, instead of buffering forever", () => {
      const decoder = new RespDecoder();
      decoder.push(b("+" + "a".repeat(65 * 1024)));
      expect(() => decoder.next()).toThrow(/line too long/);
    });
  });
});

describe("encode", () => {
  it("writes each kind of value", () => {
    expect(encode({ kind: "simple", value: "OK" }).toString()).toBe("+OK\r\n");
    expect(encode({ kind: "error", message: "ERR x" }).toString()).toBe("-ERR x\r\n");
    expect(encode({ kind: "integer", value: 3 }).toString()).toBe(":3\r\n");
    expect(encode({ kind: "bulk", value: b("hi") }).toString()).toBe("$2\r\nhi\r\n");
    expect(encode({ kind: "bulk", value: null }).toString()).toBe("$-1\r\n");
  });

  it("encodes a command as an array of bulk strings", () => {
    expect(encodeCommand(["GET", "k"]).toString()).toBe("*2\r\n$3\r\nGET\r\n$1\r\nk\r\n");
  });

  it("never lets a line break end an error early", () => {
    expect(encode({ kind: "error", message: "ERR a\r\nb" }).toString()).toBe("-ERR a  b\r\n");
  });

  it("round-trips through the decoder", () => {
    const values: RespValue[] = [
      { kind: "simple", value: "PONG" },
      { kind: "error", message: "INVALID_KEY key is empty" },
      { kind: "integer", value: -1 },
      bulk("x\r\ny"),
      bulk(null),
      { kind: "array", items: [bulk("a"), { kind: "integer", value: 1 }, bulk(null)] },
    ];
    expect(decodeAll(values.map(encode))).toEqual(values);
  });
});
