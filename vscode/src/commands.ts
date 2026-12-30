import * as vscode from "vscode";
import {
  fetchInitTokens,
  parseCookieInput,
  type GeminiWebError,
} from "@gemini-vscode/core";
import type { LocalServer } from "./server.js";
import type { SessionStore } from "./store.js";
import type { Logger } from "./logger.js";
import type { PendingEditManager } from "./pendingEdits.js";
import type { ProjectIndexService } from "./projectIndexService.js";
import type { TerminalHistoryService } from "./terminalHistory.js";
import type { GeminiChatProvider } from "./provider.js";
import {
  contextCompactText,
  formatSpan,
  formatUsageReport,
  orderedPools,
  poolLabel,
  poolRemainingPercent,
  poolUsedPercent,
  quotaCompactText,
  tierLabel,
  usageLanguage,
  type UsageService,
} from "./usage.js";
import { generateCommitMessage } from "./workspaceTools.js";

export const GEMINI_WEB_URL = "https://gemini.google.com/app";

export interface CommandContext {
  store: SessionStore;
  server: LocalServer;
  log: (message: string) => void;
  showLog: () => void;
  logger: Logger;
  pending: PendingEditManager;
  index: ProjectIndexService;
  terminal: TerminalHistoryService;
  provider: GeminiChatProvider;
  usage: UsageService;
}

/** Open the sign-in page; the browser extension syncs the session automatically. */
export async function openSignInPage(ctx: CommandContext): Promise<void> {
  await vscode.env.openExternal(vscode.Uri.parse(GEMINI_WEB_URL));
  void vscode.window.showInformationMessage(
    "Sign in at gemini.google.com. If the Gemini Web Chrome extension is installed, " +
      "the session syncs to VS Code automatically once it finds this extension's local server.",
  );
}

