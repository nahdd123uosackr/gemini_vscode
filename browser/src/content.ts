import { extractInitTokens } from "@gemini-vscode/core";

// The gemini.google.com page embeds its bootstrap values (SNlM0e, bl, ...)
// in WIZ_global_data. Forward them to the background worker, which caches
// them for relay jobs and syncs them to VS Code alongside the cookies.
const tokens = extractInitTokens(document.documentElement.innerHTML);
if (tokens.at) {
  chrome.runtime.sendMessage({ type: "initTokens", tokens }).catch(() => {
    // Background may be asleep; it re-fetches the tokens on demand.
  });
}
