import * as path from "node:path";
import * as vscode from "vscode";
import {
  buildProjectIndex,
  fileOutline,
  projectMap,
  retrieveProjectContext,
  searchProjectIndex,
  type IndexedSourceFile,
  type ProjectIndexData,
  type ProjectSearchHit,
} from "@gemini-vscode/core";

const TEXT_EXTENSIONS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json",
  ".py", ".go", ".rs", ".java", ".kt", ".kts", ".cs", ".c", ".h", ".cc",
  ".cpp", ".hpp", ".php", ".rb", ".sh", ".bash", ".zsh", ".sql", ".md",
  ".mdx", ".yml", ".yaml", ".toml", ".css", ".scss", ".html", ".vue",
  ".svelte",
]);

const BASELINE_IGNORES = [
  "**/node_modules/**",
  "**/.git/**",
  "**/dist/**",
  "**/build/**",
  "**/out/**",
  "**/coverage/**",
  "**/.venv/**",
  "**/venv/**",
  "**/__pycache__/**",
  "**/target/**",
  "**/vendor/**",
  "**/.next/**",
  "**/.cache/**",
];

const SKIP_FILE_RE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb|composer\.lock|Cargo\.lock|poetry\.lock)$|\.(?:min\.(?:js|css)|map)$/i;

