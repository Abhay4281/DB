"use client";

import { useEffect, useState } from "react";
import type { LiveEvent, LivePoint, ServerStatus } from "@kvdb/dashboard-api";

/** Points kept in the page: 5 minutes at one a second, the same as the API's history. */
export const HISTORY_SIZE = 300;

/** What the API sends on the WebSocket: a hello with the history, then live events. */
type Message = { type: "hello"; status: ServerStatus; history: LivePoint[] } | LiveEvent;

/** The page's link to the dashboard API (not the API's link to the database: that's `status`). */
export type Link = "connecting" | "open" | "closed";

export interface LiveState {
  link: Link;
  /** The database server as the API last saw it; null until the first message. */
  status: ServerStatus | null;
  /** Oldest first, at most HISTORY_SIZE. */
  points: LivePoint[];
}

/** Adds one message to the state. Pure, so it is tested without a WebSocket. */
export function applyMessage(state: LiveState, message: Message): LiveState {
  switch (message.type) {
    case "hello":
      return { ...state, status: message.status, points: message.history.slice(-HISTORY_SIZE) };
    case "point":
      return {
        ...state,
        status: message.status,
        points: [...state.points, message.point].slice(-HISTORY_SIZE),
      };
    case "status":
      return { ...state, status: message.status };
  }
}

/**
 * The WebSocket's address. Same origin by default, so in production it goes to the process that
 * served the page. NEXT_PUBLIC_API_ORIGIN points it elsewhere, for `next dev` (see README).
 */
function socketUrl(): string {
  const origin = process.env.NEXT_PUBLIC_API_ORIGIN ?? window.location.origin;
  const url = new URL("/api/live/ws", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

/**
 * Subscribes to the live feed. Reconnects after a drop, waiting 1 s, then 2 s, up to 10 s; the
 * hello on reconnect brings the history back, so nothing is stitched together by hand.
 */
export function useLive(): LiveState {
  const [state, setState] = useState<LiveState>({ link: "connecting", status: null, points: [] });

  useEffect(() => {
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    let stopped = false;

    const connect = () => {
      setState((s) => ({ ...s, link: "connecting" }));
      socket = new WebSocket(socketUrl());
      socket.onopen = () => {
        delay = 1000;
        setState((s) => ({ ...s, link: "open" }));
      };
      socket.onmessage = (event: MessageEvent<string>) => {
        const message = JSON.parse(event.data) as Message;
        setState((s) => applyMessage(s, message));
      };
      socket.onclose = () => {
        if (stopped) return;
        setState((s) => ({ ...s, link: "closed" }));
        retry = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 10_000);
      };
    };

    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      socket?.close();
    };
  }, []);

  return state;
}
