import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  cleanCommitMessage,
  extractUrls,
  formatDiagnostics,
  isConventionalCommit,
  normalizeApplyEditsInput,
  type DiagnosticEntry,
} from "@gemini-vscode/core";
import {
  commitSelectedFiles,
  findGitRoot,
  getGitStatus,
  getRecentCommitSubjects,
  getStagedDiff,
  getWorkingDiff,
  runGit,
  setScmInputBox,
} from "./git.js";
import { completeGeminiText } from "./provider.js";
import type { PendingEditManager } from "./pendingEdits.js";
import type { ProjectIndexService } from "./projectIndexService.js";
import type { SessionStore } from "./store.js";
import type { LocalServer } from "./server.js";
import type { TerminalHistoryService } from "./terminalHistory.js";
import { runSubagents, type SubagentTask } from "./subagents.js";

export interface WorkspaceToolDeps {
  store: SessionStore;
  server: LocalServer;
  log: (message: string) => void;
  index: ProjectIndexService;
  pending: PendingEditManager;
  terminal: TerminalHistoryService;
}

const IGNORED_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", "coverage", ".next",
  ".nuxt", ".cache", ".venv", "venv", "__pycache__", "target", "vendor",
  ".idea", ".gradle", ".turbo",
]);

const SKIP_FILE_RE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb)$|\.min\.(?:js|css)$/i;
const MAX_TOOL_OUTPUT_CHARS = 12_000;
const MAX_WEB_ANSWER_CHARS = 8_000;
const MAX_WEB_SOURCES = 12;
const MAX_SUBAGENT_REPORT_CHARS = 20_000;

function textResult(text: string): vscode.LanguageModelToolResult {
  return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(text)]);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown, fallback: number): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function workspaceFolders(): vscode.WorkspaceFolder[] {
  return (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === "file");
}

/** Resolve the workspace folder named by `workspaceFolder`, or the first file folder. */
function workspaceRoot(record?: Record<string, unknown>): string | undefined {
  const folders = workspaceFolders();
  const requested = asString(record?.workspaceFolder)?.trim();
  if (requested) {
    const wanted = requested.toLowerCase();
    const found = folders.find(
      (folder) =>
        folder.name === requested ||
        folder.name.toLowerCase() === wanted ||
        folder.uri.fsPath === requested ||
        path.basename(folder.uri.fsPath) === requested,
    );
    if (!found) {
      throw new Error(
        `Workspace folder not found: ${requested}. Available: ${folders.map((folder) => folder.name).join(", ") || "(none)"}`,
      );
    }
    return found.uri.fsPath;
  }
  return folders[0]?.uri.fsPath;
}

function requireWorkspaceRoot(record?: Record<string, unknown>): string {
  const root = workspaceRoot(record);
  if (!root) throw new Error("No workspace folder is open.");
  return root;
}

/** Restricted Mode blocks tools with side effects (edits, commands, commits). */
function trustError(action: string): string | undefined {
  if (vscode.workspace.isTrusted) return undefined;
  return `Error: workspace is not trusted; ${action} is disabled in Restricted Mode. Trust the workspace to allow edits, commands and commits.`;
}

