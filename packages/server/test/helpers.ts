import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { type Socket, connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { RespDecoder, type RespValue } from "@kvdb/protocol";

export async function makeTempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "kvdb-server-test-"));
}

export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

/** A plain TCP connection: the test writes exact bytes and reads decoded replies. */
export interface RawConnection {
  socket: Socket;
  /** Every reply received so far, in order. */
  replies: RespValue[];
  /** Resolves when the server has closed the connection. */
  closed: Promise<void>;
  /** Waits until at least `count` replies have arrived; fails if the connection closes first. */
  waitForReplies(count: number): Promise<RespValue[]>;
}

export async function connectRaw(port: number): Promise<RawConnection> {
  const socket = connect({ host: "127.0.0.1", port });
  await once(socket, "connect");
  const decoder = new RespDecoder({ maxBulkLength: 64 * 1024 * 1024 });
  const replies: RespValue[] = [];
  let isClosed = false;
  const closed = new Promise<void>((resolve) =>
    socket.once("close", () => {
      isClosed = true;
      resolve();
    }),
  );
  socket.on("data", (chunk: Buffer) => {
    decoder.push(chunk);
    for (let value = decoder.next(); value !== undefined; value = decoder.next()) {
      replies.push(value);
    }
  });

  return {
    socket,
    replies,
    closed,
    async waitForReplies(count) {
      while (replies.length < count) {
        if (isClosed) throw new Error(`connection closed after ${replies.length} replies`);
        await Promise.race([once(socket, "data"), closed]);
      }
      return replies.slice(0, count);
    },
  };
}

export const ok: RespValue = { kind: "simple", value: "OK" };
export const bulk = (s: string | null): RespValue => ({
  kind: "bulk",
  value: s === null ? null : Buffer.from(s),
});

/** Waits until `condition()` is true, checking every few milliseconds. */
export async function waitUntil(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for a condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
