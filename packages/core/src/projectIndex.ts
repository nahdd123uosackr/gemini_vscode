// Local, dependency-free project index: files, symbols, imports/importers,
// identifier-aware BM25 search, a compact project map, and context retrieval.
// The VS Code layer feeds workspace files in; discovery and file watching stay
// there. Everything here is pure so it can be tested in Node.

export interface IndexedSourceFile {
  path: string;
  text: string;
}

export interface ProjectIndexFile {
  path: string;
  language: string;
  symbols: string[];
  imports: string[];
  resolvedImports: string[];
  importers: string[];
  terms: Record<string, number>;
  termCount: number;
}

export interface ProjectIndexData {
  files: Map<string, ProjectIndexFile>;
  documentFrequency: Map<string, number>;
  averageTermCount: number;
  generatedAt: number;
}

export interface ProjectSearchHit {
  path: string;
  score: number;
  symbols: string[];
  line: number;
  snippet: string;
}

const EXTENSION_LANGUAGES: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescriptreact",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascriptreact",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".json": "json",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".cs": "csharp",
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".hpp": "cpp",
  ".php": "php",
  ".rb": "ruby",
  ".sh": "shellscript",
  ".bash": "shellscript",
  ".zsh": "shellscript",
  ".sql": "sql",
  ".md": "markdown",
  ".mdx": "markdown",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".toml": "toml",
  ".css": "css",
  ".scss": "scss",
  ".html": "html",
  ".vue": "vue",
  ".svelte": "svelte",
};

const SOURCE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".kts",
  ".cs",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".php",
  ".rb",
  ".vue",
  ".svelte",
];

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "do", "does", "for",
  "from", "has", "have", "how", "i", "if", "in", "into", "is", "it", "its", "me",
  "my", "no", "not", "of", "on", "or", "our", "please", "so", "that", "the",
  "their", "them", "then", "there", "these", "this", "to", "use", "was", "we",
  "were", "what", "when", "where", "which", "who", "why", "will", "with", "you",
  "your", "const", "let", "var", "function", "return", "import", "export",
  "class", "interface", "type", "enum", "public", "private", "protected",
  "static", "async", "await", "new", "null", "undefined", "true", "false",
  "string", "number", "boolean", "void", "any", "unknown", "never", "readonly",
  "def", "self", "elif", "else", "try", "catch", "finally", "throw", "while",
]);

export function languageForPath(path: string): string {
  const lower = path.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return (dot >= 0 && EXTENSION_LANGUAGES[lower.slice(dot)]) || "plaintext";
}

function isSourceLike(path: string): boolean {
  const lower = path.toLowerCase();
  return SOURCE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Split identifiers into lowercase search terms (camelCase / snake_case aware). */
export function splitIdentifierTerms(text: string): string[] {
  const terms: string[] = [];
  const raw = text.match(/[A-Za-z_$][A-Za-z0-9_$.-]*|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]{2,}/g) ?? [];
  for (const token of raw) {
    const cleaned = token.replace(/^[._$-]+|[._$-]+$/g, "");
    if (!cleaned) continue;
    const pieces = cleaned
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/[^A-Za-z0-9\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+/)
      .filter(Boolean)
      .map((piece) => piece.toLowerCase());
    if (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(cleaned)) {
      terms.push(cleaned.toLowerCase());
    }
    for (const piece of pieces) {
      if (piece.length >= 2 && !STOPWORDS.has(piece)) terms.push(piece);
    }
    // Whole compound identifier (e.g. getuserToken's full lower form) is useful
    // for exact queries alongside its pieces.
    if (pieces.length > 1 && cleaned.length >= 4) {
      terms.push(cleaned.toLowerCase());
    }
  }
  return terms;
}

function addMatch(symbols: string[], value: string): void {
  const trimmed = value.trim().replace(/\s+/g, " ");
  if (!trimmed || trimmed.length > 160) return;
  if (!symbols.includes(trimmed)) symbols.push(trimmed);
}

