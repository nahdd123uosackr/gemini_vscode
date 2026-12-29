import * as vscode from "vscode";
import type { SessionStore } from "./store.js";

export const AUTH_PROVIDER_ID = "geminiweb";
const SESSION_ID = "geminiweb-account";

/**
 * Accounts-menu entry mirroring the browser session: signing in opens
 * gemini.google.com and waits for the companion extension to sync the
 * session cookies over loopback.
 */
export class GeminiAuthProvider implements vscode.AuthenticationProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.AuthenticationProviderAuthenticationSessionsChangeEvent>();
  readonly onDidChangeSessions = this.emitter.event;

  constructor(
    private readonly store: SessionStore,
    private readonly openSignInPage: () => Promise<string>,
  ) {
    store.onDidChange(() => this.fire());
  }

  async getSessions(
    _scopes?: readonly string[],
    _options?: vscode.AuthenticationProviderSessionOptions,
  ): Promise<vscode.AuthenticationSession[]> {
    if (!(await this.store.hasAnyAuth())) return [];
    const label = (await this.store.getApiKey())
      ? "Gemini API key"
      : "Gemini web session";
    return [
      {
        id: SESSION_ID,
        // Placeholder: the real session lives in SecretStorage and is only
        // ever used by this extension over loopback.
        accessToken: "gemini-web-session",
        account: { id: "gemini-account", label },
        scopes: [],
      },
    ];
  }

  async createSession(
    _scopes: readonly string[],
    _options: vscode.AuthenticationProviderSessionOptions,
  ): Promise<vscode.AuthenticationSession> {
    const pairing = await this.openSignInPage();
    void pairing;
    const synced = await this.waitForSync(180_000);
    if (!synced) {
      throw new Error("Gemini Web sign-in timed out waiting for the browser sync.");
    }
    this.fire();
    const sessions = await this.getSessions();
    const session = sessions[0];
    if (!session) throw new Error("Gemini Web session was not stored.");
    return session;
  }

  async removeSession(_sessionId: string): Promise<void> {
    await this.store.clearAll();
    this.fire();
  }

  private async waitForSync(timeoutMs: number): Promise<boolean> {
    if (await this.store.hasWebSession()) return true;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        listener.dispose();
        resolve(false);
      }, timeoutMs);
      const listener = this.store.onDidChange(async () => {
        if (await this.store.hasWebSession()) {
          clearTimeout(timer);
          listener.dispose();
          resolve(true);
        }
      });
    });
  }

  private fire(): void {
    this.emitter.fire({ added: [], removed: [], changed: [] });
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
