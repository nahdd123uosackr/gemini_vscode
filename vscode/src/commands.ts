import * as vscode from "vscode";
import {
  fetchInitTokens,
  parseCookieInput,
  type GeminiWebError,
} from "@gemini-vscode/core";
import type { LocalServer } from "./server.js";
import type { SessionStore } from "./store.js";

export const GEMINI_WEB_URL = "https://gemini.google.com/app";

export interface CommandContext {
  store: SessionStore;
  server: LocalServer;
  log: (message: string) => void;
  showLog: () => void;
}

/** Open the sign-in page; the browser extension syncs the session automatically. */
export async function openSignInPage(ctx: CommandContext): Promise<void> {
  await vscode.env.openExternal(vscode.Uri.parse(GEMINI_WEB_URL));
  void vscode.window.showInformationMessage(
    "Sign in at gemini.google.com. If the Gemini Web Chrome extension is installed, " +
      "the session syncs to VS Code automatically once it finds this extension's local server.",
  );
}

export function registerCommands(ctx: CommandContext): vscode.Disposable[] {
  const disposables: vscode.Disposable[] = [];

  disposables.push(
    vscode.commands.registerCommand("geminiWeb.signInBrowser", async () => {
      await openSignInPage(ctx);
    }),
  );

  disposables.push(
    vscode.commands.registerCommand("geminiWeb.pasteCookies", async () => {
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
    }),
  );

  disposables.push(
    vscode.commands.registerCommand("geminiWeb.setApiKey", async () => {
      const key = await vscode.window.showInputBox({
        title: "Gemini API key (AI Studio)",
        prompt: "AIza… key from aistudio.google.com/apikey",
        password: true,
        ignoreFocusOut: true,
      });
      if (!key) return;
      await ctx.store.setApiKey(key.trim());
      void vscode.window.showInformationMessage("Gemini API key stored. API models are now available in the chat model picker.");
    }),
  );

  disposables.push(
    vscode.commands.registerCommand("geminiWeb.clearApiKey", async () => {
      await ctx.store.clearApiKey();
      void vscode.window.showInformationMessage("Gemini API key cleared.");
    }),
  );

  disposables.push(
    vscode.commands.registerCommand("geminiWeb.signOut", async () => {
      const choice = await vscode.window.showWarningMessage(
        "Sign out of Gemini Web? Stored cookies, bootstrap tokens and the API key will be deleted from VS Code.",
        { modal: true },
        "Sign Out",
      );
      if (choice !== "Sign Out") return;
      await ctx.store.clearAll();
      void vscode.window.showInformationMessage("Signed out of Gemini Web.");
    }),
  );

  disposables.push(
    vscode.commands.registerCommand("geminiWeb.connectionStatus", async () => {
      const hasSession = await ctx.store.hasWebSession();
      const hasApiKey = Boolean(await ctx.store.getApiKey());
      const doc = await vscode.workspace.openTextDocument({
        content:
          `Gemini Web connection\n\n` +
          `Local server: 127.0.0.1:${ctx.server.port} (0.0.0.0 bind: no, loopback only)\n` +
          `Browser relay: ${ctx.server.relayConnected ? "connected" : "not connected"}\n` +
          `Web session: ${hasSession ? "synced" : "not synced"}\n` +
          `API key: ${hasApiKey ? "set" : "not set"}\n\n` +
          "No pairing token: the Chrome extension finds the server by probing " +
          "127.0.0.1 ports and checking its /health service marker.\n",
        language: "plaintext",
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),
  );

  disposables.push(
    vscode.commands.registerCommand("geminiWeb.openWeb", async () => {
      await vscode.env.openExternal(vscode.Uri.parse(GEMINI_WEB_URL));
    }),
  );

  disposables.push(
    vscode.commands.registerCommand("geminiWeb.testConnection", async () => {
      await testConnection(ctx);
    }),
  );

  disposables.push(
    vscode.commands.registerCommand("geminiWeb.showLog", async () => {
      ctx.showLog();
    }),
  );

  return disposables;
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
          lines.push(`Web session: OK (bl present: ${Boolean(tokens.bl)}, hl: ${tokens.hl ?? "?"})`);
          await ctx.store.setTokens(tokens);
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
