import * as vscode from "vscode";
import { AUTH_PROVIDER_ID, GeminiAuthProvider } from "./auth.js";
import { AutoCommitManager } from "./autoCommit.js";
import { registerChatParticipant } from "./chatParticipant.js";
import { openSignInPage, registerCommands } from "./commands.js";
import { registerEditorCodeActions, registerEditorCommands } from "./editor.js";
import { GeminiInlineCompletionProvider } from "./inlineCompletions.js";
import { Logger } from "./logger.js";
import { PendingEditManager } from "./pendingEdits.js";
import { ProjectIndexService } from "./projectIndexService.js";
import { GeminiChatProvider } from "./provider.js";
import { ReviewService } from "./review.js";
import { LocalServer } from "./server.js";
import { SessionMonitor } from "./sessionMonitor.js";
import { SessionStore } from "./store.js";
import { GeminiTaskSessions } from "./taskSessions.js";
import { TerminalHistoryService } from "./terminalHistory.js";
import { registerReleaseUpdater } from "./updater.js";
import {
  contextCompactText,
  quotaCompactText,
  quotaTooltipMarkdown,
  UsageService,
  usageLanguage,
} from "./usage.js";
import { registerWorkspaceTools } from "./workspaceTools.js";

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Gemini Web");
  const logger = new Logger(output);
  const log = (message: string): void => {
    logger.log(message);
  };

  const store = new SessionStore(context.secrets);
  const server = new LocalServer(store, log);
  const pending = new PendingEditManager(log);
  const terminal = new TerminalHistoryService(log);
  const index = new ProjectIndexService(log);
  const usage = new UsageService(store, server, log);
  const provider = new GeminiChatProvider(store, server, log, context.globalState);
  provider.setProjectContextProvider((query) => index.contextFor(query));
  provider.setContextUsageListener((stats) => usage.setContextUsage(stats));

  const editorDeps = { store, server, log, pending };
  const review = new ReviewService(editorDeps);
  const toolDeps = { store, server, log, index, pending, terminal };
  const workspaceTools = registerWorkspaceTools(toolDeps);

  const autoCommit = new AutoCommitManager({
    store,
    server,
    log,
    pending,
    state: context.workspaceState,
  });

  const commandCtx = {
    store,
    server,
    log,
    showLog: () => logger.show(),
    logger,
    pending,
    index,
    terminal,
    provider,
    usage,
  };
  const auth = new GeminiAuthProvider(store, () => openSignInPage(commandCtx));
  const taskSessions = new GeminiTaskSessions(
    { sessionStore: store, server, onContextUsage: (stats) => usage.setContextUsage(stats) },
    context.globalState,
    log,
  );
  const inlineProvider = new GeminiInlineCompletionProvider({ store, server, log });

  const statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100,
  );
  statusBar.command = "geminiWeb.showMenu";
  const usageBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    98,
  );
  usageBar.command = "geminiWeb.showUsage";
  const pendingBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    99,
  );
  pendingBar.command = "geminiWeb.reviewPendingEdits";

  const disposables: vscode.Disposable[] = [
    logger,
    provider,
    store,
    auth,
    taskSessions,
    pending,
    terminal,
    index,
    review,
    autoCommit,
    inlineProvider,
    usage,
    statusBar,
    usageBar,
    pendingBar,
    ...workspaceTools.disposables,
    { dispose: () => void server.dispose() },
    vscode.lm.registerLanguageModelChatProvider("geminiweb", provider),
    vscode.authentication.registerAuthenticationProvider(
      AUTH_PROVIDER_ID,
      "Gemini Web (unofficial)",
      auth,
      { supportsMultipleAccounts: false },
    ),
    vscode.languages.registerInlineCompletionItemProvider(
      [{ scheme: "file" }, { scheme: "untitled" }],
      inlineProvider,
    ),
    ...registerEditorCommands(editorDeps),
    ...registerEditorCodeActions(editorDeps),
    registerChatParticipant({ store, server, log, terminal }),
    ...registerCommands(commandCtx),
    ...registerReleaseUpdater(context, log),
  ];

  const updateStatusBar = (): void => {
    void (async () => {
      const hasSession = await store.hasWebSession();
      const hasApiKey = Boolean(await store.getApiKey());
      const expiry = await store.getSessionExpiry();
      const tokens = await store.getTokens();
      const deep = logger.deepEnabled;
      const pendingCount = pending.count;
      const quota = usage.getQuota();
      const quotaError = usage.getQuotaError();
      const context = usage.getContextUsage();
      const lang = usageLanguage();
      const md = new vscode.MarkdownString();
      md.appendMarkdown("**Gemini Web (unofficial)**\n\n");
      md.appendMarkdown(`- Web session: ${hasSession ? "synced" : "not synced"}\n`);
      if (hasSession) {
        md.appendMarkdown(`- Account: ${tokens?.email ?? "unknown"}\n`);
        if (expiry) {
          const delta = expiry - Date.now();
          md.appendMarkdown(
            `- Cookie expiry: ${
              delta > 0 ? `in ${Math.round(delta / 60_000)} min` : "expired"
            }\n`,
          );
        }
      }
      if (hasSession) {
        if (quota) {
          md.appendMarkdown(
            `- Gemini quota: ${quotaCompactText(quota, lang)} (${
              lang === "ko" ? "잔여" : "remaining"
            })\n`,
          );
        } else {
          md.appendMarkdown(
            `- Gemini quota: ${
              quotaError ? `unavailable — ${quotaError}` : lang === "ko" ? "확인 중…" : "checking…"
            }\n`,
          );
        }
        if (context) {
          md.appendMarkdown(
            `- Context: ${contextCompactText(context, lang)} · ~${Math.round(context.estimatedTokens).toLocaleString()} / ${context.maxInputTokens.toLocaleString()} tokens · ${context.promptChars.toLocaleString()} / ${context.capChars.toLocaleString()} chars (${context.modelName})\n`,
          );
        }
      }
      md.appendMarkdown(`- API key: ${hasApiKey ? "set" : "not set"}\n`);
      md.appendMarkdown(
        `- Browser relay: ${server.relayConnected ? "connected" : "disconnected"}\n`,
      );
      md.appendMarkdown(`- Local server: 127.0.0.1:${server.port}\n`);
      md.appendMarkdown(`- Pending edits: ${pendingCount}\n`);
      md.appendMarkdown(`- Project index: ${index.fileCount} file(s)\n`);
      md.appendMarkdown(`- Deep debug: ${deep ? "on" : "off"}\n\n`);
      md.appendMarkdown("Click for the Gemini Web quick menu.");
      statusBar.tooltip = md;
      if (hasSession || hasApiKey) {
        const ctxSuffix = hasSession && context ? ` · ${contextCompactText(context, lang)}` : "";
        statusBar.text = `$(sparkle) Gemini Web${ctxSuffix}${deep ? " $(bug)" : ""}${pendingCount > 0 ? ` $(diff) ${pendingCount}` : ""}`;
      } else {
        statusBar.text = `$(sparkle) Gemini Web: sign in${deep ? " $(bug)" : ""}`;
      }
      statusBar.show();
      if (hasSession) {
        if (quota) {
          usageBar.text = `$(dashboard) ${quotaCompactText(quota, lang)}`;
        } else if (usage.isRefreshing()) {
          usageBar.text = `$(dashboard) ${lang === "ko" ? "사용량 확인 중…" : "Checking usage…"}`;
        } else {
          usageBar.text = `$(dashboard) ${lang === "ko" ? "사용량 확인" : "Usage"}`;
        }
        usageBar.tooltip = quotaTooltipMarkdown(quota, quotaError, context, lang);
        usageBar.show();
      } else {
        usageBar.hide();
      }
      void vscode.commands.executeCommand("setContext", "geminiWeb.hasPendingEdits", pendingCount > 0);
      if (pendingCount > 0) {
        pendingBar.text = `$(diff) ${pendingCount} pending`;
        pendingBar.tooltip = `${pendingCount} Gemini edit(s) waiting for review — click to review (Keep/Undo).`;
        pendingBar.show();
      } else {
        pendingBar.hide();
      }
    })();
  };

  const sessionMonitor = new SessionMonitor(store, log, updateStatusBar);
  disposables.push(
    sessionMonitor,
    usage.onDidChange(updateStatusBar),
    store.onDidChange(() => {
      updateStatusBar();
      void usage.ensureFresh();
    }),
    pending.onDidChangePending(updateStatusBar),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("geminiWeb")) {
        provider.refresh();
        updateStatusBar();
      }
    }),
    {
      dispose: () => {
        if (statusInterval) clearInterval(statusInterval);
      },
    },
  );
  let statusInterval: ReturnType<typeof setInterval> | undefined;
  statusInterval = setInterval(() => {
    updateStatusBar();
    void usage.ensureFresh();
  }, 30_000);
  context.subscriptions.push(...disposables);

  if (taskSessions.register()) {
    log("Gemini task sessions registered (chatSessionsProvider).");
  }

  // Announce the model list right away so the Copilot Chat picker picks the
  // models up on install, before any sign-in/sync has happened.
  queueMicrotask(() => provider.refresh());
  void index.initialize().catch((error: unknown) => {
    log(`Project index initialization failed: ${error instanceof Error ? error.message : String(error)}`);
  });

  const preferredPort = vscode.workspace
    .getConfiguration("geminiWeb")
    .get<number>("port", 47831);
  void server
    .start(preferredPort)
    .then((port) => {
      log(`Local server listening on 127.0.0.1:${port}.`);
      provider.refresh();
      updateStatusBar();
      void usage.ensureFresh();
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      log(`Local server failed: ${message}`);
      void vscode.window.showWarningMessage(
        "Gemini Web: could not start the loopback server. Browser sync is unavailable; paste cookies manually instead.",
      );
    });
  updateStatusBar();
  void sessionMonitor.check();
  void usage.ensureFresh();
}

export function deactivate(): void {
  // Subscriptions are disposed by VS Code.
}
