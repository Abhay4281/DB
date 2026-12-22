/**
 * The server's commands, for the console's highlighting and completion (the server's own list
 * is in packages/server/src/commands.ts). QUIT is left out: the dashboard refuses it.
 */
export const COMMANDS = [
  "PING",
  "GET",
  "SET",
  "DEL",
  "EXISTS",
  "STATS",
  "COMPACT",
  "METRICS",
] as const;

/** Splits what was typed into the lines to run: blank lines skipped, order kept. */
export function commandLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * Command history, as a shell keeps it: Up goes back, Down comes forward, and coming forward past
 * the newest entry gives back what was being typed before Up was first pressed.
 */
export class History {
  readonly #entries: string[] = [];
  readonly #limit: number;
  /** Position while browsing: entries.length means "not browsing". */
  #cursor = 0;
  #draft = "";

  constructor(limit = 100) {
    this.#limit = limit;
  }

  /** Records a line that was run (repeats of the previous line are kept once). */
  add(line: string): void {
    if (this.#entries.at(-1) !== line) this.#entries.push(line);
    if (this.#entries.length > this.#limit) this.#entries.shift();
    this.#cursor = this.#entries.length;
    this.#draft = "";
  }

  /** The older entry, or undefined at the oldest. `current` is what the editor holds now. */
  back(current: string): string | undefined {
    if (this.#cursor === 0) return undefined;
    if (this.#cursor === this.#entries.length) this.#draft = current;
    this.#cursor--;
    return this.#entries[this.#cursor];
  }

  /** The newer entry; past the newest, the draft. Undefined when not browsing. */
  forward(): string | undefined {
    if (this.#cursor >= this.#entries.length) return undefined;
    this.#cursor++;
    return this.#cursor === this.#entries.length ? this.#draft : this.#entries[this.#cursor];
  }
}
