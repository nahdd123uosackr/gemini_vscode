// VS Code chat sends the full history on every request, while the Gemini web
// protocol takes a single prompt. `flattenTranscript` therefore renders the
// history as a plain transcript (with a hard cap), and `toApiContents` builds
// the structured payload for the official API-key transport.

export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessageLike {
  role: ChatRole;
  text: string;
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
  const turns = messages.filter((m) => m.role !== "system" && m.text.trim());

  let prompt: string;
  if (turns.length <= 1) {
    prompt = turns[0]?.text.trim() ?? "";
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
    lines.push(`${ROLE_LABEL[turn.role]}: ${turn.text.trim()}`, "");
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
    if (message.role === "system" || !message.text.trim()) continue;
    const role = message.role === "assistant" ? "model" : "user";
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts.push({ text: message.text.trim() });
    } else {
      contents.push({ role, parts: [{ text: message.text.trim() }] });
    }
  }
  if (contents.length === 0 || contents[0].role !== "user") {
    contents.unshift({ role: "user", parts: [{ text: "" }] });
  }
  return { contents, systemText };
}
