// Parsing of the StreamGenerate streaming response.
//
// The body is the anti-XSSI prefix `)]}'` followed by length-framed JSON
// payloads: `<utf16-length>\n<json>`. Each payload is an array of "parts";
// part[2] is itself a JSON string whose [4] holds candidate snapshots. A
// candidate's text/thoughts are cumulative snapshots, not deltas, so callers
// diff consecutive snapshots (see `deltaFromSnapshot`).

export interface CandidateSnapshot {
  rcid: string;
  text: string;
  thoughts: string;
  /** candidate[8][0] === 2 marks the completed turn. */
  completed: boolean;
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

/** Remove Gemini's temporary markdown-escape flicker and attachment URLs. */
export function cleanText(raw: string): string {
  if (!raw) return "";
  let text = raw.replace(ARTIFACTS_RE, "");
  if (text.endsWith("\n```")) text = text.slice(0, -4);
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

function parseCandidate(candidate: unknown): CandidateSnapshot | undefined {
  const rcid = asString(getPath(candidate, [0]));
  if (!rcid) return undefined;
  let text = asString(getPath(candidate, [1, 0]));
  if (CARD_CONTENT_RE.test(text)) {
    text = asString(getPath(candidate, [22, 0])) || text;
  }
  return {
    rcid,
    text: cleanText(text),
    thoughts: cleanText(asString(getPath(candidate, [37, 0, 0]))),
    completed: getPath(candidate, [8, 0]) === 2,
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
