export type KVErrorCode = "INVALID_KEY" | "VALUE_TOO_LARGE" | "DB_CLOSED";

export class KVError extends Error {
  readonly code: KVErrorCode;
  constructor(code: KVErrorCode, message: string) {
    super(message);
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
