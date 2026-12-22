import type { RespValue } from "@kvdb/protocol";

/** Commands whose bulk reply is JSON: shown pretty-printed instead of as one quoted line. */
const JSON_COMMANDS = new Set(["STATS", "COMPACT", "METRICS"]);

/**
 * Shows bytes as a double-quoted string that `tokenize` reads back as the same bytes.
 * Printable ASCII is shown as it is; everything else (control characters, bytes of UTF-8
 * text beyond ASCII, invalid UTF-8) is escaped, so a value can never send terminal control
 * sequences or be confused with another value.
 */
export function quoteBytes(bytes: Uint8Array): string {
  let out = '"';
  for (const byte of bytes) {
    if (byte === 0x22) out += '\\"';
    else if (byte === 0x5c) out += "\\\\";
    else if (byte === 0x0a) out += "\\n";
    else if (byte === 0x0d) out += "\\r";
    else if (byte === 0x09) out += "\\t";
    else if (byte >= 0x20 && byte <= 0x7e) out += String.fromCharCode(byte);
    else out += `\\x${byte.toString(16).padStart(2, "0")}`;
  }
  return out + '"';
}

/**
 * For a person at a terminal: the kind of each reply is visible, so a missing key `(nil)`,
 * an empty value `""`, the number `(integer) 1` and the string `"1"` all look different.
 * `command` is the command's name, upper-case; it only changes how JSON replies are shown.
 */
export function formatHuman(reply: RespValue, command = ""): string {
  switch (reply.kind) {
    case "simple":
      return reply.value;
    case "error":
      return `(error) ${reply.message}`;
    case "integer":
      return `(integer) ${reply.value}`;
    case "bulk":
      if (reply.value === null) return "(nil)";
      if (JSON_COMMANDS.has(command)) {
        try {
          return JSON.stringify(JSON.parse(reply.value.toString("utf8")), null, 2);
        } catch {
          // Not JSON after all: fall through and show it quoted.
        }
      }
      return quoteBytes(reply.value);
    case "array":
      // The server never sends arrays (Stage 5), but show one sensibly if it ever does.
      if (reply.items === null) return "(nil)";
      if (reply.items.length === 0) return "(empty array)";
      return reply.items.map((item, i) => `${i + 1}) ${formatHuman(item)}`).join("\n");
  }
}

/**
 * For scripts and pipes: values as they are, byte for byte, with no quotes or escapes, so
 * `kvdb-cli GET photo > photo.jpg` saves the exact bytes. A missing key is empty, like
 * redis-cli: use EXISTS to tell it apart from an empty value.
 */
export function formatRaw(reply: RespValue): Buffer {
  switch (reply.kind) {
    case "simple":
      return Buffer.from(reply.value, "utf8");
    case "error":
      return Buffer.from(reply.message, "utf8");
    case "integer":
      return Buffer.from(String(reply.value), "utf8");
    case "bulk":
      return reply.value ?? Buffer.alloc(0);
    case "array":
      return Buffer.concat(
        (reply.items ?? []).flatMap((item, i) =>
          i === 0 ? [formatRaw(item)] : [NEWLINE, formatRaw(item)],
        ),
      );
  }
}

const NEWLINE = Buffer.from("\n");
