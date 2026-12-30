import { isGeminiServerHealth, SERVER_PORTS, serverPortFromHealth } from "@gemini-vscode/core";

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
  accountIndex: number;
  accountEmail: string;
  expiresAt?: number;
}

interface GoogleAccount {
  index: number;
  email: string;
  name: string;
  photo?: string;
}

interface AccountsReply {
  ok: boolean;
  accounts: GoogleAccount[];
  selected: number;
  error?: string;
}

let switchingAccount = false;

function formatRemaining(ms: number): string {
  const abs = Math.abs(ms);
  const minutes = Math.floor(abs / 60_000);
  if (minutes < 1) return `${Math.max(1, Math.round(abs / 1000))}s`;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function showAccountsMessage(message: string): void {
  const errorEl = el<HTMLDivElement>("accounts-error");
  errorEl.hidden = false;
  errorEl.textContent = message;
}

function renderAccounts(reply: AccountsReply): void {
  const list = el<HTMLDivElement>("accounts");
  list.textContent = "";
  if (!reply.accounts.length) {
    showAccountsMessage(
      reply.error
        ? `${chrome.i18n.getMessage("popupAccountsFailed")} ${reply.error}`
        : chrome.i18n.getMessage("popupAccountsEmpty"),
    );
    return;
  }
  const errorEl = el<HTMLDivElement>("accounts-error");
  errorEl.hidden = true;
  errorEl.textContent = "";
  for (const account of reply.accounts) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "account" + (account.index === reply.selected ? " selected" : "");
    button.dataset.index = String(account.index);
    button.setAttribute("role", "radio");
    button.setAttribute("aria-checked", account.index === reply.selected ? "true" : "false");
    button.disabled = switchingAccount;
    button.title = account.email;

    const check = document.createElement("span");
    check.className = "account-check";
    check.textContent = account.index === reply.selected ? "✓" : "";
    const texts = document.createElement("span");
    texts.className = "account-texts";
    if (account.name && account.name !== account.email) {
      const name = document.createElement("span");
      name.className = "account-name";
      name.textContent = account.name;
      texts.appendChild(name);
    }
    const email = document.createElement("span");
    email.className = "account-email";
    email.textContent = account.email;
    texts.appendChild(email);
    button.append(check, texts);
    button.addEventListener("click", () => {
      void selectAccount(account);
    });
    list.appendChild(button);
  }
}

