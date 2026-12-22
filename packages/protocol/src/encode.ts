import type { RespItem, RespValue } from "./types.js";

const CRLF = Buffer.from("\r\n");

/** Encodes one RESP value into the bytes sent on the wire. */
export function encode(value: RespValue): Buffer {
  if (value.kind !== "array") return Buffer.concat(encodeItem(value));
  if (value.items === null) return Buffer.from("*-1\r\n");
  const parts: Buffer[] = [Buffer.from(`*${value.items.length}\r\n`)];
  for (const item of value.items) parts.push(...encodeItem(item));
  return Buffer.concat(parts);
}

/** Encodes a command: an array of bulk strings. Strings are sent as UTF-8. */
export function encodeCommand(args: readonly (string | Buffer)[]): Buffer {
  return encode({
    kind: "array",
    items: args.map((arg) => ({ kind: "bulk", value: Buffer.from(arg) })),
  });
}

function encodeItem(item: RespItem): Buffer[] {
  switch (item.kind) {
    case "simple":
      return [Buffer.from(`+${oneLine(item.value)}\r\n`)];
    case "error":
      return [Buffer.from(`-${oneLine(item.message)}\r\n`)];
    case "integer":
      return [Buffer.from(`:${item.value}\r\n`)];
    case "bulk":
      if (item.value === null) return [Buffer.from("$-1\r\n")];
      // The length goes first, so the bytes themselves may contain anything, even \r\n.
      return [Buffer.from(`$${item.value.length}\r\n`), item.value, CRLF];
  }
}

/** A simple string or error ends at the first \r\n, so it must not contain line breaks. */
function oneLine(text: string): string {
  return text.replaceAll("\r", " ").replaceAll("\n", " ");
}
