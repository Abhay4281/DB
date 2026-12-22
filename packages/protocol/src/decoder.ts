import { ProtocolError, type RespItem, type RespValue } from "./types.js";

export interface DecoderLimits {
  /** Longest bulk string accepted, in bytes. */
  maxBulkLength: number;
  /** Most items accepted in one array. */
  maxArrayLength: number;
}

const DEFAULT_LIMITS: DecoderLimits = { maxBulkLength: 16 * 1024 * 1024, maxArrayLength: 1024 };

/** A line (`$5`, `*3`, `+OK`, `-ERR ...`) longer than this is rejected. */
const MAX_LINE_LENGTH = 64 * 1024;

/** The result of trying to parse one value at a position of a buffer. */
type Parsed<T> = { done: true; value: T; end: number } | { done: false; needed: number };

/**
 * Turns a stream of chunks, cut anywhere, back into RESP values.
 *
 * Call `push(chunk)` for every chunk received, then `next()` until it returns `undefined`
 * ("need more bytes"). `next()` throws ProtocolError if the bytes can't be RESP.
 */
export class RespDecoder {
  readonly #limits: DecoderLimits;
  /** Bytes received but not used yet, in order. Joined only when a value may be complete. */
  #chunks: Buffer[] = [];
  #buffered = 0;
  /** Parsing can't succeed before at least this many bytes are buffered. */
  #needed = 1;

  constructor(limits: Partial<DecoderLimits> = {}) {
    this.#limits = { ...DEFAULT_LIMITS, ...limits };
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.#chunks.push(chunk);
    this.#buffered += chunk.length;
  }

  /** The next complete value, or `undefined` if more bytes are needed. */
  next(): RespValue | undefined {
    // Don't even look until enough bytes have arrived: a 1 MiB value arriving in 64 KiB chunks
    // is joined and parsed once, not 16 times.
    if (this.#buffered < this.#needed) return undefined;

    const buffer = this.#join();
    const parsed = this.#parseValue(buffer, 0);
    if (!parsed.done) {
      this.#needed = parsed.needed;
      return undefined;
    }
    const rest = buffer.subarray(parsed.end);
    this.#chunks = rest.length > 0 ? [rest] : [];
    this.#buffered = rest.length;
    this.#needed = 1;
    return parsed.value;
  }

  /** Joins the buffered chunks into one Buffer, and keeps it, so they're only joined once. */
  #join(): Buffer {
    if (this.#chunks.length === 1) return this.#chunks[0]!;
    const buffer = Buffer.concat(this.#chunks, this.#buffered);
    this.#chunks = [buffer];
    return buffer;
  }

  #parseValue(buffer: Buffer, start: number): Parsed<RespValue> {
    if (buffer[start] !== ASTERISK) return this.#parseItem(buffer, start);

    const header = readLine(buffer, start);
    if (!header.done) return header;
    const count = parseLength(header.value, "array", this.#limits.maxArrayLength);
    if (count === null) {
      return { done: true, value: { kind: "array", items: null }, end: header.end };
    }

    const items: RespItem[] = [];
    let position = header.end;
    for (let i = 0; i < count; i++) {
      if (buffer[position] === ASTERISK) {
        throw new ProtocolError("nested arrays are not supported");
      }
      const item = this.#parseItem(buffer, position);
      if (!item.done) return item;
      items.push(item.value);
      position = item.end;
    }
    return { done: true, value: { kind: "array", items }, end: position };
  }

  #parseItem(buffer: Buffer, start: number): Parsed<RespItem> {
    const line = readLine(buffer, start);
    if (!line.done) return line;
    const text = line.value;

    switch (buffer[start]) {
      case PLUS:
        return { done: true, value: { kind: "simple", value: text }, end: line.end };
      case MINUS:
        return { done: true, value: { kind: "error", message: text }, end: line.end };
      case COLON:
        return {
          done: true,
          value: { kind: "integer", value: parseInteger(text) },
          end: line.end,
        };
      case DOLLAR: {
        // A length line, then exactly that many bytes, then \r\n.
        const length = parseLength(text, "bulk string", this.#limits.maxBulkLength);
        if (length === null) {
          return { done: true, value: { kind: "bulk", value: null }, end: line.end };
        }
        const end = line.end + length + 2;
        if (buffer.length < end) return { done: false, needed: end };
        if (buffer[end - 2] !== CR || buffer[end - 1] !== LF) {
          throw new ProtocolError("bulk string is not followed by \\r\\n");
        }
        // A copy, so the value doesn't keep the whole receive buffer alive.
        const value = Buffer.from(buffer.subarray(line.end, end - 2));
        return { done: true, value: { kind: "bulk", value }, end };
      }
      default:
        throw new ProtocolError(
          `unexpected byte 0x${buffer[start]!.toString(16)} at the start of a value`,
        );
    }
  }
}

const ASTERISK = 0x2a; // '*'
const PLUS = 0x2b; // '+'
const MINUS = 0x2d; // '-'
const COLON = 0x3a; // ':'
const DOLLAR = 0x24; // '$'
const CR = 0x0d; // '\r'
const LF = 0x0a; // '\n'

/** Reads the line that starts at `start`: the text after its type byte, up to \r\n. */
function readLine(buffer: Buffer, start: number): Parsed<string> {
  const cr = buffer.indexOf("\r\n", start);
  if (cr === -1) {
    // Not complete yet. But a line can't be endless: reject it before it eats all memory.
    if (buffer.length - start > MAX_LINE_LENGTH) throw new ProtocolError("line too long");
    return { done: false, needed: buffer.length + 1 };
  }
  if (cr - start > MAX_LINE_LENGTH) throw new ProtocolError("line too long");
  return { done: true, value: buffer.toString("utf8", start + 1, cr), end: cr + 2 };
}

/** Parses an integer strictly: digits with an optional minus sign, nothing else. */
function parseInteger(text: string): number {
  if (!/^-?\d+$/.test(text)) throw new ProtocolError(`invalid integer "${text}"`);
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new ProtocolError(`integer out of range "${text}"`);
  return value;
}

/** Parses a length: -1 means null; otherwise 0 up to `max`. */
function parseLength(text: string, what: string, max: number): number | null {
  const length = parseInteger(text);
  if (length === -1) return null;
  if (length < 0) throw new ProtocolError(`invalid ${what} length ${length}`);
  if (length > max) throw new ProtocolError(`${what} too long (${length} > ${max})`);
  return length;
}
