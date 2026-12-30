// Parsing of the StreamGenerate streaming response.
//
// The body is the anti-XSSI prefix `)]}'` followed by length-framed JSON
// payloads: `<utf16-length>\n<json>`. Each payload is an array of "parts";
// part[2] is itself a JSON string whose [4] holds candidate snapshots. A
// candidate's text/thoughts are cumulative snapshots, not deltas, so callers
// diff consecutive snapshots (see `deltaFromSnapshot`).

export interface Citation {
  id: number;
  title?: string;
  url: string;
}

export interface CandidateSnapshot {
  rcid: string;
  text: string;
  thoughts: string;
  /** candidate[8][0] === 2 marks the completed turn. */
  completed: boolean;
  /** Web sources behind `[cite: N]` markers, from candidate[12] field 43. */
  citations: Citation[];
}

export interface StreamEvent {
  cid?: string;
  rid?: string;
  candidates: CandidateSnapshot[];
  /** True when inner[25] is a string: the turn is saved to history. */
  final: boolean;
  errorCode?: number;
}

export function getPath(value: unknown, path: readonly number[]): unknown {
  let current: unknown = value;
  for (const index of path) {
    if (!Array.isArray(current) || index < 0 || index >= current.length) {
      return undefined;
    }
    current = current[index];
  }
  return current;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

const CARD_CONTENT_RE = /^https?:\/\/googleusercontent\.com\/card_content\/\d+/;
const ARTIFACTS_RE = /https?:\/\/googleusercontent\.com\/(?:\w+\/)*\d+\n*/g;
const FLICKER_ESC_RE = /\\+[`*_~].*$/;

/**
 * Remove Gemini's temporary markdown-escape flicker and attachment URLs.
 * Streaming snapshots may end with a transient closing fence artifact, but a
 * completed snapshot keeps its closing fence so trailing fenced tool calls are
 * recognized as complete instead of cut off.
 */
export function cleanText(raw: string, completed = false): string {
  if (!raw) return "";
  let text = raw.replace(ARTIFACTS_RE, "");
  if (!completed && text.endsWith("\n```")) text = text.slice(0, -4);
  return text.replace(FLICKER_ESC_RE, "");
}

/**
 * Delta between two cumulative snapshots. Falls back to the common prefix so
 * a mid-stream escape rewrite does not resend the whole answer.
 */
export function deltaFromSnapshot(
  previous: string,
  next: string,
): { delta: string; full: string } {
  if (next.startsWith(previous)) {
    return { delta: next.slice(previous.length), full: next };
  }
  let common = 0;
  const limit = Math.min(previous.length, next.length);
  while (common < limit && previous[common] === next[common]) common++;
  return { delta: next.slice(common), full: next };
}

/** Incremental parser for Google's length-framed streaming bodies. */
export class FrameParser {
  private buffer = "";
  private prefixChecked = false;

  feed(chunk: string): unknown[] {
    if (chunk) this.buffer += chunk;
    this.stripPrefixOnce();
    const frames: unknown[] = [];
    for (;;) {
      this.buffer = this.buffer.replace(/^\s+/, "");
      if (!this.buffer) break;
      const marker = /^(\d+)\n/.exec(this.buffer);
      if (!marker) break; // partial length marker: wait for more input
      const expected = Number(marker[1]);
      // Google counts the length from the newline after the digits through
      // the newline after the JSON payload, so the payload starts at the
      // digits end (marker[0] also covers that first newline).
      const start = marker[1].length;
      // String.length counts UTF-16 code units, matching Google's framing.
      if (this.buffer.length < start + expected) break;
      const payload = this.buffer.slice(start, start + expected);
      this.buffer = this.buffer.slice(start + expected);
      if (!payload.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(payload);
        if (Array.isArray(parsed)) frames.push(...parsed);
        else frames.push(parsed);
      } catch {
        // Skip malformed frames; the next frame usually recovers the turn.
      }
    }
    return frames;
  }

  private stripPrefixOnce(): void {
    if (this.prefixChecked) return;
    const prefix = ")]}'";
    if (this.buffer.length < prefix.length && prefix.startsWith(this.buffer)) {
      return;
    }
    if (this.buffer.startsWith(prefix)) {
      this.buffer = this.buffer.slice(prefix.length);
    }
    this.prefixChecked = true;
  }
}

/**
 * Read a JSPB field from its positional slot or from the sparse bundle kept
 * in the container's final dict slot (1-based keys, e.g. field 43 -> "44").
 */
export function getField(container: unknown, index: number): unknown {
  if (!Array.isArray(container) || container.length === 0) return undefined;
  let value: unknown = index >= 0 && index < container.length ? container[index] : undefined;
  const empty =
    value === null ||
    value === undefined ||
    (Array.isArray(value) && value.length === 0) ||
    (typeof value === "object" && !Array.isArray(value));
  if (empty) {
    const last = container[container.length - 1];
    if (last && typeof last === "object" && !Array.isArray(last)) {
      value = (last as Record<string, unknown>)[String(index + 1)];
    }
  }
  return value === null ? undefined : value;
}

const CITE_MARKER_RE = /\[cite:\s*([\d,\s]+)\]/;
const CITE_NUMBER_RE = /\d+/g;

function citationNumbers(marker: string): string[] {
  const bracket = CITE_MARKER_RE.exec(marker);
  const source = bracket ? bracket[1]! : marker;
  return source.match(CITE_NUMBER_RE) ?? [];
}

/** Resolve `[cite: N]` marker groups to deduplicated sources sorted by number. */
export function extractCitations(groups: unknown): Citation[] {
  if (!Array.isArray(groups)) return [];
  const resolved = new Map<number, Citation>();
  for (const group of groups) {
    const marker = getPath(group, [0, 0]);
    const entries = getPath(group, [1]);
    if (typeof marker !== "string" || !Array.isArray(entries)) continue;
    const numbers = citationNumbers(marker);
    for (let i = 0; i < numbers.length && i < entries.length; i += 1) {
      const id = Number(numbers[i]);
      if (!Number.isFinite(id) || resolved.has(id)) continue;
      const entry = entries[i];
      const url = getPath(entry, [3, 0, 1]);
      if (typeof url !== "string" || !url) continue;
      const title = getPath(entry, [3, 0, 2]);
      resolved.set(id, {
        id,
        url,
        ...(typeof title === "string" && title ? { title } : {}),
      });
    }
  }
  return [...resolved.values()].sort((a, b) => a.id - b.id);
}

function parseCandidate(candidate: unknown): CandidateSnapshot | undefined {
  const rcid = asString(getPath(candidate, [0]));
  if (!rcid) return undefined;
  let text = asString(getPath(candidate, [1, 0]));
  if (CARD_CONTENT_RE.test(text)) {
    text = asString(getPath(candidate, [22, 0])) || text;
  }
  const richContent = getPath(candidate, [12]);
  const completed = getPath(candidate, [8, 0]) === 2;
  return {
    rcid,
    text: cleanText(text, completed),
    thoughts: cleanText(asString(getPath(candidate, [37, 0, 0])), completed),
    completed,
    citations: extractCitations(getField(richContent, 43)),
  };
}

/** Turn parsed frames (parts) into stream events, skipping noise parts. */
export function extractEvents(parts: readonly unknown[]): StreamEvent[] {
  const events: StreamEvent[] = [];
  for (const part of parts) {
    const errorCode = getPath(part, [5, 2, 0, 1, 0]);
    const innerRaw = getPath(part, [2]);
    if (typeof innerRaw !== "string") {
      if (typeof errorCode === "number") {
        events.push({ candidates: [], final: false, errorCode });
      }
      continue;
    }
    let inner: unknown;
    try {
      inner = JSON.parse(innerRaw);
    } catch {
      continue;
    }
    const cid = asString(getPath(inner, [1, 0])) || undefined;
    const rid = asString(getPath(inner, [1, 1])) || undefined;
    const rawCandidates = getPath(inner, [4]);
    const candidates: CandidateSnapshot[] = [];
    if (Array.isArray(rawCandidates)) {
      for (const candidate of rawCandidates) {
        const parsed = parseCandidate(candidate);
        if (parsed) candidates.push(parsed);
      }
    }
    const event: StreamEvent = {
      cid,
      rid,
      candidates,
      final: typeof getPath(inner, [25]) === "string",
    };
    if (typeof errorCode === "number") event.errorCode = errorCode;
    if (cid || rid || candidates.length > 0 || event.errorCode) {
      events.push(event);
    }
  }
  return events;
}

/** Parse a whole (non-streamed) response body into events. */
export function parseResponseText(text: string): StreamEvent[] {
  const parser = new FrameParser();
  const events = extractEvents(parser.feed(text));
  events.push(...extractEvents(parser.feed("")));
  return events;
}
