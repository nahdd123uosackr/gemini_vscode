import * as vscode from "vscode";
import { AUTH_PROVIDER_ID, GeminiAuthProvider } from "./auth.js";
import { openSignInPage, registerCommands } from "./commands.js";
import { GeminiChatProvider } from "./provider.js";
import { LocalServer } from "./server.js";
import { SessionStore } from "./store.js";
import { GeminiTaskSessions } from "./taskSessions.js";

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Gemini Web");
  const log = (message: string): void => {
    const time = new Date().toLocaleTimeString("en-GB", { hour12: false });
    output.appendLine(`[${time}] ${message}`);
  };

  const store = new SessionStore(context.secrets);
  const server = new LocalServer(store, log);
  const commandCtx = { store, server, log, showLog: () => output.show(true) };
  const provider = new GeminiChatProvider(store, server, log);

  const auth = new GeminiAuthProvider(store, () => openSignInPage(commandCtx));
  const taskSessions = new GeminiTaskSessions(
    { sessionStore: store, server },
    context.globalState,
    log,
  );
  const disposables: vscode.Disposable[] = [
    output,
    provider,
    store,
    auth,
    taskSessions,
    { dispose: () => void server.dispose() },
    vscode.lm.registerLanguageModelChatProvider("geminiweb", provider),
    vscode.authentication.registerAuthenticationProvider(
      AUTH_PROVIDER_ID,
      "Gemini Web (unofficial)",
      auth,
      { supportsMultipleAccounts: false },
    ),
    ...registerCommands(commandCtx),
  ];

  const statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100,
  );
  statusBar.command = "geminiWeb.signInBrowser";
  disposables.push(statusBar);

  const updateStatusBar = (): void => {
    void (async () => {
      const hasSession = await store.hasWebSession();
      const hasApiKey = Boolean(await store.getApiKey());
      const md = new vscode.MarkdownString();
      md.appendMarkdown("**Gemini Web (unofficial)**\n\n");
      md.appendMarkdown(
        `- Web session: ${hasSession ? "synced" : "not synced"}\n`,
      );
      md.appendMarkdown(`- API key: ${hasApiKey ? "set" : "not set"}\n`);
      md.appendMarkdown(
        `- Browser relay: ${server.relayConnected ? "connected" : "disconnected"}\n`,
      );
      md.appendMarkdown(`- Local server: 127.0.0.1:${server.port}\n\n`);
      md.appendMarkdown("Click to sign in with the browser.");
      statusBar.tooltip = md;
      if (hasSession || hasApiKey) {
        statusBar.text = "$(sparkle) Gemini Web";
      } else {
        statusBar.text = "$(sparkle) Gemini Web: sign in";
      }
      statusBar.show();
    })();
  };

  disposables.push(store.onDidChange(updateStatusBar));
  disposables.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("geminiWeb")) provider.refresh();
    }),
  );
  context.subscriptions.push(...disposables);

  if (taskSessions.register()) {
    log("Gemini task sessions registered (chatSessionsProvider).");
  }

  // Announce the model list right away so the Copilot Chat picker picks the
  // models up on install, before any sign-in/sync has happened.
  queueMicrotask(() => provider.refresh());

  const preferredPort = vscode.workspace
    .getConfiguration("geminiWeb")
    .get<number>("port", 47831);
  void server
    .start(preferredPort)
    .then((port) => {
      log(`Local server listening on 127.0.0.1:${port}.`);
      provider.refresh();
      updateStatusBar();
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      log(`Local server failed: ${message}`);
      void vscode.window.showWarningMessage(
        "Gemini Web: could not start the loopback server. Browser sync is unavailable; paste cookies manually instead.",
      );
    });
  updateStatusBar();
}

export function deactivate(): void {
  // Subscriptions (including the server wrapper below) are disposed by VS Code.
}
