/** A typed line can't be split into arguments, e.g. a quote is never closed. */
export class TokenizeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenizeError";
  }
}

/** Escapes allowed inside double quotes, besides \xHH. */
const ESCAPES: Readonly<Record<string, number>> = {
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  '"': 0x22,
  "\\": 0x5c,
};

const isSpace = (ch: string): boolean => ch === " " || ch === "\t";
const isHex = (ch: string | undefined): boolean => ch !== undefined && /^[0-9a-fA-F]$/.test(ch);

/**
 * Splits a typed line into arguments, the way a shell does:
 *
 * - Spaces and tabs separate arguments.
 * - "Double quotes" group words and allow escapes: \n \r \t \" \\ and \xHH for any byte.
 * - 'Single quotes' group words with no escapes: everything inside is literal.
 * - Quoted and bare parts next to each other join into one argument: a"b c" is `ab c`.
 * - A backslash outside quotes is an ordinary character.
 *
 * Returns bytes, not strings, because \xHH can make any byte, including invalid UTF-8.
 * Everything else is encoded as UTF-8.
 */
export function tokenize(line: string): Buffer[] {
  const args: Buffer[] = [];
  // Code points, not UTF-16 units, so an emoji is one character.
  const chars = Array.from(line);
  /** Bytes of the argument being built. */
  let bytes: number[] = [];
  /** True once the current argument has started, even if still empty: "" is an argument. */
  let inArg = false;
  let quote: '"' | "'" | undefined;

  const pushText = (text: string): void => {
    for (const byte of Buffer.from(text, "utf8")) bytes.push(byte);
  };
  const finishArg = (): void => {
    if (inArg) args.push(Buffer.from(bytes));
    bytes = [];
    inArg = false;
  };

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;

    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else pushText(ch);
    } else if (quote === '"') {
      if (ch === '"') {
        quote = undefined;
      } else if (ch === "\\") {
        const next = chars[i + 1];
        if (next === "x") {
          const hi = chars[i + 2];
          const lo = chars[i + 3];
          if (!isHex(hi) || !isHex(lo)) {
            throw new TokenizeError(`\\x must be followed by two hex digits (column ${i + 1})`);
          }
          bytes.push(Number.parseInt(hi! + lo!, 16));
          i += 3;
        } else if (next !== undefined && next in ESCAPES) {
          bytes.push(ESCAPES[next]!);
          i += 1;
        } else {
          const shown = next === undefined ? "at end of line" : `\\${next}`;
          throw new TokenizeError(`unknown escape ${shown} (column ${i + 1})`);
        }
      } else {
        pushText(ch);
      }
    } else if (isSpace(ch)) {
      finishArg();
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inArg = true;
    } else {
      pushText(ch);
      inArg = true;
    }
  }

  if (quote !== undefined) throw new TokenizeError(`unclosed ${quote} quote`);
  finishArg();
  return args;
}
