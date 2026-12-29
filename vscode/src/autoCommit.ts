import * as vscode from "vscode";
import { cleanCommitMessage, isConventionalCommit, stripMarkdownFence } from "@gemini-vscode/core";
import {
  commitSelectedFiles,
  findGitRoot,
  getGitStatus,
  getRecentCommitSubjects,
  getWorkingDiff,
  undoCommit,
} from "./git.js";
import { completeGeminiText } from "./provider.js";
import type { PendingEditManager } from "./pendingEdits.js";
import type { SessionStore } from "./store.js";
import type { LocalServer } from "./server.js";

export interface AutoCommitDeps {
  store: SessionStore;
  server: LocalServer;
  log: (message: string) => void;
  pending: PendingEditManager;
  state: vscode.Memento;
}

interface LastAutoCommit {
  root: string;
  hash: string;
  message: string;
  files: string[];
  at: number;
}

interface Decision {
  commit: boolean;
  message: string;
}

function parseDecision(raw: string): Decision | undefined {
  const cleaned = stripMarkdownFence(raw);
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(cleaned.slice(start, end + 1)) as {
        commit?: unknown;
        message?: unknown;
      };
      return {
        commit: parsed.commit === true,
        message: typeof parsed.message === "string" ? parsed.message : "",
      };
    } catch {
      // fall through to plain-text parsing
    }
  }
  if (/^\s*(?:skip|no|wip|not ready)\b/i.test(cleaned)) return { commit: false, message: "" };
  return undefined;
}

/** Idle-based auto-commit with confirm/auto modes and undo. Never pushes. */
export class AutoCommitManager implements vscode.Disposable {
  private readonly statusBar: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastActivityAt = Date.now();
  private running = false;
  private stateLabel = "idle";
  private lastFingerprint = "";
  private readonly watcher: vscode.FileSystemWatcher;
  private disposed = false;

