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

/** Workspace project index with background rebuilds and file watching. */
export class ProjectIndexService implements vscode.Disposable {
  private sources = new Map<string, string>();
  private index: ProjectIndexData | undefined;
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
    return this.index?.files.size ?? 0;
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

  private isExcluded(path: string): boolean {
    return this.customExcludes.some((pattern) => pattern.test(path));
  }

  async initialize(): Promise<void> {
    if (this.watcher) this.watcher.dispose();
    if (!this.enabled) {
      this.sources.clear();
      this.index = undefined;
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

  private async scanAndBuild(): Promise<void> {
    const started = Date.now();
    this.customExcludes = this.configuredExcludes();
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root) {
      this.sources.clear();
      this.index = undefined;
      return;
    }
    const excludeGlobs = [
      ...BASELINE_IGNORES,
      ...(vscode.workspace.getConfiguration("geminiWeb").get<string[]>("index.exclude", []) ?? []),
    ];
    const exclude = excludeGlobs.length === 1 ? excludeGlobs[0] : `{${excludeGlobs.join(",")}}`;
    const maxFiles = Math.max(1, Math.min(this.maxFiles, 20_000));
    const uris = await vscode.workspace.findFiles("**/*", exclude, Math.min(maxFiles * 3, 50_000));
    const sources = new Map<string, string>();
    const candidates = uris
      .map((uri) => ({ uri, rel: workspaceRelative(vscode.workspace.asRelativePath(uri, false)) }))
      .filter(({ uri, rel }) => {
        if (!uri.fsPath || uri.scheme !== "file") return false;
        const lower = rel.toLowerCase();
        const dot = lower.lastIndexOf(".");
        if (dot < 0 || !TEXT_EXTENSIONS.has(lower.slice(dot))) return false;
        if (SKIP_FILE_RE.test(rel)) return false;
        if (this.isExcluded(rel)) return false;
        return true;
      })
      .slice(0, maxFiles);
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
          const normalized = workspaceRelative(item.rel).replace(/^\.\//, "");
          sources.set(normalized, text);
        } catch {
          // File changed or disappeared while reading; skip until next rebuild.
        }
      }
    });
    await Promise.all(workers);
    const files: IndexedSourceFile[] = [...sources.entries()].map(([path, text]) => ({ path, text }));
    this.sources = sources;
    this.index = buildProjectIndex(files);
    this.log(
      `Project index built: ${this.index.files.size} files in ${Date.now() - started}ms.`,
    );
  }

  search(query: string, limit = 20): ProjectSearchHit[] {
    if (!this.enabled || !this.index) return [];
    const active = vscode.window.activeTextEditor?.document.uri;
    const currentPath =
      active?.scheme === "file" ? workspaceRelative(vscode.workspace.asRelativePath(active, false)) : undefined;
    return searchProjectIndex(this.index, query, { limit, currentPath });
  }

  mapText(): string {
    if (!this.index) return "Project index is not ready yet.";
    return projectMap(this.index, { maxChars: 12_000 });
  }

  outline(path: string): string | undefined {
    if (!this.index) return undefined;
    return fileOutline(this.index, workspaceRelative(path));
  }

  contextFor(query: string): string {
    if (!this.enabled || !this.index || !query.trim()) return "";
    if (!vscode.workspace.getConfiguration("geminiWeb").get<boolean>("context.autoRetrieve", true)) {
      return "";
    }
    const maxChars = vscode.workspace
      .getConfiguration("geminiWeb")
      .get<number>("context.maxChars", 8_000);
    return retrieveProjectContext(this.index, query, Math.max(1_000, Math.min(maxChars, 40_000)));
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
        picks.items = [{ label: "No matches", description: this.index ? "" : "Index is still building" }];
      }
    };
    picks.onDidChangeValue(update);
    picks.onDidAccept(() => {
      const picked = picks.selectedItems[0];
      picks.hide();
      if (!picked?.hit) return;
      const root = vscode.workspace.workspaceFolders?.[0]?.uri;
      if (!root) return;
      const uri = vscode.Uri.joinPath(root, picked.hit.path);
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
    if (!this.index) await this.rebuild();
    const doc = await vscode.workspace.openTextDocument({
      language: "markdown",
      content: `# Gemini Web project map\n\n\`\`\`\n${this.mapText()}\n\`\`\`\n`,
    });
    await vscode.window.showTextDocument(doc, { preview: true });
  }
}
