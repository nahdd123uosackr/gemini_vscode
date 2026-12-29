// Loopback protocol between the VS Code extension (server) and the browser
// extension (client), following the M365 Copilot for VS Code model: there is
// no pairing secret. The browser probes the candidate ports' /health, checks
// the `service` marker, and only then sends the session to that port. The
// server in turn only accepts extension origins (or no Origin), so a random
// website open in the browser cannot overwrite the stored session.

import type { WebModelDef } from "./models.js";
import type { InitTokens, SessionCookies } from "./token.js";

/** Ports tried in order by both sides; keep the head of the list in sync. */
export const SERVER_PORTS = [47831, 47832, 47833] as const;
export const DEFAULT_PORT = SERVER_PORTS[0];

/** `service` value returned by /health; prefix-checked by the locator. */
export const SERVER_SERVICE = "gemini-vscode";

export interface SyncPayload {
  cookies?: SessionCookies;
  tokens?: InitTokens;
  source?: string;
}

export interface HealthResponse {
  ok: boolean;
  app: string;
  service: string;
  version: string;
  relayConnected: boolean;
  hasSession: boolean;
  port: number;
}

/** Is this /health payload really our VS Code server? */
export function isGeminiServerHealth(
  payload: unknown,
): payload is HealthResponse {
  if (!payload || typeof payload !== "object") return false;
  const service = (payload as { service?: unknown }).service;
  return typeof service === "string" && service.startsWith(SERVER_SERVICE);
}

/**
 * Find the VS Code server: probe every candidate port and keep the first
 * (in preference order) that answers as ours. The server binds the first
 * free port, so the browser cannot hardcode one; a port that answers with
 * something else must never receive the session cookies.
 */
export async function locateGeminiServer(
  readHealth: (port: number) => Promise<unknown>,
  ports: readonly number[] = SERVER_PORTS,
): Promise<{ port: number; health: HealthResponse } | null> {
  const results = await Promise.allSettled(
    ports.map(async (port) => {
      const health = await readHealth(port);
      return isGeminiServerHealth(health) ? { port, health } : null;
    }),
  );
  for (const result of results) {
    if (result.status === "fulfilled" && result.value) return result.value;
  }
  return null;
}

/**
 * Relay transport is HTTP long-polling (the M365 companion model), not a
 * persistent WebSocket: a Manifest V3 service worker cannot hold a socket
 * open reliably, so the browser polls GET /relay/poll for jobs and posts
 * results back. Polling needs no keepalive traffic beyond the poll itself.
 */

/** A generate job handed to the browser in a poll response. */
export interface RelayJobRequest {
  jobId: string;
  prompt: string;
  model: WebModelDef;
  hl?: string;
}

export interface RelayPollResponse {
  job?: RelayJobRequest;
  /** Active job ids the browser should abort (cancelled server-side). */
  cancels?: string[];
}

/** POST /relay/chunk body. Text/thoughts are deltas of cumulative snapshots. */
export interface RelayChunkBody {
  jobId: string;
  text?: string;
  thoughts?: string;
}

/** POST /relay/done body; `error` set instead of a normal completion. */
export interface RelayDoneBody {
  jobId: string;
  error?: string;
  /** Gemini web error code (e.g. 1173) when the failure came from upstream. */
  code?: number;
  cid?: string;
  rid?: string;
}
