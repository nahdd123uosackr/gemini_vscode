// Session bootstrap values embedded in the gemini.google.com page
// (WIZ_global_data): the SNlM0e XSRF token ("at"), the frontend build label
// ("bl"), the frontend session id ("f.sid"), and the account language.

export interface InitTokens {
  /** SNlM0e token; empty for guest sessions. */
  at?: string;
  /** cfb2h build label. */
  bl?: string;
  /** FdrFJe frontend session id. */
  fsid?: string;
  /** TuX5cc account language (e.g. "en", "ko"). */
  hl?: string;
  /** Signed-in Google account index for /u/<authuser>/ URLs (0 = default). */
  authuser?: number;
  /** Signed-in Google account email (WIZ_global_data oPEP7c). */
  email?: string;
}

const STRING_FIELDS = ["at", "bl", "fsid", "hl", "email"] as const;
const FIELD_PATTERNS: Record<(typeof STRING_FIELDS)[number], RegExp> = {
  at: /"SNlM0e":\s*"(.*?)"/,
  bl: /"cfb2h":\s*"(.*?)"/,
  fsid: /"FdrFJe":\s*"(.*?)"/,
  hl: /"TuX5cc":\s*"(.*?)"/,
  email: /"oPEP7c":\s*"([^"]*)"/,
};

export function extractInitTokens(html: string): InitTokens {
  const tokens: InitTokens = {};
  for (const key of STRING_FIELDS) {
    const match = FIELD_PATTERNS[key].exec(html);
    if (match?.[1]) tokens[key] = match[1];
  }
  return tokens;
}

/** Cookies the Gemini web session needs. Only the 1PSID pair is required. */
export const SESSION_COOKIE_NAMES = [
  "__Secure-1PSID",
  "__Secure-1PSIDTS",
] as const;

export type SessionCookies = Partial<Record<string, string>>;

export function hasSessionCookie(cookies: SessionCookies): boolean {
  return Boolean(cookies["__Secure-1PSID"]);
}

export function buildCookieHeader(cookies: SessionCookies): string {
  return SESSION_COOKIE_NAMES
    .filter((name) => cookies[name])
    .map((name) => `${name}=${cookies[name]}`)
    .join("; ");
}

/**
 * Parse a pasted Cookie header ("__Secure-1PSID=..; __Secure-1PSIDTS=..")
 * or a raw 1PSID value into session cookies. Unknown names are dropped so a
 * pasted full header never drags unrelated cookies into the extension.
 */
/**
 * Pick the session cookies out of a chrome.cookies result list. The 1PSID
 * cookies live on the parent `.google.com` domain (not gemini.google.com),
 * so callers must query by domain as well as by URL and merge the results.
 */
export function pickSessionCookies(
  list: readonly { name: string; value: string }[],
): SessionCookies {
  const picked: SessionCookies = {};
  for (const cookie of list) {
    if ((SESSION_COOKIE_NAMES as readonly string[]).includes(cookie.name) && cookie.value) {
      picked[cookie.name] = cookie.value;
    }
  }
  return picked;
}

export function parseCookieInput(input: string): SessionCookies {
  const trimmed = input.trim();
  if (!trimmed) return {};
  if (!trimmed.includes("=")) {
    return { "__Secure-1PSID": trimmed };
  }
  const cookies: SessionCookies = {};
  for (const part of trimmed.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if ((SESSION_COOKIE_NAMES as readonly string[]).includes(name) && value) {
      cookies[name] = value;
    }
  }
  return cookies;
}
