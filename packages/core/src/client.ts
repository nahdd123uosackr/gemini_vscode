import { MODEL_HEADER_KEY, type ApiModelDef, type WebModelDef } from "./models.js";
import {
  deltaFromSnapshot,
  extractEvents,
  FrameParser,
  type Citation,
  type StreamEvent,
} from "./parse.js";
import { toApiContents, type ChatMessageLike } from "./prompt.js";
import { buildGenerateRequest, INIT_URL, randomUuid } from "./request.js";
import {
  buildCookieHeader,
  extractInitTokens,
  type InitTokens,
  type SessionCookies,
} from "./token.js";

export const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

export class GeminiWebError extends Error {
  readonly code?: number;
  readonly status?: number;
  constructor(message: string, opts?: { code?: number; status?: number }) {
    super(message);
    this.name = "GeminiWebError";
    this.code = opts?.code;
    this.status = opts?.status;
  }
}

/** Human-readable message for a Gemini web error code (inner [5,2,0,1,0]). */
export function messageForErrorCode(code: number): string {
  switch (code) {
    case 1037:
      return "Gemini usage limit exceeded for this model. Try a lighter model (e.g. Flash) or wait for the limit to reset.";
    case 1050:
      return "Gemini rejected the model for this conversation (1050). Start a fresh chat or pick another model.";
    case 1052:
      return "The model is currently unavailable or the web API structure changed (1052). Update the extension or report it on GitHub.";
    case 1060:
      return "Your IP address is temporarily blocked by Google (1060). Wait a while or use another network.";
    case 1013:
      return "Gemini hit a temporary error (1013). Please retry.";
    case 1173:
      return (
        "Gemini rejected the prompt as too large for this model (1173) — the " +
        "transcript likely exceeds the model's context in tokens even under the " +
        "character cap. Start a new chat, use a larger-context model, or lower " +
        "geminiWeb.maxTranscriptChars."
      );
    default:
      return `Gemini web request failed (error ${code}).`;
  }
}

export interface StreamCallbacks {
  onText?: (delta: string) => void;
  onThoughts?: (delta: string) => void;
  /** Web sources Gemini published for `[cite: N]` markers in the text. */
  onCitations?: (citations: Citation[]) => void;
  signal?: AbortSignal;
  /** Diagnostics line (status, frame counts, empty-stream warnings). Never carries secrets or prompt text. */
  onLog?: (message: string) => void;
}

export interface StreamResult {
  cid: string;
  rid: string;
  text: string;
  thoughts: string;
  citations: Citation[];
  tokens: InitTokens;
}

/** GET gemini.google.com/app with session cookies and scrape bootstrap values. */
export async function fetchInitTokens(
  fetchFn: typeof fetch,
  cookies: SessionCookies,
): Promise<InitTokens> {
  const cookieHeader = buildCookieHeader(cookies);
  const response = await fetchFn(INIT_URL, {
    headers: {
      "User-Agent": BROWSER_UA,
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    },
    redirect: "follow",
  });
  if (response.status === 429) {
    throw new GeminiWebError(
      "Your IP address has been temporarily flagged by Google (HTTP 429).",
      { status: 429 },
    );
  }
  if (!response.ok) {
    throw new GeminiWebError(
      `Failed to load gemini.google.com (HTTP ${response.status}).`,
      { status: response.status },
    );
  }
  const tokens = extractInitTokens(await response.text());
  if (!tokens.at) {
    throw new GeminiWebError(
      "No SNlM0e token in the Gemini page: the session cookies are missing or expired. Sign in at gemini.google.com and sync again.",
      { status: response.status },
    );
  }
  return tokens;
}

interface Accumulator {
  lastTextByRcid: Map<string, string>;
  lastThoughtsByRcid: Map<string, string>;
  citations: Map<number, Citation>;
  cid: string;
  rid: string;
  text: string;
  thoughts: string;
}

