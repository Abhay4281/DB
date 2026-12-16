import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DatabaseClosedError,
  InvalidKeyError,
  KV,
  KVError,
  MAX_KEY_SIZE,
  MAX_VALUE_SIZE,
  ValueTooLargeError,
} from "../src/index.js";
import { b, makeTempDir, removeDir } from "./helpers.js";

describe("KV", () => {
  let dir: string;
  let db: KV;

  beforeEach(async () => {
    dir = await makeTempDir();
    db = await KV.open(dir, { sync: "none" });
  });

  afterEach(async () => {
    await db.close();
    await removeDir(dir);
  });

  describe("get / set", () => {
    it("returns what was set", async () => {
      await db.set(b("a"), b("1"));
      expect(await db.get(b("a"))).toEqual(b("1"));
    });

    it("returns undefined for a missing key", async () => {
      expect(await db.get(b("missing"))).toBeUndefined();
    });

    it("overwrites an existing key", async () => {
      await db.set(b("a"), b("1"));
      await db.set(b("a"), b("2"));
      expect(await db.get(b("a"))).toEqual(b("2"));
    });

    it("finds a key using a different Buffer with the same bytes", async () => {
      await db.set(b("same"), b("v"));
      expect(await db.get(Buffer.from([0x73, 0x61, 0x6d, 0x65]))).toEqual(b("v"));
    });

    it("stores an empty value", async () => {
      await db.set(b("empty"), Buffer.alloc(0));
      expect(await db.get(b("empty"))).toEqual(Buffer.alloc(0));
    });
  });

  describe("delete", () => {
    it("returns true then false, and removes the key", async () => {
      await db.set(b("a"), b("1"));
      expect(await db.delete(b("a"))).toBe(true);
      expect(await db.get(b("a"))).toBeUndefined();
      expect(await db.delete(b("a"))).toBe(false);
    });

    it("returns false for a key that never existed", async () => {
      expect(await db.delete(b("never"))).toBe(false);
    });
  });

  describe("buffer ownership", () => {
    it("is not affected by changing the key or value Buffer after set()", async () => {
      const key = b("k");
      const value = b("hello");
      await db.set(key, value);
      value.fill(0);
      key.fill(0x7a); // "z"
      expect(await db.get(b("k"))).toEqual(b("hello"));
      expect(await db.get(b("z"))).toBeUndefined();
    });

    it("is not affected by changing the Buffer returned by get()", async () => {
      await db.set(b("k"), b("hello"));
      const out = await db.get(b("k"));
      out?.fill(0);
      expect(await db.get(b("k"))).toEqual(b("hello"));
    });
  });

  describe("binary keys", () => {
    it("treats keys that differ only in trailing bytes as different", async () => {
      await db.set(Buffer.from([0x00]), b("one"));
      await db.set(Buffer.from([0x00, 0xff]), b("two"));
      expect(await db.get(Buffer.from([0x00]))).toEqual(b("one"));
      expect(await db.get(Buffer.from([0x00, 0xff]))).toEqual(b("two"));
    });

    it("handles every byte value 0-255 in a key", async () => {
      const key = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
      await db.set(key, b("all"));
      expect(await db.get(Buffer.from(key))).toEqual(b("all"));
    });
  });

  describe("limits", () => {
    it("accepts a key of exactly MAX_KEY_SIZE bytes", async () => {
      const key = Buffer.alloc(MAX_KEY_SIZE, 1);
      await db.set(key, b("v"));
      expect(await db.get(key)).toEqual(b("v"));
    });

    it("rejects a key one byte over MAX_KEY_SIZE", async () => {
      await expect(db.set(Buffer.alloc(MAX_KEY_SIZE + 1), b("v"))).rejects.toThrow(InvalidKeyError);
    });

    it("rejects an empty key on every method", async () => {
      const empty = Buffer.alloc(0);
      await expect(db.set(empty, b("v"))).rejects.toThrow(InvalidKeyError);
      await expect(db.get(empty)).rejects.toThrow(InvalidKeyError);
      await expect(db.delete(empty)).rejects.toThrow(InvalidKeyError);
    });

    it("accepts a value of exactly MAX_VALUE_SIZE bytes", async () => {
      await db.set(b("big"), Buffer.alloc(MAX_VALUE_SIZE));
      expect((await db.get(b("big")))?.length).toBe(MAX_VALUE_SIZE);
    });

    it("rejects a value one byte over MAX_VALUE_SIZE", async () => {
      await expect(db.set(b("big"), Buffer.alloc(MAX_VALUE_SIZE + 1))).rejects.toThrow(
        ValueTooLargeError,
      );
    });

    it("rejects non-Buffer arguments with TypeError", async () => {
      // Simulates a JavaScript caller ignoring the types.
      await expect(db.set("a" as unknown as Buffer, b("v"))).rejects.toThrow(TypeError);
      await expect(db.set(b("a"), "v" as unknown as Buffer)).rejects.toThrow(TypeError);
    });
  });

  describe("errors", () => {
    it("have a stable code and are KVErrors", async () => {
      const err: unknown = await db.set(Buffer.alloc(0), b("v")).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(KVError);
      expect(err).toBeInstanceOf(InvalidKeyError);
      expect((err as KVError).code).toBe("INVALID_KEY");
      expect((err as KVError).name).toBe("InvalidKeyError");
    });
  });

  describe("error classes as types", () => {
    it("can be used in type annotations, not only as values", () => {
      // This fails the typecheck if an error is declared as `const X = class ...`,
      // because that creates a value but no type.
      const errors: [InvalidKeyError, ValueTooLargeError, DatabaseClosedError] = [
        new InvalidKeyError("k"),
        new ValueTooLargeError("v"),
        new DatabaseClosedError(),
      ];
      expect(errors.map((e) => e.code)).toEqual(["INVALID_KEY", "VALUE_TOO_LARGE", "DB_CLOSED"]);
    });
  });

  describe("close", () => {
    it("makes every other method reject with DatabaseClosedError", async () => {
      await db.close();
      await expect(db.get(b("a"))).rejects.toThrow(DatabaseClosedError);
      await expect(db.set(b("a"), b("1"))).rejects.toThrow(DatabaseClosedError);
      await expect(db.delete(b("a"))).rejects.toThrow(DatabaseClosedError);
    });

    it("can be called twice", async () => {
      await db.close();
      await expect(db.close()).resolves.toBeUndefined();
    });

    it("reports DatabaseClosedError before validating arguments", async () => {
      await db.close();
      await expect(db.get(Buffer.alloc(0))).rejects.toThrow(DatabaseClosedError);
    });
  });

  describe("async contract", () => {
    it("never throws synchronously; errors always come back as rejected promises", () => {
      // If validation threw synchronously, this line itself would throw.
      const p = db.set(Buffer.alloc(0), b("v"));
      expect(p).toBeInstanceOf(Promise);
      return expect(p).rejects.toThrow(InvalidKeyError);
    });
  });
});
