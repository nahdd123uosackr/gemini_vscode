import { extractInitTokens, LIST_ACCOUNTS_URL } from "@gemini-vscode/core";

// The gemini.google.com page embeds its bootstrap values (SNlM0e, bl, ...)
// in WIZ_global_data. Forward them to the background worker, which caches
// them for relay jobs and syncs them to VS Code alongside the cookies.
const tokens = extractInitTokens(document.documentElement.innerHTML);
const accountMatch = /^\/u\/(\d+)(?:\/|$)/.exec(location.pathname);
const authuser = accountMatch ? Number(accountMatch[1]) : 0;
if (tokens.at) {
  chrome.runtime
    .sendMessage({ type: "initTokens", tokens: { ...tokens, authuser } })
    .catch(() => {
      // Background may be asleep; it re-fetches the tokens on demand.
    });
}

// listAccounts runs in the page's origin: the accounts.google.com endpoint
// rejects extension-origin requests, but accepts the Gemini page session.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "fetchGoogleAccounts") return false;
  void (async () => {
    try {
      const response = await fetch(LIST_ACCOUNTS_URL, { credentials: "include" });
      if (!response.ok) {
        throw new Error(`Google account list failed (HTTP ${response.status}).`);
      }
      sendResponse({ ok: true, html: await response.text() });
    } catch (error) {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
  return true;
});