function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === "*") {
      if (glob[index + 1] === "*") {
        if (glob[index + 2] === "/") {
          out += "(?:.*/)?";
          index += 2;
        } else {
          out += ".*";
          index += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else if (char === "{") {
      out += "(?:";
    } else if (char === "}") {
      out += ")";
    } else if (char === ",") {
      out += "|";
    } else {
      out += char.replace(/[.+^$()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`, "i");
}

function workspaceRelative(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "");
}

interface FolderIndex {
  folder: vscode.WorkspaceFolder;
  sources: Map<string, string>;
  index: ProjectIndexData | undefined;
}

/** Workspace project index (one index per workspace folder) with background rebuilds. */
export class ProjectIndexService implements vscode.Disposable {
  private folders: FolderIndex[] = [];
  private building: Promise<void> | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private rebuildTimer: ReturnType<typeof setTimeout> | undefined;
  private watcher: vscode.FileSystemWatcher | undefined;
  private customExcludes: RegExp[] = [];

  constructor(private readonly log: (message: string) => void) {
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          event.affectsConfiguration("geminiWeb.index") ||
          event.affectsConfiguration("geminiWeb.context") ||
          event.affectsConfiguration("files.exclude") ||
          event.affectsConfiguration("search.exclude")
        ) {
          void this.rebuild();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.rebuild()),
    );
  }

  get fileCount(): number {
    return this.folders.reduce((total, entry) => total + (entry.index?.files.size ?? 0), 0);
  }

  get enabled(): boolean {
    return (
      vscode.workspace.isTrusted &&
      vscode.workspace.getConfiguration("geminiWeb").get<boolean>("index.enabled", true)
    );
  }

  dispose(): void {
    if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
    this.watcher?.dispose();
    for (const item of this.disposables) item.dispose();
  }

  private get maxFiles(): number {
    return vscode.workspace.getConfiguration("geminiWeb").get<number>("index.maxFiles", 5_000);
  }

  private get maxFileBytes(): number {
    return vscode.workspace.getConfiguration("geminiWeb").get<number>("index.maxFileKB", 256) * 1024;
  }

  private configuredExcludes(): RegExp[] {
    const config = vscode.workspace.getConfiguration("geminiWeb");
    const patterns = [
      ...(config.get<string[]>("index.exclude", []) ?? []),
    ];
    for (const section of ["files", "search"]) {
      const value = vscode.workspace.getConfiguration(section).get<Record<string, boolean>>("exclude", {});
      for (const [pattern, enabled] of Object.entries(value ?? {})) {
        if (enabled) patterns.push(pattern);
      }
    }
    return patterns.map(globToRegExp);
  }

  private isExcluded(pathValue: string): boolean {
    return this.customExcludes.some((pattern) => pattern.test(pathValue));
  }

  async initialize(): Promise<void> {
    if (this.watcher) this.watcher.dispose();
    if (!this.enabled) {
      this.folders = [];
      return;
    }
    this.watcher = vscode.workspace.createFileSystemWatcher("**/*");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleUpdate = (): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void this.rebuild();
      }, 700);
    };
    this.disposables.push(
      this.watcher,
      this.watcher.onDidCreate(() => scheduleUpdate()),
      this.watcher.onDidChange(() => scheduleUpdate()),
      this.watcher.onDidDelete(() => scheduleUpdate()),
    );
    await this.rebuild();
  }

  async rebuild(): Promise<void> {
    if (!this.enabled) return;
    if (this.building) {
      await this.building.catch(() => undefined);
    }
    const run = this.scanAndBuild();
    this.building = run;
    try {
      await run;
    } finally {
      if (this.building === run) this.building = undefined;
    }
  }

  private workspaceFileFolders(): vscode.WorkspaceFolder[] {
    return (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === "file");
  }

  private relativeTo(folder: vscode.WorkspaceFolder, fsPath: string): string {
    return workspaceRelative(path.relative(folder.uri.fsPath, fsPath));
  }

  private async scanAndBuild(): Promise<void> {
    const started = Date.now();
    this.customExcludes = this.configuredExcludes();
    const workspaceFolders = this.workspaceFileFolders();
    if (workspaceFolders.length === 0) {
      this.folders = [];
      return;
    }
    const entries = workspaceFolders.map<FolderIndex>((folder) => ({
      folder,
      sources: new Map<string, string>(),
      index: undefined,
    }));
    const entryByUri = new Map(entries.map((entry) => [entry.folder.uri.toString(), entry]));
    const excludeGlobs = [
      ...BASELINE_IGNORES,
      ...(vscode.workspace.getConfiguration("geminiWeb").get<string[]>("index.exclude", []) ?? []),
    ];
    const exclude = excludeGlobs.length === 1 ? excludeGlobs[0] : `{${excludeGlobs.join(",")}}`;
    const maxFiles = Math.max(1, Math.min(this.maxFiles, 20_000));
    const uris = await vscode.workspace.findFiles("**/*", exclude, Math.min(maxFiles * 3, 50_000));
    const candidates: Array<{ uri: vscode.Uri; entry: FolderIndex; rel: string }> = [];
    for (const uri of uris) {
      if (!uri.fsPath || uri.scheme !== "file") continue;
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      const entry = folder ? entryByUri.get(folder.uri.toString()) : undefined;
      if (!entry) continue;
      const rel = this.relativeTo(entry.folder, uri.fsPath);
      if (!rel) continue;
      const lower = rel.toLowerCase();
      const dot = lower.lastIndexOf(".");
      if (dot < 0 || !TEXT_EXTENSIONS.has(lower.slice(dot))) continue;
      if (SKIP_FILE_RE.test(rel)) continue;
      if (this.isExcluded(rel) || this.isExcluded(`${entry.folder.name}/${rel}`)) continue;
      candidates.push({ uri, entry, rel });
      if (candidates.length >= maxFiles) break;
    }
    let cursor = 0;
    const workers = Array.from({ length: Math.min(8, candidates.length) }, async () => {
      for (;;) {
        const item = candidates[cursor++];
        if (!item) return;
        try {
          const stat = await vscode.workspace.fs.stat(item.uri);
          if (stat.size > this.maxFileBytes) continue;
          const bytes = await vscode.workspace.fs.readFile(item.uri);
          if (bytes.length > this.maxFileBytes) continue;
          if (bytes.subarray(0, 2000).includes(0)) continue;
          const text = Buffer.from(bytes).toString("utf8");
          if (!text || text.length > 2_000_000) continue;
          item.entry.sources.set(workspaceRelative(item.rel).replace(/^\.\//, ""), text);
        } catch {
          // File changed or disappeared while reading; skip until next rebuild.
        }
      }
    });
    await Promise.all(workers);
    for (const entry of entries) {
      const files: IndexedSourceFile[] = [...entry.sources.entries()].map(([filePath, text]) => ({
        path: filePath,
        text,
      }));
      entry.index = buildProjectIndex(files);
    }
    this.folders = entries;
    this.log(
      `Project index built: ${this.fileCount} files in ${Date.now() - started}ms.`,
    );
  }

  private resolveFolder(folderName?: string): FolderIndex | undefined {
    const requested = folderName?.trim();
    if (!requested) return undefined;
    const wanted = requested.toLowerCase();
    return this.folders.find(
      (entry) =>
        entry.folder.name === requested ||
        entry.folder.name.toLowerCase() === wanted ||
        entry.folder.uri.fsPath === requested ||
        path.basename(entry.folder.uri.fsPath) === requested,
    );
  }

  private activePathFor(entry: FolderIndex): string | undefined {
    const active = vscode.window.activeTextEditor?.document.uri;
    if (!active || active.scheme !== "file") return undefined;
    const folder = vscode.workspace.getWorkspaceFolder(active);
    if (!folder || folder.uri.toString() !== entry.folder.uri.toString()) return undefined;
    return this.relativeTo(entry.folder, active.fsPath);
  }

  search(query: string, limit = 20, workspaceFolder?: string): ProjectSearchHit[] {
    if (!this.enabled) return [];
    const indexed = this.folders.filter((entry) => entry.index);
    if (indexed.length === 0) return [];
    const requested = workspaceFolder?.trim();
    if (requested) {
      const entry = this.resolveFolder(requested);
      if (!entry?.index) return [];
      return searchProjectIndex(entry.index, query, {
        limit,
        currentPath: this.activePathFor(entry),
      });
    }
    if (indexed.length === 1) {
      const entry = indexed[0]!;
      return searchProjectIndex(entry.index!, query, {
        limit,
        currentPath: this.activePathFor(entry),
      });
    }
    const merged: ProjectSearchHit[] = [];
    for (const entry of indexed) {
      const hits = searchProjectIndex(entry.index!, query, {
        limit,
        currentPath: this.activePathFor(entry),
      });
      for (const hit of hits) {
        merged.push({ ...hit, path: `${entry.folder.name}/${hit.path}` });
      }
    }
    merged.sort((a, b) => b.score - a.score);
    return merged.slice(0, limit);
  }

  mapText(workspaceFolder?: string): string {
    const indexed = this.folders.filter((entry) => entry.index);
    if (indexed.length === 0) return "Project index is not ready yet.";
    const requested = workspaceFolder?.trim();
    if (requested) {
      const entry = this.resolveFolder(requested);
      if (!entry) return `Workspace folder not found: ${requested}`;
      if (!entry.index) return "Project index is not ready yet.";
      return projectMap(entry.index, { maxChars: 2_000 });
    }
    if (indexed.length === 1) return projectMap(indexed[0]!.index!, { maxChars: 2_000 });
    const budget = Math.max(500, Math.floor(2_000 / indexed.length));
    return indexed
      .map((entry) => `# ${entry.folder.name}\n${projectMap(entry.index!, { maxChars: budget })}`)
      .join("\n\n");
  }

  outline(filePath: string, workspaceFolder?: string): string | undefined {
    const indexed = this.folders.filter((entry) => entry.index);
    if (indexed.length === 0) return undefined;
    const normalized = workspaceRelative(filePath);
    const requested = workspaceFolder?.trim();
    if (requested) {
      const entry = this.resolveFolder(requested);
      if (!entry?.index) return undefined;
      return fileOutline(entry.index, normalized.replace(/^\.?\/+/, ""));
    }
    if (indexed.length > 1) {
      const slash = normalized.indexOf("/");
      if (slash > 0) {
        const entry = this.resolveFolder(normalized.slice(0, slash));
        if (entry?.index) {
          const outline = fileOutline(entry.index, normalized.slice(slash + 1));
          if (outline) return outline;
        }
      }
    }
    for (const entry of indexed) {
      const outline = fileOutline(entry.index!, normalized);
      if (outline) return outline;
    }
    return undefined;
  }

  contextFor(query: string): string {
    if (!this.enabled || !query.trim()) return "";
    if (!vscode.workspace.getConfiguration("geminiWeb").get<boolean>("context.autoRetrieve", true)) {
      return "";
    }
    const indexed = this.folders.filter((entry) => entry.index);
    if (indexed.length === 0) return "";
    const maxChars = vscode.workspace
      .getConfiguration("geminiWeb")
      .get<number>("context.maxChars", 8_000);
    const budget = Math.max(1_000, Math.min(maxChars, 40_000));
    if (indexed.length === 1) {
      return retrieveProjectContext(indexed[0]!.index!, query, budget);
    }
    const perFolder = Math.max(1_000, Math.floor(budget / indexed.length));
    return indexed
      .map((entry) => {
        const context = retrieveProjectContext(entry.index!, query, perFolder);
        return context.trim() ? `# ${entry.folder.name}\n${context}` : "";
      })
      .filter(Boolean)
      .join("\n\n");
  }

  private resolveHitUri(hitPath: string): vscode.Uri | undefined {
    const entries = this.folders;
    if (entries.length === 0) return undefined;
    if (entries.length > 1) {
      const slash = hitPath.indexOf("/");
      if (slash > 0) {
        const entry = this.resolveFolder(hitPath.slice(0, slash));
        if (entry) return vscode.Uri.joinPath(entry.folder.uri, hitPath.slice(slash + 1));
      }
    }
    return vscode.Uri.joinPath(entries[0]!.folder.uri, hitPath);
  }

  async searchQuickPick(): Promise<void> {
    const picks = vscode.window.createQuickPick<vscode.QuickPickItem & { hit?: ProjectSearchHit }>();
    picks.title = "Gemini Web: Search the project";
    picks.placeholder = "Type identifier, symbol or words…";
    let seq = 0;
    const update = (value: string): void => {
      const currentSeq = ++seq;
      const query = value.trim();
      if (!query) {
        picks.items = [];
        return;
      }
      const hits = this.search(query, 30);
      if (currentSeq !== seq) return;
      picks.items = hits.map((hit) => ({
        label: hit.path,
        description: `line ${hit.line} · score ${hit.score.toFixed(1)}`,
        detail: hit.snippet,
        hit,
      }));
      if (hits.length === 0) {
        picks.items = [{ label: "No matches", description: this.folders.length === 0 ? "Index is still building" : "" }];
      }
    };
    picks.onDidChangeValue(update);
    picks.onDidAccept(() => {
      const picked = picks.selectedItems[0];
      picks.hide();
      if (!picked?.hit) return;
      const uri = this.resolveHitUri(picked.hit.path);
      if (!uri) return;
      void vscode.window
        .showTextDocument(uri, { preview: true })
        .then((editor) => {
          const position = new vscode.Position(Math.max(0, picked.hit!.line - 1), 0);
          editor.selection = new vscode.Selection(position, position);
          editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
        });
    });
    picks.show();
  }

  async showProjectMap(): Promise<void> {
    if (this.folders.length === 0) await this.rebuild();
    const doc = await vscode.workspace.openTextDocument({
      language: "markdown",
      content: `# Gemini Web project map\n\n\`\`\`\n${this.mapText()}\n\`\`\`\n`,
    });
    await vscode.window.showTextDocument(doc, { preview: true });
  }
}
