import * as path from "node:path";
import * as vscode from "vscode";
import { stripMarkdownFence } from "@gemini-vscode/core";
import { completeGeminiText } from "./provider.js";
import type { PendingEditManager } from "./pendingEdits.js";
import type { SessionStore } from "./store.js";
import type { LocalServer } from "./server.js";

export interface EditorDeps {
  store: SessionStore;
  server: LocalServer;
  log: (message: string) => void;
  pending: PendingEditManager;
}

export interface SelectionArgs {
  uri?: string;
  startLine?: number;
  startCharacter?: number;
  endLine?: number;
  endCharacter?: number;
  instruction?: string;
  message?: string;
}

function logDeps(deps: EditorDeps): { store: SessionStore; server: LocalServer; log: (message: string) => void } {
  return { store: deps.store, server: deps.server, log: deps.log };
}

/** Find the range to operate on: explicit selection, supplied args, or the enclosing block/line. */
export function targetRange(
  document: vscode.TextDocument,
  editor: vscode.TextEditor | undefined,
  args?: SelectionArgs,
): vscode.Range {
  if (
    args &&
    typeof args.startLine === "number" &&
    typeof args.endLine === "number"
  ) {
    const start = new vscode.Position(
      Math.max(0, Math.min(document.lineCount - 1, Math.floor(args.startLine))),
      Math.max(0, Math.floor(args.startCharacter ?? 0)),
    );
    const end = new vscode.Position(
      Math.max(0, Math.min(document.lineCount - 1, Math.floor(args.endLine))),
      Math.max(0, Math.floor(args.endCharacter ?? document.lineAt(Math.max(0, Math.min(document.lineCount - 1, Math.floor(args.endLine)))).text.length)),
    );
    return new vscode.Range(start, end);
  }
  if (editor && !editor.selection.isEmpty) return new vscode.Range(editor.selection.start, editor.selection.end);
  // No selection: use the enclosing brace block (or Python indented block) around the cursor.
  const position = editor?.selection.active ?? new vscode.Position(0, 0);
  return enclosingBlockRange(document, position);
}

function enclosingBlockRange(document: vscode.TextDocument, position: vscode.Position): vscode.Range {
  const text = document.getText();
  const offset = document.offsetAt(position);
  if (!text.trim()) return new vscode.Range(position, position);
  if (document.languageId === "python") {
    const lines = document.getText().split(/\r?\n/);
    let start = position.line;
    while (start > 0 && (lines[start]!.startsWith(" ") || lines[start]!.startsWith("\t") || lines[start]!.trim() === "")) {
      start -= 1;
    }
    let end = start + 1;
    while (
      end < lines.length &&
      (lines[end]!.startsWith(" ") || lines[end]!.startsWith("\t") || lines[end]!.trim() === "")
    ) {
      end += 1;
    }
    while (end > start + 1 && lines[end - 1]!.trim() === "") end -= 1;
    return new vscode.Range(new vscode.Position(start, 0), new vscode.Position(Math.max(start, end - 1), lines[Math.max(start, end - 1)]!.length));
  }
  const open = text.lastIndexOf("{", offset);
  if (open >= 0) {
    let depth = 0;
    let end = -1;
    for (let index = open; index < text.length; index += 1) {
      const char = text[index];
      if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          end = index + 1;
          break;
        }
      }
    }
    if (end > open && offset <= end) {
      const startPos = document.positionAt(open);
      const endPos = document.positionAt(end);
      // Include the line declaring the block when it is on the previous line.
      let startLine = startPos.line;
      if (document.lineAt(startLine).text.slice(0, startPos.character).trim() === "" && startLine > 0) {
        startLine -= 1;
      }
      return new vscode.Range(new vscode.Position(startLine, 0), endPos);
    }
  }
  const line = Math.max(0, Math.min(document.lineCount - 1, position.line));
  return new vscode.Range(new vscode.Position(line, 0), new vscode.Position(line, document.lineAt(line).text.length));
}

async function activeEditorAndArgs(args?: SelectionArgs): Promise<{ editor?: vscode.TextEditor; document: vscode.TextDocument; range: vscode.Range } | undefined> {
  if (args?.uri) {
    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(args.uri));
      return { document, range: targetRange(document, undefined, args) };
    } catch {
      return undefined;
    }
  }
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showWarningMessage("Gemini Web: open a text editor first.");
    return undefined;
  }
  return { editor, document: editor.document, range: targetRange(editor.document, editor, args) };
}

const MAX_EDITOR_CODE_CHARS = 16_000;

function codeBlock(language: string, code: string): string {
  return `\`\`\`${language}\n${code}\n\`\`\``;
}

