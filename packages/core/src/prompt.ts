// VS Code chat sends the full history on every request, while the Gemini web
// protocol takes a single prompt. `flattenTranscript` therefore renders the
// history as a plain transcript with a structured budget (following M365's
// transcript.ts): the current user request is pinned, recent tool results are
// kept large, older ones are shortened, duplicate results become pointers, and
// old turns are dropped with one omission marker. `toApiContents` builds the
// structured payload for the official API-key transport.

import { normalizeFileLinks } from "./paths.js";
import { renderCallFor, type FencedCallConfig } from "./tools.js";

export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessageLike {
  role: ChatRole;
  text: string;
  /** Tool calls the assistant already made (rendered back in the transcript). */
  toolCalls?: readonly { name: string; input: unknown }[];
  /** Tool results VS Code fed back after those calls. */
  toolResults?: readonly { name: string; text: string }[];
  /** Framework-added reminder/note, rendered near the end without becoming the request. */
  synthetic?: boolean;
}

export interface TranscriptRenderOptions {
  /** Fenced call specs from the active tool catalog, for rendering calls back as blocks. */
  fenced?: FencedCallConfig;
  /** Extra markdown reminder placed after the transcript. */
  reminder?: string;
}

export interface TranscriptLimits {
  maxContextChars: number;
  maxMessageChars: number;
  maxRequestChars: number;
  maxToolResultChars: number;
  fullToolResults: number;
  maxOldToolResultChars: number;
  maxToolCallInputChars: number;
}

/** M365-style baseline transcript budget: 48k total, 24k current request. */
export const TRANSCRIPT_LIMITS: TranscriptLimits = {
  maxContextChars: 48_000,
  maxMessageChars: 12_000,
  maxRequestChars: 24_000,
  maxToolResultChars: 12_000,
  fullToolResults: 2,
  maxOldToolResultChars: 1_500,
  maxToolCallInputChars: 4_000,
};

/** Rough token estimate; Gemini web exposes no tokenizer. */
export const CHARS_PER_TOKEN = 3.5;

/** Hard ceiling for the token-derived budget, whatever maxInputTokens says. */
export const MAX_CONTEXT_CHARS = 750_000;

/**
 * Limits for the model's advertised context size. Everything counts as
 * context (including the current request), so the per-message limits grow in
 * proportion above the 48k baseline and never shrink below it.
 */
export function transcriptLimitsFor(maxInputTokens: number): TranscriptLimits {
  const base = TRANSCRIPT_LIMITS.maxContextChars + TRANSCRIPT_LIMITS.maxRequestChars;
  const tokens =
    Number.isFinite(maxInputTokens) && maxInputTokens > 0 ? maxInputTokens : 128_000;
  const wanted = Math.min(tokens * CHARS_PER_TOKEN, MAX_CONTEXT_CHARS);
  if (wanted <= base) return { ...TRANSCRIPT_LIMITS };
  const scale = wanted / base;
  const scaled = (chars: number): number => Math.round(chars * scale);
  return {
    maxContextChars: wanted,
    maxMessageChars: scaled(TRANSCRIPT_LIMITS.maxMessageChars),
    maxRequestChars: scaled(TRANSCRIPT_LIMITS.maxRequestChars),
    maxToolResultChars: scaled(TRANSCRIPT_LIMITS.maxToolResultChars),
    fullToolResults: TRANSCRIPT_LIMITS.fullToolResults,
    maxOldToolResultChars: scaled(TRANSCRIPT_LIMITS.maxOldToolResultChars),
    maxToolCallInputChars: scaled(TRANSCRIPT_LIMITS.maxToolCallInputChars),
  };
}

