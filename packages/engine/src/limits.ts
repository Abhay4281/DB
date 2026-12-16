import { InvalidKeyError, ValueTooLargeError } from "./errors.js";

export const MAX_KEY_SIZE = 1024; // 1 KiB
export const MAX_VALUE_SIZE = 1024 * 1024; // 1 MiB

export function validateKey(key: Buffer): void {
  if (!Buffer.isBuffer(key)) throw new TypeError("Key must be a Buffer");
  if (key.length === 0) throw new InvalidKeyError("key must be non empty");
  if (key.length > MAX_KEY_SIZE)
    throw new InvalidKeyError(`key is ${key.length} bytes; max is ${MAX_KEY_SIZE} bytes`);
}

export function validateValue(value: Buffer): void {
  if (!Buffer.isBuffer(value)) throw new TypeError("Value must be a Buffer");
  if (value.length > MAX_VALUE_SIZE)
    throw new ValueTooLargeError(`value is ${value.length} bytes; max is ${MAX_VALUE_SIZE} bytes`);
}