function extractReplacement(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /```[^\n]*\n([\s\S]*?)(?:```|$)/.exec(trimmed);
  if (fenced) return fenced[1]!.replace(/\s+$/, "");
  return stripMarkdownFence(raw).replace(/\s+$/, "");
}

/** Ask Gemini for a replacement of a document range and stage it for Keep/Undo review. */
export async function runEditorEdit(
  deps: EditorDeps,
  document: vscode.TextDocument,
  range: vscode.Range,
  instruction: string,
  options: { label?: string; notify?: boolean } = {},
): Promise<boolean> {
  const selected = document.getText(range);
  if (!selected.trim() && range.isEmpty) {
    void vscode.window.showWarningMessage("Gemini Web: nothing is selected to edit.");
    return false;
  }
  if (selected.length > MAX_EDITOR_CODE_CHARS) {
    void vscode.window.showWarningMessage(
      `Gemini Web: selection is too large to edit (${selected.length} chars; up to ~${MAX_EDITOR_CODE_CHARS.toLocaleString()} allowed). Select a smaller range.`,
    );
    return false;
  }
  const rel = vscode.workspace.asRelativePath(document.uri, false) || "untitled";
  const prompt = [
    `Edit the following code from ${rel} (${document.languageId}).`,
    `Instruction: ${instruction}`,
    "Return ONLY the complete replacement for the code below. No markdown fences, no explanations.",
    "Preserve unrelated code, indentation and style.",
    "",
    codeBlock(document.languageId, selected),
  ].join("\n");
  const abort = new AbortController();
  let text = "";
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Gemini Web: editing code…",
        cancellable: true,
      },
      async (_progress, token) => {
        const sub = token.onCancellationRequested(() => abort.abort());
        try {
          const result = await completeGeminiText(logDeps(deps), prompt, {
            configKey: "editor.model",
            system:
              "You are a precise code editor. Return only the replacement code, with no markdown fences or commentary.",
            signal: abort.signal,
          });
          text = result.text;
        } finally {
          sub.dispose();
        }
      },
    );
  } catch (error) {
    if (!abort.signal.aborted) {
      void vscode.window.showErrorMessage(
        `Gemini Web edit failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return false;
  }
  const replacement = extractReplacement(text);
  if (!replacement.trim()) {
    void vscode.window.showWarningMessage("Gemini Web returned an empty edit.");
    return false;
  }
  const full = document.getText();
  const startOffset = document.offsetAt(range.start);
  const endOffset = document.offsetAt(range.end);
  const proposed = `${full.slice(0, startOffset)}${replacement}${full.slice(endOffset)}`;
  await deps.pending.stage(document.uri, proposed, {
    label: options.label ?? `edit ${rel}`,
    notify: options.notify,
  });
  return true;
}

async function showTaskResult(
  deps: EditorDeps,
  title: string,
  instruction: string,
  document: vscode.TextDocument,
  range: vscode.Range,
): Promise<void> {
  const rawSelected = document.getText(range);
  if (!rawSelected.trim()) {
    void vscode.window.showWarningMessage("Gemini Web: nothing is selected.");
    return;
  }
  const selected =
    rawSelected.length > MAX_EDITOR_CODE_CHARS
      ? `${rawSelected.slice(0, MAX_EDITOR_CODE_CHARS)}\n… (selection truncated)`
      : rawSelected;
  const rel = vscode.workspace.asRelativePath(document.uri, false) || "untitled";
  const prompt = [
    `File: ${rel} (${document.languageId})`,
    instruction,
    "",
    codeBlock(document.languageId, selected),
  ].join("\n");
  const abort = new AbortController();
  try {
    const answer = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Gemini Web: ${title}…`,
        cancellable: true,
      },
      async (_progress, token) => {
        const sub = token.onCancellationRequested(() => abort.abort());
        try {
          const result = await completeGeminiText(logDeps(deps), prompt, {
            configKey: "editor.model",
            signal: abort.signal,
          });
          return result.text.trim();
        } finally {
          sub.dispose();
        }
      },
    );
    if (!answer) {
      void vscode.window.showInformationMessage("Gemini Web returned an empty answer.");
      return;
    }
    const doc = await vscode.workspace.openTextDocument({
      language: "markdown",
      content: `# ${title} — ${rel}\n\n${answer}\n`,
    });
    await vscode.window.showTextDocument(doc, { preview: true });
  } catch (error) {
    if (!abort.signal.aborted) {
      void vscode.window.showErrorMessage(
        `Gemini Web failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

async function promptInstruction(title: string, prompt: string): Promise<string | undefined> {
  return vscode.window.showInputBox({ title, prompt, ignoreFocusOut: true });
}

export function registerEditorCommands(deps: EditorDeps): vscode.Disposable[] {
  const disposables: vscode.Disposable[] = [];
  const registerCommand = (id: string, handler: (...args: any[]) => Promise<void> | void): void => {
    disposables.push(vscode.commands.registerCommand(id, handler));
  };

  registerCommand("geminiWeb.editCode", async (args?: SelectionArgs) => {
    const target = await activeEditorAndArgs(args);
    if (!target) return;
    const provided = args?.instruction?.trim();
    const instruction =
      provided ||
      (await promptInstruction(
        "Gemini: Edit code",
        "Describe the change you want for the selection or enclosing block",
      ));
    if (!instruction) return;
    await runEditorEdit(deps, target.document, target.range, instruction);
  });

  registerCommand("geminiWeb.explainCode", async (args?: SelectionArgs) => {
    const target = await activeEditorAndArgs(args);
    if (!target) return;
    await showTaskResult(
      deps,
      "Explain code",
      "Explain what this code does, its inputs/outputs, and anything subtle. Be concise and concrete.",
      target.document,
      target.range,
    );
  });

  registerCommand("geminiWeb.askAboutCode", async (args?: SelectionArgs) => {
    const target = await activeEditorAndArgs(args);
    if (!target) return;
    const question =
      args?.instruction?.trim() ||
      (await promptInstruction("Gemini: Ask about this code", "What do you want to know?"));
    if (!question) return;
    await showTaskResult(deps, "Ask about code", `Answer this question about the code: ${question}`, target.document, target.range);
  });

  registerCommand("geminiWeb.fixCode", async (args?: SelectionArgs) => {
    const target = await activeEditorAndArgs(args);
    if (!target) return;
    await runEditorEdit(
      deps,
      target.document,
      target.range,
      args?.instruction?.trim() ||
        "Fix bugs, errors and clear mistakes in this code. Keep the intended behavior and style; change only what is needed.",
      { label: "fix code" },
    );
  });

  registerCommand("geminiWeb.documentCode", async (args?: SelectionArgs) => {
    const target = await activeEditorAndArgs(args);
    if (!target) return;
    await runEditorEdit(
      deps,
      target.document,
      target.range,
      "Add concise documentation comments for this code in the project's existing style. Do not change its behavior.",
      { label: "document code" },
    );
  });

  registerCommand("geminiWeb.generateTests", async (args?: SelectionArgs) => {
    const target = await activeEditorAndArgs(args);
    if (!target) return;
    await showTaskResult(
      deps,
      "Generate tests",
      "Write thorough unit tests for this code using the project's likely test framework. Explain briefly how to add them.",
      target.document,
      target.range,
    );
  });

  registerCommand("geminiWeb.fixProblem", async (args?: SelectionArgs) => {
    const target = await activeEditorAndArgs(args);
    if (!target) return;
    const message = args?.message?.trim() || "Fix the reported problem in this code.";
    await runEditorEdit(deps, target.document, target.range, message, { label: "fix problem" });
  });

  registerCommand("geminiWeb.fixAllProblems", async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showWarningMessage("Gemini Web: open a file first.");
      return;
    }
    const document = editor.document;
    if (document.uri.scheme !== "file") {
      void vscode.window.showWarningMessage("Gemini Web: save this file in the workspace first.");
      return;
    }
    const diagnostics = vscode.languages
      .getDiagnostics(document.uri)
      .filter(
        (diagnostic) =>
          diagnostic.severity === vscode.DiagnosticSeverity.Error ||
          diagnostic.severity === vscode.DiagnosticSeverity.Warning,
      );
    if (diagnostics.length === 0) {
      void vscode.window.showInformationMessage("Gemini Web: no errors or warnings in this file.");
      return;
    }
    const rel = vscode.workspace.asRelativePath(document.uri, false);
    const text = document.getText();
    if (text.length > MAX_EDITOR_CODE_CHARS) {
      void vscode.window.showWarningMessage(
        `Gemini Web: ${rel} is too large for whole-file repair (${text.length} chars; up to ~${MAX_EDITOR_CODE_CHARS.toLocaleString()} allowed). Select a smaller range and use Fix code.`,
      );
      return;
    }
    const numbered = text.split(/\r?\n/).map((line, index) => `${index + 1}: ${line}`).join("\n");
    const problemList = diagnostics
      .slice(0, 25)
      .map(
        (diagnostic) =>
          `- line ${diagnostic.range.start.line + 1}: ${diagnostic.message}${diagnostic.source ? ` [${diagnostic.source}]` : ""}`,
      )
      .join("\n");
    const prompt = [
      `Fix all errors and warnings below in ${rel} (${document.languageId}).`,
      "Return ONLY the complete corrected file content, no markdown fences, no explanations.",
      "Keep unrelated code and formatting unchanged.",
      "",
      "Problems:",
      problemList,
      "",
      "File:",
      contactSheet(languageId(document), numbered),
    ].join("\n");
    const abort = new AbortController();
    let answer = "";
    try {
      answer = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Gemini Web: fixing ${diagnostics.length} problem(s) in ${rel}…`,
          cancellable: true,
        },
        async (_progress, token) => {
          const sub = token.onCancellationRequested(() => abort.abort());
          try {
            const result = await completeGeminiText(logDeps(deps), prompt, {
              configKey: "editor.model",
              system:
                "You are a precise code fixer. Return only the complete corrected file, no markdown fences or commentary.",
              signal: abort.signal,
            });
            return result.text;
          } finally {
            sub.dispose();
          }
        },
      );
    } catch (error) {
      if (!abort.signal.aborted) {
        void vscode.window.showErrorMessage(
          `Gemini Web fix failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return;
    }
    const replacement = extractReplacement(answer);
    if (!replacement.trim()) {
      void vscode.window.showWarningMessage("Gemini Web returned an empty fix.");
      return;
    }
    await deps.pending.stage(document.uri, replacement, {
      label: `fix ${diagnostics.length} problem(s) in ${rel}`,
    });
  });

  return disposables;
}

function languageId(document: vscode.TextDocument): string {
  return document.languageId;
}

function contactSheet(_language: string, numbered: string): string {
  return numbered;
}

/** Lightbulb code actions for selections and diagnostics. */
export function registerEditorCodeActions(deps: EditorDeps): vscode.Disposable[] {
  const code = vscode.languages.registerCodeActionsProvider(
    [{ scheme: "file" }, { scheme: "untitled" }],
    {
      provideCodeActions(document, range, context) {
        if (!vscode.workspace.getConfiguration("geminiWeb").get<boolean>("editor.codeActions", true)) {
          return [];
        }
        const actions: vscode.CodeAction[] = [];
        const args: SelectionArgs = {
          uri: document.uri.toString(),
          startLine: range.start.line,
          startCharacter: range.start.character,
          endLine: range.end.line,
          endCharacter: range.end.character,
        };
        const add = (title: string, command: string, commandArgs: SelectionArgs, kind: vscode.CodeActionKind): void => {
          const action = new vscode.CodeAction(title, kind);
          action.command = { title, command, arguments: [commandArgs] };
          actions.push(action);
        };
        if (context.diagnostics.length > 0) {
          for (const diagnostic of context.diagnostics.slice(0, 5)) {
            const line = diagnostic.range.start.line;
            const endLine = Math.max(diagnostic.range.end.line, line);
            add(
              `Gemini: Fix "${diagnostic.message.slice(0, 60)}"`,
              "geminiWeb.fixProblem",
              {
                uri: document.uri.toString(),
                startLine: line,
                startCharacter: 0,
                endLine,
                endCharacter: document.lineAt(endLine).text.length,
                instruction: `Fix this diagnostic: ${diagnostic.message}`,
                message: diagnostic.message,
              },
              vscode.CodeActionKind.QuickFix,
            );
          }
        }
        if (document.getText(range).trim()) {
          add("Gemini: Edit selection…", "geminiWeb.editCode", args, vscode.CodeActionKind.RefactorRewrite);
          add("Gemini: Explain", "geminiWeb.explainCode", args, vscode.CodeActionKind.RefactorRewrite);
          add("Gemini: Fix", "geminiWeb.fixCode", args, vscode.CodeActionKind.RefactorRewrite);
          add("Gemini: Document", "geminiWeb.documentCode", args, vscode.CodeActionKind.RefactorRewrite);
          add("Gemini: Generate tests", "geminiWeb.generateTests", args, vscode.CodeActionKind.RefactorRewrite);
          add("Gemini: Ask about this code…", "geminiWeb.askAboutCode", args, vscode.CodeActionKind.RefactorRewrite);
        } else if (range.isEmpty) {
          add("Gemini: Edit code…", "geminiWeb.editCode", args, vscode.CodeActionKind.RefactorRewrite);
        }
        return actions;
      },
    },
    { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix, vscode.CodeActionKind.RefactorRewrite] },
  );
  void deps;
  return [code];
}

export function editorFileTitle(uri: vscode.Uri): string {
  return path.basename(uri.fsPath);
}