function limitsFor(maxChars: number): TranscriptLimits {
  if (maxChars >= TRANSCRIPT_LIMITS.maxContextChars) {
    const scale = maxChars / TRANSCRIPT_LIMITS.maxContextChars;
    const grown = (chars: number): number => Math.round(chars * scale);
    return {
      maxContextChars: maxChars,
      maxMessageChars: grown(TRANSCRIPT_LIMITS.maxMessageChars),
      maxRequestChars: grown(TRANSCRIPT_LIMITS.maxRequestChars),
      maxToolResultChars: grown(TRANSCRIPT_LIMITS.maxToolResultChars),
      fullToolResults: TRANSCRIPT_LIMITS.fullToolResults,
      maxOldToolResultChars: grown(TRANSCRIPT_LIMITS.maxOldToolResultChars),
      maxToolCallInputChars: grown(TRANSCRIPT_LIMITS.maxToolCallInputChars),
    };
  }
  return {
    maxContextChars: maxChars,
    maxMessageChars: Math.max(200, Math.min(12_000, Math.floor(maxChars * 0.5))),
    maxRequestChars: Math.max(300, Math.min(24_000, Math.floor(maxChars * 0.6))),
    maxToolResultChars: Math.max(160, Math.min(12_000, Math.floor(maxChars * 0.25))),
    fullToolResults: TRANSCRIPT_LIMITS.fullToolResults,
    maxOldToolResultChars: Math.max(80, Math.min(1_500, Math.floor(maxChars * 0.1))),
    maxToolCallInputChars: Math.max(80, Math.min(4_000, Math.floor(maxChars * 0.15))),
  };
}

function toolCallJson(input: unknown): string {
  try {
    return JSON.stringify(input ?? {});
  } catch {
    return "{}";
  }
}

function toolCallLine(
  call: { name: string; input: unknown },
  maxChars: number,
  fenced?: FencedCallConfig,
): string {
  if (fenced) {
    const rendered = renderCallFor({ fenced }, call.name, call.input);
    if (rendered) {
      const clipped = trimForContext(rendered, maxChars);
      return `Tool call: ${clipped}`;
    }
  }
  const json = trimForContext(toolCallJson(call.input), maxChars);
  return `Tool call: \`\`\`${call.name}\n${json}\n\`\`\``;
}

function toolResultBlock(result: { name: string; text: string }): string {
  return `<tool_response name="${result.name}">\n${result.text}\n</tool_response>`;
}

function messageHasContent(message: ChatMessageLike): boolean {
  return Boolean(
    message.text.trim() || message.toolCalls?.length || message.toolResults?.length,
  );
}

function renderTurnText(
  message: ChatMessageLike,
  fenced?: FencedCallConfig,
  maxToolCallChars = 4_000,
): string {
  const sections: string[] = [];
  // User messages from VS Code/agent hosts can carry file attachments as
  // Markdown links to file:// URIs; send plain decoded paths instead.
  const text = message.role === "user" ? normalizeFileLinks(message.text) : message.text;
  if (text.trim()) sections.push(text.trim());
  for (const call of message.toolCalls ?? []) {
    sections.push(toolCallLine(call, maxToolCallChars, fenced));
  }
  for (const result of message.toolResults ?? []) sections.push(toolResultBlock(result));
  return sections.join("\n\n");
}

const EARLIER_TURNS_OMITTED = "[Earlier conversation omitted]";
const SAME_RESULT_BELOW = "[Same result as a later call below]";
const CONTINUE_HEADER = "Continue this conversation. Answer the last user message:";

interface ResultBudget {
  maxChars: number;
  duplicate: boolean;
  older: boolean;
}

function toolResultBudgets(
  results: readonly { name: string; text: string }[],
  limits: TranscriptLimits,
): ResultBudget[] {
  const seen = new Set<string>();
  const budgets: ResultBudget[] = [];
  for (let index = results.length - 1, rank = 0; index >= 0; index -= 1, rank += 1) {
    const result = results[index]!;
    const key = `${result.name}\0${result.text}`;
    const duplicate = seen.has(key);
    seen.add(key);
    const older = rank >= limits.fullToolResults;
    budgets[index] = {
      maxChars: older ? limits.maxOldToolResultChars : limits.maxToolResultChars,
      duplicate,
      older,
    };
  }
  return budgets;
}

function condenseToolResult(text: string, budget: ResultBudget): string {
  if (budget.duplicate) return SAME_RESULT_BELOW;
  if (text.length <= budget.maxChars) return text;
  if (!budget.older) return trimForContext(text, budget.maxChars);
  const kept = text.slice(0, budget.maxChars).trimEnd();
  return `${kept}\n[older result shortened: ${text.length - budget.maxChars} more characters; call the tool again if you need them]`;
}

