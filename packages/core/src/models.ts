// Model catalog for the Gemini web app (gemini.google.com).
//
// The web app selects a model through the `x-goog-ext-525001261-jspb` header:
// an opaque hex id plus a capacity tail (account tier: 1 = free, 4 = Google AI
// Pro, 2 = AI Ultra) and a model number. These values are reverse engineered
// from the web app and change without notice; when a model stops working,
// refresh the ids from a fresh gemini.google.com session.

export interface WebModelDef {
  /** VS Code facing model id. */
  id: string;
  /** Display name in the VS Code model picker. */
  name: string;
  detail: string;
  family: string;
  /** Opaque hex id the web app expects in the model header. */
  headerId: string;
  /** Account tier tail: 1 free, 4 AI Pro, 2 AI Ultra. */
  capacityTail: number;
  /** Model number placed in the header and in inner request field 79. */
  modelNumber: number;
  /** Extended-thinking variant of the same underlying model. */
  extendedThinking?: boolean;
  premium?: boolean;
  maxInputTokens: number;
}

export interface ApiModelDef {
  id: string;
  name: string;
  detail: string;
  family: string;
  /** Model name for generativelanguage.googleapis.com. */
  apiModel: string;
  maxInputTokens: number;
}

export const MODEL_HEADER_KEY = "x-goog-ext-525001261-jspb";

export const WEB_MODELS: WebModelDef[] = [
  {
    id: "gemini-3-flash",
    name: "Gemini 3 Flash",
    detail: "Gemini 3 Flash via gemini.google.com (free tier). Fast, everyday answers.",
    family: "gemini-3-flash",
    headerId: "fbb127bbb056c959",
    capacityTail: 1,
    modelNumber: 1,
    maxInputTokens: 1_000_000,
  },
  {
    id: "gemini-3-flash-thinking",
    name: "Gemini 3 Flash Thinking",
    detail: "Gemini 3 Flash with extended thinking, via gemini.google.com. Slower, more deliberate.",
    family: "gemini-3-flash-thinking",
    headerId: "fbb127bbb056c959",
    capacityTail: 1,
    modelNumber: 1,
    extendedThinking: true,
    maxInputTokens: 1_000_000,
  },
  {
    id: "gemini-3-pro",
    name: "Gemini 3 Pro",
    detail: "Gemini 3 Pro via gemini.google.com (free tier limits apply).",
    family: "gemini-3-pro",
    headerId: "9d8ca3786ebdfbea",
    capacityTail: 1,
    modelNumber: 3,
    maxInputTokens: 1_000_000,
  },
  {
    id: "gemini-flash-lite",
    name: "Gemini Flash Lite",
    detail: "Gemini Flash Lite via gemini.google.com. Lightest and fastest.",
    family: "gemini-flash-lite",
    headerId: "cf41b0e0dd7d53e5",
    capacityTail: 1,
    modelNumber: 6,
    maxInputTokens: 1_000_000,
  },
  {
    id: "gemini-3-flash-plus",
    name: "Gemini 3 Flash (AI Pro)",
    detail: "Gemini 3 Flash on a Google AI Pro subscription. Premium limits.",
    family: "gemini-3-flash-plus",
    headerId: "56fdd199312815e2",
    capacityTail: 4,
    modelNumber: 1,
    premium: true,
    maxInputTokens: 1_000_000,
  },
  {
    id: "gemini-3-pro-plus",
    name: "Gemini 3 Pro (AI Pro)",
    detail: "Gemini 3 Pro on a Google AI Pro subscription. Premium limits.",
    family: "gemini-3-pro-plus",
    headerId: "e6fa609c3fa255c0",
    capacityTail: 4,
    modelNumber: 3,
    premium: true,
    maxInputTokens: 1_000_000,
  },
  {
    id: "gemini-flash-lite-plus",
    name: "Gemini Flash Lite (AI Pro)",
    detail: "Gemini Flash Lite on a Google AI Pro subscription.",
    family: "gemini-flash-lite-plus",
    headerId: "8c46e95b1a07cecc",
    capacityTail: 4,
    modelNumber: 6,
    premium: true,
    maxInputTokens: 1_000_000,
  },
  {
    id: "gemini-3-flash-advanced",
    name: "Gemini 3 Flash (AI Ultra)",
    detail: "Gemini 3 Flash on a Google AI Ultra subscription. Highest limits.",
    family: "gemini-3-flash-advanced",
    headerId: "56fdd199312815e2",
    capacityTail: 2,
    modelNumber: 1,
    premium: true,
    maxInputTokens: 1_000_000,
  },
  {
    id: "gemini-3-pro-advanced",
    name: "Gemini 3 Pro (AI Ultra)",
    detail: "Gemini 3 Pro on a Google AI Ultra subscription. Highest limits.",
    family: "gemini-3-pro-advanced",
    headerId: "e6fa609c3fa255c0",
    capacityTail: 2,
    modelNumber: 3,
    premium: true,
    maxInputTokens: 1_000_000,
  },
];