export function extractSymbols(text: string, language = "plaintext"): string[] {
  const symbols: string[] = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const patterns: RegExp[] = [];
    if (language === "markdown") {
      patterns.push(/^#{1,6}\s+(.+)$/);
    } else if (language === "python") {
      patterns.push(/^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)/);
      patterns.push(/^\s*class\s+([A-Za-z_][\w]*)/);
    } else if (language === "go") {
      patterns.push(/^func\s+(?:\([^)]*\)\s+)?([A-Za-z_][\w]*)/);
      patterns.push(/^type\s+([A-Za-z_][\w]*)/);
    } else if (language === "rust") {
      patterns.push(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)/);
      patterns.push(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|type|const)\s+([A-Za-z_][\w]*)/);
    } else if (language === "ruby") {
      patterns.push(/^\s*(?:def|class|module)\s+([A-Za-z_][\w!?=]*)/);
    } else if (language === "shellscript") {
      patterns.push(/^\s*(?:function\s+)?([A-Za-z_][\w]*)\s*\(\s*\)/);
    } else if (language === "kotlin") {
      patterns.push(/^\s*(?:fun|class|interface|object|data class)\s+([A-Za-z_][\w]*)/);
    } else {
      // TypeScript/JavaScript and close relatives.
      patterns.push(/^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/);
      patterns.push(/^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/);
      patterns.push(/^\s*(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/);
      patterns.push(/^\s*(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/);
      patterns.push(/^\s*(?:export\s+)?(?:declare\s+)?enum\s+([A-Za-z_$][\w$]*)/);
      patterns.push(/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/);
      patterns.push(/^\s*(?:public|private|protected|static|async|readonly|\s)+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{/);
      patterns.push(/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/);
      if (language === "java" || language === "csharp" || language === "cpp" || language === "c") {
        patterns.push(/^\s*(?:public|private|protected|internal|static|final|abstract|sealed|\s)*(?:class|interface|enum|record|struct)\s+([A-Za-z_][\w]*)/);
      }
    }
    for (const pattern of patterns) {
      const match = pattern.exec(line);
      if (match?.[1]) addMatch(symbols, match[1]);
    }
    if (symbols.length >= 250) break;
  }
  return symbols;
}

export function extractImports(text: string, language = "plaintext"): string[] {
  const imports: string[] = [];
  const add = (value: string): void => {
    const cleaned = value.trim();
    if (cleaned && !imports.includes(cleaned) && imports.length < 150) imports.push(cleaned);
  };
  const patterns: RegExp[] = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/g,
    /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g,
    /^\s*from\s+([\w.]+)\s+import\b/gm,
    /^\s*import\s+([\w.]+)/gm,
    /\brequire\s+["']([^"']+)["']/g,
    /^\s*use\s+([^;]+);/gm,
    /#include\s*[<"]([^>"]+)[>"]/g,
    /^\s*"([^"]+)"\s*$/gm,
  ];
  const selected = language === "python"
    ? patterns.slice(2, 4)
    : language === "rust"
      ? patterns.slice(5, 6)
      : language === "c" || language === "cpp"
        ? patterns.slice(6, 7)
        : language === "go"
          ? [patterns[0]!, patterns[7]!]
          : patterns.slice(0, 5);
  for (const pattern of selected) {
    for (const match of text.matchAll(pattern)) {
      const value = match[1]?.trim();
      if (!value) continue;
      if (language === "rust") add(value.split("::")[0] ?? value);
      else if (language === "python") add(value);
      else add(value);
    }
  }
  return imports;
}

