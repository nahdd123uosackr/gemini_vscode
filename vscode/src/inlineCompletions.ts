import * as path from "node:path";
import * as vscode from "vscode";
import { cleanCompletionText } from "@gemini-vscode/core";
import { completeGeminiText } from "./provider.js";
import type { SessionStore } from "./store.js";
import type { LocalServer } from "./server.js";

export interface InlineDeps {
  store: SessionStore;
  server: LocalServer;
  log: (message: string) => void;
}

function sleep(ms: number, token: vscode.CancellationToken): Promise<boolean> {
  return new Promise((resolve) => {
    if (token.isCancellationRequested || ms <= 0) {
      resolve(!token.isCancellationRequested);
      return;
    }
    const timer = setTimeout(() => {
      listener.dispose();
      resolve(true);
    }, ms);
    const listener = token.onCancellationRequested(() => {
      clearTimeout(timer);
      listener.dispose();
      resolve(false);
    });
  });
}

/**
 * Ghost-text completions backed by the active Gemini session. Off by default
 * because every automatic suggestion consumes web quota.
 */
export class GeminiInlineCompletionProvider
  implements vscode.InlineCompletionItemProvider, vscode.Disposable
{
  private disposed = false;

  constructor(private readonly deps: InlineDeps) {}

  dispose(): void {
    this.disposed = true;
  }

  async provideInlineCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.InlineCompletionContext,
    token: vscode.CancellationToken,
  ): Promise<vscode.InlineCompletionItem[]> {
    if (this.disposed) return [];
    const config = vscode.workspace.getConfiguration("geminiWeb");
    if (!config.get<boolean>("inlineCompletions.enabled", false)) return [];
    if (document.uri.scheme !== "file" && document.uri.scheme !== "untitled") return [];
    const triggerMode = config.get<string>("inlineCompletions.triggerMode", "automatic");
    if (triggerMode === "manual" && context.triggerKind === vscode.InlineCompletionTriggerKind.Automatic) {
      return [];
    }
    const disabled =
      config.get<string[]>("inlineCompletions.disabledLanguages", ["scminput", "plaintext"]) ?? [];
    if (disabled.includes(document.languageId)) return [];
    if (document.lineAt(position.line).text.trim().length === 0 && triggerMode === "automatic") {
      // Avoid calling the model on every new empty line.
      return [];
    }
    const debounceMs = Math.max(0, Math.min(config.get<number>("inlineCompletions.debounceMs", 350), 2_000));
    if (!(await sleep(debounceMs, token))) return [];
    if (document.isClosed) return [];
    const version = document.version;
    const maxLines = Math.max(1, Math.min(config.get<number>("inlineCompletions.maxLines", 6), 20));
    const timeoutMs = Math.max(1_000, Math.min(config.get<number>("inlineCompletions.timeoutMs", 8_000), 30_000));
    const offset = document.offsetAt(position);
    const full = document.getText();
    const before = full.slice(Math.max(0, offset - 6_000), offset);
    const after = full.slice(offset, Math.min(full.length, offset + 2_000));
    const rel = vscode.workspace.asRelativePath(document.uri, false);
    const prompt = [
      "Complete the code at <CURSOR> in the following file.",
      "Return ONLY the text that should be inserted at <CURSOR>. No markdown fences, no explanations, no repetition of text already before or after the cursor.",
      `Use at most ${maxLines} line(s) and match the surrounding indentation.`,
      "",
      `File: ${rel} (${document.languageId})`,
      "```" + document.languageId,
      before + "<CURSOR>" + after,
      "```",
    ].join("\n");
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    const cancelSub = token.onCancellationRequested(() => abort.abort());
    try {
      const result = await completeGeminiText(this.deps, prompt, {
        configKey: "inlineCompletions.model",
        system:
          "You are a precise code completion engine. Output only the continuation text, never markdown fences or prose.",
        signal: abort.signal,
      });
      if (token.isCancellationRequested || document.isClosed || document.version !== version) return [];
      const cleaned = cleanCompletionText(result.text, maxLines);
      if (!cleaned || !cleaned.trim()) return [];
      return [
        new vscode.InlineCompletionItem(
          cleaned,
          new vscode.Range(position, position),
        ),
      ];
    } catch (error) {
      if (!abort.signal.aborted) {
        this.deps.log(
          `Inline completion failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return [];
    } finally {
      clearTimeout(timer);
      cancelSub.dispose();
    }
  }
}

export async function toggleInlineCompletions(): Promise<void> {
  const config = vscode.workspace.getConfiguration("geminiWeb");
  const current = config.get<boolean>("inlineCompletions.enabled", false);
  await config.update("inlineCompletions.enabled", !current, vscode.ConfigurationTarget.Global);
  void vscode.window.showInformationMessage(
    `Gemini inline completions ${!current ? "enabled" : "disabled"}.`,
  );
}