/** Official Gemini API models, used when the user stores an AI Studio API key. */
export const API_MODELS: ApiModelDef[] = [
  {
    id: "api-gemini-2.5-flash",
    name: "Gemini 2.5 Flash (API key)",
    detail: "Official Gemini API (AI Studio key). Not the web app.",
    family: "gemini-2.5-flash",
    apiModel: "gemini-2.5-flash",
    maxInputTokens: 1_000_000,
  },
  {
    id: "api-gemini-2.5-pro",
    name: "Gemini 2.5 Pro (API key)",
    detail: "Official Gemini API (AI Studio key). Not the web app.",
    family: "gemini-2.5-pro",
    apiModel: "gemini-2.5-pro",
    maxInputTokens: 1_000_000,
  },
  {
    id: "api-gemini-2.0-flash",
    name: "Gemini 2.0 Flash (API key)",
    detail: "Official Gemini API (AI Studio key). Not the web app.",
    family: "gemini-2.0-flash",
    apiModel: "gemini-2.0-flash",
    maxInputTokens: 1_000_000,
  },
];

/**
 * Picker text for a web model given sign-in state. Models are registered
 * immediately on install (before any session exists), so the picker shows
 * them with a sign-in hint instead of hiding them until sync completes.
 */
export function describeWebModel(
  model: WebModelDef,
  signedIn: boolean,
): { detail: string; tooltip: string } {
  return signedIn
    ? {
        detail: model.detail,
        tooltip: "Via gemini.google.com session (unofficial)",
      }
    : {
        detail: `${model.detail} Sign in with the browser extension to enable.`,
        tooltip:
          "Not signed in yet. Run “Gemini Web: Sign in with Browser” and install the Chrome companion extension.",
      };
}

/** Picker text for an API-key model given whether a key is stored. */
export function describeApiModel(
  model: ApiModelDef,
  hasKey: boolean,
): { detail: string; tooltip: string } {
  return hasKey
    ? { detail: model.detail, tooltip: "Official Gemini API" }
    : {
        detail: `${model.detail} Set a Gemini API key to enable.`,
        tooltip: "Run “Gemini Web: Set Gemini API Key” to enable this model.",
      };
}

export function findWebModel(id: string): WebModelDef | undefined {
  return WEB_MODELS.find((m) => m.id === id);
}

export function findApiModel(id: string): ApiModelDef | undefined {
  return API_MODELS.find((m) => m.id === id);
}

/**
 * Build the `x-goog-ext-525001261-jspb` header value for `model`.
 * The trailing pair (extended-thinking flag, session uuid) is appended by the
 * web app for every request; `sessionId` is left out when unknown.
 */
export function buildModelHeader(
  model: WebModelDef,
  sessionId?: string,
): string {
  const header: unknown[] = [
    1,
    null,
    null,
    null,
    model.headerId,
    null,
    null,
    0,
    [4, 5, 6, 8],
    null,
    null,
    model.capacityTail,
    null,
    null,
    model.modelNumber,
  ];
  if (sessionId) {
    header.push(model.extendedThinking ? 2 : 1, sessionId);
  }
  return JSON.stringify(header);
}