function normalizePosix(path: string): string {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function candidateFiles(base: string): string[] {
  const out = [base];
  // TypeScript ESM imports often spell the emitted `.js` extension while the
  // source on disk is `.ts` / `.tsx`; try the extensionless stem too.
  const jsExt = /\.[cm]?jsx?$/i.exec(base);
  const stem = jsExt ? base.slice(0, jsExt.index) : undefined;
  if (stem) out.push(stem);
  const bases = stem ? [base, stem] : [base];
  for (const candidate of bases) {
    for (const ext of SOURCE_EXTENSIONS) out.push(`${candidate}${ext}`);
    for (const ext of SOURCE_EXTENSIONS) out.push(`${candidate}/index${ext}`);
  }
  return [...new Set(out)];
}

export function resolveImportPath(
  fromPath: string,
  specifier: string,
  knownPaths: ReadonlySet<string>,
): string | undefined {
  if (!specifier || specifier.startsWith("node:") || specifier.startsWith("http")) return undefined;
  const fromDir = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")) : "";
  let base: string | undefined;
  if (specifier.startsWith(".")) {
    base = normalizePosix(`${fromDir}/${specifier}`);
  } else if (specifier.startsWith("@/")) {
    base = normalizePosix(`src/${specifier.slice(2)}`);
  } else if (specifier.startsWith("~/")) {
    base = normalizePosix(specifier.slice(2));
  } else if (specifier.startsWith("/")) {
    base = normalizePosix(specifier.slice(1));
  } else {
    // Bare specifiers might point at a local top-level directory (monorepo
    // packages) or an alias; try a few prefixes against the known files.
    const candidates = [specifier, `src/${specifier}`, `packages/${specifier}`];
    for (const candidate of candidates) {
      for (const file of candidateFiles(normalizePosix(candidate))) {
        if (knownPaths.has(file)) return file;
      }
    }
    return undefined;
  }
  // Python dotted relative imports (from .foo import bar) are rare; normalize.
  for (const candidate of candidateFiles(base)) {
    if (knownPaths.has(candidate)) return candidate;
  }
  return undefined;
}

function fileTerms(text: string): { terms: Record<string, number>; count: number } {
  const terms: Record<string, number> = {};
  let count = 0;
  for (const term of splitIdentifierTerms(text)) {
    terms[term] = (terms[term] ?? 0) + 1;
    count += 1;
  }
  return { terms, count };
}

export function buildProjectIndex(files: readonly IndexedSourceFile[]): ProjectIndexData {
  const entries = new Map<string, ProjectIndexFile>();
  const documentFrequency = new Map<string, number>();
  let totalTerms = 0;
  const sortedFiles = [...files].sort((a, b) => a.path.localeCompare(b.path));
  for (const file of sortedFiles) {
    const path = normalizePosix(file.path);
    if (!path || entries.has(path)) continue;
    const language = languageForPath(path);
    const { terms, count } = fileTerms(`${path}\n${file.text}`);
    const entry: ProjectIndexFile = {
      path,
      language,
      symbols: extractSymbols(file.text, language),
      imports: extractImports(file.text, language),
      resolvedImports: [],
      importers: [],
      terms,
      termCount: count,
    };
    entries.set(path, entry);
    fileSourceCache.set(entry, file.text);
    totalTerms += count;
    for (const term of Object.keys(terms)) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
  }
  const knownPaths = new Set(entries.keys());
  for (const entry of entries.values()) {
    const resolved = new Set<string>();
    for (const specifier of entry.imports) {
      const target = resolveImportPath(entry.path, specifier, knownPaths);
      if (target && target !== entry.path) resolved.add(target);
    }
    entry.resolvedImports = [...resolved];
    for (const target of resolved) {
      const targetEntry = entries.get(target);
      if (targetEntry && !targetEntry.importers.includes(entry.path)) {
        targetEntry.importers.push(entry.path);
      }
    }
  }
  for (const entry of entries.values()) entry.importers.sort();
  return {
    files: entries,
    documentFrequency,
    averageTermCount: entries.size ? totalTerms / entries.size : 0,
    generatedAt: Date.now(),
  };
}

export interface SearchOptions {
  limit?: number;
  currentPath?: string;
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;

function lineSnippet(text: string, queryTerms: readonly string[]): { line: number; snippet: string } {
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const lower = lines[index]!.toLowerCase();
    if (queryTerms.some((term) => lower.includes(term))) {
      const snippet = lines[index]!.trim();
      return {
        line: index + 1,
        snippet: snippet.length > 220 ? `${snippet.slice(0, 220)}…` : snippet,
      };
    }
  }
  const first = (lines.find((line) => line.trim()) ?? "").trim();
  return { line: 1, snippet: first.length > 220 ? `${first.slice(0, 220)}…` : first };
}

/** BM25 search with boosts for path and symbol matches. */
export function searchProjectIndex(
  index: ProjectIndexData,
  query: string,
  options: SearchOptions = {},
): ProjectSearchHit[] {
  const limit = Math.max(1, Math.min(options.limit ?? 11, 50));
  const queryTerms = [...new Set(splitIdentifierTerms(query))];
  if (queryTerms.length === 0) return [];
  const totalDocs = index.files.size;
  if (totalDocs === 0) return [];
  const hits: ProjectSearchHit[] = [];
  const queryLower = query.trim().toLowerCase();
  for (const file of index.files.values()) {
    let score = 0;
    for (const term of queryTerms) {
      const tf = file.terms[term] ?? 0;
      if (!tf) continue;
      const df = index.documentFrequency.get(term) ?? 0;
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
      const norm = 1 - BM25_B + BM25_B * (file.termCount / Math.max(1, index.averageTermCount));
      score += idf * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * norm));
    }
    const pathLower = file.path.toLowerCase();
    for (const term of queryTerms) {
      if (pathLower.includes(term)) score += 1.6;
    }
    if (queryLower.length >= 3 && pathLower.includes(queryLower.replace(/\s+/g, ""))) score += 2.5;
    for (const symbol of file.symbols) {
      const lowerSymbol = symbol.toLowerCase();
      for (const term of queryTerms) {
        if (lowerSymbol === term) score += 2.2;
        else if (lowerSymbol.includes(term)) score += 0.9;
      }
    }
    if (options.currentPath) {
      const currentDir = options.currentPath.includes("/")
        ? options.currentPath.slice(0, options.currentPath.lastIndexOf("/"))
        : "";
      if (currentDir && file.path.startsWith(`${currentDir}/`)) score += 0.35;
    }
    if (score <= 0) continue;
    const sourceText = fileSourceCache.get(file);
    const snippet = sourceText
      ? lineSnippet(sourceText, queryTerms)
      : { line: 1, snippet: file.symbols.slice(0, 4).join(", ") };
    hits.push({
      path: file.path,
      score,
      symbols: file.symbols.slice(0, 8),
      line: snippet.line,
      snippet: snippet.snippet,
    });
  }
  hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return hits.slice(0, limit);
}

