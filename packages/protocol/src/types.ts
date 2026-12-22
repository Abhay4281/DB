/**
 * The RESP2 values this project uses (ADR-0008). Requests are arrays of bulk strings; replies are
 * any of the other kinds. Arrays never contain arrays in our subset.
 */
export type RespValue =
  | { kind: "simple"; value: string }
  | { kind: "error"; message: string }
  | { kind: "integer"; value: number }
  | { kind: "bulk"; value: Buffer | null }
  | { kind: "array"; items: RespItem[] | null };

/** What an array may hold: anything but another array. */
export type RespItem = Exclude<RespValue, { kind: "array" }>;

/** The bytes can't be RESP. The stream can't be trusted after this, so close the connection. */
export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}
