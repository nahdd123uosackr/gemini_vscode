// Google multi-login account discovery. The ListAccounts endpoint returns an
// HTML page that posts an escaped JSON document to its parent:
//   window.parent.postMessage('\x5b\x22gaia.l.a.r\x22,...', 'https://gemini.google.com')
// Each account entry is ["gaia.l.a", 1, name, email, photo, ..., authuser, ...].

export const LIST_ACCOUNTS_URL =
  "https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard";

export interface GoogleAccount {
  /** Multi-login index used in gemini.google.com/u/<index>/ paths. */
  index: number;
  email: string;
  name: string;
  photo?: string;
}

function decodeJsEscapes(value: string): string {
  return value.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|.)/g, (_match, escape: string) => {
    if (escape[0] === "x" || escape[0] === "u") {
      return String.fromCharCode(parseInt(escape.slice(1), 16));
    }
    switch (escape) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "0":
        return "\0";
      case "/":
        return "/";
      case "'":
        return "'";
      case '"':
        return '"';
      case "\\":
        return "\\";
      default:
        return escape;
    }
  });
}

export function parseGoogleAccounts(html: string): GoogleAccount[] {
  const match = /postMessage\(\s*'((?:[^'\\]|\\.)*)'/.exec(html);
  if (!match) return [];
  let payload: unknown;
  try {
    payload = JSON.parse(decodeJsEscapes(match[1]));
  } catch {
    return [];
  }
  if (!Array.isArray(payload) || !Array.isArray(payload[1])) return [];
  const accounts: GoogleAccount[] = [];
  for (const entry of payload[1]) {
    if (!Array.isArray(entry) || entry[0] !== "gaia.l.a") continue;
    const email = typeof entry[3] === "string" ? entry[3] : "";
    const index = typeof entry[7] === "number" ? entry[7] : NaN;
    if (!email || !Number.isInteger(index) || index < 0) continue;
    const account: GoogleAccount = {
      index,
      email,
      name: typeof entry[2] === "string" && entry[2] ? entry[2] : email,
    };
    if (typeof entry[4] === "string" && entry[4]) account.photo = entry[4];
    accounts.push(account);
  }
  accounts.sort((a, b) => a.index - b.index);
  return accounts;
}