// Search hits include a source line snippet. File text is held out of the
// serializable index shape in a WeakMap so dropped files are garbage collected.
export const fileSourceCache = new WeakMap<ProjectIndexFile, string>();
export const buildIndexWithSources = buildProjectIndex;

/** Build the project map: languages, top-level groups, entry points, import hubs. */
export function projectMap(
  index: ProjectIndexData,
  options: { maxChars?: number } = {},
): string {
  const maxChars = options.maxChars ?? 2_000;
  if (index.files.size === 0) return "Project index is empty.";
  const files = [...index.files.values()].sort((a, b) => a.path.localeCompare(b.path));
  const languages = new Map<string, number>();
  const groups = new Map<string, number>();
  for (const file of files) {
    languages.set(file.language, (languages.get(file.language) ?? 0) + 1);
    const top = file.path.includes("/") ? `${file.path.split("/")[0]}/` : "(root files)";
    groups.set(top, (groups.get(top) ?? 0) + 1);
  }
  const lines: string[] = [];
  lines.push(`Project map — ${files.length} indexed file(s)`);
  lines.push(
    `Languages: ${[...languages.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([lang, count]) => `${lang} (${count})`)
      .join(", ")}`,
  );
  lines.push(
    `Top-level: ${[...groups.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([name, count]) => `${name} (${count})`)
      .join(", ")}`,
  );
  const entryNames = /^(?:index|main|app|server|extension|cli|mod|lib)\.[a-z]+$/i;
  const entries = files
    .filter((file) => entryNames.test(file.path.split("/").at(-1) ?? ""))
    .slice(0, 25)
    .map((file) => file.path);
  if (entries.length) lines.push(`Entry points: ${entries.join(", ")}`);
  const hubs = files
    .filter((file) => file.importers.length > 0)
    .sort((a, b) => b.importers.length - a.importers.length || a.path.localeCompare(b.path))
    .slice(0, 15);
  if (hubs.length) {
    lines.push("Most imported modules:");
    for (const hub of hubs) lines.push(`  ${hub.path} ← ${hub.importers.length} importer(s)`);
  }
  lines.push("Files:");
  for (const file of files) {
    if (lines.join("\n").length > maxChars - 160) {
      lines.push("  … (more files omitted)");
      break;
    }
    const symbols = file.symbols.slice(0, 10).join(", ");
    lines.push(`  ${file.path}${symbols ? ` — ${symbols}` : ""}`);
  }
  const output = lines.join("\n");
  return output.length > maxChars ? `${output.slice(0, maxChars - 32)}\n… (project map truncated)` : output;
}

