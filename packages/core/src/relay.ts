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

/** VS Code -> browser. */
export type ServerToBrowser =
  | {
      type: "generate";
      jobId: string;
      prompt: string;
      model: WebModelDef;
      hl?: string;
    }
  | { type: "cancel"; jobId: string }
  | { type: "ping"; nonce: number };

/** Browser -> VS Code. Chunk text/thoughts are deltas of cumulative snapshots. */
export type BrowserToServer =
  | { type: "ready" }
  | { type: "pong"; nonce: number }
  | { type: "chunk"; jobId: string; text?: string; thoughts?: string }
  | { type: "done"; jobId: string; cid?: string; rid?: string }
  | { type: "error"; jobId: string; message: string };