  constructor(private readonly deps: AutoCommitDeps) {
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
    this.statusBar.command = "geminiWeb.autoCommitMenu";
    this.disposables.push(this.statusBar);
    this.watcher = vscode.workspace.createFileSystemWatcher("**/*");
    this.disposables.push(
      this.watcher,
      this.watcher.onDidChange(() => this.touch()),
      this.watcher.onDidCreate(() => this.touch()),
      this.watcher.onDidDelete(() => this.touch()),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.document.uri.scheme === "file") this.touch();
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.uri.scheme === "file") this.touch();
      }),
      vscode.languages.onDidChangeDiagnostics(() => this.touch()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("geminiWeb.autoCommit")) this.reschedule();
      }),
      vscode.commands.registerCommand("geminiWeb.toggleAutoCommit", () => this.toggle()),
      vscode.commands.registerCommand("geminiWeb.autoCommitNow", () => this.checkNow(true)),
      vscode.commands.registerCommand("geminiWeb.undoAutoCommit", () => this.undoLast()),
      vscode.commands.registerCommand("geminiWeb.autoCommitMenu", () => this.showMenu()),
    );
    this.reschedule();
  }

  private get config(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration("geminiWeb");
  }

  private get enabled(): boolean {
    return this.config.get<boolean>("autoCommit.enabled", false);
  }

  private get mode(): "auto" | "confirm" {
    return this.config.get<"auto" | "confirm">("autoCommit.mode", "auto");
  }

  private get idleMs(): number {
    const seconds = this.config.get<number>("autoCommit.idleSeconds", 120);
    return Math.max(20, Math.min(3600, seconds)) * 1000;
  }

  private get minIntervalMs(): number {
    return Math.max(0, this.config.get<number>("autoCommit.minIntervalMinutes", 5)) * 60_000;
  }

  private updateStatus(): void {
    if (!this.enabled) {
      this.statusBar.hide();
      return;
    }
    this.statusBar.text = `$(git-commit) Auto: ${this.stateLabel}`;
    const md = new vscode.MarkdownString();
    md.appendMarkdown("**Gemini Web auto-commit**\n\n");
    md.appendMarkdown(`- Mode: ${this.mode}\n`);
    md.appendMarkdown(`- Idle: ${Math.round(this.idleMs / 1000)}s\n`);
    md.appendMarkdown(`- State: ${this.stateLabel}\n\n`);
    md.appendMarkdown("Click for check now, undo and settings.");
    this.statusBar.tooltip = md;
    this.statusBar.show();
  }

  private setState(label: string): void {
    this.stateLabel = label;
    this.updateStatus();
  }

  private touch(): void {
    this.lastActivityAt = Date.now();
    if (this.enabled) this.reschedule();
  }

  private reschedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed || !this.enabled) {
      this.updateStatus();
      return;
    }
    this.updateStatus();
    const delayMs = Math.max(1_000, this.idleMs);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.checkNow(false);
    }, delayMs);
  }

  async toggle(): Promise<void> {
    const next = !this.enabled;
    await this.config.update("autoCommit.enabled", next, vscode.ConfigurationTarget.Workspace);
    void vscode.window.showInformationMessage(
      `Gemini Web auto-commit ${next ? "enabled" : "disabled"} for this workspace.`,
    );
    this.reschedule();
  }

  private lastAutoCommit(): LastAutoCommit | undefined {
    return this.deps.state.get<LastAutoCommit>("geminiWeb.lastAutoCommit");
  }

  private updateLastAutoCommit(value: LastAutoCommit | undefined): void {
    void this.deps.state.update("geminiWeb.lastAutoCommit", value);
  }

  private async showMenu(): Promise<void> {
    const picks: Array<vscode.QuickPickItem & { action: string }> = [
      { label: "$(play) Check now", action: "now" },
      { label: "$(discard) Undo last auto-commit", action: "undo" },
      { label: this.enabled ? "$(circle-slash) Turn auto-commit off" : "$(check) Turn auto-commit on", action: "toggle" },
      { label: "$(gear) Open auto-commit settings", action: "settings" },
    ];
    const picked = await vscode.window.showQuickPick(picks, { title: "Gemini Web auto-commit" });
    if (!picked) return;
    if (picked.action === "now") await this.checkNow(true);
    else if (picked.action === "undo") await this.undoLast();
    else if (picked.action === "toggle") await this.toggle();
    else if (picked.action === "settings") {
      await vscode.commands.executeCommand("workbench.action.openSettings", "geminiWeb.autoCommit");
    }
  }

  async undoLast(): Promise<void> {
    const last = this.lastAutoCommit();
    if (!last) {
      void vscode.window.showInformationMessage("Gemini Web: no auto-commit is recorded for this workspace.");
      return;
    }
    try {
      await undoCommit(last.root, last.hash);
      this.updateLastAutoCommit(undefined);
      this.deps.log(`Auto-commit ${last.hash} undone.`);
      void vscode.window.showInformationMessage(
        `Undid auto-commit ${last.hash}: changes are back in your working tree (uncommitted).`,
      );
    } catch (error) {
      void vscode.window.showWarningMessage(
        `Could not undo auto-commit: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async checkNow(manual: boolean): Promise<void> {
    if (this.running) return;
    if (!manual && !this.enabled) return;
    this.running = true;
    try {
      if (!manual && this.enabled) {
        const last = this.lastAutoCommit();
        if (last && this.minIntervalMs > 0 && Date.now() - last.at < this.minIntervalMs) {
          this.setState("waiting (interval)");
          this.reschedule();
          return;
        }
      }
      this.setState("checking");
      const root = await findGitRoot();
      if (!root) {
        this.setState("no git");
        return;
      }
      if (!manual) {
        if (vscode.workspace.textDocuments.some((doc) => doc.isDirty && doc.uri.scheme === "file")) {
          this.setState("waiting (unsaved)");
          return;
        }
        if (this.deps.pending.count > 0) {
          this.setState("waiting (review)");
          return;
        }
      }
      const status = await getGitStatus(root);
      if (status.detached || status.merging || status.rebasing || status.cherryPicking) {
        this.setState("waiting (git state)");
        return;
      }
      if (status.changed.length === 0) {
        this.setState("clean");
        return;
      }
      if (status.changed.length > 150) {
        this.setState("waiting (too many files)");
        return;
      }
      if (this.config.get<boolean>("autoCommit.waitForErrors", true)) {
        for (const file of status.changed) {
          const uri = vscode.Uri.file(`${root}/${file.path}`);
          const hasError = vscode.languages
            .getDiagnostics(uri)
            .some((diagnostic) => diagnostic.severity === vscode.DiagnosticSeverity.Error);
          if (hasError) {
            this.setState("waiting (errors)");
            return;
          }
        }
      }
      const diff = await getWorkingDiff(root, 50_000);
      if (!diff.trim()) {
        this.setState("clean");
        return;
      }
      const fingerprint = `${status.changed.map((file) => `${file.status}${file.path}`).join("|")}:${diff.length}`;
      if (!manual && fingerprint === this.lastFingerprint) {
        this.setState("waiting (not ready)");
        return;
      }
      this.lastFingerprint = fingerprint;
      const subjects = await getRecentCommitSubjects(root, 30);
      const prompt = [
        "Decide whether these uncommitted changes form a finished unit worth committing now, or are still work in progress.",
        "Commit finished fixes, docs, refactors or complete steps of a feature; do not commit incomplete work or mixed unfinished experiments.",
        "Reply with JSON only:",
        '{"commit": true, "message": "Conventional Commits message with subject and optional body"} or {"commit": false}',
        "The message must start with feat/fix/docs/style/refactor/perf/test/build/ci/chore/revert, optionally followed by (scope) and a colon.",
        "",
        "Recent commit subjects:",
        subjects.length ? subjects.map((subject) => `- ${subject}`).join("\n") : "(none)",
        "",
        "Changes:",
        diff,
      ].join("\n");
      const result = await completeGeminiText(
        { store: this.deps.store, server: this.deps.server, log: this.deps.log },
        prompt,
        {
          configKey: "autoCommit.model",
          system: "You are a careful senior developer deciding whether to commit finished work. Reply with JSON only.",
        },
      );
      const decision = parseDecision(result.text);
      if (!decision || !decision.commit) {
        this.setState("waiting (not ready)");
        this.deps.log("Auto-commit: changes look like work in progress; waiting for further edits.");
        return;
      }
      const message = cleanCommitMessage(decision.message);
      if (!message || !isConventionalCommit(message)) {
        this.setState("waiting (bad message)");
        this.deps.log("Auto-commit: model message was not Conventional Commits; skipped.");
        return;
      }
      const files = status.changed.map((file) => file.path);
      if (this.mode === "confirm") {
        const firstLine = message.split(/\r?\n/, 1)[0];
        const picked = await vscode.window.showInformationMessage(
          `Commit ${files.length} changed file(s)?\n\n${firstLine}`,
          { modal: true, detail: `${message}\n\nFiles:\n${files.slice(0, 30).join("\n")}${files.length > 30 ? "\n…" : ""}` },
          "Commit",
        );
        if (picked !== "Commit") {
          this.setState("waiting (declined)");
          return;
        }
      }
      const committed = await commitSelectedFiles(root, message, files);
      const last: LastAutoCommit = {
        root,
        hash: committed.hash,
        message,
        files: committed.committed,
        at: Date.now(),
      };
      this.updateLastAutoCommit(last);
      this.deps.log(`Auto-committed ${committed.hash}: ${message.split(/\r?\n/, 1)[0]}`);
      this.setState("committed");
      void vscode.window
        .showInformationMessage(
          `Gemini auto-committed ${committed.committed.length} file(s) as ${committed.hash}: ${message.split(/\r?\n/, 1)[0]}`,
          "Undo",
          "Show",
        )
        .then((choice) => {
          if (choice === "Undo") void this.undoLast();
          else if (choice === "Show") void this.showLast();
        });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.setState("error");
      this.deps.log(`Auto-commit failed: ${message}`);
      if (manual || this.mode === "confirm") {
        void vscode.window.showWarningMessage(`Gemini auto-commit failed: ${message}`);
      }
    } finally {
      this.running = false;
      if (this.enabled && !this.disposed) this.reschedule();
    }
  }

  private async showLast(): Promise<void> {
    const last = this.lastAutoCommit();
    if (!last) return;
    const doc = await vscode.workspace.openTextDocument({
      language: "markdown",
      content: `# Last Gemini auto-commit\n\n- Hash: \`${last.hash}\`\n- Repository: ${last.root}\n- Time: ${new Date(last.at).toLocaleString()}\n\n## Message\n\n\`\`\`\n${last.message}\n\`\`\`\n\n## Files\n\n${last.files.map((file) => `- ${file}`).join("\n")}\n`,
    });
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    for (const item of this.disposables) item.dispose();
  }
}
