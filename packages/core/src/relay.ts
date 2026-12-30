// Loopback protocol between the VS Code extension (server) and the browser
// extension (client), following the M365 Copilot for VS Code model: there is
// no pairing secret. The browser probes the candidate ports' /health, checks
// the `service` marker, and only then sends the session to that port. The
// server in turn only accepts extension origins (or no Origin), so a random
// website open in the browser cannot overwrite the stored session.

import { GeminiWebError } from "./client.js";
import type { WebModelDef } from "./models.js";
import type { Citation } from "./parse.js";
import type { InitTokens, SessionCookies } from "./token.js";
import type { GeminiUsageInfo } from "./usage.js";

/**
 * Ports tried in order by both sides: the preferred default plus reserve
 * ports below Windows' dynamic range. The server binds one of these and the
 * browser probes the same shared list, so the contract cannot drift.
 */
export const SERVER_PORTS = [47831, 47832, 47833, 47834, 47835] as const;
export const DEFAULT_PORT = SERVER_PORTS[0];

/** `service` value returned by /health; prefix-checked by the locator. */
export const SERVER_SERVICE = "gemini-vscode";
export const RELAY_PROTOCOL_VERSION = 2;

/** Relay timeout budget, split like the M365 client: first response, idle, hard turn cap. */
export const RELAY_FIRST_RESPONSE_TIMEOUT_MS = 60_000;
export const RELAY_IDLE_TIMEOUT_MS = 90_000;
export const RELAY_JOB_TIMEOUT_MS = 5 * 60_000;

/** Minimum gap between browser sync attempts while unchanged/failing. */
export const RELAY_SYNC_COOLDOWN_MS = 30_000;

export interface SyncPayload {
  cookies?: SessionCookies;
  tokens?: InitTokens;
  /** Earliest session-cookie expiry (epoch ms), when the browser reports one. */
  expiresAt?: number;
  source?: string;
}

export interface HealthResponse {
  ok: boolean;
  app: string;
  service: string;
  version: string;
  protocol?: number;
  relayConnected: boolean;
  relayLastPollAt?: number;
  activeRelayJobs?: number;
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

/** Actual server port to use: a discovery listener may advertise a custom port via /health. */
export function serverPortFromHealth(probedPort: number, health: HealthResponse): number {
  const advertised = health.port;
  return typeof advertised === "number" &&
    Number.isInteger(advertised) &&
    advertised >= 1024 &&
    advertised <= 65_535
    ? advertised
    : probedPort;
}

/**
 * Should a turn be retried once? Mirrors M365's isRetryableClientError: only
 * transient transport/stall errors qualify, and the caller must ensure no
 * text/thoughts were shown yet. Authentication/session, quota, model, and
 * prompt-size errors will fail again on an immediate retry.
 */
export function isTransientRelayFailure(error: unknown): boolean {
  if (error instanceof GeminiWebError) {
    if (error.code === 1013) return true;
    if (error.code === 1173 || error.code === 1037 || error.code === 1050 ||
        error.code === 1052 || error.code === 1060) {
      return false;
    }
    if (error.status === 400 || error.status === 401 || error.status === 403 ||
        error.status === 429) {
      return false;
    }
    if (error.status && error.status >= 500) return true;
    if (error.code !== undefined) return false;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/1173|1037|1050|1052|1060|\b(400|401|403|429)\b|no gemini web session|sign in|api key|not signed in|invalid|quota/i.test(message)) {
    return false;
  }
  return /timed out|timeout|no response|stall|abandon|relay|failed to fetch|fetch failed|network|econn|socket|connection|service worker|http 5\d\d|1013/i.test(message);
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
  /** Asking the browser to fetch the Gemini account usage page out-of-band. */
  usageRequest?: RelayUsageRequest;
}

/** One-shot usage fetch handed to the browser in a poll response. */
export interface RelayUsageRequest {
  requestId: string;
}

/** POST /relay/usage body: parsed usage payload or an error. */
export interface RelayUsageReply {
  requestId: string;
  usage?: GeminiUsageInfo;
  error?: string;
}

/** POST /relay/chunk body. Text/thoughts are deltas of cumulative snapshots. */
export interface RelayChunkBody {
  jobId: string;
  text?: string;
  thoughts?: string;
  /** Web sources Gemini published for `[cite: N]` markers in the text. */
  citations?: Citation[];
}

/** POST /relay/done body; `error` set instead of a normal completion. */
export interface RelayDoneBody {
  jobId: string;
  error?: string;
  /** Gemini web error code (e.g. 1173) when the failure came from upstream. */
  code?: number;
  cid?: string;
  rid?: string;
  citations?: Citation[];
}