function newAccumulator(): Accumulator {
  return {
    lastTextByRcid: new Map(),
    lastThoughtsByRcid: new Map(),
    citations: new Map(),
    cid: "",
    rid: "",
    text: "",
    thoughts: "",
  };
}

function handleEvent(
  event: StreamEvent,
  acc: Accumulator,
  callbacks: StreamCallbacks,
): void {
  if (event.errorCode) {
    callbacks.onLog?.(`Gemini error code ${event.errorCode} in stream`);
    throw new GeminiWebError(messageForErrorCode(event.errorCode), {
      code: event.errorCode,
    });
  }
  if (event.cid) acc.cid = event.cid;
  if (event.rid) acc.rid = event.rid;
  const [first] = event.candidates;
  if (!first) return;
  const prevText = acc.lastTextByRcid.get(first.rcid) ?? "";
  const textDelta = deltaFromSnapshot(prevText, first.text);
  acc.lastTextByRcid.set(first.rcid, textDelta.full);
  acc.text = textDelta.full;
  if (textDelta.delta) callbacks.onText?.(textDelta.delta);

  const prevThoughts = acc.lastThoughtsByRcid.get(first.rcid) ?? "";
  const thoughtsDelta = deltaFromSnapshot(prevThoughts, first.thoughts);
  acc.lastThoughtsByRcid.set(first.rcid, thoughtsDelta.full);
  acc.thoughts = thoughtsDelta.full;
  if (thoughtsDelta.delta) callbacks.onThoughts?.(thoughtsDelta.delta);

  if (first.citations.length > 0) {
    let added = false;
    for (const citation of first.citations) {
      if (!acc.citations.has(citation.id)) {
        acc.citations.set(citation.id, citation);
        added = true;
      }
    }
    if (added) {
      callbacks.onCitations?.(
        [...acc.citations.values()].sort((a, b) => a.id - b.id),
      );
    }
  }
}

export interface WebGenerateInput {
  fetchFn?: typeof fetch;
  cookies: SessionCookies;
  tokens?: InitTokens;
  model: WebModelDef;
  prompt: string;
  hl?: string;
  callbacks?: StreamCallbacks;
}

/**
 * Direct transport: call StreamGenerate from this process with the synced
 * session cookies. Works while Google accepts the cookie session from a
 * non-browser TLS client; if it starts rejecting it, use the browser relay.
 */
