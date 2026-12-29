// Pure helpers for the local assistant features (editor actions, reviews,
// completions, auto-commit and sub-agents). They stay independent from the
// VS Code API so they can be unit tested in Node.

export type ResponseLanguage = "auto" | "en" | "ko" | "es";

export interface EnvironmentInfo {
  platform: string;
  shell?: string;
  workspaceRoot?: string;
  date: string;
}

export interface SkillFlags {
  ponytail: boolean;
  agentSkills: boolean;
  graphify: boolean;
}

/** Build a short environment section for the prompt. */
export function buildEnvironmentBlock(info: EnvironmentInfo): string {
  const lines = [
    "Environment:",
    `- OS: ${info.platform}`,
    info.shell ? `- Shell: ${info.shell}` : "",
    info.workspaceRoot ? `- Workspace root: ${info.workspaceRoot}` : "",
    `- Today's date: ${info.date}`,
  ].filter(Boolean);
  if (info.shell && /(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?$/i.test(info.shell)) {
    lines.push(
      "- Windows PowerShell 5.1: `&&` is not available; use `;` or check `$LASTEXITCODE` explicitly.",
    );
  }
  return lines.join("\n");
}

/** Language instruction appended to the system prompt. */
export function buildLanguageInstruction(
  language: ResponseLanguage,
  editorLocale: string,
): string {
  const locale = editorLocale.toLowerCase();
  const resolved =
    language === "auto"
      ? locale.startsWith("ko")
        ? "ko"
        : locale.startsWith("es")
          ? "es"
          : ""
      : language;
  if (resolved === "ko") return "Reply to the user in Korean.";
  if (resolved === "es") return "Reply to the user in Spanish.";
  if (resolved === "en") return "Reply to the user in English.";
  return "Reply in the same language the user writes in.";
}

/** Short conciseness rule; keeps replies direct without importing a full tone guide. */
export function buildConcisenessInstruction(): string {
  return "Be concise: answer directly, skip filler and restating the request, and keep summaries short.";
}

/** Short markdown formatting rule (kept compact; the reminder goes at the end of the prompt). */
export function buildMarkdownInstruction(): string {
  return "Reply in Markdown. Put code of 2+ lines in ``` fences with a language; inline code only for identifiers, paths, commands and short snippets. Keep it brief.";
}

/** Final markdown reminder placed after the transcript, next to the question. */
export const MARKDOWN_REMINDER =
  "Reminder: use Markdown; fence multi-line code with its language.";

/**
 * Detects a model stuck emitting the exact same short substring over and
 * over — a known "degenerate repetition loop" failure mode, distinct from
 * ordinary repetitive-looking code (real content essentially never repeats a
 * tiny (<=32 char) unit for hundreds of characters with zero variation).
 */
export class RunawayRepetitionGuard {
  private tail = "";
  private readonly windowChars: number;
  private readonly maxPeriod: number;

  constructor(windowChars = 400, maxPeriod = 32) {
    this.windowChars = windowChars;
    this.maxPeriod = maxPeriod;
  }

  /** Feed the next chunk of raw text. Returns true once the trailing window
   * is exactly periodic with a short period — almost certainly a stuck loop. */
  push(delta: string): boolean {
    if (!delta) return false;
    this.tail = (this.tail + delta).slice(-this.windowChars);
    if (this.tail.length < this.windowChars) return false;
    for (let period = 1; period <= this.maxPeriod; period += 1) {
      if (isExactlyPeriodic(this.tail, period)) return true;
    }
    return false;
  }

  reset(): void {
    this.tail = "";
  }
}

/** True when `text` is exactly periodic with `period` across its whole
 * length, requiring at least 8 repeats before trusting the signal. */
function isExactlyPeriodic(text: string, period: number): boolean {
  if (text.length < period * 8) return false;
  for (let i = 0; i + period < text.length; i += 1) {
    if (text[i] !== text[i + period]) return false;
  }
  return true;
}

/** Working-style instructions chosen by the skill settings. */
export function renderSkillsPrompt(flags: SkillFlags): string {
  const parts: string[] = [];
  if (flags.ponytail) {
    parts.push(
      "Working style (ponytail): keep changes as small and direct as possible. Reuse existing helpers and conventions, avoid unrequested abstractions, and do not rewrite unrelated code.",
    );
  }
  if (flags.agentSkills) {
    parts.push(
      "Working style (agent skills): check the repository for instructions or skill files (AGENTS.md, SKILL.md, .github/copilot-instructions.md, README) before changing code, and follow the project's own rules.",
    );
  }
  if (flags.graphify) {
    parts.push(
      "Working style (graphify): this workspace contains graphify-out/graph.json and GRAPH_REPORT.md. Use them as the code map and search there before scanning files broadly; verify against the source when editing.",
    );
  }
  return parts.join("\n\n");
}

/** Remove a single outer markdown code fence, if the whole text is fenced. */
export function stripMarkdownFence(text: string): string {
  const trimmed = text.trim();
  const match = /^(`{3,}|~{3,})[^\n]*\r?\n([\s\S]*?)\r?\n\1\s*$/.exec(trimmed);
  return match ? match[2] : trimmed;
}

/** Clean a raw inline-completion reply into insertable code. */
export function cleanCompletionText(raw: string, maxLines = 6): string {
  let text = raw.replace(/\r\n/g, "\n");
  const fence = /```[^\n]*\n([\s\S]*?)(?:```|$)/.exec(text);
  if (fence) text = fence[1];
  else text = stripMarkdownFence(text);
  // Drop short conversational preambles that a chat model adds before code.
  text = text.replace(
    /^(?:sure|certainly|here(?:'s| is| are)|below is|of course)[^\n]*\n+/i,
    "",
  );
  const lines = text.split("\n");
  while (lines.length && lines[0]!.trim() === "") lines.shift();
  while (lines.length && lines[lines.length - 1]!.trim() === "") lines.pop();
  return lines.slice(0, Math.max(1, maxLines)).join("\n");
}

/** Unique http(s) URLs in a text, without trailing punctuation. */
export function extractUrls(text: string): string[] {
  const found = new Set<string>();
  const re = /https?:\/\/[^\s<>"'`)\]]+/gi;
  for (const match of text.matchAll(re)) {
    const url = match[0].replace(/[.,;:!?]+$/, "");
    if (url.length > 10) found.add(url);
  }
  return [...found];
}