async function refreshAccounts(): Promise<void> {
  const list = el<HTMLDivElement>("accounts");
  if (!list.children.length) showAccountsMessage(chrome.i18n.getMessage("popupAccountsLoading"));
  try {
    const reply = (await chrome.runtime.sendMessage({ type: "listAccounts" })) as AccountsReply;
    renderAccounts(reply);
  } catch (error) {
    showAccountsMessage(
      `${chrome.i18n.getMessage("popupAccountsFailed")} ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function selectAccount(account: GoogleAccount): Promise<void> {
  if (switchingAccount) return;
  switchingAccount = true;
  document.querySelectorAll<HTMLButtonElement>("button.account").forEach((button) => {
    button.disabled = true;
  });
  showAccountsMessage(`${chrome.i18n.getMessage("popupSwitching")} ${account.email}`);
  try {
    const reply = (await chrome.runtime.sendMessage({
      type: "switchAccount",
      index: account.index,
    })) as { ok: boolean; error?: string };
    if (!reply.ok) {
      showAccountsMessage(
        `${chrome.i18n.getMessage("popupAccountsFailed")} ${reply.error ?? "unknown error"}`,
      );
    }
  } catch (error) {
    showAccountsMessage(
      `${chrome.i18n.getMessage("popupAccountsFailed")} ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    switchingAccount = false;
    await refreshAccounts();
    await refreshStatus();
  }
}

/** Probe the candidate ports like the background does; popup-local check. */
async function probeVsCode(): Promise<number | null> {
  const checks = SERVER_PORTS.map(async (port) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_500);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: controller.signal,
      });
      const health: unknown = await response.json();
      return isGeminiServerHealth(health) ? serverPortFromHealth(port, health) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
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
    ...(reply.accountEmail
      ? [`${chrome.i18n.getMessage("statusAccount")} ${reply.accountEmail}`]
      : []),
    vsCodePort
      ? `${chrome.i18n.getMessage("statusVsCodeOn")} (:${vsCodePort})`
      : chrome.i18n.getMessage("statusVsCodeOff"),
    reply.relayConnected
      ? chrome.i18n.getMessage("statusRelayOn")
      : chrome.i18n.getMessage("statusRelayOff"),
    reply.hasGoogleSession
      ? chrome.i18n.getMessage("statusGoogleOn")
      : chrome.i18n.getMessage("statusGoogleOff"),
    ...(reply.hasGoogleSession && reply.expiresAt
      ? [
          reply.expiresAt > Date.now()
            ? `${chrome.i18n.getMessage("statusExpiry")} ${new Date(reply.expiresAt).toLocaleString()} (${formatRemaining(reply.expiresAt - Date.now())})`
            : `${chrome.i18n.getMessage("statusExpired")} ${new Date(reply.expiresAt).toLocaleString()}`,
        ]
      : []),
    reply.lastSyncAt
      ? `${chrome.i18n.getMessage("statusSynced")} ${new Date(reply.lastSyncAt).toLocaleTimeString()}`
      : chrome.i18n.getMessage("statusNotSynced"),
  ];
  if (reply.lastError) lines.push(reply.lastError);
  statusEl.textContent = lines.join("\n");
  const ok = Boolean(vsCodePort && reply.lastSyncAt);
  statusEl.dataset.ok = ok ? "true" : "false";
}

interface UpdateReply {
  ok: boolean;
  current: string;
  latestTag?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  zipUrl?: string;
  releaseUrl?: string;
  error?: string;
}

const UPDATE_CACHE_KEY = "gw_updateCheck";
const UPDATE_CACHE_MS = 6 * 60 * 60 * 1000;
let checkingUpdate = false;

function setUpdateStatus(message: string, state: string): void {
  const status = el<HTMLDivElement>("update-status");
  status.textContent = message;
  status.dataset.state = state;
}

function renderUpdateReply(reply: UpdateReply, currentVersion: string): void {
  const current = reply.current || currentVersion;
  el<HTMLSpanElement>("version").textContent = `v${current}`;
  const download = el<HTMLButtonElement>("download-update");
  download.hidden = true;
  if (!reply.ok) {
    setUpdateStatus(
      `${chrome.i18n.getMessage("popupUpdateFailed")} ${reply.error ?? "unknown error"}`,
      "error",
    );
    return;
  }
  if (reply.updateAvailable) {
    setUpdateStatus(
      `${chrome.i18n.getMessage("popupUpdateAvailable")} ${reply.latestTag ?? reply.latestVersion ?? ""}`,
      "available",
    );
    download.hidden = false;
  } else {
    setUpdateStatus(chrome.i18n.getMessage("popupUpdateUpToDate"), "ok");
  }
}

async function checkForUpdates(manual: boolean): Promise<void> {
  if (checkingUpdate) return;
  checkingUpdate = true;
  const checkButton = el<HTMLButtonElement>("check-update");
  const downloadButton = el<HTMLButtonElement>("download-update");
  checkButton.disabled = true;
  const current = chrome.runtime.getManifest().version;
  el<HTMLSpanElement>("version").textContent = `v${current}`;
  try {
    if (!manual) {
      const stored = await chrome.storage.local.get(UPDATE_CACHE_KEY);
      const cache = stored[UPDATE_CACHE_KEY] as
        | { at?: number; reply?: UpdateReply }
        | undefined;
      if (
        cache?.reply?.ok &&
        cache.reply.current === current &&
        typeof cache.at === "number" &&
        Date.now() - cache.at < UPDATE_CACHE_MS
      ) {
        renderUpdateReply(cache.reply, current);
        return;
      }
    }
    setUpdateStatus(chrome.i18n.getMessage("popupUpdateChecking"), "checking");
    downloadButton.hidden = true;
    const reply = (await chrome.runtime.sendMessage({
      type: "checkForUpdates",
    })) as UpdateReply;
    renderUpdateReply(reply, current);
    if (reply.ok) {
      await chrome.storage.local.set({ [UPDATE_CACHE_KEY]: { at: Date.now(), reply } });
    }
  } catch (error) {
    setUpdateStatus(
      `${chrome.i18n.getMessage("popupUpdateFailed")} ${
        error instanceof Error ? error.message : String(error)
      }`,
      "error",
    );
  } finally {
    checkingUpdate = false;
    checkButton.disabled = false;
  }
}

