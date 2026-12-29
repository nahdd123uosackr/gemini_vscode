import { DEFAULT_PORT } from "@gemini-vscode/core";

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
  pairingSet: boolean;
  port: number;
  relayConnected: boolean;
  lastSyncAt: number;
  lastError: string;
}

async function refreshStatus(): Promise<void> {
  const statusEl = el<HTMLDivElement>("status");
  const reply = (await chrome.runtime.sendMessage({ type: "getStatus" })) as StatusReply;
  const lines: string[] = [
    reply.relayConnected
      ? chrome.i18n.getMessage("statusRelayOn")
      : chrome.i18n.getMessage("statusRelayOff"),
    reply.lastSyncAt
      ? `${chrome.i18n.getMessage("statusSynced")} ${new Date(reply.lastSyncAt).toLocaleTimeString()}`
      : chrome.i18n.getMessage("statusNotSynced"),
  ];
  if (reply.lastError) lines.push(reply.lastError);
  statusEl.textContent = lines.join("\n");
  statusEl.dataset.ok = reply.relayConnected && reply.lastSyncAt ? "true" : "false";
}

async function init(): Promise<void> {
  localize();
  const pairingInput = el<HTMLInputElement>("pairing");
  const portInput = el<HTMLInputElement>("port");
  const stored = await chrome.storage.local.get(["gw_pairing", "gw_port"]);
  if (typeof stored.gw_pairing === "string") pairingInput.value = stored.gw_pairing;
  portInput.value = String(
    typeof stored.gw_port === "number" ? stored.gw_port : DEFAULT_PORT,
  );

  el<HTMLButtonElement>("save").addEventListener("click", () => {
    void (async () => {
      await chrome.runtime.sendMessage({
        type: "saveSettings",
        pairing: pairingInput.value.trim(),
        port: Number(portInput.value) || DEFAULT_PORT,
      });
      await refreshStatus();
    })();
  });
  el<HTMLButtonElement>("sync").addEventListener("click", () => {
    void (async () => {
      await chrome.runtime.sendMessage({ type: "syncNow" });
      await refreshStatus();
    })();
  });
  el<HTMLButtonElement>("open").addEventListener("click", () => {
    void chrome.runtime.sendMessage({ type: "openGemini" });
  });
  await refreshStatus();
}

void init();
