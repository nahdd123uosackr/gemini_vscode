import { buildModelHeader, MODEL_HEADER_KEY, type WebModelDef } from "./models.js";
import type { InitTokens } from "./token.js";

export const GENERATE_URL =
  "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate";
export const INIT_URL = "https://gemini.google.com/app";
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
export function buildGenerateRequest(input: GenerateRequestInput): GenerateRequest {
  const { prompt, model, tokens } = input;
  const hl = input.hl ?? tokens.hl ?? "en";
  const uuid = input.uuid.toUpperCase();

  const inner: unknown[] = new Array(81).fill(null);
  inner[0] = [prompt, 0, null, null, null, null, 0];
  inner[1] = [hl];
  inner[2] = input.metadata ?? DEFAULT_METADATA;
  inner[6] = [1];
  inner[7] = 1; // streaming flag
  inner[10] = 1;
  inner[11] = 0;
  inner[17] = [[0]];
  inner[18] = 0;
  inner[27] = 1;
  inner[30] = [4];
  inner[41] = [1];
  inner[53] = 0;
  inner[59] = uuid;
  inner[61] = [];
  inner[68] = 1;
  inner[79] = model.modelNumber;
  inner[80] = model.extendedThinking ? 2 : 1;

  const params = new URLSearchParams({ hl, _reqid: String(input.reqId), rt: "c" });
  if (tokens.bl) params.set("bl", tokens.bl);
  if (tokens.fsid) params.set("f.sid", tokens.fsid);

  const body = new URLSearchParams({
    at: tokens.at ?? "",
    "f.req": JSON.stringify([null, JSON.stringify(inner)]),
  });

  return {
    url: `${GENERATE_URL}?${params.toString()}`,
    headers: {
      "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
      Origin: "https://gemini.google.com",
      Referer: "https://gemini.google.com/",
      "X-Same-Domain": "1",
      [MODEL_HEADER_KEY]: buildModelHeader(model, input.sessionId),
      "x-goog-ext-73010989-jspb": "[0]",
      "x-goog-ext-73010990-jspb": "[0,0,0]",
      "x-goog-ext-525005358-jspb": `["${uuid}",1]`,
    },
    body: body.toString(),
  };
}