export async function streamGeminiWeb(input: WebGenerateInput): Promise<StreamResult> {
  const fetchFn = input.fetchFn ?? fetch;
  const tokens = input.tokens ?? (await fetchInitTokens(fetchFn, input.cookies));
  const sessionId = randomUuid();
  const req = buildGenerateRequest({
    prompt: input.prompt,
    model: input.model,
    tokens,
    hl: input.hl,
    sessionId,
    uuid: randomUuid(),
    reqId: Math.floor(Math.random() * 1_000_000),
  });
  const cookieHeader = buildCookieHeader(input.cookies);
  const onLog = input.callbacks?.onLog;
  onLog?.(
    `web[${input.model.id}] request: prompt=${input.prompt.length} chars, ` +
      `mode=${input.model.modelNumber}, header=${req.headers[MODEL_HEADER_KEY] ? "set" : "none"}`, 
  );
  const startedAt = Date.now();
  const response = await fetchFn(req.url, {
    method: "POST",
    headers: {
      ...req.headers,
      "User-Agent": BROWSER_UA,
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    },
    body: req.body,
    signal: input.callbacks?.signal,
  });
  if (response.status === 401 || response.status === 400) {
    throw new GeminiWebError(
      "Gemini rejected the session (the SNlM0e token or cookies expired). Sync from the browser extension again.",
      { status: response.status },
    );
  }
  if (!response.ok) {
    throw new GeminiWebError(
      `Gemini web request failed (HTTP ${response.status}).`,
      { status: response.status },
    );
  }
  if (!response.body) {
    throw new GeminiWebError("Gemini web request returned an empty body.");
  }
  onLog?.(`web[${input.model.id}] HTTP ${response.status}`);
  const acc = newAccumulator();
  const parser = new FrameParser();
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  const callbacks = input.callbacks ?? {};
  const stats = { chunks: 0, events: 0, candidates: 0, emptyCandidates: 0, final: false };
  const consume = (parts: unknown[]): void => {
    for (const event of extractEvents(parts)) {
      stats.events += 1;
      stats.candidates += event.candidates.length;
      if (event.final) stats.final = true;
      for (const candidate of event.candidates) {
        if (!candidate.text && !candidate.thoughts) stats.emptyCandidates += 1;
      }
      handleEvent(event, acc, callbacks);
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    stats.chunks += 1;
    consume(parser.feed(decoder.decode(value, { stream: true })));
  }
  consume(parser.feed(decoder.decode()));
  onLog?.(
    `web[${input.model.id}] stream done in ${Date.now() - startedAt}ms: ` +
      `chunks=${stats.chunks} events=${stats.events} candidates=${stats.candidates} ` +
      `emptyCandidates=${stats.emptyCandidates} final=${stats.final} ` +
      `text=${acc.text.length} chars, thoughts=${acc.thoughts.length} chars`,
  );
  if (!acc.text && !acc.thoughts) {
    onLog?.(
      `web[${input.model.id}] EMPTY stream (no text/thoughts in ${stats.candidates} candidate(s)): ` +
        "likely free-tier quota for this model, prompt over context, or an upstream empty reply",
    );
  }
  return {
    cid: acc.cid,
    rid: acc.rid,
    text: acc.text,
    thoughts: acc.thoughts,
    citations: [...acc.citations.values()].sort((a, b) => a.id - b.id),
    tokens,
  };
}

/** Extract the text delta from one `data:` line of the API SSE stream. */
export function parseApiSseLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return "";
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === "[DONE]") return "";
  try {
    const parsed: unknown = JSON.parse(payload);
    const parts = (parsed as { candidates?: { content?: { parts?: { text?: string }[] } }[] })
      .candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return "";
    return parts.map((p) => p.text ?? "").join("");
  } catch {
    return "";
  }
}

export interface ApiGenerateInput {
  fetchFn?: typeof fetch;
  apiKey: string;
  model: ApiModelDef;
  messages: readonly ChatMessageLike[];
  callbacks?: StreamCallbacks;
}

/** Official API transport (AI Studio key): streamGenerateContent with alt=sse. */
export async function streamGeminiApi(input: ApiGenerateInput): Promise<string> {
  const fetchFn = input.fetchFn ?? fetch;
  const { contents, systemText } = toApiContents(input.messages);
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${input.model.apiModel}` +
    `:streamGenerateContent?alt=sse&key=${encodeURIComponent(input.apiKey)}`;
  const onLog = input.callbacks?.onLog;
  onLog?.(
    `api[${input.model.apiModel}] request: contents=${contents.length} turn(s), ` +
      `system=${systemText.length} chars`,
  );
  const startedAt = Date.now();
  const response = await fetchFn(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents,
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    }),
    signal: input.callbacks?.signal,
  });
  onLog?.(`api[${input.model.apiModel}] HTTP ${response.status}`);
  if (!response.ok) {
    throw new GeminiWebError(
      `Gemini API request failed (HTTP ${response.status}): ${await response.text().catch(() => "")}`,
      { status: response.status },
    );
  }
  if (!response.body) throw new GeminiWebError("Gemini API returned an empty body.");
  let full = "";
  let buffered = "";
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      const delta = parseApiSseLine(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      if (delta) {
        full += delta;
        input.callbacks?.onText?.(delta);
      }
      newline = buffered.indexOf("\n");
    }
  }
  onLog?.(
    `api[${input.model.apiModel}] stream done in ${Date.now() - startedAt}ms: text=${full.length} chars`,
  );
  if (!full) onLog?.(`api[${input.model.apiModel}] EMPTY stream (no text deltas)`);
  return full;
}
