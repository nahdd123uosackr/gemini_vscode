import * as vscode from "vscode";
import {
  CHARS_PER_TOKEN,
  fetchGeminiUsage,
  USAGE_POOL_DAILY,
  USAGE_POOL_FIVE_HOURLY,
  USAGE_POOL_WEEKLY,
  type GeminiUsageInfo,
  type GeminiUsagePool,
} from "@gemini-vscode/core";
import type { LocalServer } from "./server.js";
import type { SessionStore } from "./store.js";

export const USAGE_CACHE_TTL_MS = 5 * 60_000;
export const USAGE_ERROR_RETRY_MS = 60_000;

export interface ContextUsageInput {
  modelId: string;
  modelName: string;
  transport: "api" | "relay" | "direct";
  promptChars: number;
  capChars: number;
  maxInputTokens: number;
  messageCount: number;
  systemChars: number;
}

export interface ContextUsageStats extends ContextUsageInput {
  estimatedTokens: number;
  /** Estimated token share of the advertised model context window (0..100). */
  contextPercent: number;
  /** Share of the transcript character cap used by the final prompt (0..100). */
  capPercent: number;
  timestamp: number;
}

export function buildContextUsage(input: ContextUsageInput): ContextUsageStats {
  const estimatedTokens = Math.max(1, Math.ceil(input.promptChars / CHARS_PER_TOKEN));
  const maxInputTokens = Math.max(1, input.maxInputTokens);
  const capChars = Math.max(1, input.capChars);
  return {
    ...input,
    estimatedTokens,
    contextPercent: Math.min(100, (estimatedTokens / maxInputTokens) * 100),
    capPercent: Math.min(100, (input.promptChars / capChars) * 100),
    timestamp: Date.now(),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}

/**
 * Fetches account usage from the browser relay (or the direct HTTP path),
 * caches it briefly, and keeps the last request's context-size estimate for
 * the status bar and the "Show Usage & Context" command.
 */
export class UsageService implements vscode.Disposable {
  private quota: GeminiUsageInfo | undefined;
  private quotaError: string | undefined;
  private lastAttemptAt = 0;
  private accountEmail: string | undefined;
  private refreshing: Promise<GeminiUsageInfo | undefined> | undefined;
  private context: ContextUsageStats | undefined;
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;

  constructor(
    private readonly store: SessionStore,
    private readonly server: LocalServer,
    private readonly log: (message: string) => void,
  ) {}

  getQuota(): GeminiUsageInfo | undefined {
    return this.quota;
  }

  getQuotaError(): string | undefined {
    return this.quotaError;
  }

  isRefreshing(): boolean {
    return this.refreshing !== undefined;
  }

  getContextUsage(): ContextUsageStats | undefined {
    return this.context;
  }

  setContextUsage(input: ContextUsageInput): void {
    this.context = buildContextUsage(input);
    this.emitter.fire();
  }

  /** Force a quota refresh; concurrent callers share the same request. */
  refresh(): Promise<GeminiUsageInfo | undefined> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.doRefresh().finally(() => {
      this.refreshing = undefined;
      this.emitter.fire();
    });
    return this.refreshing;
  }

  /**
   * Auto-refresh entry point used by the status-bar timer and session
   * changes. Respects the cache TTL and backs off briefly after errors.
   */
  async ensureFresh(maxAgeMs = USAGE_CACHE_TTL_MS): Promise<void> {
    if (!(await this.store.hasWebSession())) {
      const changed = Boolean(this.quota || this.quotaError || this.lastAttemptAt || this.accountEmail);
      this.quota = undefined;
      this.quotaError = undefined;
      this.lastAttemptAt = 0;
      this.accountEmail = undefined;
      if (changed) this.emitter.fire();
      return;
    }
    const tokens = await this.store.getTokens();
    const email = tokens?.email;
    const accountChanged =
      this.accountEmail !== undefined &&
      typeof email === "string" &&
      email.length > 0 &&
      email !== this.accountEmail;
    const now = Date.now();
    const interval = this.quota ? maxAgeMs : USAGE_ERROR_RETRY_MS;
    if (accountChanged || this.lastAttemptAt === 0 || now - this.lastAttemptAt >= interval) {
      await this.refresh();
    }
  }

  private async doRefresh(): Promise<GeminiUsageInfo | undefined> {
    this.lastAttemptAt = Date.now();
    const tokens = await this.store.getTokens();
    this.accountEmail = tokens?.email;
    this.emitter.fire();
    if (!(await this.store.hasWebSession())) {
      this.quota = undefined;
      this.quotaError = "Web session is not synced. Sign in with the browser extension.";
      return undefined;
    }
    try {
      const info = await this.fetchUsage();
      this.quota = info;
      this.quotaError = undefined;
      this.log(
        `usage: tier=${info.subscriptionTier || "unknown"} ` +
          `pools=${info.pools
            .map((pool) => `${pool.poolType}:${Math.round(pool.percentageUsed * 100)}%`)
            .join(",")}`,
      );
      return info;
    } catch (error) {
      const message = errorMessage(error);
      this.quotaError = message;
      this.log(`usage: refresh failed: ${message}`);
      return undefined;
    }
  }

  private async fetchUsage(): Promise<GeminiUsageInfo> {
    const config = vscode.workspace.getConfiguration("geminiWeb");
    const transport = config.get<string>("transport", "auto");
    const hl = config.get<string>("hl", "").trim() || undefined;
    let relayError: string | undefined;
    if (transport !== "direct" && this.server.relayConnected) {
      try {
        return await this.server.requestUsageViaRelay({ timeoutMs: 10_000 });
      } catch (error) {
        relayError = errorMessage(error);
        this.log(`usage: browser relay failed (${relayError}); trying direct fetch.`);
        if (transport === "relay") throw error;
      }
    }
    if (transport === "relay") {
      throw new Error(
        relayError ??
          "Browser relay is not connected. Open Chrome/Edge with the Gemini Web companion extension installed.",
      );
    }
    const cookies = await this.store.getCookies();
    if (!cookies) {
      throw new Error(
        "No Gemini web session. Run “Gemini Web: Sign in with Browser” and sync from the Chrome extension.",
      );
    }
    const tokens = await this.store.getTokens();
    return fetchGeminiUsage(fetch, cookies, { hl, authuser: tokens?.authuser });
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

export function isKoreanUi(): boolean {
  return vscode.env.language.toLowerCase().startsWith("ko");
}

/** Use Korean labels only for a Korean VS Code UI; other locales fall back to English. */
export function usageLanguage(): "ko" | "en" {
  return isKoreanUi() ? "ko" : "en";
}

export function poolLabel(poolType: string, lang: "ko" | "en" = usageLanguage()): string {
  switch (poolType) {
    case USAGE_POOL_FIVE_HOURLY:
      return lang === "ko" ? "5시간 한도" : "5-hour limit";
    case USAGE_POOL_WEEKLY:
      return lang === "ko" ? "주간 한도" : "Weekly limit";
    case USAGE_POOL_DAILY:
      return lang === "ko" ? "일일 한도" : "Daily limit";
    default:
      return poolType;
  }
}

export function poolUsedPercent(pool: GeminiUsagePool): number {
  return Math.max(0, Math.min(100, Math.round(pool.percentageUsed * 100)));
}

export function poolRemainingPercent(pool: GeminiUsagePool): number {
  return 100 - poolUsedPercent(pool);
}

export function orderedPools(pools: readonly GeminiUsagePool[]): GeminiUsagePool[] {
  const order = [USAGE_POOL_FIVE_HOURLY, USAGE_POOL_WEEKLY, USAGE_POOL_DAILY];
  const rank = (poolType: string): number => {
    const index = order.indexOf(poolType);
    return index === -1 ? order.length : index;
  };
  return [...pools].sort((a, b) => rank(a.poolType) - rank(b.poolType));
}

export function tierLabel(tier: string, lang: "ko" | "en" = usageLanguage()): string {
  if (!tier) return lang === "ko" ? "알 수 없음" : "Unknown";
  if (tier === "TIER0") return lang === "ko" ? "무료" : "Free";
  return tier;
}

function formatNumber(value: number): string {
  return Math.round(value).toLocaleString();
}

export function formatSpan(ms: number): string {
  const abs = Math.abs(ms);
  const minutes = Math.floor(abs / 60_000);
  if (minutes < 1) return `${Math.max(1, Math.round(abs / 1000))}s`;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function resetText(resetsAt: number, now: number, lang: "ko" | "en"): string {
  const when = new Date(resetsAt).toLocaleString();
  const delta = resetsAt - now;
  if (delta <= 0) return lang === "ko" ? `${when} (초기화 예정)` : `${when} (resetting)`;
  return lang === "ko"
    ? `${when} (${formatSpan(delta)} 후)`
    : `${when} (in ${formatSpan(delta)})`;
}

/** Compact status-bar label: remaining percentages for the rolling and weekly pools. */
export function quotaCompactText(
  quota: GeminiUsageInfo,
  lang: "ko" | "en" = usageLanguage(),
): string {
  const pools = orderedPools(quota.pools);
  const fiveHour = pools.find((pool) => pool.poolType === USAGE_POOL_FIVE_HOURLY);
  const weekly = pools.find((pool) => pool.poolType === USAGE_POOL_WEEKLY);
  const daily = pools.find((pool) => pool.poolType === USAGE_POOL_DAILY);
  const parts: string[] = [];
  if (fiveHour) {
    parts.push(
      lang === "ko"
        ? `5h 잔여 ${poolRemainingPercent(fiveHour)}%`
        : `5h ${poolRemainingPercent(fiveHour)}% left`,
    );
  }
  if (weekly) {
    parts.push(
      lang === "ko"
        ? `주간 잔여 ${poolRemainingPercent(weekly)}%`
        : `wk ${poolRemainingPercent(weekly)}% left`,
    );
  }
  if (parts.length === 0 && daily) {
    parts.push(
      lang === "ko"
        ? `일 잔여 ${poolRemainingPercent(daily)}%`
        : `day ${poolRemainingPercent(daily)}% left`,
    );
  }
  if (parts.length === 0 && pools[0]) {
    parts.push(
      lang === "ko"
        ? `잔여 ${poolRemainingPercent(pools[0])}%`
        : `${poolRemainingPercent(pools[0])}% left`,
    );
  }
  return parts.join(" · ");
}

export function contextCompactText(
  context: ContextUsageStats | undefined,
  lang: "ko" | "en" = usageLanguage(),
): string {
  if (!context) return lang === "ko" ? "ctx 기록 없음" : "ctx —";
  const percent = context.contextPercent.toFixed(1);
  return lang === "ko" ? `ctx ${percent}%` : `ctx ${percent}%`;
}

export function quotaTooltipMarkdown(
  quota: GeminiUsageInfo | undefined,
  quotaError: string | undefined,
  context: ContextUsageStats | undefined,
  lang: "ko" | "en" = usageLanguage(),
  now = Date.now(),
): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.appendMarkdown(lang === "ko" ? "**Gemini 사용량 & 컨텍스트**\n\n" : "**Gemini usage & context**\n\n");
  if (!quota) {
    if (quotaError) {
      md.appendMarkdown(
        lang === "ko"
          ? `- 사용량 한도: 확인 실패 — ${quotaError}\n`
          : `- Quota: unavailable — ${quotaError}\n`,
      );
    } else {
      md.appendMarkdown(lang === "ko" ? "- 사용량 한도: 확인 중…\n" : "- Quota: checking…\n");
    }
  } else {
    md.appendMarkdown(
      lang === "ko"
        ? `- 플랜: ${tierLabel(quota.subscriptionTier, lang)} (${quota.subscriptionTier || "?"})\n`
        : `- Plan: ${tierLabel(quota.subscriptionTier, lang)} (${quota.subscriptionTier || "?"})\n`,
    );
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
      if (pool.resetsAt !== undefined) details.push(resetText(pool.resetsAt, now, lang));
      md.appendMarkdown(
        lang === "ko"
          ? `- ${poolLabel(pool.poolType, lang)}: 잔여 ${remaining}% (사용 ${used}%)${
              details.length > 0 ? ` · ${details.join(" · ")}` : ""
            }\n`
          : `- ${poolLabel(pool.poolType, lang)}: ${remaining}% remaining (${used}% used)${
              details.length > 0 ? ` · ${details.join(" · ")}` : ""
            }\n`,
      );
    }
    md.appendMarkdown(
      lang === "ko"
        ? `- 업데이트: ${new Date(quota.fetchedAt).toLocaleTimeString()}\n`
        : `- Updated: ${new Date(quota.fetchedAt).toLocaleTimeString()}\n`,
    );
  }
  md.appendMarkdown("\n");
  if (context) {
    md.appendMarkdown(
      lang === "ko" ? "**컨텍스트 사용량 (마지막 요청)**\n\n" : "**Context usage (last request)**\n\n",
    );
    md.appendMarkdown(
      lang === "ko"
        ? `- 모델: ${context.modelName} (${context.transport})\n`
        : `- Model: ${context.modelName} (${context.transport})\n`,
    );
    md.appendMarkdown(
      lang === "ko"
        ? `- 프롬프트: ~${formatNumber(context.estimatedTokens)} / ${formatNumber(context.maxInputTokens)} tokens (${context.contextPercent.toFixed(1)}%)\n`
        : `- Prompt: ~${formatNumber(context.estimatedTokens)} / ${formatNumber(context.maxInputTokens)} tokens (${context.contextPercent.toFixed(1)}%)\n`,
    );
    md.appendMarkdown(
      lang === "ko"
        ? `- 문자 예산: ${formatNumber(context.promptChars)} / ${formatNumber(context.capChars)} chars (${context.capPercent.toFixed(1)}%)\n`
        : `- Char budget: ${formatNumber(context.promptChars)} / ${formatNumber(context.capChars)} chars (${context.capPercent.toFixed(1)}%)\n`,
    );
  } else {
    md.appendMarkdown(
      lang === "ko"
        ? "**컨텍스트 사용량**\n\n이 세션에서 아직 기록된 요청이 없습니다.\n"
        : "**Context usage**\n\nNo request recorded in this session yet.\n",
    );
  }
  md.appendMarkdown(lang === "ko" ? "\n클릭하면 상세 보기가 열립니다." : "\nClick for details.");
  return md;
}

export function formatUsageReport(input: {
  quota: GeminiUsageInfo | undefined;
  quotaError: string | undefined;
  context: ContextUsageStats | undefined;
  accountEmail?: string;
  lang?: "ko" | "en";
  now?: number;
}): string {
  const lang = input.lang ?? usageLanguage();
  const now = input.now ?? Date.now();
  const lines: string[] = [];
  lines.push(lang === "ko" ? "Gemini Web 사용량 & 컨텍스트" : "Gemini Web usage & context");
  lines.push("");
  lines.push(
    `${lang === "ko" ? "계정" : "Account"}: ${input.accountEmail ?? (lang === "ko" ? "알 수 없음" : "unknown")}`,
  );
  if (input.quota) {
    const q = input.quota;
    lines.push(
      `${lang === "ko" ? "플랜" : "Plan"}: ${tierLabel(q.subscriptionTier, lang)} (${q.subscriptionTier || "?"})`,
    );
    lines.push(
      `${lang === "ko" ? "한도 업데이트" : "Quota updated"}: ${new Date(q.fetchedAt).toLocaleString()}`,
    );
    lines.push("");
    lines.push(lang === "ko" ? "사용한도 잔여량" : "Usage quota remaining");
    for (const pool of orderedPools(q.pools)) {
      const used = poolUsedPercent(pool);
      const remaining = poolRemainingPercent(pool);
      const parts = [
        lang === "ko" ? `사용 ${used}%` : `${used}% used`,
        lang === "ko" ? `잔여 ${remaining}%` : `${remaining}% remaining`,
      ];
      if (pool.remainingCredits !== undefined) {
        parts.push(
          lang === "ko"
            ? `크레딧 ${pool.remainingCredits}`
            : `${pool.remainingCredits} credits`,
        );
      }
      if (pool.resetsAt !== undefined) {
        parts.push(
          lang === "ko"
            ? `초기화 ${resetText(pool.resetsAt, now, lang)}`
            : `resets ${resetText(pool.resetsAt, now, lang)}`,
        );
      }
      lines.push(`- ${poolLabel(pool.poolType, lang)}: ${parts.join(" · ")}`);
    }
  } else {
    lines.push(
      `${lang === "ko" ? "사용한도" : "Quota"}: ${
        input.quotaError ??
        (lang === "ko" ? "아직 확인되지 않음" : "not fetched yet")
      }`,
    );
  }
  lines.push("");
  lines.push(lang === "ko" ? "컨텍스트 사용량 (마지막 요청)" : "Context usage (last request)");
  if (!input.context) {
    lines.push(
      lang === "ko"
        ? "아직 이 세션에서 기록된 요청이 없습니다."
        : "No request recorded in this session yet.",
    );
  } else {
    const c = input.context;
    lines.push(
      `- ${lang === "ko" ? "모델" : "Model"}: ${c.modelName} (${c.modelId}, ${c.transport})`,
    );
    lines.push(
      `- ${
        lang === "ko" ? "프롬프트 크기" : "Prompt size"
      }: ${formatNumber(c.promptChars)} chars ≈ ${formatNumber(c.estimatedTokens)} tokens`,
    );
    lines.push(
      `- ${
        lang === "ko" ? "모델 컨텍스트" : "Model context"
      }: ~${formatNumber(c.estimatedTokens)} / ${formatNumber(c.maxInputTokens)} tokens (${c.contextPercent.toFixed(1)}% ${
        lang === "ko" ? "사용" : "used"
      })`,
    );
    lines.push(
      `- ${
        lang === "ko" ? "문자 예산" : "Char budget"
      }: ${formatNumber(c.promptChars)} / ${formatNumber(c.capChars)} chars (${c.capPercent.toFixed(1)}% ${
        lang === "ko" ? "사용" : "used"
      })`,
    );
    lines.push(
      `- ${
        lang === "ko" ? "메시지" : "Messages"
      }: ${c.messageCount} · ${
        lang === "ko" ? "시스템/도구 지침" : "system/tool instructions"
      }: ${formatNumber(c.systemChars)} chars`,
    );
    lines.push(
      `- ${lang === "ko" ? "기록 시각" : "Recorded"}: ${new Date(c.timestamp).toLocaleString()}`,
    );
  }
  lines.push("");
  lines.push(
    lang === "ko"
      ? "참고: Gemini Web은 토큰 수를 제공하지 않아 3.5 chars/token으로 추정합니다. 모델 컨텍스트는 VS Code에 광고된 한도(기본 350,000) 기준이고, 문자 예산은 geminiWeb.maxTranscriptChars와 모델 한도에서 계산된 실제 프롬프트 상한입니다."
      : "Note: Gemini Web exposes no tokenizer, so tokens are estimated at 3.5 chars/token. Model context is the limit advertised to VS Code (default 350,000); the char budget is the effective prompt cap derived from geminiWeb.maxTranscriptChars and the model limit.",
  );
  return lines.join("\n");
}