/** Outline, imports and importers for one indexed file. */
export function fileOutline(index: ProjectIndexData, path: string): string | undefined {
  const normalized = normalizePosix(path);
  const file = index.files.get(normalized);
  if (!file) return undefined;
  return [
    `File: ${file.path} (${file.language}, ${file.termCount} terms)`,
    `Symbols: ${file.symbols.length ? file.symbols.join(", ") : "(none found)"}`,
    `Imports: ${file.imports.length ? file.imports.join(", ") : "(none)"}`,
    `Importers: ${file.importers.length ? file.importers.join(", ") : "(none)"}`,
  ].join("\n");
}

/** Compact project map + top matching code snippets, bounded to maxChars. */
export function retrieveProjectContext(
  index: ProjectIndexData,
  query: string,
  maxChars = 8_000,
): string {
  if (index.files.size === 0) return "";
  const queryText = query.slice(0, 1_500);
  const mapBudget = Math.min(2_000, Math.max(600, Math.floor(maxChars * 0.35)), maxChars);
  const map = projectMap(index, { maxChars: mapBudget });
  const hits = searchProjectIndex(index, queryText, { limit: 6 });
  if (hits.length === 0) return map.slice(0, maxChars);
  const parts = [map, "", "Most relevant files:"];
  let used = parts.join("\n").length;
  for (const hit of hits) {
    const file = index.files.get(hit.path);
    if (!file) continue;
    const source = fileSourceCache.get(file);
    const excerpt = source
      ? source.split(/\r?\n/).slice(Math.max(0, hit.line - 6), hit.line + 34).join("\n")
      : hit.snippet;
    const block = [
      `--- ${hit.path}:${hit.line} (score ${hit.score.toFixed(2)})`,
      file.symbols.length ? `Symbols: ${file.symbols.slice(0, 12).join(", ")}` : "",
      excerpt.length > 2_400 ? `${excerpt.slice(0, 2_400)}\n…` : excerpt,
    ]
      .filter(Boolean)
      .join("\n");
    if (used + block.length > maxChars) {
      const remaining = maxChars - used;
      if (remaining > 200) parts.push(block.slice(0, remaining - 20));
      break;
    }
    parts.push(block);
    used += block.length + 1;
  }
  return parts.join("\n").trim();
}

/** Pick a representative context file path for a query (used in fallbacks). */
export function bestMatchingPath(index: ProjectIndexData, query: string): string | undefined {
  return searchProjectIndex(index, query, { limit: 1 })[0]?.path;
}
