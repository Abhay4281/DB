export type KVErrorCode =
  "INVALID_KEY" | "VALUE_TOO_LARGE" | "DB_CLOSED" | "CORRUPTED" | "STORAGE_FAILED";

export class KVError extends Error {
  readonly code: KVErrorCode;
  constructor(code: KVErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

export class InvalidKeyError extends KVError {
  constructor(message: string) {
    super("INVALID_KEY", message);
  }
}

export class ValueTooLargeError extends KVError {
  constructor(message: string) {
    super("VALUE_TOO_LARGE", message);
  }
}

export class DatabaseClosedError extends KVError {
  constructor() {
    super("DB_CLOSED", "Database is closed");
  }
}

/** The log file contains bytes that are not a valid record. */
export class CorruptionError extends KVError {
  constructor(message: string) {
    super("CORRUPTED", message);
  }
}

export class StorageError extends KVError {
  constructor(message: string, cause: unknown) {
    super("STORAGE_FAILED", message, { cause });
  }
}
