import * as path from "node:path";
import * as vscode from "vscode";

const REVIEW_SCHEME = "gemini-web-pending";

interface PendingEntry {
  id: string;
  uri: vscode.Uri;
  label: string;
  original: string | null;
  proposed: string | null;
  kind: "edit" | "create" | "delete";
  createdAt: number;
}

interface AppliedBatch {
  entries: Array<{
    uri: vscode.Uri;
    original: string | null;
    proposed: string | null;
    kind: "edit" | "create" | "delete";
  }>;
}

const SENSITIVE_RE = /(?:^|\/)(?:\.vscode|\.github|\.husky)\/|(?:^|\/)(?:\.env(?:\..*)?|package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.toml|go\.mod|pyproject\.toml)$/i;

function displayPath(uri: vscode.Uri): string {
  return vscode.workspace.asRelativePath(uri, false) || uri.fsPath;
}

function isSensitive(uri: vscode.Uri): boolean {
  return SENSITIVE_RE.test(displayPath(uri).replace(/\\/g, "/"));
}

/**
 * Own Keep/Undo review buffer. Edits are staged in memory, shown as a live
 * diff against the original document, and only written to the workspace when
 * the user keeps them. Deletions and new files are supported too.
 */
export class PendingEditManager implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly entries = new Map<string, PendingEntry>();
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangePending = this.emitter.event;
  private readonly contentEmitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.contentEmitter.event;
  private readonly disposables: vscode.Disposable[] = [];
  private lastBatch: AppliedBatch | undefined;
  private reviewIndex = 0;
  private counter = 0;

  constructor(private readonly log: (message: string) => void) {
    this.disposables.push(
      vscode.workspace.registerTextDocumentContentProvider(REVIEW_SCHEME, this),
    );
  }

  get count(): number {
    return this.entries.size;
  }

  list(): Array<{ id: string; uri: vscode.Uri; label: string; kind: PendingEntry["kind"] }> {
    return [...this.entries.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((entry) => ({ id: entry.id, uri: entry.uri, label: entry.label, kind: entry.kind }));
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const segments = uri.path.split("/").filter(Boolean);
    const id = segments[0] ?? "";
    const variant = segments[1] ?? "";
    const entry = this.entries.get(id);
    if (!entry) return "";
    if (variant === "original") return entry.original ?? "";
    if (variant === "proposed") return entry.proposed ?? "";
    return "";
  }

  private reviewUri(entry: PendingEntry, variant: "original" | "proposed"): vscode.Uri {
    const base = path.basename(entry.uri.fsPath);
    return vscode.Uri.from({
      scheme: REVIEW_SCHEME,
      path: `/${entry.id}/${variant}/${base}`,
    });
  }

  private async currentText(uri: vscode.Uri): Promise<string | null> {
    const open = vscode.workspace.textDocuments.find(
      (doc) => doc.uri.toString() === uri.toString() && !doc.isClosed,
    );
    if (open) return open.getText();
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      return Buffer.from(bytes).toString("utf8");
    } catch {
      return null;
    }
  }

  /** Stage a full-file replacement, new file (original null) or deletion (proposed null). */
  async stage(
    uri: vscode.Uri,
    proposed: string | null,
    options: { label?: string; notify?: boolean } = {},
  ): Promise<string> {
    const original = await this.currentText(uri);
    if (proposed === null && original === null) {
      throw new Error(`${displayPath(uri)} does not exist, so it cannot be deleted.`);
    }
    const kind: PendingEntry["kind"] =
      original === null ? "create" : proposed === null ? "delete" : "edit";
    let id = "";
    // Replace any earlier pending change for the same file so the diff always
    // compares against the real pre-agent content.
    for (const [existingId, existing] of this.entries) {
      if (existing.uri.toString() === uri.toString()) {
        this.entries.delete(existingId);
        id = existingId;
        break;
      }
    }
    if (!id) id = `edit-${Date.now()}-${++this.counter}`;
    const entry: PendingEntry = {
      id,
      uri,
      label: options.label?.trim() || `${kind} ${displayPath(uri)}`,
      original,
      proposed,
      kind,
      createdAt: Date.now(),
    };
    this.entries.set(id, entry);
    this.contentEmitter.fire(this.reviewUri(entry, "original"));
    this.contentEmitter.fire(this.reviewUri(entry, "proposed"));
    this.emitter.fire();
    this.log(`Pending edit staged (${kind}): ${displayPath(uri)}.`);
    if (options.notify !== false) {
      void vscode.window
        .showInformationMessage(
          `Gemini staged ${kind === "delete" ? "deletion of" : "changes to"} ${displayPath(uri)} (not applied yet).`,
          "Show Diff",
          "Keep",
          "Undo",
        )
        .then(async (choice) => {
          if (choice === "Show Diff") await this.showDiff(id);
          else if (choice === "Keep") await this.keep(id);
          else if (choice === "Undo") this.discard(id);
        });
    }
    return id;
  }

  stageContent(uri: vscode.Uri, content: string, options?: { label?: string; notify?: boolean }): Promise<string> {
    // For an existing file this is a full replacement; for a missing file it creates it.
    return this.stage(uri, content, options);
  }

  async showDiff(id?: string): Promise<void> {
    const entries = id ? [this.entries.get(id)].filter(Boolean) as PendingEntry[] : [...this.entries.values()];
    if (entries.length === 0) {
      void vscode.window.showInformationMessage("Gemini Web: no pending edits to review.");
      return;
    }
    let entry = entries[0]!;
    if (entries.length > 1) {
      const picked = await vscode.window.showQuickPick(
        entries.map((item) => ({
          label: displayPath(item.uri),
          description: item.kind,
          entry: item,
        })),
        { title: "Review pending Gemini Web edits" },
      );
      if (!picked) return;
      entry = picked.entry;
    }
    const left = entry.original === null ? this.reviewUri(entry, "original") : entry.uri;
    const right = this.reviewUri(entry, "proposed");
    const title = `${displayPath(entry.uri)} (Gemini pending ${entry.kind})`;
    await vscode.commands.executeCommand("vscode.diff", left, right, title, { preview: true });
  }

  private async confirmSensitive(entries: readonly PendingEntry[]): Promise<boolean> {
    const sensitive = entries.filter((entry) => isSensitive(entry.uri));
    if (sensitive.length === 0) return true;
    const names = sensitive.map((entry) => displayPath(entry.uri)).join(", ");
    const choice = await vscode.window.showWarningMessage(
      `Gemini wants to change sensitive file(s): ${names}. Apply anyway?`,
      { modal: true },
      "Apply",
      "Cancel",
    );
    return choice === "Apply";
  }

  private async applyEntry(entry: PendingEntry): Promise<boolean> {
    const current = await this.currentText(entry.uri);
    if (entry.original !== null && current !== null && current !== entry.original) {
      const choice = await vscode.window.showWarningMessage(
        `${displayPath(entry.uri)} changed since Gemini staged this edit. Replace the current content?`,
        { modal: true },
        "Replace",
        "Cancel",
      );
      if (choice !== "Replace") return false;
    }
    if (entry.proposed === null) {
      const edit = new vscode.WorkspaceEdit();
      edit.deleteFile(entry.uri, { ignoreIfNotExists: true });
      return vscode.workspace.applyEdit(edit);
    }
    const edit = new vscode.WorkspaceEdit();
    if (current === null) {
      edit.createFile(entry.uri, { ignoreIfExists: false, overwrite: false });
      edit.insert(entry.uri, new vscode.Position(0, 0), entry.proposed);
    } else {
      const doc = await vscode.workspace.openTextDocument(entry.uri);
      const fullRange = new vscode.Range(
        doc.positionAt(0),
        doc.positionAt(doc.getText().length),
      );
      edit.replace(entry.uri, fullRange, entry.proposed);
    }
    const ok = await vscode.workspace.applyEdit(edit);
    if (ok) {
      void vscode.window.showInformationMessage(
        `Kept Gemini changes in ${displayPath(entry.uri)} (save the file to keep them on disk).`,
      );
    }
    return ok;
  }

  async keep(id?: string): Promise<void> {
    const targets = id
      ? ([this.entries.get(id)].filter(Boolean) as PendingEntry[])
      : [...this.entries.values()];
    if (targets.length === 0) {
      void vscode.window.showInformationMessage("Gemini Web: no pending edits to keep.");
      return;
    }
    if (targets.length > 1) {
      const picked = await vscode.window.showQuickPick(
        [
          { label: "Keep all pending edits", all: true, id: "" },
          ...targets.map((entry) => ({
            label: displayPath(entry.uri),
            description: `${entry.kind} (keep only this file)`,
            all: false,
            id: entry.id,
          })),
        ],
        { title: "Keep Gemini Web edits" },
      );
      if (!picked) return;
      if (!picked.all && picked.id) return this.keep(picked.id);
    }
    if (!(await this.confirmSensitive(targets))) return;
    const applied: PendingEntry[] = [];
    for (const entry of targets) {
      if (await this.applyEntry(entry)) {
        applied.push(entry);
        this.entries.delete(entry.id);
      }
    }
    if (applied.length > 0) {
      this.lastBatch = {
        entries: applied.map((entry) => ({
          uri: entry.uri,
          original: entry.original,
          proposed: entry.proposed,
          kind: entry.kind,
        })),
      };
      this.emitter.fire();
    }
  }

  discard(id?: string): void {
    if (id) {
      this.entries.delete(id);
      this.emitter.fire();
      return;
    }
    const targets = [...this.entries.values()];
    if (targets.length === 0) {
      void vscode.window.showInformationMessage("Gemini Web: no pending edits to undo.");
      return;
    }
    if (targets.length > 1) {
      void vscode.window
        .showQuickPick(
          [
            { label: "Undo all pending edits", all: true, id: "" },
            ...targets.map((entry) => ({
              label: displayPath(entry.uri),
              description: `${entry.kind} (undo only this file)`,
              all: false,
              id: entry.id,
            })),
          ],
          { title: "Undo Gemini Web edits" },
        )
        .then((picked) => {
          if (!picked) return;
          if (picked.all) this.discard();
          else if (picked.id) this.discard(picked.id);
        });
      return;
    }
    for (const entry of targets) this.entries.delete(entry.id);
    this.emitter.fire();
  }

  async review(): Promise<void> {
    const all = [...this.entries.values()];
    if (all.length === 0) {
      void vscode.window.showInformationMessage("Gemini Web: no pending edits to review.");
      return;
    }
    const picked = await vscode.window.showQuickPick(
      [
        ...all.map((entry) => ({
          label: displayPath(entry.uri),
          description: entry.kind,
          action: "diff" as const,
          id: entry.id,
        })),
        { label: "$(check) Keep all", action: "keep-all" as const },
        { label: "$(discard) Undo all", action: "undo-all" as const },
      ],
      { title: `Pending Gemini Web edits (${all.length})` },
    );
    if (!picked) return;
    if (picked.action === "keep-all") await this.keep();
    else if (picked.action === "undo-all") this.discard();
    else if (picked.id) await this.showDiff(picked.id);
  }

  async step(direction: 1 | -1): Promise<void> {
    const all = [...this.entries.values()].sort((a, b) => a.createdAt - b.createdAt);
    if (all.length === 0) return;
    this.reviewIndex = (this.reviewIndex + direction + all.length) % all.length;
    await this.showDiff(all[this.reviewIndex]!.id);
  }

  async undoLastBatch(): Promise<void> {
    const batch = this.lastBatch;
    if (!batch || batch.entries.length === 0) {
      void vscode.window.showInformationMessage("Gemini Web: no kept agent batch to undo.");
      return;
    }
    const names = batch.entries.map((entry) => displayPath(entry.uri)).join(", ");
    const choice = await vscode.window.showWarningMessage(
      `Undo the last kept batch of Gemini changes (${names})?`,
      { modal: true },
      "Undo",
      "Cancel",
    );
    if (choice !== "Undo") return;
    for (const entry of batch.entries) {
      const current = await this.currentText(entry.uri);
      if (entry.kind === "create") {
        if (current !== null) {
          await vscode.workspace.fs.delete(entry.uri, { useTrash: false });
        }
        continue;
      }
      if (entry.original === null) continue;
      if (current !== null && current !== entry.proposed) {
        // The user edited after keeping: skip instead of clobbering their work.
        void vscode.window.showWarningMessage(
          `Skipped ${displayPath(entry.uri)} because it changed after the batch was kept.`,
        );
        continue;
      }
      const edit = new vscode.WorkspaceEdit();
      if (current === null) {
        edit.createFile(entry.uri, { ignoreIfExists: true });
        edit.insert(entry.uri, new vscode.Position(0, 0), entry.original);
      } else {
        const doc = await vscode.workspace.openTextDocument(entry.uri);
        edit.replace(entry.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), entry.original);
      }
      await vscode.workspace.applyEdit(edit);
    }
    this.lastBatch = undefined;
    void vscode.window.showInformationMessage("Undid the last kept batch of Gemini Web changes.");
  }

  dispose(): void {
    this.emitter.dispose();
    this.contentEmitter.dispose();
    for (const item of this.disposables) item.dispose();
  }
}