function formatDuration(ms: number): string {
  const abs = Math.abs(ms);
  const minutes = Math.floor(abs / 60_000);
  if (minutes < 1) return `${Math.max(1, Math.round(abs / 1000))}s`;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function expiryText(expiry: number | undefined): string {
  if (!expiry) return "not reported by the browser extension";
  const delta = expiry - Date.now();
  return delta > 0
    ? `${new Date(expiry).toLocaleString()} (in ${formatDuration(delta)})`
    : `${new Date(expiry).toLocaleString()} (expired ${formatDuration(delta)} ago)`;
}

async function connectionContent(ctx: CommandContext): Promise<string> {
  const hasSession = await ctx.store.hasWebSession();
  const hasApiKey = Boolean(await ctx.store.getApiKey());
  const expiry = await ctx.store.getSessionExpiry();
  const tokens = await ctx.store.getTokens();
  const tokenAge = await ctx.store.tokensAgeMs();
  const lang = usageLanguage();
  const quota = ctx.usage.getQuota();
  const context = ctx.usage.getContextUsage();
  return [
    "Gemini Web connection",
    "",
    `Local server: 127.0.0.1:${ctx.server.port} (loopback only)`,
    `Browser relay: ${ctx.server.relayConnected ? "connected" : "not connected"}`,
    `Web session: ${hasSession ? "synced" : "not synced"}`,
    `Session cookie expiry: ${expiryText(expiry)}`,
    `Session account: ${tokens?.email ?? "unknown"} (authuser ${tokens?.authuser ?? 0})`,
    `Bootstrap tokens captured: ${
      Number.isFinite(tokenAge) ? `${formatDuration(tokenAge)} ago` : "never"
    }`,
    `Gemini quota: ${
      quota
        ? `${quotaCompactText(quota, lang)} (${lang === "ko" ? "남음" : "remaining"})`
        : ctx.usage.getQuotaError() ?? "not fetched yet"
    }`,
    `Context usage: ${
      context
        ? `${contextCompactText(context, lang)} · ~${Math.round(context.estimatedTokens).toLocaleString()} / ${context.maxInputTokens.toLocaleString()} tokens · ${context.promptChars.toLocaleString()} / ${context.capChars.toLocaleString()} chars`
        : "no request recorded yet"
    }`,
    `API key: ${hasApiKey ? "set" : "not set"}`,
    `Pending edits: ${ctx.pending.count}`,
    `Project index files: ${ctx.index.fileCount}`,
    "",
    "No pairing token: the browser extension finds the server by probing " +
      "127.0.0.1 ports and checking its /health service marker.",
    "",
    "Models:",
    ctx.provider.modelHealthSummary(),
  ].join("\n");
}

async function showConnectionStatus(ctx: CommandContext, title = "Gemini Web connection"): Promise<void> {
  const content = await connectionContent(ctx);
  const doc = await vscode.workspace.openTextDocument({
    content: title === "Gemini Web connection" ? content : content.replace(/^Gemini Web connection/, title),
    language: "plaintext",
  });
  await vscode.window.showTextDocument(doc, { preview: true });
}

async function showQuickMenu(ctx: CommandContext): Promise<void> {
  const hasSession = await ctx.store.hasWebSession();
  const hasApiKey = Boolean(await ctx.store.getApiKey());
  const expiry = await ctx.store.getSessionExpiry();
  const tokens = await ctx.store.getTokens();
  const deep = ctx.logger.deepEnabled;
  const inline = vscode.workspace
    .getConfiguration("geminiWeb")
    .get<boolean>("inlineCompletions.enabled", false);
  const autoCommit = vscode.workspace
    .getConfiguration("geminiWeb")
    .get<boolean>("autoCommit.enabled", false);
  const sessionLine = hasSession
    ? `$(globe) Web session: synced${tokens?.email ? ` (${tokens.email})` : ""}${
        expiry ? ` · cookie ${expiry > Date.now() ? `expires in ${formatDuration(expiry - Date.now())}` : "expired"}` : ""
      }`
    : "$(globe) Web session: not synced";
  const lang = usageLanguage();
  const quota = ctx.usage.getQuota();
  const quotaError = ctx.usage.getQuotaError();
  const context = ctx.usage.getContextUsage();
  const usageLabel = quota
    ? `$(dashboard) ${quotaCompactText(quota, lang)}`
    : `$(dashboard) ${lang === "ko" ? "사용량 / 한도 확인" : "Check usage / quota"}`;
  const usageDescription = [
    hasSession
      ? quota
        ? lang === "ko"
          ? "남은 사용한도"
          : "remaining quota"
        : quotaError
          ? `${lang === "ko" ? "한도 확인 실패" : "quota unavailable"}`
          : lang === "ko"
            ? "확인 중…"
            : "checking…"
      : lang === "ko"
        ? "웹 세션 필요"
        : "web session needed",
    context
      ? `${contextCompactText(context, lang)} · ~${Math.round(context.estimatedTokens).toLocaleString()}/${context.maxInputTokens.toLocaleString()} tokens`
      : lang === "ko"
        ? "ctx 기록 없음"
        : "ctx —",
  ].join(" · ");
  interface MenuItem extends vscode.QuickPickItem {
    action?: string;
  }
  const items: MenuItem[] = [
    {
      label: sessionLine,
      description: `${hasApiKey ? "API key set" : "API key not set"} · relay ${
        ctx.server.relayConnected ? "connected" : "disconnected"
      } · server :${ctx.server.port}`,
      action: "connectionStatus",
    },
    {
      label: usageLabel,
      description: usageDescription,
      action: "geminiWeb.showUsage",
    },
    {
      label: `$(diff) Pending edits: ${ctx.pending.count} · $(database) Project index: ${ctx.index.fileCount} files`,
      description: `Inline completions ${inline ? "on" : "off"} · Auto-commit ${autoCommit ? "on" : "off"} · Deep debug ${deep ? "on" : "off"}`,
      action: "reviewPendingEdits",
    },
    { label: "Account", kind: vscode.QuickPickItemKind.Separator },
    { label: "$(sign-in) Sign in with Browser", action: "geminiWeb.signInBrowser" },
    { label: "$(link-external) Open gemini.google.com", action: "geminiWeb.openWeb" },
    { label: "$(plug) Test Connection", action: "geminiWeb.testConnection" },
    { label: "$(key) Paste Session Cookies", action: "geminiWeb.pasteCookies" },
    { label: "$(key) Set Gemini API Key", action: "geminiWeb.setApiKey" },
    { label: "$(trash) Clear Gemini API Key", action: "geminiWeb.clearApiKey" },
    { label: "$(shield) Token / Connection Status", action: "geminiWeb.tokenStatus" },
    { label: "$(sign-out) Sign Out", action: "geminiWeb.signOut" },
    { label: "Editor & Git", kind: vscode.QuickPickItemKind.Separator },
    { label: "$(edit) Edit Code…", description: "Ctrl+Shift+Alt+I", action: "geminiWeb.editCode" },
    { label: "$(comment-discussion) Review Code (line comments)", action: "geminiWeb.reviewCode" },
    { label: "$(git-pull-request) Review Uncommitted Changes", action: "geminiWeb.reviewChanges" },
    { label: "$(wrench) Fix All Problems in This File", action: "geminiWeb.fixAllProblems" },
    { label: "$(git-commit) Generate Commit Message", action: "geminiWeb.generateCommitMessage" },
    { label: "$(sparkle) Toggle Inline Completions", action: "geminiWeb.toggleInlineCompletions" },
    { label: "$(globe) Change Language", action: "geminiWeb.selectLanguage" },
    { label: "Auto-commit & Review", kind: vscode.QuickPickItemKind.Separator },
    { label: "$(git-commit) Turn Auto-commit On/Off", action: "geminiWeb.toggleAutoCommit" },
    { label: "$(play) Auto-commit: Check Now", action: "geminiWeb.autoCommitNow" },
    { label: "$(discard) Undo Last Auto-commit", action: "geminiWeb.undoAutoCommit" },
    { label: `$(check-all) Review Pending Agent Changes (${ctx.pending.count})`, action: "geminiWeb.reviewPendingEdits" },
    { label: "$(check) Keep Pending Agent Changes", action: "geminiWeb.keepPendingEdits" },
    { label: "$(discard) Undo Pending Agent Changes", action: "geminiWeb.undoPendingEdits" },
    { label: "$(history) Undo Last Kept Agent Batch", action: "geminiWeb.undoLastAgentEdit" },
    { label: "Project & Models", kind: vscode.QuickPickItemKind.Separator },
    { label: "$(search) Search the Project…", action: "geminiWeb.searchProject" },
    { label: "$(map) Show Project Map", action: "geminiWeb.showProjectMap" },
    { label: "$(refresh) Rebuild Project Index", action: "geminiWeb.rebuildProjectIndex" },
    { label: "$(sync) Update Models / Clear Model Warnings", action: "geminiWeb.refreshModels" },
    { label: "Diagnostics", kind: vscode.QuickPickItemKind.Separator },
    { label: "$(cloud-download) Check for Updates (GitHub Releases)", action: "geminiWeb.checkForUpdates" },
    { label: "$(bug) Toggle Deep Debug Mode", action: "geminiWeb.toggleDeepDebug" },
    { label: "$(output) Show Log", action: "geminiWeb.showLog" },
    { label: "$(save) Export Log (.txt)", action: "geminiWeb.exportLog" },
    { label: "$(clear-all) Clear Log", action: "geminiWeb.clearLog" },
    { label: "$(question) Get Started (Walkthrough)", action: "openWalkthrough" },
  ];
  const picked = await vscode.window.showQuickPick<MenuItem>(items, {
    title: "Gemini Web",
    placeHolder: "Choose an action",
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (!picked?.action) return;
  if (picked.action === "connectionStatus") {
    await showConnectionStatus(ctx);
  } else if (picked.action === "reviewPendingEdits") {
    await ctx.pending.review();
  } else if (picked.action === "openWalkthrough") {
    try {
      await vscode.commands.executeCommand(
        "workbench.action.openWalkthrough",
        "nahdd123uosackr.gemini-web-vscode#geminiWeb.gettingStarted",
      );
    } catch {
      // Older VS Code builds may not support the walkthrough command.
    }
  } else {
    await vscode.commands.executeCommand(picked.action);
  }
}

export function registerCommands(ctx: CommandContext): vscode.Disposable[] {
  const disposables: vscode.Disposable[] = [];
  const register = (id: string, handler: (...args: any[]) => Promise<void> | void): void => {
    disposables.push(vscode.commands.registerCommand(id, handler));
  };

  register("geminiWeb.signInBrowser", async () => {
    await openSignInPage(ctx);
  });

  register("geminiWeb.pasteCookies", async () => {
    const psid = await vscode.window.showInputBox({
      title: "Gemini Web session cookies",
      prompt: "__Secure-1PSID value (or a pasted Cookie header)",
      password: true,
      ignoreFocusOut: true,
    });
    if (!psid) return;
    const cookies = parseCookieInput(psid);
    if (!cookies["__Secure-1PSID"]) {
      void vscode.window.showErrorMessage("Could not find a __Secure-1PSID cookie in that input.");
      return;
    }
    const tsid = await vscode.window.showInputBox({
      title: "Gemini Web session cookies",
      prompt: "__Secure-1PSIDTS value (optional, press Enter to skip)",
      password: true,
      ignoreFocusOut: true,
    });
    if (tsid) Object.assign(cookies, parseCookieInput(tsid.includes("=") ? tsid : `__Secure-1PSIDTS=${tsid}`));
    await ctx.store.setCookies(cookies);
    void vscode.window.showInformationMessage("Gemini Web session cookies stored in SecretStorage.");
  });

  register("geminiWeb.setApiKey", async () => {
    const key = await vscode.window.showInputBox({
      title: "Gemini API key (AI Studio)",
      prompt: "AIza… key from aistudio.google.com/apikey",
      password: true,
      ignoreFocusOut: true,
    });
    if (!key) return;
    await ctx.store.setApiKey(key.trim());
    void vscode.window.showInformationMessage("Gemini API key stored. API models are now available in the chat model picker.");
  });

  register("geminiWeb.clearApiKey", async () => {
    await ctx.store.clearApiKey();
    void vscode.window.showInformationMessage("Gemini API key cleared.");
  });

  register("geminiWeb.signOut", async () => {
    const choice = await vscode.window.showWarningMessage(
      "Sign out of Gemini Web? Stored cookies, bootstrap tokens and the API key will be deleted from VS Code. To sign out of Google in the browser too, use the companion extension's “Sign out of Google” button.",
      { modal: true },
      "Sign Out",
    );
    if (choice !== "Sign Out") return;
    await ctx.store.clearAll();
    void vscode.window.showInformationMessage("Signed out of Gemini Web.");
  });

  register("geminiWeb.connectionStatus", async () => {
    await showConnectionStatus(ctx);
  });

  register("geminiWeb.tokenStatus", async () => {
    await showConnectionStatus(ctx, "Gemini Web token status");
  });

  register("geminiWeb.showUsage", async () => {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: "Gemini Web: checking usage…" },
      () => ctx.usage.refresh(),
    );
    const lang = usageLanguage();
    const tokens = await ctx.store.getTokens();
    const quota = ctx.usage.getQuota();
    const quotaError = ctx.usage.getQuotaError();
    const context = ctx.usage.getContextUsage();
    const now = Date.now();
    const items: Array<vscode.QuickPickItem & { action?: "refresh" | "copy" }> = [];
    items.push({
      label: lang === "ko" ? "사용한도" : "Usage quota",
      kind: vscode.QuickPickItemKind.Separator,
    });
    if (quota) {
      items.push({
        label:
          lang === "ko"
            ? `${tierLabel(quota.subscriptionTier, lang)} 플랜 (${quota.subscriptionTier || "?"})`
            : `${tierLabel(quota.subscriptionTier, lang)} plan (${quota.subscriptionTier || "?"})`,
        description: `${tokens?.email ?? ""}${tokens?.email ? " · " : ""}${
          lang === "ko" ? "업데이트 " : "updated "
        }${new Date(quota.fetchedAt).toLocaleTimeString()}`,
      });
      for (const pool of orderedPools(quota.pools)) {
        const used = poolUsedPercent(pool);
        const remaining = poolRemainingPercent(pool);
        const details: string[] = [];
        if (pool.remainingCredits !== undefined) {
          details.push(
            lang === "ko"
              ? `크레딧 ${pool.remainingCredits}`
              : `${pool.remainingCredits} credits`,
          );
        }
        if (pool.resetsAt !== undefined) {
          const when = new Date(pool.resetsAt).toLocaleString();
          const delta = pool.resetsAt - now;
          if (delta > 0) {
            details.push(
              lang === "ko"
                ? `초기화 ${when} (${formatSpan(delta)} 후)`
                : `resets ${when} (in ${formatSpan(delta)})`,
            );
          } else {
            details.push(
              lang === "ko" ? `초기화 ${when} (곧)` : `resets ${when} (soon)`,
            );
          }
        }
        items.push({
          label:
            lang === "ko"
              ? `${poolLabel(pool.poolType, lang)} — 잔여 ${remaining}% (사용 ${used}%)`
              : `${poolLabel(pool.poolType, lang)} — ${remaining}% remaining (${used}% used)`,
          description: details.join(" · "),
        });
      }
    } else {
      items.push({
        label:
          lang === "ko"
            ? "사용한도 정보를 가져오지 못했습니다"
            : "Could not fetch usage quota",
        description: quotaError ?? "",
      });
    }
    items.push({
      label:
        lang === "ko"
          ? "컨텍스트 사용량 (마지막 요청)"
          : "Context usage (last request)",
      kind: vscode.QuickPickItemKind.Separator,
    });
    if (context) {
      items.push(
        {
          label:
            lang === "ko"
              ? `컨텍스트: ${context.contextPercent.toFixed(1)}%`
              : `Context: ${context.contextPercent.toFixed(1)}%`,
          description: `~${Math.round(context.estimatedTokens).toLocaleString()} / ${context.maxInputTokens.toLocaleString()} tokens`,
        },
        {
          label:
            lang === "ko"
              ? `프롬프트: ${context.promptChars.toLocaleString()} chars`
              : `Prompt: ${context.promptChars.toLocaleString()} chars`,
          description: `~${Math.round(context.estimatedTokens).toLocaleString()} tokens`,
        },
        {
          label:
            lang === "ko"
              ? `문자 예산: ${context.capPercent.toFixed(1)}%`
              : `Char budget: ${context.capPercent.toFixed(1)}%`,
          description: `${context.promptChars.toLocaleString()} / ${context.capChars.toLocaleString()} chars`,
        },
        {
          label:
            lang === "ko"
              ? `모델: ${context.modelName}`
              : `Model: ${context.modelName}`,
          description: `${context.modelId} · ${context.transport}`,
        },
        {
          label:
            lang === "ko"
              ? `메시지 ${context.messageCount} · 시스템/도구 지침 ${context.systemChars.toLocaleString()} chars`
              : `Messages ${context.messageCount} · system/tool instructions ${context.systemChars.toLocaleString()} chars`,
          description: new Date(context.timestamp).toLocaleString(),
        },
      );
    } else {
      items.push({
        label:
          lang === "ko"
            ? "아직 기록된 요청이 없습니다"
            : "No request recorded yet",
      });
    }
    items.push({
      label: lang === "ko" ? "작업" : "Actions",
      kind: vscode.QuickPickItemKind.Separator,
    });
    items.push(
      {
        label: `$(refresh) ${lang === "ko" ? "사용량 새로고침" : "Refresh usage"}`,
        action: "refresh",
      },
      {
        label: `$(copy) ${lang === "ko" ? "상세 내용 복사" : "Copy details"}`,
        action: "copy",
      },
    );
    const picked = await vscode.window.showQuickPick(items, {
      title: lang === "ko" ? "Gemini Web 사용량 & 컨텍스트" : "Gemini Web usage & context",
      placeHolder:
        lang === "ko"
          ? "사용한도와 컨텍스트 사용량"
          : "Remaining quota and context usage",
      matchOnDescription: true,
    });
    if (picked?.action === "refresh") {
      await vscode.commands.executeCommand("geminiWeb.showUsage");
    } else if (picked?.action === "copy") {
      const content = formatUsageReport({
        quota,
        quotaError,
        context,
        accountEmail: tokens?.email,
        lang,
        now,
      });
      await vscode.env.clipboard.writeText(content);
      void vscode.window.showInformationMessage(
        lang === "ko"
          ? "사용량 상세 내용을 클립보드에 복사했습니다."
          : "Usage details copied to clipboard.",
      );
    }
  });

  register("geminiWeb.openWeb", async () => {
    await vscode.env.openExternal(vscode.Uri.parse(GEMINI_WEB_URL));
  });

  register("geminiWeb.testConnection", async () => {
    await testConnection(ctx);
  });

  register("geminiWeb.showLog", async () => {
    ctx.logger.show();
  });

  register("geminiWeb.showMenu", async () => {
    await showQuickMenu(ctx);
  });

  register("geminiWeb.toggleDeepDebug", async () => {
    const config = vscode.workspace.getConfiguration("geminiWeb");
    const next = !config.get<boolean>("debug.deep", false);
    await config.update("debug.deep", next, vscode.ConfigurationTarget.Global);
    if (next) ctx.logger.show();
    void vscode.window.showInformationMessage(`Gemini Web deep debug mode ${next ? "enabled" : "disabled"}.`);
  });

  register("geminiWeb.exportLog", async () => {
    await ctx.logger.exportTo();
  });

  register("geminiWeb.clearLog", async () => {
    ctx.logger.clear();
    void vscode.window.showInformationMessage("Gemini Web log cleared.");
  });

  register("geminiWeb.selectLanguage", async () => {
    const config = vscode.workspace.getConfiguration("geminiWeb");
    const current = config.get<string>("language", "auto");
    const picked = await vscode.window.showQuickPick(
      [
        { label: "auto", description: "Follow VS Code's display language (Korean/Spanish/English), else mirror the user" },
        { label: "en", description: "Always reply in English" },
        { label: "ko", description: "Always reply in Korean" },
        { label: "es", description: "Always reply in Spanish" },
      ].map((item) => ({ ...item, picked: item.label === current })),
      { title: "Gemini Web language", placeHolder: `Current: ${current}` },
    );
    if (!picked) return;
    await config.update("language", picked.label, vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage(`Gemini Web language set to ${picked.label}.`);
  });

  register("geminiWeb.refreshModels", async () => {
    ctx.provider.clearModelIssues();
    const summary = ctx.provider.modelHealthSummary();
    ctx.log(`Model health reset.\n${summary}`);
    void vscode.window.showInformationMessage(
      "Gemini Web models refreshed; temporary model warnings cleared. Custom models come from geminiWeb.models.custom.",
    );
  });

  register("geminiWeb.searchProject", async () => {
    await ctx.index.searchQuickPick();
  });

  register("geminiWeb.showProjectMap", async () => {
    await ctx.index.showProjectMap();
  });

  register("geminiWeb.rebuildProjectIndex", async () => {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Gemini Web: rebuilding project index…", cancellable: false },
      () => ctx.index.rebuild(),
    );
    void vscode.window.showInformationMessage(
      `Gemini Web project index rebuilt (${ctx.index.fileCount} files).`,
    );
  });

  register("geminiWeb.reviewPendingEdits", async () => {
    await ctx.pending.review();
  });

  register("geminiWeb.keepPendingEdits", async () => {
    await ctx.pending.keep();
  });

  register("geminiWeb.undoPendingEdits", async () => {
    ctx.pending.discard();
  });

  register("geminiWeb.showPendingEditDiff", async () => {
    await ctx.pending.showDiff();
  });

  register("geminiWeb.nextPendingEdit", async () => {
    await ctx.pending.step(1);
  });

  register("geminiWeb.previousPendingEdit", async () => {
    await ctx.pending.step(-1);
  });

  register("geminiWeb.discardAllPendingEdits", async () => {
    const choice = await vscode.window.showWarningMessage(
      `Discard all ${ctx.pending.count} pending Gemini edit(s)?`,
      { modal: true },
      "Discard",
    );
    if (choice === "Discard") ctx.pending.discard();
  });

  register("geminiWeb.undoLastAgentEdit", async () => {
    await ctx.pending.undoLastBatch();
  });

  register("geminiWeb.generateCommitMessage", async () => {
    try {
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Gemini Web: writing commit message…", cancellable: false },
        () => generateCommitMessage(ctx),
      );
      ctx.log(`Generated commit message:\n${result.message}`);
      if (!result.scmUpdated) {
        const doc = await vscode.workspace.openTextDocument({ language: "plaintext", content: result.message });
        await vscode.window.showTextDocument(doc, { preview: true });
      }
    } catch (error) {
      void vscode.window.showWarningMessage(
        `Gemini Web: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });

  register("geminiWeb.toggleInlineCompletions", async () => {
    await toggleInlineCompletionsCommand();
  });

  register("geminiWeb.triggerInlineCompletion", async () => {
    await vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
  });

  return disposables;
}

async function toggleInlineCompletionsCommand(): Promise<void> {
  const config = vscode.workspace.getConfiguration("geminiWeb");
  const current = config.get<boolean>("inlineCompletions.enabled", false);
  await config.update("inlineCompletions.enabled", !current, vscode.ConfigurationTarget.Global);
  void vscode.window.showInformationMessage(`Gemini inline completions ${!current ? "enabled" : "disabled"}.`);
}

async function testConnection(ctx: CommandContext): Promise<void> {
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "Gemini Web: testing connection…",
      cancellable: false,
    },
    async () => {
      const lines: string[] = [
        `Loopback server: 127.0.0.1:${ctx.server.port}`,
        `Browser relay: ${ctx.server.relayConnected ? "connected" : "not connected"}`,
      ];
      const cookies = await ctx.store.getCookies();
      if (cookies?.["__Secure-1PSID"]) {
        try {
          const tokens = await fetchInitTokens(fetch, cookies);
          lines.push(
            `Web session: OK (bl present: ${Boolean(tokens.bl)}, hl: ${tokens.hl ?? "?"}, account: ${tokens.email ?? "unknown"})`,
          );
          await ctx.store.setTokens(tokens);
          const expiry = await ctx.store.getSessionExpiry();
          lines.push(`Cookie expiry: ${expiryText(expiry)}`);
        } catch (error) {
          lines.push(`Web session: FAILED — ${describe(error)}`);
        }
      } else {
        lines.push("Web session: none synced yet");
      }
      const apiKey = await ctx.store.getApiKey();
      if (apiKey) {
        try {
          const res = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
          );
          lines.push(`API key: ${res.ok ? "OK" : `FAILED (HTTP ${res.status})`}`);
        } catch (error) {
          lines.push(`API key: FAILED — ${describe(error)}`);
        }
      }
      lines.push(`Pending edits: ${ctx.pending.count}`);
      lines.push(`Project index files: ${ctx.index.fileCount}`);
      lines.push(`Models:\n${ctx.provider.modelHealthSummary()}`);
      const message = lines.join("\n");
      ctx.log(`Test connection\n${message}`);
      const ok = lines.some((l) => l.includes(": OK"));
      if (ok) {
        void vscode.window.showInformationMessage(`Gemini Web connection OK. Details in the output channel.`);
      } else {
        void vscode.window.showWarningMessage(
          "Gemini Web connection not ready yet. See the Gemini Web output channel for details.",
        );
      }
    },
  );
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export type { GeminiWebError };
