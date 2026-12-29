// VS Code chat sends the full history on every request, while the Gemini web
// protocol takes a single prompt. `flattenTranscript` therefore renders the
// history as a plain transcript (with a hard cap), and `toApiContents` builds
// the structured payload for the official API-key transport.

export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessageLike {
  role: ChatRole;
  text: string;
  /** Tool calls the assistant already made (rendered back in the transcript). */
  toolCalls?: readonly { name: string; input: unknown }[];
  /** Tool results VS Code fed back after those calls. */
  toolResults?: readonly { name: string; text: string }[];
}

function toolCallLine(call: { name: string; input: unknown }): string {
  let json = "{}";
  try {
    json = JSON.stringify(call.input ?? {});
  } catch {
    json = "{}";
  }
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

function renderTurnText(message: ChatMessageLike): string {
  const sections: string[] = [];
  if (message.text.trim()) sections.push(message.text.trim());
  for (const call of message.toolCalls ?? []) sections.push(toolCallLine(call));
  for (const result of message.toolResults ?? []) sections.push(toolResultBlock(result));
  return sections.join("\n\n");
}

const ROLE_LABEL: Record<ChatRole, string> = {
  system: "System",
  user: "User",
  assistant: "Assistant",
};

/**
 * Render messages as one prompt for the web transport. A single user message
 * (plus optional system text) is passed through untouched so short prompts
 * stay clean; longer histories become a labelled transcript.
 */
export function flattenTranscript(
  messages: readonly ChatMessageLike[],
  maxChars = 120_000,
): string {
  const system = messages
    .filter((m) => m.role === "system" && m.text.trim())
    .map((m) => m.text.trim())
    .join("\n\n");
  const turns = messages.filter((m) => m.role !== "system" && messageHasContent(m));

  let prompt: string;
  if (turns.length <= 1) {
    prompt = turns[0] ? renderTurnText(turns[0]) : "";
    if (system) {
      prompt = `System instructions:\n${system}\n\n${prompt}`;
    }
    return clamp(prompt, maxChars);
  }

  const lines: string[] = [];
  if (system) lines.push(`System instructions:\n${system}`, "");
  lines.push(
    "Continue this conversation. Answer the last user message:",
    "",
  );
  for (const turn of turns) {
    lines.push(`${ROLE_LABEL[turn.role]}: ${renderTurnText(turn)}`, "");
  }
  lines.push("Assistant:");
  prompt = lines.join("\n");
  return clamp(prompt, maxChars);
}

/** Keep the tail: the newest turns matter most when the cap bites. */
function clamp(prompt: string, maxChars: number): string {
  if (prompt.length <= maxChars) return prompt;
  return `[Earlier conversation omitted]\n${prompt.slice(-maxChars)}`;
}

export interface ApiContents {
  contents: { role: "user" | "model"; parts: { text: string }[] }[];
  systemText: string;
}

/** Build contents for the official generativelanguage API from chat messages. */
export function toApiContents(messages: readonly ChatMessageLike[]): ApiContents {
  const systemText = messages
    .filter((m) => m.role === "system" && m.text.trim())
    .map((m) => m.text.trim())
    .join("\n\n");
  const contents: ApiContents["contents"] = [];
  for (const message of messages) {
    if (message.role === "system" || !messageHasContent(message)) continue;
    const role = message.role === "assistant" ? "model" : "user";
    const text = renderTurnText(message);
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
