import * as vscode from "vscode";
import type { SessionStore } from "./store.js";

/** Warns before the synced web session cookies expire and refreshes status periodically. */
export class SessionMonitor implements vscode.Disposable {
  private timer: ReturnType<typeof setInterval> | undefined;
  private warnedExpiry: number | undefined;
  private expiredNotified: number | undefined;
  private readonly sub: vscode.Disposable;

  constructor(
    private readonly store: SessionStore,
    private readonly log: (message: string) => void,
    private readonly onTick: () => void,
  ) {
    this.timer = setInterval(() => void this.check(), 60_000);
    this.sub = store.onDidChange(() => {
      void this.check();
      this.onTick();
    });
  }

  async check(): Promise<void> {
    try {
      const expiry = await this.store.getSessionExpiry();
      if (!expiry) return;
      const now = Date.now();
      const notify = vscode.workspace
        .getConfiguration("geminiWeb")
        .get<boolean>("notifications.tokenExpiry", true);
      if (expiry <= now) {
        if (this.expiredNotified !== expiry) {
          this.expiredNotified = expiry;
          this.log(`Gemini web session cookie expired at ${new Date(expiry).toISOString()}.`);
          if (!notify) return;
          void vscode.window
            .showWarningMessage(
              "Gemini Web: the synced web session cookie has expired. Refresh gemini.google.com or switch account in the browser extension, then sync again.",
              "Sign in with Browser",
            )
            .then((choice) => {
              if (choice === "Sign in with Browser") {
                void vscode.commands.executeCommand("geminiWeb.signInBrowser");
              }
            });
        }
        return;
      }
      const remaining = expiry - now;
      if (remaining <= 5 * 60_000 && this.warnedExpiry !== expiry) {
        this.warnedExpiry = expiry;
        if (!notify) return;
        void vscode.window.showWarningMessage(
          "Gemini Web: the synced web session cookie expires in about 5 minutes. Refresh gemini.google.com in the browser to renew it.",
        );
      }
    } catch (error) {
      this.log(`Session expiry check failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.onTick();
    }
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.sub.dispose();
  }
}