export interface ReviewFinding {
  line: number;
  endLine?: number;
  severity: "error" | "warning" | "info";
  message: string;
  suggestion?: string;
}

function findJsonBlock(text: string): string {
  const cleaned = stripMarkdownFence(text);
  if (cleaned.startsWith("[") || cleaned.startsWith("{")) return cleaned;
  const start = cleaned.search(/[[{]/);
  if (start < 0) return cleaned;
  const open = cleaned[start];
  const close = open === "[" ? "]" : "}";
  const end = cleaned.lastIndexOf(close);
  return end > start ? cleaned.slice(start, end + 1) : cleaned.slice(start);
}

function normalizeSeverity(value: unknown): ReviewFinding["severity"] {
  if (typeof value === "string" && /^(error|err|high|critical)$/i.test(value)) return "error";
  if (typeof value === "string" && /^(warning|warn|medium|low)$/i.test(value)) return "warning";
  return "info";
}

/** Parse a JSON review reply into normalized findings, tolerating fences and prose. */
export function parseReviewFindings(raw: string): ReviewFinding[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(findJsonBlock(raw));
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { findings?: unknown }).findings)
      ? (parsed as { findings: unknown[] }).findings
      : [];
  const findings: ReviewFinding[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawLine = obj.line ?? obj.startLine ?? obj.start_line;
    const line = Number(rawLine);
    const message = typeof obj.message === "string" ? obj.message.trim() : "";
    if (!message || !Number.isFinite(line) || line < 1) continue;
    const rawEnd = Number(obj.endLine ?? obj.end_line);
    const severity = normalizeSeverity(obj.severity ?? obj.level);
    const suggestionValue = obj.suggestion ?? obj.fix;
    const finding: ReviewFinding = {
      line: Math.floor(line),
      severity,
      message,
    };
    if (Number.isFinite(rawEnd) && rawEnd >= line) finding.endLine = Math.floor(rawEnd);
    if (typeof suggestionValue === "string" && suggestionValue.trim()) {
      finding.suggestion = suggestionValue.trim();
    }
    findings.push(finding);
  }
  findings.sort((a, b) => a.line - b.line);
  return findings;
}

/** Whether a commit subject follows Conventional Commits. */
export function isConventionalCommit(message: string): boolean {
  return /^(?:feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\([^)\r\n]+\))?!?: \S/.test(
    message.trim(),
  );
}

/** Clean a model-produced commit message (fences, labels, whitespace). */
export function cleanCommitMessage(raw: string): string {
  let text = stripMarkdownFence(raw).replace(/\r\n/g, "\n").trim();
  text = text.replace(/^(?:commit message|message|suggested commit message)\s*:\s*/i, "");
  const lines = text.split("\n").map((line) => line.replace(/[ \t]+$/, ""));
  while (lines.length && lines[0]!.trim() === "") lines.shift();
  while (lines.length && lines[lines.length - 1]!.trim() === "") lines.pop();
  // Keep a subject plus optional body paragraphs, dropping trailing prose after
  // a "---" separator the model may add.
  const separator = lines.findIndex((line) => /^---+\s*$/.test(line));
  const kept = separator >= 0 ? lines.slice(0, separator) : lines;
  return kept.join("\n").trim();
}
