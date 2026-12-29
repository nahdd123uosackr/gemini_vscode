import * as path from "node:path";
import * as vscode from "vscode";
import { parseReviewFindings, stripMarkdownFence, type ReviewFinding } from "@gemini-vscode/core";
import { findGitRoot, getWorkingDiff } from "./git.js";
import { completeGeminiText } from "./provider.js";
import { runEditorEdit, type EditorDeps } from "./editor.js";

interface ThreadEntry {
  id: string;
  thread: vscode.CommentThread;
  uri: vscode.Uri;
  range: vscode.Range;
  finding: ReviewFinding;
}

function severityLabel(severity: ReviewFinding["severity"]): string {
  return severity === "error" ? "Error" : severity === "warning" ? "Warning" : "Note";
}

function lineRange(document: vscode.TextDocument, line: number, endLine?: number): vscode.Range {
  const last = Math.max(0, Math.min(document.lineCount - 1, (endLine ?? line) - 1));
  const first = Math.max(0, Math.min(document.lineCount - 1, line - 1));
  const startLine = Math.min(first, last);
  const stopLine = Math.max(first, last);
  return new vscode.Range(
    new vscode.Position(startLine, 0),
    new vscode.Position(stopLine, document.lineAt(stopLine).text.length),
  );
}

function parseFileFindings(raw: string): Array<ReviewFinding & { file: string }> {
  const cleaned = stripMarkdownFence(raw);
  let parsed: unknown;
  try {
    const start = cleaned.search(/[[{]/);
    parsed = JSON.parse(start >= 0 ? cleaned.slice(start, Math.max(cleaned.lastIndexOf("]"), cleaned.lastIndexOf("}")) + 1) : cleaned);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { findings?: unknown }).findings)
      ? (parsed as { findings: unknown[] }).findings
      : [];
  const out: Array<ReviewFinding & { file: string }> = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const file = typeof obj.file === "string" ? obj.file.replace(/\\/g, "/").replace(/^\.\//, "") : "";
    const line = Number(obj.line ?? obj.startLine ?? obj.start_line);
    const message = typeof obj.message === "string" ? obj.message.trim() : "";
    if (!file || !message || !Number.isFinite(line) || line < 1) continue;
    const rawEnd = Number(obj.endLine ?? obj.end_line);
    const rawSeverity = typeof obj.severity === "string" ? obj.severity.toLowerCase() : "";
    const finding: ReviewFinding & { file: string } = {
      file,
      line: Math.floor(line),
      severity: /^err|high|critical/.test(rawSeverity)
        ? "error"
        : /^warn|medium/.test(rawSeverity)
          ? "warning"
          : "info",
      message,
    };
    if (Number.isFinite(rawEnd) && rawEnd >= line) finding.endLine = Math.floor(rawEnd);
    const suggestion = obj.suggestion ?? obj.fix;
    if (typeof suggestion === "string" && suggestion.trim()) finding.suggestion = suggestion.trim();
    out.push(finding);
  }
  return out;
}

/** Code review findings rendered as line comments in the editor. */
export class ReviewService implements vscode.Disposable {
  private readonly controller = vscode.comments.createCommentController("geminiWeb.review", "Gemini Web Review");
  private readonly entries = new Map<string, ThreadEntry>();
  private readonly byFile = new Map<string, Set<string>>();
  private counter = 0;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly deps: EditorDeps) {
    this.controller.options = {
      prompt: "Gemini Web review",
      placeHolder: "Add a note (optional)",
    };
    this.disposables.push(
      this.controller,
      vscode.commands.registerCommand("geminiWeb.reviewCode", () => this.reviewCode()),
      vscode.commands.registerCommand("geminiWeb.reviewChanges", () => this.reviewChanges()),
      vscode.commands.registerCommand("geminiWeb.clearReviewComments", () => this.clearAll()),
      vscode.commands.registerCommand("geminiWeb.review.clear", () => this.clearAll()),
      vscode.commands.registerCommand("geminiWeb.review.applyFix", (id: string) => this.applyFix(id)),
      vscode.commands.registerCommand("geminiWeb.review.dismiss", (id: string) => this.dismiss(id)),
    );
  }

  dispose(): void {
    this.clearAll();
    for (const item of this.disposables) item.dispose();
    this.controller.dispose();
  }

  private commentMarkdown(entry: ThreadEntry): vscode.MarkdownString {
    const md = new vscode.MarkdownString();
    md.isTrusted = {
      enabledCommands: ["geminiWeb.review.applyFix", "geminiWeb.review.dismiss"],
    };
    md.appendMarkdown(`**Gemini Web · ${severityLabel(entry.finding.severity)}**\n\n${entry.finding.message}`);
    if (entry.finding.suggestion) {
      md.appendMarkdown(`\n\nSuggested:\n\n\`\`\`\n${entry.finding.suggestion}\n\`\`\``);
    }
    const args = encodeURIComponent(JSON.stringify([entry.id]));
    md.appendMarkdown(
      `\n\n[Fix with Gemini](command:geminiWeb.review.applyFix?${args}) · [Dismiss](command:geminiWeb.review.dismiss?${args})`,
    );
    return md;
  }

  private addThread(uri: vscode.Uri, document: vscode.TextDocument, finding: ReviewFinding): void {
    const line = Math.max(1, Math.min(document.lineCount, finding.line));
    const endLine = finding.endLine ? Math.max(line, Math.min(document.lineCount, finding.endLine)) : undefined;
    const range = lineRange(document, line, endLine);
    const id = `review-${Date.now()}-${++this.counter}`;
    const entry: ThreadEntry = { id, uri, range, finding, thread: undefined as unknown as vscode.CommentThread };
    const thread = this.controller.createCommentThread(uri, range, [
      {
        body: new vscode.MarkdownString(""),
        author: { name: "Gemini Web" },
        mode: vscode.CommentMode.Preview,
        contextValue: finding.severity,
      },
    ]);
    entry.thread = thread;
    const comment = thread.comments[0];
    if (comment) comment.body = this.commentMarkdown(entry);
    thread.label = `Gemini Web (${severityLabel(finding.severity)})`;
    thread.contextValue = "geminiWebReview";
    thread.canReply = false;
    this.entries.set(id, entry);
    const key = uri.toString();
    const set = this.byFile.get(key) ?? new Set<string>();
    set.add(id);
    this.byFile.set(key, set);
  }

  private clearFile(uri: vscode.Uri): void {
    const key = uri.toString();
    const set = this.byFile.get(key);
    if (!set) return;
    for (const id of set) {
      const entry = this.entries.get(id);
      entry?.thread.dispose();
      this.entries.delete(id);
    }
    this.byFile.delete(key);
  }

  clearAll(): void {
    for (const entry of this.entries.values()) entry.thread.dispose();
    this.entries.clear();
    this.byFile.clear();
  }

  private async requestFindings(
    document: vscode.TextDocument,
    range: vscode.Range,
    text: string,
  ): Promise<ReviewFinding[]> {
    const rel = vscode.workspace.asRelativePath(document.uri, false) || "untitled";
    const firstLine = range.start.line + 1;
    const numbered = text.split(/\r?\n/).map((line, index) => `${firstLine + index}: ${line}`).join("\n");
    const prompt = [
      `Review this code from ${rel} (${document.languageId}) for real bugs, security issues, correctness problems and important maintainability concerns.`,
      "Do not report style nits. Return ONLY a JSON array. Each item:",
      '{"line": <1-based line number from the numbers shown>, "endLine": <optional>, "severity": "error"|"warning"|"info", "message": "<concise finding>", "suggestion": "<optional concrete fix>"}',
      "Use the exact line numbers shown at the start of each line. If there are no issues return [].",
      "",
      "```" + document.languageId,
      numbered,
      "```",
    ].join("\n");
    const result = await completeGeminiText(
      { store: this.deps.store, server: this.deps.server, log: this.deps.log },
      prompt,
      {
        configKey: "editor.model",
        system: "You are a strict code reviewer. Reply with JSON only.",
      },
    );
    return parseReviewFindings(result.text)
      .map((finding) => ({ ...finding, line: finding.line }))
      .filter((finding) => finding.line <= document.lineCount)
      .slice(0, 25);
  }

  async reviewCode(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showWarningMessage("Gemini Web: open a file to review.");
      return;
    }
    const document = editor.document;
    if (document.uri.scheme !== "file" && document.uri.scheme !== "untitled") return;
    let range: vscode.Range;
    if (!editor.selection.isEmpty) {
      range = new vscode.Range(editor.selection.start.line, 0, editor.selection.end.line, document.lineAt(editor.selection.end.line).text.length);
    } else {
      range = new vscode.Range(0, 0, document.lineCount - 1, document.lineAt(document.lineCount - 1).text.length);
    }
    const text = document.getText(range);
    if (!text.trim()) {
      void vscode.window.showInformationMessage("Gemini Web: nothing to review.");
      return;
    }
    if (text.length > 40_000) {
      void vscode.window.showWarningMessage(
        "Gemini Web: selection is too large for review. Select a smaller range (up to ~40,000 characters).",
      );
      return;
    }
    this.clearFile(document.uri);
    try {
      const findings = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Gemini Web: reviewing code…",
          cancellable: false,
        },
        () => this.requestFindings(document, range, text),
      );
      for (const finding of findings) this.addThread(document.uri, document, finding);
      if (findings.length === 0) {
        void vscode.window.showInformationMessage("Gemini Web review: no issues found.");
      } else {
        void vscode.window.showInformationMessage(
          `Gemini Web review added ${findings.length} comment(s) to ${vscode.workspace.asRelativePath(document.uri, false)}.`,
        );
      }
      await vscode.window.showTextDocument(document, { preview: true });
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Gemini Web review failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async reviewChanges(): Promise<void> {
    const root = await findGitRoot();
    if (!root) {
      void vscode.window.showWarningMessage("Gemini Web: no git repository in this workspace.");
      return;
    }
    const diff = await getWorkingDiff(root, 8_000);
    if (!diff.trim()) {
      void vscode.window.showInformationMessage("Gemini Web: no uncommitted changes to review.");
      return;
    }
    const prompt = [
      "Review the following uncommitted git diff for bugs, regressions, security issues and important maintainability problems.",
      "Do not report style nits. Return ONLY a JSON array. Each item:",
      '{"file": "<path relative to repo root>", "line": <1-based line number in the NEW file>, "endLine": <optional>, "severity": "error"|"warning"|"info", "message": "<concise finding>", "suggestion": "<optional concrete fix>"}',
      "Only reference line numbers that exist in the changed/new file. If there are no issues return [].",
      "",
      diff,
    ].join("\n");
    try {
      const raw = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Gemini Web: reviewing uncommitted changes…",
          cancellable: false,
        },
        async () => {
          const result = await completeGeminiText(
            { store: this.deps.store, server: this.deps.server, log: this.deps.log },
            prompt,
            {
              configKey: "editor.model",
              system: "You are a strict code reviewer. Reply with JSON only.",
            },
          );
          return result.text;
        },
      );
      const findings = parseFileFindings(raw);
      this.clearAll();
      let added = 0;
      for (const finding of findings.slice(0, 25)) {
        const absolute = path.resolve(root, finding.file);
        const rel = path.relative(root, absolute);
        if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
        try {
          const document = await vscode.workspace.openTextDocument(vscode.Uri.file(absolute));
          this.addThread(document.uri, document, finding);
          added += 1;
        } catch {
          // File may have been deleted or renamed in the working tree.
        }
      }
      if (added === 0) {
        const doc = await vscode.workspace.openTextDocument({
          language: "markdown",
          content: `# Gemini Web review of changes\n\n${
            findings.length > 0
              ? findings
                  .map((finding) => `- **${finding.file}:${finding.line}** (${finding.severity}): ${finding.message}`)
                  .join("\n")
              : "No issues found in the uncommitted changes."
          }\n`,
        });
        await vscode.window.showTextDocument(doc, { preview: true });
        return;
      }
      void vscode.window.showInformationMessage(
        `Gemini Web review added ${added} comment(s) to the changed files.`,
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Gemini Web change review failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async applyFix(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    let document: vscode.TextDocument;
    try {
      document = await vscode.workspace.openTextDocument(entry.uri);
    } catch {
      return;
    }
    const instruction = `Fix this code review issue: ${entry.finding.message}${
      entry.finding.suggestion ? `\nSuggested change: ${entry.finding.suggestion}` : ""
    }`;
    await vscode.window.showTextDocument(document, { preview: true });
    await runEditorEdit(this.deps, document, entry.range, instruction, { label: "review fix" });
  }

  private dismiss(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.thread.dispose();
    this.entries.delete(id);
    const key = entry.uri.toString();
    this.byFile.get(key)?.delete(id);
  }
}