function resolveInside(root: string, inputPath?: string): string {
  const raw = inputPath?.trim();
  if (!raw) return root;
  const absolute = path.resolve(root, raw);
  const rel = path.relative(root, absolute);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path is outside the workspace: ${inputPath}`);
  }
  return absolute;
}

function relativePath(root: string, absolute: string): string {
  return path.relative(root, absolute).replace(/\\/g, "/") || ".";
}

function isIgnoredRelative(rel: string): boolean {
  const parts = rel.split("/");
  return parts.some((part) => IGNORED_DIRS.has(part)) || SKIP_FILE_RE.test(rel);
}

async function currentFileText(absolute: string): Promise<string | null> {
  const open = vscode.workspace.textDocuments.find(
    (doc) => doc.uri.scheme === "file" && doc.uri.fsPath === absolute && !doc.isClosed,
  );
  if (open) return open.getText();
  try {
    return await fs.promises.readFile(absolute, "utf8");
  } catch {
    return null;
  }
}

async function walkFiles(
  root: string,
  start: string,
  onFile: (absolute: string, rel: string) => Promise<boolean | void>,
  maxFiles = 5_000,
): Promise<{ visited: number; truncated: boolean }> {
  let visited = 0;
  let truncated = false;
  const stack: string[] = [start];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      const rel = relativePath(root, absolute);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        stack.push(absolute);
        continue;
      }
      if (!entry.isFile() || isIgnoredRelative(rel)) continue;
      if (visited >= maxFiles) {
        truncated = true;
        return { visited, truncated };
      }
      visited += 1;
      const keepGoing = await onFile(absolute, rel);
      if (keepGoing === false) {
        truncated = true;
        return { visited, truncated };
      }
    }
  }
  return { visited, truncated };
}

async function listFilesTool(input: unknown): Promise<string> {
  const record = asRecord(input);
  const root = requireWorkspaceRoot(record);
  const start = resolveInside(root, asString(record.path));
  const depth = Math.max(1, Math.min(Math.round(asNumber(record.depth, 2)), 5));
  const maxResults = Math.max(1, Math.min(Math.round(asNumber(record.maxResults, 200)), 500));
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(start);
  } catch {
    return `Path not found: ${relativePath(root, start)}`;
  }
  if (stat.isFile()) return relativePath(root, start);
  const lines: string[] = [];
  let truncated = false;
  const walk = async (dir: string, level: number): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      const rel = relativePath(root, absolute);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        if (lines.length >= maxResults) {
          truncated = true;
          return;
        }
        lines.push(`${relativePath(root, dir) === "." ? "" : `${relativePath(root, dir)}/`}${entry.name}/`);
        if (level < depth) await walk(absolute, level + 1);
      } else if (entry.isFile()) {
        if (isIgnoredRelative(rel)) continue;
        if (lines.length >= maxResults) {
          truncated = true;
          return;
        }
        lines.push(rel);
      }
    }
  };
  await walk(start, 1);
  return `${lines.join("\n")}${truncated ? `\n… (limited to ${maxResults} entries; narrow the path or depth)` : ""}`;
}

async function searchTextTool(input: unknown): Promise<string> {
  const record = asRecord(input);
  const root = requireWorkspaceRoot(record);
  const query = asString(record.query)?.trim() ?? "";
  if (!query) return "Error: query is required.";
  const start = resolveInside(root, asString(record.path));
  const caseSensitive = record.caseSensitive === true;
  const maxResults = Math.max(1, Math.min(Math.round(asNumber(record.maxResults, 60)), 200));
  const needle = caseSensitive ? query : query.toLowerCase();
  const hits: string[] = [];
  let skippedLarge = 0;
  const scan = await walkFiles(root, start, async (absolute, rel) => {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(absolute);
    } catch {
      return;
    }
    if (stat.size > 1_200_000) {
      skippedLarge += 1;
      return;
    }
    let text: string;
    try {
      const buffer = await fs.promises.readFile(absolute);
      if (buffer.subarray(0, 2000).includes(0)) return;
      text = buffer.toString("utf8");
    } catch {
      return;
    }
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      const haystack = caseSensitive ? line : line.toLowerCase();
      if (!haystack.includes(needle)) continue;
      const snippet = line.trim().length > 240 ? `${line.trim().slice(0, 240)}…` : line.trim();
      hits.push(`${rel}:${index + 1}: ${snippet}`);
      if (hits.length >= maxResults) return false;
    }
    return;
  });
  const header = hits.length
    ? `Matches for ${JSON.stringify(query)} (${hits.length}${hits.length >= maxResults ? "+" : ""}):`
    : `No matches for ${JSON.stringify(query)} in ${scan.visited} file(s).`;
  const notes: string[] = [];
  if (scan.truncated) notes.push("Search was not exhaustive (file or result limit reached).");
  if (skippedLarge) notes.push(`${skippedLarge} large file(s) were skipped.`);
  return [header, ...hits, ...notes].join("\n");
}

async function readFileTool(input: unknown): Promise<string> {
  const record = asRecord(input);
  const root = requireWorkspaceRoot(record);
  const relInput = asString(record.path)?.trim();
  if (!relInput) return "Error: path is required.";
  const absolute = resolveInside(root, relInput);
  let text: string;
  try {
    const bytes = await fs.promises.readFile(absolute);
    if (bytes.subarray(0, 2000).includes(0)) return `Error: ${relInput} looks like a binary file.`;
    text = bytes.toString("utf8");
  } catch {
    return `Error: file not found: ${relInput}`;
  }
  const lines = text.split(/\r?\n/);
  const startLine = Math.max(1, Math.round(asNumber(record.start_line, 1)));
  const requestedEnd = Math.round(asNumber(record.end_line, startLine + 199));
  const endLine = Math.min(lines.length, Math.max(startLine, requestedEnd), startLine + 399);
  const numbered: string[] = [];
  let chars = 0;
  for (let line = startLine; line <= endLine; line += 1) {
    const row = `${String(line).padStart(5, " ")}| ${lines[line - 1] ?? ""}`;
    if (chars + row.length > 30_000) {
      numbered.push("… (output truncated)");
      break;
    }
    numbered.push(row);
    chars += row.length + 1;
  }
  return [
    `${relativePath(root, absolute)} (${lines.length} lines) — showing ${startLine}-${endLine}:`,
    ...numbered,
  ].join("\n");
}

interface EditChange {
  absolute: string;
  rel: string;
  proposed: string | null;
  kind: "edit" | "create" | "write" | "delete";
}

async function applyEditsTool(input: unknown, deps: WorkspaceToolDeps): Promise<string> {
  const untrusted = trustError("applying edits");
  if (untrusted) return untrusted;
  const record = asRecord(input);
  const root = requireWorkspaceRoot(record);
  const normalized = normalizeApplyEditsInput(input);
  if (normalized.tooMany !== undefined) {
    return `Error: ${normalized.errors[0] ?? "too many changes"}`;
  }
  if (normalized.items.length === 0) {
    if (normalized.errors.length > 0) {
      return ["Error: no valid changes:", ...normalized.errors.map((error) => `- ${error}`)].join("\n");
    }
    return "Error: provide at least one of edits, operations, writes or deletes.";
  }
  const proposed = new Map<string, string | null>();
  const kinds = new Map<string, EditChange["kind"]>();
  const readCurrent = async (absolute: string): Promise<string | null> => {
    if (proposed.has(absolute)) return proposed.get(absolute) ?? null;
    return currentFileText(absolute);
  };
  const errors: string[] = [...normalized.errors];
  for (const item of normalized.items) {
    try {
      const absolute = resolveInside(root, item.path);
      const rel = relativePath(root, absolute);
      if (item.operation === "delete") {
        const current = await readCurrent(absolute);
        if (current === null) {
          errors.push(`${rel}: cannot delete missing file.`);
          continue;
        }
        proposed.set(absolute, null);
        kinds.set(absolute, "delete");
        continue;
      }
      if (item.operation === "create") {
        const content = item.content ?? "";
        const existing = proposed.has(absolute)
          ? proposed.get(absolute)
          : await currentFileText(absolute);
        proposed.set(absolute, content);
        kinds.set(absolute, existing === null || existing === undefined ? "create" : "write");
        continue;
      }
      const search = item.search ?? "";
      const replace = item.replace ?? "";
      const current = await readCurrent(absolute);
      if (current === null) {
        errors.push(`${rel}: cannot edit missing file; use create/operation or writes.`);
        continue;
      }
      const first = current.indexOf(search);
      if (first < 0) {
        errors.push(
          `${rel}: search text not found: ${JSON.stringify(search.slice(0, 120))}`,
        );
        continue;
      }
      const second = current.indexOf(search, first + 1);
      if (second >= 0) {
        errors.push(
          `${rel}: search text matches more than once. Include more surrounding context so the edit is exact.`,
        );
        continue;
      }
      proposed.set(
        absolute,
        current.slice(0, first) + replace + current.slice(first + search.length),
      );
      kinds.set(absolute, "edit");
    } catch (error) {
      errors.push(
        `${item.path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (proposed.size === 0) {
    return [
      "Error: no changes staged.",
      ...errors.map((error) => `- ${error}`),
    ].join("\n");
  }
  const staged: string[] = [];
  for (const [absolute, content] of proposed) {
    const uri = vscode.Uri.file(absolute);
    await deps.pending.stage(uri, content, {
      label: `${kinds.get(absolute) ?? "edit"} ${relativePath(root, absolute)}`,
      notify: false,
    });
    staged.push(relativePath(root, absolute));
  }
  void vscode.window
    .showInformationMessage(
      `Gemini staged edits to ${staged.length} file(s) for review (not applied yet).`,
      "Review",
    )
    .then((choice) => {
      if (choice === "Review") void vscode.commands.executeCommand("geminiWeb.reviewPendingEdits");
    });
  return [
    `Staged ${staged.length} file change(s) for user review (NOT applied to disk yet):`,
    ...staged.map((rel) => `- ${rel}`),
    ...(errors.length > 0
      ? [`Errors (${errors.length}):`, ...errors.map((error) => `- ${error}`)]
      : []),
    "The user decides with Keep/Undo in the diff review; do not assume the files are changed until the tool result says so.",
  ].join("\n");
}

function diagnosticsTool(input: unknown): string {
  const record = asRecord(input);
  if (!workspaceRoot(record)) return "No workspace folder is open.";
  const root = requireWorkspaceRoot(record);
  let filter: string | undefined;
  const requestedPath = asString(record.path);
  if (requestedPath) {
    filter = resolveInside(root, requestedPath);
  } else if (asString(record.workspaceFolder)?.trim()) {
    // Restrict to the selected folder when workspaceFolder is explicit.
    filter = root;
  }
  const entries: DiagnosticEntry[] = [];
  for (const [uri, diagnostics] of vscode.languages.getDiagnostics()) {
    if (uri.scheme !== "file") continue;
    if (filter && uri.fsPath !== filter && !uri.fsPath.startsWith(`${filter}${path.sep}`)) continue;
    const rel =
      uri.fsPath === root || uri.fsPath.startsWith(`${root}${path.sep}`)
        ? relativePath(root, uri.fsPath)
        : vscode.workspace.asRelativePath(uri, false) || uri.fsPath;
    for (const diagnostic of diagnostics) {
      const severity =
        diagnostic.severity === vscode.DiagnosticSeverity.Error
          ? "error"
          : diagnostic.severity === vscode.DiagnosticSeverity.Warning
            ? "warning"
            : diagnostic.severity === vscode.DiagnosticSeverity.Information
              ? "info"
              : "hint";
      entries.push({
        path: rel,
        line: diagnostic.range.start.line + 1,
        column: diagnostic.range.start.character + 1,
        severity,
        message: diagnostic.message,
        ...(diagnostic.source ? { source: diagnostic.source } : {}),
      });
    }
  }
  return formatDiagnostics(entries, {
    severity: record.severity,
    ...(filter && filter !== root ? { path: relativePath(root, filter) } : {}),
  });
}

async function gitInfoTool(input: unknown): Promise<string> {
  const record = asRecord(input);
  const folder = workspaceRoot(record);
  const root = await findGitRoot(folder);
  if (!root) return "Not inside a git repository.";
  const action = asString(record.action) ?? "status";
  if (action === "diff") {
    const diff = await getWorkingDiff(root, 80_000);
    if (!diff.trim()) return "Working tree has no changes.";
    return diff.length > 8_000 ? `${diff.slice(0, 8_000)}\n… (diff truncated; inspect a file with read_file)` : diff;
  }
  if (action === "log") {
    const log = await runGit(root, ["log", "-15", "--oneline", "--decorate"]);
    return log.code === 0 && log.stdout.trim() ? log.stdout.trim() : "No commits yet.";
  }
  const status = await getGitStatus(root);
  const state = [
    status.detached ? "detached HEAD" : `branch ${status.branch}`,
    status.merging ? "merge in progress" : "",
    status.rebasing ? "rebase in progress" : "",
    status.cherryPicking ? "cherry-pick in progress" : "",
  ].filter(Boolean);
  return [
    `Repository: ${root}`,
    `State: ${state.join(", ")}`,
    `Staged: ${status.staged.length}, unstaged: ${status.unstaged.length}`,
    ...status.changed.map((file) => `${file.status} ${file.path}`),
  ].join("\n");
}

function commitPrompt(diff: string, recentSubjects: readonly string[]): string {
  const recent = recentSubjects.length
    ? recentSubjects.map((subject) => `- ${subject}`).join("\n")
    : "(no previous commits)";
  return [
    "Write a git commit message for the changes below.",
    "Use Conventional Commits: type(optional-scope): short imperative subject (max 72 chars), then a blank line and a concise body explaining what changed and why when useful.",
    "Match the repository's recent subject style when possible.",
    "Reply with ONLY the commit message, no code fences, no preamble.",
    "",
    "Recent commit subjects:",
    recent,
    "",
    "Changes:",
    diff,
  ].join("\n");
}

export async function generateCommitMessage(
  deps: Pick<WorkspaceToolDeps, "store" | "server" | "log">,
  options: { staged?: boolean; updateScm?: boolean; workspaceRoot?: string } = {},
): Promise<{ root: string; message: string; scmUpdated: boolean }> {
  const root = await findGitRoot(options.workspaceRoot);
  if (!root) throw new Error("Not inside a git repository.");
  const status = await getGitStatus(root);
  let diff = "";
  if (options.staged) {
    diff = await getStagedDiff(root);
    if (!diff.trim()) diff = await getWorkingDiff(root);
  } else {
    diff = await getWorkingDiff(root);
    if (!diff.trim() && status.staged.length > 0) diff = await getStagedDiff(root);
  }
  if (!diff.trim()) throw new Error("There are no changes to describe.");
  const subjects = await getRecentCommitSubjects(root, 30);
  const result = await completeGeminiText(deps, commitPrompt(diff, subjects), {
    configKey: "git.model",
    system: "You are a careful developer writing clear, conventional git commit messages.",
  });
  const message = cleanCommitMessage(result.text);
  if (!message) throw new Error("The model returned an empty commit message.");
  const scmUpdated = options.updateScm === false ? false : await setScmInputBox(root, message);
  return { root, message, scmUpdated };
}

async function generateCommitMessageTool(
  input: unknown,
  deps: Pick<WorkspaceToolDeps, "store" | "server" | "log">,
): Promise<string> {
  const record = asRecord(input);
  const folder = workspaceRoot(record);
  const result = await generateCommitMessage(deps, {
    staged: record.staged === true,
    workspaceRoot: folder,
  });
  return [
    result.message,
    "",
    result.scmUpdated
      ? "Written into the Source Control commit message box (not committed)."
      : "Generated message (the Source Control box could not be updated automatically).",
  ].join("\n");
}

async function gitCommitTool(input: unknown): Promise<string> {
  const untrusted = trustError("committing");
  if (untrusted) return untrusted;
  const record = asRecord(input);
  const folder = workspaceRoot(record);
  const root = await findGitRoot(folder);
  if (!root) return "Not inside a git repository.";
  const message = asString(record.message)?.trim() ?? "";
  if (!message) return "Error: message is required.";
  if (!isConventionalCommit(message)) {
    return "Error: commit message must follow Conventional Commits (e.g. `feat(scope): summary`). Ask for a rewritten message or call gemini_generate_commit_message first.";
  }
  const rawFiles = Array.isArray(record.files)
    ? record.files
    : Array.isArray(record.paths)
      ? record.paths
      : undefined;
  const files = rawFiles
    ? rawFiles.filter((file): file is string => typeof file === "string" && file.trim().length > 0)
    : undefined;
  const stageAll = record.stageAll === true;
  const status = await getGitStatus(root);
  const selected = stageAll
    ? status.changed.map((file) => file.path)
    : files && files.length > 0
      ? files
      : status.changed.map((file) => file.path);
  if (selected.length === 0) return "There are no changes to commit.";
  const firstLine = message.split(/\r?\n/, 1)[0];
  const fileList = selected.slice(0, 25).join("\n");
  const choice = await vscode.window.showWarningMessage(
    `Create a git commit with this message?\n\n${firstLine}\n\nFiles (${selected.length}):\n${fileList}${selected.length > 25 ? "\n…" : ""}${stageAll ? "\n\nAll changes will be staged first." : ""}`,
    { modal: true },
    "Commit",
  );
  if (choice !== "Commit") return "Cancelled by user; nothing was committed.";
  const result = await commitSelectedFiles(
    root,
    message,
    files && files.length > 0 && !stageAll ? files : undefined,
    { stageAll },
  );
  return `Committed ${result.committed.length} file(s) as ${result.hash}:\n${result.committed.join("\n")}`;
}

function looksDestructive(command: string): boolean {
  return /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r|\bgit\s+(?:push\s+--force|reset\s+--hard|clean\s+-[a-z]*f)|\bdel\s+\/[sq]|\bformat\s+[a-z]:|\bmkfs\b|\bshutdown\b|\breboot\b/i.test(
    command,
  );
}

async function runCommandTool(input: unknown, deps: WorkspaceToolDeps, token: vscode.CancellationToken): Promise<string> {
  const untrusted = trustError("running commands");
  if (untrusted) return untrusted;
  const record = asRecord(input);
  const root = requireWorkspaceRoot(record);
  const command = asString(record.command)?.trim() ?? "";
  if (!command) return "Error: command is required.";
  const cwd = resolveInside(root, asString(record.cwd));
  const timeoutSeconds = Math.max(
    1,
    Math.min(Math.round(asNumber(record.timeoutSeconds, 60)), 300),
  );
  const warning = looksDestructive(command)
    ? "\n\n⚠ This pattern looks destructive. Review it carefully."
    : "";
  const choice = await vscode.window.showWarningMessage(
    `Run this command in the workspace?\n\n${command}\n\nWorking directory: ${relativePath(root, cwd)}${warning}`,
    { modal: true },
    "Run",
  );
  if (choice !== "Run") return "Cancelled by user; command was not run.";
  const startedAt = Date.now();
  const recordResult = await deps.terminal.run(command, cwd, {
    timeoutMs: timeoutSeconds * 1000,
    token,
  });
  const output = recordResult.output.length > MAX_TOOL_OUTPUT_CHARS
    ? `${recordResult.output.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n… (output truncated)`
    : recordResult.output;
  return [
    `$ ${command}`,
    `exit code: ${recordResult.exitCode ?? "(not finished / unknown)"}`,
    `runtime: ${Date.now() - startedAt}ms (${recordResult.source})`,
    output ? `output:\n${output}` : "output: (empty)",
  ].join("\n");
}

function lastTerminalTool(deps: WorkspaceToolDeps): string {
  const last = deps.terminal.last;
  if (!last) {
    return "No shell-integrated terminal command has been captured yet. Commands run through gemini_run_command and shell-integrated VS Code terminals are recorded.";
  }
  const output = last.output.length > MAX_TOOL_OUTPUT_CHARS
    ? `${last.output.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n… (truncated)`
    : last.output;
  return [
    `Last command: ${last.command}`,
    `cwd: ${last.cwd ?? "(unknown)"}`,
    `exit code: ${last.exitCode ?? "(unknown)"}`,
    `source: ${last.source}`,
    output ? `output:\n${output}` : "output: (empty)",
  ].join("\n");
}

function searchProjectTool(input: unknown, deps: WorkspaceToolDeps): string {
  const record = asRecord(input);
  if (!deps.index.enabled) {
    return "Project index is disabled in untrusted workspaces or via geminiWeb.index.enabled.";
  }
  const query = asString(record.query)?.trim() ?? "";
  if (!query) return "Error: query is required.";
  const limit = Math.max(1, Math.min(Math.round(asNumber(record.limit, 10)), 30));
  const hits = deps.index.search(query, limit, asString(record.workspaceFolder));
  if (hits.length === 0) return "No project-index matches (the index may still be building).";
  return hits
    .map(
      (hit, index) =>
        `${index + 1}. ${hit.path}:${hit.line} (score ${hit.score.toFixed(2)})\n   ${hit.snippet}`,
    )
    .join("\n");
}

function projectMapTool(input: unknown, deps: WorkspaceToolDeps): string {
  const record = asRecord(input);
  if (!deps.index.enabled) {
    return "Project index is disabled in untrusted workspaces or via geminiWeb.index.enabled.";
  }
  const folder = asString(record.workspaceFolder);
  const filePath = asString(record.path);
  if (filePath) {
    const outline = deps.index.outline(filePath, folder);
    return outline ?? `File not in the project index: ${filePath}`;
  }
  return deps.index.mapText(folder);
}

async function webSearchTool(input: unknown, deps: WorkspaceToolDeps): Promise<string> {
  const enabled = vscode.workspace.getConfiguration("geminiWeb").get<boolean>("web.enabled", true);
  if (!enabled) return "Web search is disabled (geminiWeb.web.enabled = false).";
  const record = asRecord(input);
  const query = asString(record.query)?.trim() ?? "";
  if (!query) return "Error: query is required.";
  const result = await completeGeminiText(
    deps,
    [
      `Search Google for: ${query}`,
      "",
      "Use Google Search to find current sources. Give a concise, up-to-date answer and cite the source URLs you used (markdown links or [cite: N] markers).",
    ].join("\n"),
    {
      configKey: "web.model",
      system:
        "You are a research assistant with web access. Prefer current, verifiable information and always cite the source URLs you used.",
    },
  );
  const rawText = result.text.trim();
  if (!rawText) return "Web search returned no text.";
  const normalized = rawText.replace(/\[cite:\s*([\d,\s]+)\]/g, (_match, numbers: string) =>
    numbers
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => `[${value}]`)
      .join(""),
  );
  const text = normalized.length > MAX_WEB_ANSWER_CHARS
    ? `${normalized.slice(0, MAX_WEB_ANSWER_CHARS)}\n… (answer truncated)`
    : normalized;
  const sourceLines: string[] = [];
  const seen = new Set<string>();
  let sourceIndex = 1;
  for (const citation of result.citations) {
    if (seen.has(citation.url)) continue;
    seen.add(citation.url);
    sourceLines.push(
      `${citation.id || sourceIndex}. ${citation.title ? `${citation.title} — ` : ""}${citation.url}`,
    );
    sourceIndex += 1;
    if (sourceLines.length >= MAX_WEB_SOURCES) break;
  }
  for (const url of extractUrls(rawText)) {
    if (seen.has(url) || sourceLines.length >= MAX_WEB_SOURCES) continue;
    seen.add(url);
    sourceLines.push(`${sourceIndex}. ${url}`);
    sourceIndex += 1;
  }
  return sourceLines.length > 0
    ? `${text}\n\nSources:\n${sourceLines.join("\n")}`
    : text;
}

