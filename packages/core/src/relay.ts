// Loopback relay protocol between the VS Code extension (server) and the
// browser extension (client). The browser runs the StreamGenerate request in
// its own process, so the session cookies are used exactly where the user
// signed in. The server is bound to 127.0.0.1 and guarded by a pairing token.

import type { WebModelDef } from "./models.js";
import type { InitTokens, SessionCookies } from "./token.js";

/** Ports tried in order by both sides; keep the head of the list in sync. */
export const SERVER_PORTS = [47831, 47832, 47833] as const;
export const DEFAULT_PORT = SERVER_PORTS[0];

export interface SyncPayload {
  pairing: string;
  cookies?: SessionCookies;
  tokens?: InitTokens;
  source?: string;
}

export interface HealthResponse {
  ok: boolean;
  app: string;
  version: string;
  relayConnected: boolean;
  hasSession: boolean;
  port: number;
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