/** Head and tail of `value` within `maxChars`, with a note of what was cut in between. */
export function trimForContext(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= 0) return "";
  if (maxChars < 200) return value.slice(-maxChars);
  const headLength = Math.floor(maxChars * 0.65);
  const tailLength = maxChars - headLength - 72;
  const omitted = value.length - headLength - tailLength;
  return `${value.slice(0, headLength)}\n\n[... ${omitted} characters omitted ...]\n\n${value.slice(-tailLength)}`;
}

interface TranscriptBlock {
  index: number;
  text: string;
}

function findLastIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (predicate(items[index]!)) return index;
  }
  return -1;
}

function renderTranscript(
  messages: readonly ChatMessageLike[],
  limits: TranscriptLimits,
  bodyBudget: number,
  reminder: string,
  fenced?: FencedCallConfig,
): string {
  const pinned = findLastIndex(
    messages,
    (message) => message.role === "user" && message.text.trim() !== "",
  );
  const results = messages.flatMap((message) => message.toolResults ?? []);
  const budgets = toolResultBudgets(
    results.map((result) => ({ name: result.name, text: result.text })),
    limits,
  );
  let resultIndex = 0;
  const blocks: TranscriptBlock[] = [];
  for (const [index, message] of messages.entries()) {
    const sections: string[] = [];
    const text = message.role === "user" ? normalizeFileLinks(message.text) : message.text;
    if (text.trim()) sections.push(text.trim());
    for (const call of message.toolCalls ?? []) {
      sections.push(toolCallLine(call, limits.maxToolCallInputChars, fenced));
    }
    for (const result of message.toolResults ?? []) {
      const budget = budgets[resultIndex]!;
      resultIndex += 1;
      sections.push(
        toolResultBlock({
          name: result.name,
          text: condenseToolResult(result.text, budget),
        }),
      );
    }
    let rendered = sections.join("\n\n").trim();
    if (!rendered) continue;
    const isRequest = index === pinned || index === messages.length - 1;
    rendered = trimForContext(
      rendered,
      isRequest ? limits.maxRequestChars : limits.maxMessageChars,
    );
    const label =
      message.role === "assistant"
        ? "Assistant"
        : index === pinned && pinned < messages.length - 1
          ? "User (current request)"
          : !message.text.trim() && message.toolResults?.length && !message.toolCalls?.length
            ? "Tool results"
            : "User";
    blocks.push({ index, text: `${label}: ${rendered}` });
  }
  if (blocks.length === 0) return reminder ? reminder : "";
  const fixed =
    CONTINUE_HEADER.length +
    4 +
    (reminder ? reminder.length + 4 : 0) +
    "\n\nAssistant:".length +
    EARLIER_TURNS_OMITTED.length +
    2;
  const blockBudget = Math.max(200, bodyBudget - fixed);
  const selected = selectWithinBudget(blocks, pinned, blockBudget);
  const parts = [`${CONTINUE_HEADER}\n\n${selected}`];
  if (reminder) parts.push(reminder);
  parts.push("Assistant:");
  return parts.join("\n\n");
}

/**
 * Which blocks fit: the pinned request always; then what came after it
 * (the steps of the task at hand), newest first; then the older
 * conversation, newest first. A gap left by dropped blocks gets one note.
 */
function selectWithinBudget(
  blocks: readonly TranscriptBlock[],
  pinned: number,
  maxChars: number,
): string {
  const kept = new Map<number, string>();
  const request = blocks.find((block) => block.index === pinned);
  if (request) {
    const pinnedText =
      request.text.length > maxChars ? trimForContext(request.text, maxChars) : request.text;
    kept.set(request.index, pinnedText);
  }
  let remaining = maxChars - (kept.get(pinned)?.length ?? 0);
  const after = blocks.filter((block) => block.index > pinned).reverse();
  const before = blocks.filter((block) => block.index < pinned).reverse();
  for (const block of [...after, ...before]) {
    if (remaining <= 0) break;
    if (block.text.length <= remaining) {
      kept.set(block.index, block.text);
      remaining -= block.text.length;
    } else {
      if (remaining >= 200) kept.set(block.index, trimForContext(block.text, remaining));
      remaining = 0;
    }
  }
  const out: string[] = [];
  for (const block of blocks) {
    const text = kept.get(block.index);
    if (text !== undefined) out.push(text);
    else if (out.at(-1) !== EARLIER_TURNS_OMITTED) out.push(EARLIER_TURNS_OMITTED);
  }
  return out.join("\n\n");
}

