import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";

export interface LogEntry {
  at: number;
  deep: boolean;
  message: string;
}

/** Keep secrets out of logs even in deep debug mode. */
export function redactSecrets(text: string): string {
  return text
    .replace(/__Secure-[A-Za-z0-9_-]+=[^;\s]+/g, "__Secure-<redacted>")
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, "<JWT redacted>")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "<API key redacted>")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer <redacted>")
    .replace(/([?&](?:at|access_token|key|token)=)[^&\s]+/gi, "$1<redacted>");
}

const MAX_ENTRIES = 4_000;
const MAX_CHARS = 1_500_000;

/**
 * Output channel plus in-memory log buffer with deep debug, export and clear.
 * Normal mode keeps the usual concise diagnostics; deep mode also accepts
 * detailed traces and redacts secrets before storing.
 */
export class Logger {
  private readonly entries: LogEntry[] = [];
  private chars = 0;

  constructor(private readonly output: vscode.OutputChannel) {}

  get deepEnabled(): boolean {
    return vscode.workspace.getConfiguration("geminiWeb").get<boolean>("debug.deep", false);
  }

  log(message: string, deep = false): void {
    if (deep && !this.deepEnabled) return;
    const safe = redactSecrets(message);
    const now = Date.now();
    this.entries.push({ at: now, deep, message: safe });
    this.chars += safe.length;
    while (this.entries.length > MAX_ENTRIES || this.chars > MAX_CHARS) {
      const removed = this.entries.shift();
      if (!removed) break;
      this.chars -= removed.message.length;
    }
    const time = new Date(now).toLocaleTimeString("en-GB", { hour12: false });
    this.output.appendLine(`[${time}]${deep ? " [deep]" : ""} ${safe}`);
  }

  deep(message: string): void {
    this.log(message, true);
  }

  show(): void {
    this.output.show(true);
  }

  clear(): void {
    this.entries.length = 0;
    this.chars = 0;
    this.output.clear();
  }

  snapshot(): readonly LogEntry[] {
    return this.entries;
  }

  async exportTo(pathOrUri?: vscode.Uri): Promise<void> {
    let target = pathOrUri;
    if (!target) {
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      target = await vscode.window.showSaveDialog({
        title: "Export Gemini Web log",
        defaultUri: vscode.Uri.file(path.join(folder, `gemini-web-log-${stamp}.txt`)),
        filters: { Text: ["txt", "log"] },
      });
      if (!target) return;
    }
    const header = [
      "Gemini Web for VS Code diagnostics",
      `Exported: ${new Date().toISOString()}`,
      `Version: ${vscode.extensions.getExtension("nahdd123uosackr.gemini-web-vscode")?.packageJSON?.version ?? "unknown"}`,
      `Platform: ${process.platform} ${process.arch}, VS Code ${vscode.version}`,
      `Deep debug: ${this.deepEnabled ? "on" : "off"}`,
      `Entries: ${this.entries.length}`,
      "",
    ].join("\n");
    const body = this.entries
      .map((entry) => `${new Date(entry.at).toISOString()}${entry.deep ? " [deep]" : ""} ${entry.message}`)
      .join("\n");
    await fs.promises.writeFile(target.fsPath, `${header}${body}\n`, "utf8");
    void vscode.window.showInformationMessage(`Gemini Web log exported to ${target.fsPath}.`);
  }

  dispose(): void {
    this.output.dispose();
  }
}
