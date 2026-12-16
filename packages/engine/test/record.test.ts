import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { CorruptionError } from "../src/errors.js";
import { HEADER_SIZE, RecordType, decodeHeader, encodeRecord, expectedCrc } from "../src/record.js";
import { b } from "./helpers.js";

describe("record format", () => {
  it("lays out a SET record byte by byte", () => {
    const record = encodeRecord(RecordType.Set, b("a"), b("1"));
    const afterCrc = Buffer.from([
      0x01, // type: SET
      0x01,
      0x00, // key length 1 (u16 little-endian)
      0x01,
      0x00,
      0x00,
      0x00, // value length 1 (u32 little-endian)
      0x61, // "a"
      0x31, // "1"
    ]);
    expect(record.length).toBe(HEADER_SIZE + 2);
    expect(record.subarray(4)).toEqual(afterCrc);
    expect(record.readUInt32LE(0)).toBe(zlib.crc32(afterCrc));
  });

  it("encodes a tombstone with type 2 and no value", () => {
    const record = encodeRecord(RecordType.Delete, b("a"), Buffer.alloc(0));
    expect(record.length).toBe(HEADER_SIZE + 1);
    expect(record[4]).toBe(2);
    expect(record.readUInt32LE(7)).toBe(0);
  });

  it("round-trips through decodeHeader and expectedCrc", () => {
    const record = encodeRecord(RecordType.Set, b("key"), b("value"));
    const header = record.subarray(0, HEADER_SIZE);
    const body = record.subarray(HEADER_SIZE);
    const decoded = decodeHeader(header, 0);
    expect(decoded).toMatchObject({ type: RecordType.Set, keyLength: 3, valueLength: 5 });
    expect(expectedCrc(header, body)).toBe(decoded.crc);
  });

  it("rejects an unknown record type", () => {
    const header = encodeRecord(RecordType.Set, b("a"), b("1")).subarray(0, HEADER_SIZE);
    header[4] = 9;
    expect(() => decodeHeader(header, 0)).toThrow(CorruptionError);
  });

  it("rejects impossible lengths before anything is allocated", () => {
    const header = encodeRecord(RecordType.Set, b("a"), b("1")).subarray(0, HEADER_SIZE);
    header.writeUInt32LE(0xffffffff, 7); // a 4 GiB value
    expect(() => decodeHeader(header, 0)).toThrow(CorruptionError);
  });
});