/**
 * Render messages as one prompt for the web transport. A single user message
 * (plus optional system text) is passed through untouched so short prompts
 * stay clean; longer histories become a labelled transcript.
 */
export function flattenTranscript(
  messages: readonly ChatMessageLike[],
  maxChars = TRANSCRIPT_LIMITS.maxContextChars,
  options: TranscriptRenderOptions = {},
): string {
  const system = messages
    .filter((m) => m.role === "system" && m.text.trim())
    .map((m) => m.text.trim())
    .join("\n\n");
  const systemBlock = system ? `System instructions:\n${system}\n\n` : "";
  const reminder = [
    ...messages
      .filter((m) => m.synthetic && m.text.trim())
      .map((m) => m.text.trim()),
    options.reminder?.trim() ?? "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const turns = messages.filter(
    (m) => m.role !== "system" && !m.synthetic && messageHasContent(m),
  );

  if (turns.length <= 1) {
    let body = turns[0] ? renderTurnText(turns[0], options.fenced) : "";
    if (reminder) body = body ? `${body}\n\n${reminder}` : reminder;
    return clampPrompt(systemBlock, body, maxChars);
  }

  // The structured renderer keeps the current request and newest steps within
  // a body budget; leave room for the system block that clampPrompt will keep.
  const systemReserve = systemBlock.length
    ? Math.min(systemBlock.length, Math.floor(maxChars / 2))
    : 0;
  const bodyBudget = Math.max(240, maxChars - systemReserve - EARLIER_TURNS_OMITTED.length - 4);
  const body = renderTranscript(
    turns,
    limitsFor(maxChars),
    bodyBudget,
    reminder,
    options.fenced,
  );
  return clampPrompt(systemBlock, body, maxChars);
}

/**
 * Keep the system/tool protocol at the head and the newest turns at the tail.
 * The structured pass normally already fits; this is the final safety clamp.
 */
function clampPrompt(systemBlock: string, body: string, maxChars: number): string {
  if (systemBlock.length + body.length <= maxChars) return systemBlock + body;
  const reserveSystem = Math.min(systemBlock.length, Math.floor(maxChars / 2));
  const bodyBudget = Math.min(
    body.length,
    Math.max(maxChars - reserveSystem - EARLIER_TURNS_OMITTED.length, Math.floor(maxChars / 3)),
  );
  const systemBudget = Math.max(0, maxChars - bodyBudget - EARLIER_TURNS_OMITTED.length);
  let system = systemBlock;
  if (system.length > systemBudget) {
    system =
      systemBudget > 40 ? `${system.slice(0, systemBudget - 24)}\n… (truncated)\n\n` : "";
  }
  const room = Math.max(0, maxChars - system.length - EARLIER_TURNS_OMITTED.length);
  const kept = body.slice(-room);
  const omitted = kept.length < body.length ? EARLIER_TURNS_OMITTED : "";
  return `${system}${omitted}${kept}`;
}

export interface ApiContents {
  contents: { role: "user" | "model"; parts: { text: string }[] }[];
  systemText: string;
}

/** Build contents for the official generativelanguage API from chat messages. */
export function toApiContents(
  messages: readonly ChatMessageLike[],
  options: { fenced?: FencedCallConfig } = {},
): ApiContents {
  const systemText = messages
    .filter((m) => m.role === "system" && m.text.trim())
    .map((m) => m.text.trim())
    .join("\n\n");
  const contents: ApiContents["contents"] = [];
  for (const message of messages) {
    if (message.role === "system" || !messageHasContent(message)) continue;
    const role = message.role === "assistant" ? "model" : "user";
    const text = renderTurnText(message, options.fenced);
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts.push({ text });
    } else {
      contents.push({ role, parts: [{ text }] });
    }
  }
  if (contents.length === 0 || contents[0].role !== "user") {
    contents.unshift({ role: "user", parts: [{ text: "" }] });
  }
  return { contents, systemText };
}
