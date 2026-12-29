import * as vscode from "vscode";
import {
  hasSessionCookie,
  type InitTokens,
  type SessionCookies,
} from "@gemini-vscode/core";

const COOKIES_KEY = "geminiWeb.sessionCookies";
const TOKENS_KEY = "geminiWeb.initTokens";
const TOKENS_AT_KEY = "geminiWeb.initTokensAt";
const API_KEY_KEY = "geminiWeb.apiKey";
const PAIRING_KEY = "geminiWeb.pairingToken";
const EXPIRY_KEY = "geminiWeb.sessionExpiry";

/** Session secrets live in VS Code SecretStorage (OS keychain), never in settings. */
export class SessionStore {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changeEmitter.event;

  constructor(private readonly secrets: vscode.SecretStorage) {}

  async getCookies(): Promise<SessionCookies | undefined> {
    const raw = await this.secrets.get(COOKIES_KEY);
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as SessionCookies;
    } catch {
      return undefined;
    }
  }

  async setCookies(cookies: SessionCookies): Promise<void> {
    const current = (await this.getCookies()) ?? {};
    await this.secrets.store(COOKIES_KEY, JSON.stringify({ ...current, ...cookies }));
    this.fire();
  }

  async getTokens(): Promise<InitTokens | undefined> {
    const raw = await this.secrets.get(TOKENS_KEY);
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as InitTokens;
    } catch {
      return undefined;
    }
  }

  /** Bootstrap tokens captured by the browser go stale; callers check the age. */
  async setTokens(tokens: InitTokens): Promise<void> {
    await this.secrets.store(TOKENS_KEY, JSON.stringify(tokens));
    await this.secrets.store(TOKENS_AT_KEY, String(Date.now()));
  }

  async tokensAgeMs(): Promise<number> {
    const raw = await this.secrets.get(TOKENS_AT_KEY);
    const at = raw ? Number(raw) : NaN;
    return Number.isFinite(at) ? Date.now() - at : Number.POSITIVE_INFINITY;
  }

  async getApiKey(): Promise<string | undefined> {
    return this.secrets.get(API_KEY_KEY);
  }

  async setApiKey(key: string): Promise<void> {
    await this.secrets.store(API_KEY_KEY, key);
    this.fire();
  }

  async clearApiKey(): Promise<void> {
    await this.secrets.delete(API_KEY_KEY);
    this.fire();
  }

  async hasWebSession(): Promise<boolean> {
    const cookies = await this.getCookies();
    return cookies ? hasSessionCookie(cookies) : false;
  }

  async hasAnyAuth(): Promise<boolean> {
    return (await this.hasWebSession()) || Boolean(await this.getApiKey());
  }

  async getSessionExpiry(): Promise<number | undefined> {
    const raw = await this.secrets.get(EXPIRY_KEY);
    const value = raw ? Number(raw) : NaN;
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }

  async setSessionExpiry(expiry: number | undefined): Promise<void> {
    if (expiry && Number.isFinite(expiry) && expiry > 0) {
      await this.secrets.store(EXPIRY_KEY, String(Math.floor(expiry)));
    } else {
      await this.secrets.delete(EXPIRY_KEY);
    }
  }

  /** Deletes only the web session (cookies, bootstrap tokens, expiry); keeps the API key. */
  async clearWebSession(): Promise<void> {
    await this.secrets.delete(COOKIES_KEY);
    await this.secrets.delete(TOKENS_KEY);
    await this.secrets.delete(TOKENS_AT_KEY);
    await this.secrets.delete(EXPIRY_KEY);
    this.fire();
  }

  async clearAll(): Promise<void> {
    await this.secrets.delete(COOKIES_KEY);
    await this.secrets.delete(TOKENS_KEY);
    await this.secrets.delete(TOKENS_AT_KEY);
    await this.secrets.delete(API_KEY_KEY);
    await this.secrets.delete(EXPIRY_KEY);
    await this.secrets.delete(PAIRING_KEY); // legacy v0.1 pairing token
    this.fire();
  }

  dispose(): void {
    this.changeEmitter.dispose();
  }

  private fire(): void {
    this.changeEmitter.fire();
  }
}
