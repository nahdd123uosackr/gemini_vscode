// Gemini web account usage limits. The `/usage` page embeds a small
// `ViewerRpcs__viewer_rpcs_v1` payload (`getUsageInfo`) in an
// `application/json` script as an event stream. There is no documented API,
// so this parser reads that payload and tolerates extra wrapper layers.

import { BROWSER_UA, GeminiWebError } from "./client.js";
import { geminiBaseUrl } from "./request.js";
import { buildCookieHeader, type SessionCookies } from "./token.js";

export const GEMINI_USAGE_URL = "https://gemini.google.com/usage";
export const USAGE_POOL_FIVE_HOURLY = "GXU_FIVE_HOURLY";
export const USAGE_POOL_WEEKLY = "GXU_WEEKLY";
export const USAGE_POOL_DAILY = "BOUNDED_CAP_DAILY";

export interface GeminiUsagePool {
  /** Raw pool id, e.g. GXU_FIVE_HOURLY, GXU_WEEKLY, BOUNDED_CAP_DAILY. */
  poolType: string;
  /** Fraction 0..1 as reported by Gemini (0.25 = 25% used). */
  percentageUsed: number;
  /** Remaining credits reported for this pool, when present. */
  remainingCredits?: number;
  /** Next reset time (epoch ms), when reported. */
  resetsAt?: number;
}

export interface GeminiUsageInfo {
  /** Subscription tier string, e.g. TIER0 for a free account. */
  subscriptionTier: string;
  pools: GeminiUsagePool[];
  /** When the data was parsed/fetched (epoch ms). */
  fetchedAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse JSON, tolerating a streamed chunk whose final closing bracket is cut off. */
function parseJsonLenient(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Gemini's usage script event chunk can omit the last `]` of the array.
    const trimmed = text.trim();
    for (const suffix of ["]", "}", "]}", "}]"]) {
      try {
        return JSON.parse(trimmed + suffix);
      } catch {
        // Try the next repair shape.
      }
    }
    return undefined;
  }
}

interface SearchBudget {
  left: number;
}

/**
 * Find the object holding `subscriptionTier` + `pools`. The page stores the
 * payload as nested JSON strings (`events[].chunk`), so strings that look
 * like JSON are parsed while searching.
 */
function findUsageNode(
  value: unknown,
  budget: SearchBudget,
  depth = 0,
): Record<string, unknown> | undefined {
  if (budget.left <= 0 || depth > 24 || value == null) return undefined;
  budget.left -= 1;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("{") || trimmed.startsWith("[")) &&
      (trimmed.includes("pools") || trimmed.includes("getUsageInfo"))
    ) {
      const parsed = parseJsonLenient(trimmed);
      return parsed === undefined ? undefined : findUsageNode(parsed, budget, depth + 1);
    }
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findUsageNode(item, budget, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (typeof value.subscriptionTier === "string" && Array.isArray(value.pools)) {
    return value;
  }
  for (const child of Object.values(value)) {
    const found = findUsageNode(child, budget, depth + 1);
    if (found) return found;
  }
  return undefined;
}

function normalizePool(raw: unknown): GeminiUsagePool | null {
  if (!isRecord(raw) || typeof raw.poolType !== "string" || !raw.poolType) return null;
  let used = Number(raw.percentageUsed);
  if (!Number.isFinite(used) || used < 0) used = 0;
  // The UI reports fractions; tolerate a percentage value too.
  if (used > 1 && used <= 100) used /= 100;
  used = Math.min(1, Math.max(0, used));
  const credits = Number(raw.remainingCredits);
  let resetsAt: number | undefined;
  if (isRecord(raw.gxu) && typeof raw.gxu.windowRefreshesAt === "string") {
    const parsed = Date.parse(raw.gxu.windowRefreshesAt);
    if (Number.isFinite(parsed) && parsed > 0) resetsAt = parsed;
  }
  return {
    poolType: raw.poolType,
    percentageUsed: used,
    ...(Number.isFinite(credits) && credits >= 0 ? { remainingCredits: credits } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

function normalizeUsageNode(
  node: Record<string, unknown>,
  now: number,
): GeminiUsageInfo | null {
  const pools = (Array.isArray(node.pools) ? node.pools : [])
    .map(normalizePool)
    .filter((pool): pool is GeminiUsagePool => pool !== null);
  if (pools.length === 0) return null;
  return {
    subscriptionTier: typeof node.subscriptionTier === "string" ? node.subscriptionTier : "",
    pools,
    fetchedAt: now,
  };
}

/**
 * Parse the usage/quota payload embedded in the `gemini.google.com/usage` HTML.
 * Returns null when the page has no usable payload (e.g. a sign-in page).
 */
export function parseGeminiUsageHtml(html: string, now = Date.now()): GeminiUsageInfo | null {
  if (!html || (!html.includes("pools") && !html.includes("getUsageInfo"))) return null;
  const scriptPattern = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(scriptPattern)) {
    const tag = match[0];
    const raw = match[1]?.trim();
    if (!raw) continue;
    // Prefer JSON-typed scripts, but fall back to any script containing the
    // payload marker when the page changes attribute order/type.
    const isJsonScript = /type\s*=\s*["']application\/json["']/i.test(tag);
    if (!isJsonScript && !raw.includes("getUsageInfo") && !raw.includes("percentageUsed")) {
      continue;
    }
    if (!raw.startsWith("{") && !raw.startsWith("[")) continue;
    const parsed = parseJsonLenient(raw);
    if (parsed === undefined) continue;
    const node = findUsageNode(parsed, { left: 20_000 });
    if (node) {
      const info = normalizeUsageNode(node, now);
      if (info) return info;
    }
  }
  return null;
}

/** Direct transport: fetch the usage page with synced browser cookies. */
export async function fetchGeminiUsage(
  fetchFn: typeof fetch,
  cookies: SessionCookies,
  options: { hl?: string; authuser?: number; signal?: AbortSignal } = {},
): Promise<GeminiUsageInfo> {
  const cookieHeader = buildCookieHeader(cookies);
  const url = new URL(`${geminiBaseUrl(options.authuser)}/usage`);
  if (options.hl) url.searchParams.set("hl", options.hl);
  const response = await fetchFn(url.toString(), {
    headers: {
      "User-Agent": BROWSER_UA,
      Accept: "text/html,application/xhtml+xml",
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    },
    redirect: "follow",
    signal: options.signal,
  });
  if (response.status === 429) {
    throw new GeminiWebError(
      "Your IP address has been temporarily flagged by Google (HTTP 429).",
      { status: 429 },
    );
  }
  if (!response.ok) {
    throw new GeminiWebError(
      `Failed to load Gemini usage page (HTTP ${response.status}).`,
      { status: response.status },
    );
  }
  const info = parseGeminiUsageHtml(await response.text());
  if (!info) {
    throw new GeminiWebError(
      "Gemini usage page did not include quota data. Sign in at gemini.google.com and sync the session again.",
    );
  }
  return info;
}
