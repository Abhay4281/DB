import { crc32 } from "./crc32.js";
import { CorruptionError } from "./errors.js";
import { MAX_KEY_SIZE, MAX_VALUE_SIZE } from "./limits.js";

/*
 * | crc32 | type | keyLen | valLen | key bytes | value bytes |
 * |  4 B  |  1 B |  u16   |  u32   |  keyLen   |   valLen    |
 * The CRC covers every byte after the CRC field. Numbers are little-endian.
 */
const CRC_OFFSET = 0;
const TYPE_OFFSET = 4;
const KEY_LENGTH_OFFSET = 5;
const VALUE_LENGTH_OFFSET = 7;
export const HEADER_SIZE = 11;

export const RecordType = {
  Set: 1,
  Delete: 2,
} as const;
export type RecordType = (typeof RecordType)[keyof typeof RecordType];

export interface RecordHeader {
  crc: number;
  type: RecordType;
  keyLength: number;
  valueLength: number;
}

// builds one complete record ready to append the log
export function encodeRecord(type: RecordType, key: Buffer, value: Buffer): Buffer {
  //allocUnsafe skips zero filling the memory safe here every byte is written below
  const record = Buffer.allocUnsafe(HEADER_SIZE + key.length + value.length);
  record.writeUInt32LE(0, CRC_OFFSET);
  record.writeUInt8(type, TYPE_OFFSET);
  record.writeUInt16LE(key.length, KEY_LENGTH_OFFSET);
  record.writeUInt32LE(value.length, VALUE_LENGTH_OFFSET);
  key.copy(record, HEADER_SIZE);
  value.copy(record, HEADER_SIZE + key.length);
  const crc = crc32(record.subarray(TYPE_OFFSET));
  record.writeUInt32LE(crc, CRC_OFFSET);
  return record;
}

//reads a header and checks that it makes sense position is only for error message
export function decodeHeader(header: Buffer, position: number): RecordHeader {
  const crc = header.readUInt32LE(CRC_OFFSET);
  const type = header.readUInt8(TYPE_OFFSET);
  const keyLength = header.readUInt16LE(KEY_LENGTH_OFFSET);
  const valueLength = header.readUInt32LE(VALUE_LENGTH_OFFSET);

  if (type !== RecordType.Set && type !== RecordType.Delete) {
    throw new CorruptionError(`invalid record type ${type} at offset ${position}`);
  }
  if (keyLength === 0 || keyLength > MAX_KEY_SIZE) {
    throw new CorruptionError(`impossible key length ${keyLength} at offset ${position}`);
  }
  if (valueLength > MAX_VALUE_SIZE || (type === RecordType.Delete && valueLength !== 0)) {
    throw new CorruptionError(`impossible value length ${valueLength} at offset ${position}`);
  }
  return { crc, type, keyLength, valueLength };
}

/** The CRC that a record with this header and body (key + value bytes) should have. */
export function expectedCrc(header: Buffer, body: Buffer): number {
  return crc32(body, crc32(header.subarray(TYPE_OFFSET, HEADER_SIZE)));
}

export interface DecodedRecord {
  type: RecordType;
  key: Buffer;
  value: Buffer;
}

//checks and decods one complete record header + key + value read from position
//throws corruption error if the record is invalid

export function decodeRecord(record: Buffer, position: number): DecodedRecord {
  const header = record.subarray(0, HEADER_SIZE);
  const { crc, type, keyLength, valueLength } = decodeHeader(header, position);
  if (record.length !== HEADER_SIZE + keyLength + valueLength) {
    throw new CorruptionError(`record size does not match its header at offset ${position}`);
  }
  const body = record.subarray(HEADER_SIZE);
  if (expectedCrc(header, body) !== crc) {
    throw new CorruptionError(`checksum mismatch at offset ${position}`);
  }
  return { type, key: body.subarray(0, keyLength), value: body.subarray(keyLength) };
}
