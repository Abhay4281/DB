import { DatabaseClosedError } from "./errors.js";
import { validateKey, validateValue } from "./limits.js";

function mapKey(key: Buffer): string {
  return key.toString("latin1");
}

export class KV {
  readonly #dir: string;
  readonly #data = new Map<string, Buffer>();
  #closed = false;

  private constructor(dir: string) {
    this.#dir = dir;
  }

  static async open(dir: string): Promise<KV> {
    return new KV(dir);
  }

  get dir(): string {
    return this.#dir;
  }

  async get(key: Buffer): Promise<Buffer | undefined> {
    this.#ensureOpen();
    validateKey(key);
    const stored = this.#data.get(mapKey(key));
    return stored === undefined ? undefined : Buffer.from(stored); //copy to avoid mutation
  }

  async set(key: Buffer, value: Buffer): Promise<void> {
    this.#ensureOpen();
    validateKey(key);
    validateValue(value);
    this.#data.set(mapKey(key), Buffer.from(value)); //copy to avoid mutation
  }

  async delete(key: Buffer): Promise<boolean> {
    this.#ensureOpen();
    validateKey(key);
    return this.#data.delete(mapKey(key));
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#data.clear();
  }

  #ensureOpen(): void {
    if (this.#closed) throw new DatabaseClosedError();
  }
}