async function spawnAgentsTool(
  input: unknown,
  deps: WorkspaceToolDeps,
  token: vscode.CancellationToken,
  toolInvocationToken?: vscode.ChatParticipantToolToken,
): Promise<string> {
  const enabled = vscode.workspace.getConfiguration("geminiWeb").get<boolean>("subagents.enabled", true);
  if (!enabled) return "Sub-agents are disabled (geminiWeb.subagents.enabled = false).";
  const record = asRecord(input);
  const rawTasks = Array.isArray(record.tasks) ? record.tasks : [];
  const tasks: SubagentTask[] = [];
  for (const raw of rawTasks) {
    if (typeof raw === "string" && raw.trim()) tasks.push({ task: raw.trim() });
    else {
      const item = asRecord(raw);
      const task = asString(item.task)?.trim() ?? "";
      if (task) tasks.push({ task, ...(asString(item.label) ? { label: asString(item.label) } : {}) });
    }
  }
  if (tasks.length === 0) return "Error: tasks is required and must contain at least one task.";
  if (tasks.length > 6) return "Error: at most 6 sub-agent tasks can run in one call.";
  const results = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Gemini sub-agents (${tasks.length})`,
      cancellable: false,
    },
    () => runSubagents(tasks, deps, token, toolInvocationToken),
  );
  return results
    .map((result, index) => {
      const summary =
        result.summary.length > MAX_SUBAGENT_REPORT_CHARS
          ? `${result.summary.slice(0, MAX_SUBAGENT_REPORT_CHARS)}\n… (report truncated)`
          : result.summary;
      return `### ${index + 1}. ${result.label} (${result.steps} step(s))${result.error ? ` — ${result.error}` : ""}\n${summary}`;
    })
    .join("\n\n");
}

