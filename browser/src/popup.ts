import { isGeminiServerHealth, SERVER_PORTS } from "@gemini-vscode/core";

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing #${id}`);
  return node as T;
}

function localize(): void {
  document.title = chrome.i18n.getMessage("extName");
  document.querySelectorAll<HTMLElement>("[data-i18n]").forEach((node) => {
    const key = node.dataset.i18n;
    if (key) node.textContent = chrome.i18n.getMessage(key);
  });
}

interface StatusReply {
  port: number;
  relayConnected: boolean;
  hasGoogleSession: boolean;
  lastSyncAt: number;
  lastError: string;
}

/** Probe the candidate ports like the background does; popup-local check. */
async function probeVsCode(): Promise<number | null> {
  const checks = SERVER_PORTS.map(async (port) => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      const health: unknown = await response.json();
      return isGeminiServerHealth(health) ? port : null;
    } catch {
      return null;
    }
  });
  for (const result of await Promise.all(checks)) {
    if (result) return result;
  }
  return null;
}

async function refreshStatus(): Promise<void> {
  const statusEl = el<HTMLDivElement>("status");
  const reply = (await chrome.runtime.sendMessage({ type: "getStatus" })) as StatusReply;
  const vsCodePort = await probeVsCode();
  const lines: string[] = [
    vsCodePort
      ? `${chrome.i18n.getMessage("statusVsCodeOn")} (:${vsCodePort})`
      : chrome.i18n.getMessage("statusVsCodeOff"),
    reply.relayConnected
      ? chrome.i18n.getMessage("statusRelayOn")
      : chrome.i18n.getMessage("statusRelayOff"),
    reply.hasGoogleSession
      ? chrome.i18n.getMessage("statusGoogleOn")
      : chrome.i18n.getMessage("statusGoogleOff"),
    reply.lastSyncAt
      ? `${chrome.i18n.getMessage("statusSynced")} ${new Date(reply.lastSyncAt).toLocaleTimeString()}`
      : chrome.i18n.getMessage("statusNotSynced"),
  ];
  if (reply.lastError) lines.push(reply.lastError);
  statusEl.textContent = lines.join("\n");
  const ok = Boolean(vsCodePort && reply.lastSyncAt);
  statusEl.dataset.ok = ok ? "true" : "false";
}

async function init(): Promise<void> {
  localize();
  el<HTMLButtonElement>("open").addEventListener("click", () => {
    void chrome.runtime.sendMessage({ type: "openGemini" });
  });
  el<HTMLButtonElement>("sync").addEventListener("click", () => {
    void (async () => {
      await chrome.runtime.sendMessage({ type: "syncNow" });
      await refreshStatus();
    })();
  });
  el<HTMLButtonElement>("copy").addEventListener("click", () => {
    void (async () => {
      const button = el<HTMLButtonElement>("copy");
      const reply = (await chrome.runtime.sendMessage({
        type: "copyCookies",
      })) as { cookieHeader: string };
      if (reply.cookieHeader) {
        await navigator.clipboard.writeText(reply.cookieHeader);
        const original = button.textContent;
        button.textContent = chrome.i18n.getMessage("popupCopied");
        setTimeout(() => {
          button.textContent = original;
        }, 1600);
      }
      await refreshStatus();
    })();
  });
  await refreshStatus();
}

void init();
