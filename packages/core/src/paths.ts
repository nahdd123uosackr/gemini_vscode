// Path handling for the plain-text chat protocol. VS Code/agent hosts often
// pass attached files as Markdown links to `file://` URIs. Gemini web's URL
// sanitizer can then turn part of the path in a model tool call into the
// literal placeholder "[invalid URL]". Normalize file links before prompting,
// and repair those placeholders from paths already present in the conversation.

import type { ChatMessageLike } from "./prompt.js";

const MARKDOWN_FILE_LINK_RE = /\[([^\]\n]*)\]\(\s*<?(file:\/\/[^)\s>]+)>?\s*\)/gi;
const MARKDOWN_LINK_RE = /^\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?\s*\)$/;
const FILE_URI_RE = /file:\/\/[^\s<>"')\]]+/gi;
const INVALID_URL_RE = /\[\s*invalid\s+url\s*\]/i;
const UNIX_ABS_PATH_RE =
  /(?<![:\w/])\/(?:[^\s/<>"'`()[\]{}|,;:!?]+(?:\/[^\s/<>"'`()[\]{}|,;:!?]+)*)/gu;
const WINDOWS_ABS_PATH_RE =
  /[A-Za-z]:[\\/](?:[^\s<>"'`()[\]{}|,;:!?]+[\\/])*[^\s<>"'`()[\]{}|,;:!?]*/g;

const PATH_KEYS = new Set([
  "path",
  "paths",
  "file",
  "files",
  "filepath",
  "filepaths",
  "filename",
  "filenames",
  "dir",
  "dirs",
  "directory",
  "directories",
  "folder",
  "folders",
  "cwd",
  "root",
  "roots",
  "uri",
  "uris",
  "target",
  "targets",
  "absolutepath",
  "relativepath",
  "fullpath",
  "notebookpath",
  "resourcepath",
]);

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Decode a `file://` URI into a plain filesystem path, or undefined when it is not one. */
export function decodeFileUri(raw: string): string | undefined {
  let value = raw.trim();
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1);
  if (!/^file:\/\//i.test(value)) return undefined;

  let pathname: string;
  let hostname = "";
  try {
    const url = new URL(value);
    pathname = url.pathname;
    hostname = url.hostname;
  } catch {
    const rest = value.replace(/^file:\/\//i, "").split(/[?#]/, 1)[0] ?? "";
    const slash = rest.indexOf("/");
    if (slash === -1) return undefined;
    hostname = rest.slice(0, slash);
    pathname = rest.slice(slash);
  }

  let decoded = safeDecode(pathname);
  if (hostname && hostname.toLowerCase() !== "localhost") {
    decoded = `//${hostname}${decoded}`;
  }
  if (/^\/[A-Za-z]:[\\/]/.test(decoded)) decoded = decoded.slice(1);
  return decoded || undefined;
}

/**
 * Replace Markdown links / bare URIs pointing at `file://` with their decoded
 * plain paths, so Gemini does not see a local file URL it may mangle.
 */
export function normalizeFileLinks(text: string): string {
  if (!/file:\/\//i.test(text)) return text;

  let result = text.replace(MARKDOWN_FILE_LINK_RE, (whole, _label, rawUrl: string) => {
    return decodeFileUri(rawUrl) ?? whole;
  });
  result = result.replace(FILE_URI_RE, (uri) => {
    const trailing = /[.,;:]+$/.exec(uri)?.[0] ?? "";
    const bare = trailing ? uri.slice(0, -trailing.length) : uri;
    const decoded = decodeFileUri(bare);
    return decoded ? `${decoded}${trailing}` : uri;
  });
  return result;
}

function trimPathPunctuation(value: string): string {
  return value.replace(/[.,;:!?]+$/, "");
}

function extractMarkdownPath(value: string): string | undefined {
  const match = MARKDOWN_LINK_RE.exec(value.trim());
  if (!match) return undefined;
  const target = match[1] ?? "";
  if (/^file:\/\//i.test(target)) return decodeFileUri(target);
  if (target.startsWith("/") || /^[A-Za-z]:[\\/]/.test(target)) return target;
  return undefined;
}

function addPathsFromText(text: string, add: (value: string) => void): void {
  if (!text) return;
  for (const match of text.matchAll(MARKDOWN_FILE_LINK_RE)) {
    add(decodeFileUri(match[2] ?? "") ?? "");
  }
  for (const match of text.matchAll(FILE_URI_RE)) {
    add(decodeFileUri(trimPathPunctuation(match[0])) ?? "");
  }
  for (const value of [text, normalizeFileLinks(text)]) {
    for (const match of value.matchAll(UNIX_ABS_PATH_RE)) add(trimPathPunctuation(match[0]));
    for (const match of value.matchAll(WINDOWS_ABS_PATH_RE)) add(trimPathPunctuation(match[0]));
  }
}

/**
 * Paths mentioned by the conversation, newest message first. Used to recover
 * a tool-call path when the model replaces part of it with "[invalid URL]".
 */
export function collectPathCandidates(messages: readonly ChatMessageLike[]): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const add = (value: string): void => {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    paths.push(trimmed);
  };

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role === "system") continue;
    addPathsFromText(message.text, add);
    for (const result of message.toolResults ?? []) addPathsFromText(result.text, add);
    for (const call of message.toolCalls ?? []) {
      try {
        addPathsFromText(JSON.stringify(call.input ?? {}), add);
      } catch {
        // unserializable input: nothing to recover from it
      }
    }
  }
  return paths;
}

function isPathKey(key: string): boolean {
  const compact = key.replace(/[_-]/g, "").toLowerCase();
  if (PATH_KEYS.has(compact)) return true;
  return compact.endsWith("path") || compact.endsWith("paths") || compact.endsWith("filename");
}

function normalizeForMatch(value: string): string {
  return value.replace(/\\/g, "/");
}

function repairPlaceholderPath(value: string, candidates: readonly string[]): string | undefined {
  const match = INVALID_URL_RE.exec(value);
  if (!match) return undefined;
  const prefix = value.slice(0, match.index);
  const suffix = value.slice(match.index + match[0].length);
  if (!prefix && !suffix) return candidates.length === 1 ? candidates[0] : undefined;

  const matches = candidates.filter(
    (candidate) =>
      candidate.startsWith(prefix) &&
      candidate.endsWith(suffix) &&
      candidate.length > prefix.length + suffix.length,
  );
  let pool = matches;
  if (pool.length === 0) {
    const normalizedPrefix = normalizeForMatch(prefix);
    const normalizedSuffix = normalizeForMatch(suffix);
    pool = candidates.filter((candidate) => {
      const normalized = normalizeForMatch(candidate);
      return (
        normalized.startsWith(normalizedPrefix) &&
        normalized.endsWith(normalizedSuffix) &&
        normalized.length > normalizedPrefix.length + normalizedSuffix.length
      );
    });
  }
  if (pool.length === 0) return undefined;
  return [...pool].sort((left, right) => left.length - right.length)[0];
}

function normalizeToolPathString(value: string, candidates: readonly string[]): string {
  let result = value;
  if (/^file:\/\//i.test(result)) {
    result = decodeFileUri(result) ?? result;
  } else {
    const markdownPath = extractMarkdownPath(result);
    if (markdownPath) result = markdownPath;
  }
  if (INVALID_URL_RE.test(result)) {
    result = repairPlaceholderPath(result, candidates) ?? result;
  }
  return result;
}

export interface PathRepair {
  readonly field: string;
  readonly before: string;
  readonly after: string;
}

export interface RepairedToolInput {
  readonly input: Record<string, unknown>;
  readonly repairs: PathRepair[];
}

/**
 * Normalize file URIs in path-like tool arguments and restore paths the model
 * corrupted with "[invalid URL]" using candidates from the conversation.
 * Other string fields (file contents, commands, summaries…) are left alone.
 */
export function repairToolCallPaths(
  input: Record<string, unknown>,
  candidates: readonly string[],
): RepairedToolInput {
  const repairs: PathRepair[] = [];

  const visit = (value: unknown, key: string | undefined, field: string): unknown => {
    if (typeof value === "string") {
      if (!key || !isPathKey(key)) return value;
      const next = normalizeToolPathString(value, candidates);
      if (next !== value) repairs.push({ field, before: value, after: next });
      return next;
    }
    if (Array.isArray(value)) {
      const pathArray = key !== undefined && isPathKey(key);
      let changed = false;
      const next = value.map((item, index) => {
        const itemField = `${field}[${index}]`;
        if (pathArray && typeof item === "string") {
          const normalized = normalizeToolPathString(item, candidates);
          if (normalized !== item) {
            repairs.push({ field: itemField, before: item, after: normalized });
            changed = true;
            return normalized;
          }
          return item;
        }
        const repaired = visit(item, pathArray ? key : undefined, itemField);
        if (repaired !== item) changed = true;
        return repaired;
      });
      return changed ? next : value;
    }
    if (value && typeof value === "object") {
      let changed = false;
      const next: Record<string, unknown> = {};
      for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
        const childField = field ? `${field}.${childKey}` : childKey;
        const repaired = visit(childValue, childKey, childField);
        if (repaired !== childValue) changed = true;
        next[childKey] = repaired;
      }
      return changed ? next : value;
    }
    return value;
  };

  const repaired = visit(input, undefined, "") as Record<string, unknown>;
  return { input: repaired, repairs };
}
