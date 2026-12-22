import type { ConsoleResult } from "@kvdb/dashboard-api";

/**
 * Runs one command line through the dashboard API. Always resolves: a failure to reach the API
 * comes back as an error result too, so the console has one shape to show.
 *
 * The body is JSON (Content-Type application/json). That is part of the defence against other
 * websites (ADR-0011): a page on another site can only send JSON here after a CORS preflight,
 * which this API never approves.
 */
export async function runCommand(line: string): Promise<ConsoleResult> {
  try {
    const response = await fetch("/api/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ line }),
    });
    const body = (await response.json()) as ConsoleResult | { error: string; message?: string };
    if ("ok" in body) return body;
    // Fastify's own errors (validation, 403, 413) have no `ok`: the command was not run.
    return { ok: false, error: body.message ?? body.error, sent: "no", status: 400 };
  } catch (error) {
    return {
      ok: false,
      error: `dashboard API unreachable: ${(error as Error).message}`,
      sent: "maybe",
      status: 502,
    };
  }
}
