// Pure formatting/filtering helpers for the diagnostics tool. Kept independent
// of the VS Code API so the severity filter and output caps can be unit tested.

export type DiagnosticSeverityLabel = "error" | "warning" | "info" | "hint";
export type SeverityFilter = "error" | "warning" | "all";

export interface DiagnosticEntry {
  path: string;
  line: number;
  column: number;
  severity: DiagnosticSeverityLabel;
  message: string;
  source?: string;
}

export const MAX_DIAGNOSTIC_ENTRIES = 200;
export const MAX_DIAGNOSTIC_MESSAGE_CHARS = 300;

export function normalizeSeverityFilter(value: unknown): SeverityFilter {
  if (typeof value !== "string") return "all";
  const normalized = value.trim().toLowerCase();
  if (normalized === "error" || normalized === "errors") return "error";
  if (normalized === "warning" || normalized === "warnings" || normalized === "warn") {
    return "warning";
  }
  return "all";
}

export function matchesSeverity(
  severity: DiagnosticSeverityLabel,
  filter: SeverityFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "error") return severity === "error";
  return severity === "error" || severity === "warning";
}

export interface FormatDiagnosticsOptions {
  severity?: unknown;
  maxEntries?: number;
  maxMessageChars?: number;
  /** Path the diagnostics were filtered to, for the header/empty message. */
  path?: string;
}

/** Format diagnostics with severity filtering, entry cap and message truncation. */
export function formatDiagnostics(
  entries: readonly DiagnosticEntry[],
  options: FormatDiagnosticsOptions = {},
): string {
  const filter = normalizeSeverityFilter(options.severity);
  const maxEntries = Math.max(1, options.maxEntries ?? MAX_DIAGNOSTIC_ENTRIES);
  const maxMessageChars = Math.max(
    40,
    options.maxMessageChars ?? MAX_DIAGNOSTIC_MESSAGE_CHARS,
  );
  const lines: string[] = [];
  let matched = 0;
  for (const entry of entries) {
    if (!matchesSeverity(entry.severity, filter)) continue;
    matched += 1;
    if (lines.length >= maxEntries) continue;
    const source = entry.source ? ` (${entry.source})` : "";
    const message =
      entry.message.length > maxMessageChars
        ? `${entry.message.slice(0, maxMessageChars)}...`
        : entry.message;
    lines.push(
      `${entry.path}:${entry.line}:${entry.column}: [${entry.severity}]${source} ${message}`,
    );
  }
  if (matched === 0) {
    return options.path
      ? `No diagnostics reported for ${options.path}.`
      : "No diagnostics reported in the workspace.";
  }
  const suffix =
    matched > lines.length
      ? `\n… (${matched - lines.length} more diagnostics omitted)`
      : "";
  return `${lines.join("\n")}${suffix}`;
}