export interface RegisteredWorkspaceTools {
  disposables: vscode.Disposable[];
  toolNames: string[];
}

/** Register this extension's own workspace tools with VS Code. */
export function registerWorkspaceTools(deps: WorkspaceToolDeps): RegisteredWorkspaceTools {
  const disposables: vscode.Disposable[] = [];
  const toolNames: string[] = [];
  const register = <T>(
    name: string,
    handler: (
      input: unknown,
      token: vscode.CancellationToken,
      toolInvocationToken?: vscode.ChatParticipantToolToken,
    ) => Promise<string> | string,
  ): void => {
    toolNames.push(name);
    disposables.push(
      vscode.lm.registerTool<T>(name, {
        async invoke(options, token) {
          try {
            const text = await handler(options.input, token, options.toolInvocationToken);
            return textResult(text);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            deps.log(`Tool ${name} failed: ${message}`);
            return textResult(`Error: ${message}`);
          }
        },
      }),
    );
  };

  register("gemini_list_files", (input) => listFilesTool(input));
  register("gemini_search_text", (input) => searchTextTool(input));
  register("gemini_read_file", (input) => readFileTool(input));
  register("gemini_apply_edits", (input) => applyEditsTool(input, deps));
  register("gemini_get_diagnostics", (input) => diagnosticsTool(input));
  register("gemini_git_info", (input) => gitInfoTool(input));
  register("gemini_generate_commit_message", (input) => generateCommitMessageTool(input, deps));
  register("gemini_git_commit", (input) => gitCommitTool(input));
  register("gemini_run_command", (input, token) => runCommandTool(input, deps, token));
  register("gemini_last_terminal_command", () => lastTerminalTool(deps));
  register("gemini_search_project", (input) => searchProjectTool(input, deps));
  register("gemini_project_map", (input) => projectMapTool(input, deps));
  register("gemini_web_search", (input) => webSearchTool(input, deps));
  register("gemini_spawn_agents", (input, token, invocationToken) =>
    spawnAgentsTool(input, deps, token, invocationToken),
  );

  return { disposables, toolNames };
}