function setupUpdateButtons(): void {
  el<HTMLButtonElement>("check-update").addEventListener("click", () => {
    void checkForUpdates(true);
  });
  el<HTMLButtonElement>("open-releases").addEventListener("click", () => {
    void chrome.runtime.sendMessage({ type: "openReleases" });
  });
  el<HTMLButtonElement>("download-update").addEventListener("click", () => {
    void (async () => {
      const button = el<HTMLButtonElement>("download-update");
      button.disabled = true;
      setUpdateStatus(chrome.i18n.getMessage("popupDownloadingUpdate"), "checking");
      try {
        const reply = (await chrome.runtime.sendMessage({
          type: "downloadUpdate",
        })) as { ok: boolean; error?: string };
        if (!reply.ok) throw new Error(reply.error ?? "download failed");
        setUpdateStatus(chrome.i18n.getMessage("popupUpdateDownloaded"), "ok");
        button.hidden = true;
      } catch (error) {
        setUpdateStatus(
          `${chrome.i18n.getMessage("popupUpdateFailed")} ${
            error instanceof Error ? error.message : String(error)
          }`,
          "error",
        );
      } finally {
        button.disabled = false;
      }
    })();
  });
}

function setupSignOutButton(): void {
  const button = el<HTMLButtonElement>("signout-google");
  let armed = false;
  let disarmTimer: ReturnType<typeof setTimeout> | undefined;
  const reset = (): void => {
    armed = false;
    if (disarmTimer) clearTimeout(disarmTimer);
    disarmTimer = undefined;
    button.disabled = false;
    button.classList.remove("confirming");
    button.textContent = chrome.i18n.getMessage("popupSignOutGoogle");
  };
  button.addEventListener("click", () => {
    if (!armed) {
      armed = true;
      button.classList.add("confirming");
      button.textContent = chrome.i18n.getMessage("popupSignOutConfirm");
      disarmTimer = setTimeout(reset, 4000);
      return;
    }
    if (disarmTimer) clearTimeout(disarmTimer);
    button.disabled = true;
    button.textContent = chrome.i18n.getMessage("popupSigningOut");
    void (async () => {
      try {
        const reply = (await chrome.runtime.sendMessage({ type: "signOutGoogle" })) as {
          ok: boolean;
          cookiesRemoved?: number;
          vscodeCleared?: boolean;
          error?: string;
        };
        if (!reply?.ok) {
          throw new Error(reply?.error ?? "unknown error");
        }
        button.textContent = chrome.i18n.getMessage("popupSignedOut");
        await Promise.all([refreshAccounts(), refreshStatus()]);
        setTimeout(reset, 1800);
      } catch (error) {
        showAccountsMessage(
          `${chrome.i18n.getMessage("popupSignOutFailed")} ${error instanceof Error ? error.message : String(error)}`,
        );
        reset();
      }
    })();
  });
}

async function init(): Promise<void> {
  setupSignOutButton();
  setupUpdateButtons();
  localize();
  el<HTMLSpanElement>("version").textContent = `v${chrome.runtime.getManifest().version}`;
  el<HTMLButtonElement>("add-account").addEventListener("click", () => {
    void chrome.runtime.sendMessage({ type: "openAccountChooser" });
  });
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
  await Promise.all([refreshAccounts(), refreshStatus()]);
  void checkForUpdates(false);
}

void init();
