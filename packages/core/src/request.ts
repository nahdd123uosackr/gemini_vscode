import {
  buildModelHeader,
  MODEL_HEADER_KEY,
  thinkModeOf,
  thinkingLevel,
  type WebModelDef,
} from "./models.js";
import type { InitTokens } from "./token.js";

export const GEMINI_ORIGIN = "https://gemini.google.com";
const GENERATE_PATH = "/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate";
export const GENERATE_URL = `${GEMINI_ORIGIN}${GENERATE_PATH}`;
export const INIT_URL = `${GEMINI_ORIGIN}/app`;

export function normalizeAuthuser(authuser: number | undefined): number {
  return typeof authuser === "number" && Number.isInteger(authuser) && authuser > 0
    ? authuser
    : 0;
}

/** Gemini base URL for a Google multi-login account index (0 = default). */
export function geminiBaseUrl(authuser: number | undefined): string {
  const n = normalizeAuthuser(authuser);
  return n > 0 ? `${GEMINI_ORIGIN}/u/${n}` : GEMINI_ORIGIN;
}

/** Initial HTML page URL that embeds the account's SNlM0e/bl/f.sid tokens. */
export function geminiInitUrl(authuser: number | undefined): string {
  const base = geminiBaseUrl(authuser);
  return base === GEMINI_ORIGIN ? INIT_URL : `${base}/app`;
}
export const DEFAULT_METADATA: unknown[] = [
  "",
  "",
  "",
  null,
  null,
  null,
  null,
  null,
  null,
  "",
];

export interface GenerateRequestInput {
  prompt: string;
  model: WebModelDef;
  tokens: InitTokens;
  /** Conversation continuation metadata [cid, rid, ...]; defaults to a new chat. */
  metadata?: unknown[];
  hl?: string;
  sessionId: string;
  uuid: string;
  reqId: number;
}

export interface GenerateRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export function randomUuid(): string {
  const uuid =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
          const r = (Math.random() * 16) | 0;
          return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
        });
  return uuid.toUpperCase();
}

/**
 * Build the StreamGenerate POST. The payload is the JSPB array `f.req` =
 * [null, json(inner)] where inner is a sparse 81-slot array; only the slots
 * below carry values for a plain text turn.
 */
/**
 * Modes 1/3/8 (Helium/Flash, Neon/Pro, Carbon/Argon) stall or silently
 * downgrade on signed-in sessions unless inner[49] carries the anti-hang
 * slot and the request is marked temporary (inner[41]=[1], inner[45]=1).
 */
function isNoHangModel(model: WebModelDef): boolean {
  return model.modelNumber === 1 || model.modelNumber === 3 || model.modelNumber === 8;
}

export function buildGenerateRequest(input: GenerateRequestInput): GenerateRequest {
  const { prompt, model, tokens } = input;
  const hl = input.hl?.trim() || "en";
  const uuid = input.uuid.toUpperCase();
  const level = thinkingLevel(model);

  const inner: unknown[] = new Array(102).fill(null);
  inner[0] = [prompt, 0, null, null, null, null, 0];
  inner[1] = [hl];
  inner[2] = input.metadata ?? DEFAULT_METADATA;
  inner[6] = [0];
  inner[7] = 1; // streaming flag
  inner[10] = 1;
  inner[11] = 0;
  inner[17] = [[thinkModeOf(model)]];
  inner[18] = 0;
  inner[27] = 1;
  inner[30] = [4];
  if (isNoHangModel(model)) {
    inner[41] = [1];
    inner[45] = 1;
    inner[49] = 40;
  } else {
    inner[41] = [2];
  }
  inner[53] = 0;
  inner[59] = uuid;
  inner[61] = [];
  inner[68] = 1;
  inner[79] = model.modelNumber;
  inner[80] = level;
  if (level !== 1) inner[96] = 1;

  const params = new URLSearchParams({ hl, _reqid: String(input.reqId), rt: "c" });
  if (tokens.bl) params.set("bl", tokens.bl);

  const body = new URLSearchParams({
    at: tokens.at ?? "",
    "f.req": JSON.stringify([null, JSON.stringify(inner)]),
  });

  const base = geminiBaseUrl(tokens.authuser);
  return {
    url: `${base}${GENERATE_PATH}?${params.toString()}`,
    headers: {
      "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
      Origin: GEMINI_ORIGIN,
      Referer: `${base}/app`,
      "X-Same-Domain": "1",
      [MODEL_HEADER_KEY]: buildModelHeader(model, uuid),
      "x-goog-ext-73010989-jspb": "[0]",
      "x-goog-ext-73010990-jspb": "[0,0,0]",
      "x-goog-ext-525005358-jspb": `["${uuid}",1]`,
    },
    body: body.toString(),
  };
}
