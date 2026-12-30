import * as http from "node:http";
import * as vscode from "vscode";
import {
  DEFAULT_PORT,
  GeminiWebError,
  hasSessionCookie,
  isGeminiServerHealth,
  RELAY_FIRST_RESPONSE_TIMEOUT_MS,
  RELAY_IDLE_TIMEOUT_MS,
  RELAY_JOB_TIMEOUT_MS,
  RELAY_PROTOCOL_VERSION,
  SERVER_PORTS,
  type HealthResponse,
  type Citation,
  type GeminiUsageInfo,
  type RelayChunkBody,
  type RelayDoneBody,
  type RelayJobRequest,
  type RelayPollResponse,
  type RelayUsageReply,
  type RelayUsageRequest,
  type SyncPayload,
  type WebModelDef,
} from "@gemini-vscode/core";
import type { SessionStore } from "./store.js";

export interface RelayChunk {
  text?: string;
  thoughts?: string;
  citations?: Citation[];
}

interface PendingUsageRequest {
  id: string;
  resolve: (usage: GeminiUsageInfo) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  cleanup: () => void;
  dispatchedAt: number;
}

interface RelayJob {
  id: string;
  prompt: string;
  model: WebModelDef;
  hl?: string;
  createdAt: number;
  pickedUp: boolean;
  pickedUpAt?: number;
  queue: RelayChunk[];
  waiters: Array<() => void>;
  done: boolean;
  cancelled: boolean;
  error?: string;
  errorCode?: number;
  citations: Citation[];
  watchdog?: NodeJS.Timeout;
  hasOutput: boolean;
  firstOutputAt?: number;
  lastActivityAt: number;
  chunkCount: number;
  textChars: number;
  thoughtsChars: number;
}

const MAX_BODY_BYTES = 256 * 1024;
const SERVER_VERSION = "0.11.5";
/** A browser that polls at least this often counts as connected. */
const RELAY_FRESH_MS = 45_000;
const PICKUP_TIMEOUT_MS = 45_000;
const POLL_MAX_WAIT_S = 25;
const OWNER_PROBE_TIMEOUT_MS = 1_500;
const ABANDONED_GRACE_MS = 3_000;

class PayloadTooLargeError extends Error {}

/**
 * Origins allowed to talk to the loopback server. A web page cannot forge a
 * `chrome-extension://` Origin, so this keeps arbitrary sites from
 * overwriting the stored session through the browser. Requests without an
 * Origin header (extension background fetch, local tooling) are accepted,
 * matching the M365 Copilot companion's model.
 */
function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  return (
    origin.startsWith("chrome-extension://") ||
    origin.startsWith("moz-extension://") ||
    origin === "https://gemini.google.com"
  );
}

/** Who answers /health on a taken port: our service name, or null for a stranger. */
function probeServerOwner(port: number): Promise<string | null> {
  return new Promise((resolve) => {
    const request = http.get(
      { host: "127.0.0.1", port, path: "/health", timeout: OWNER_PROBE_TIMEOUT_MS },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          if (body.length < 4096) body += chunk;
        });
        response.on("end", () => {
          try {
            const health: unknown = JSON.parse(body);
            resolve(isGeminiServerHealth(health) ? health.service : null);
          } catch {
            resolve(null);
          }
        });
        response.on("error", () => resolve(null));
      },
    );
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(null));
  });
}

/**
 * Loopback-only local server. The browser extension pushes session
 * cookies/bootstrap tokens to POST /sync and executes relay jobs fetched
 * via HTTP long-polling at GET /relay/poll (results go to POST
 * /relay/chunk and /relay/done). No shared secret: the browser verifies
 * the server via /health's `service` marker, and the server verifies the
 * caller via the Origin allowlist above.
 */
export class LocalServer {
  private readonly httpServers: http.Server[] = [];
  private readonly jobs = new Map<string, RelayJob>();
  private readonly pendingJobs: string[] = [];
  private readonly usageRequests = new Map<string, PendingUsageRequest>();
  private readonly pollWaiters = new Set<() => void>();
  private readonly cancelledJobIds = new Set<string>();
  private lastPollAt = 0;
  private disposed = false;
  port: number = DEFAULT_PORT;

  constructor(
    private readonly store: SessionStore,
    private readonly log: (message: string) => void,
  ) {}

  get relayConnected(): boolean {
    return Date.now() - this.lastPollAt < RELAY_FRESH_MS;
  }

  async start(preferredPort: number): Promise<number> {
    const preferred =
      Number.isInteger(preferredPort) && preferredPort >= 1024 && preferredPort <= 65_535
        ? preferredPort
        : DEFAULT_PORT;
    const candidates = [...new Set([preferred, ...SERVER_PORTS])];
    for (const port of candidates) {
      try {
        const server = await this.listen(port);
        this.httpServers.push(server);
        server.on("error", (error: Error) => this.log(`Local server error: ${error.message}`));
        this.port = port;
        // A custom preferred port is outside the shared discovery list, so
        // also listen on the first free shared port and let /health advertise
        // the real port. All listeners share this LocalServer's state.
        if (!(SERVER_PORTS as readonly number[]).includes(port)) {
          let discoverable = false;
          for (const shared of SERVER_PORTS) {
            try {
              const discovery = await this.listen(shared);
              this.httpServers.push(discovery);
              discovery.on("error", (error: Error) =>
                this.log(`Local discovery server error: ${error.message}`),
              );
              this.log(`Relay discovery on 127.0.0.1:${shared} points to custom port ${port}.`);
              discoverable = true;
              break;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
                const owner = await probeServerOwner(shared);
                if (owner) {
                  discoverable = true; // another discoverable instance already exists
                  break;
                }
              }
            }
          }
          if (!discoverable) {
            this.log(
              `Could not open a shared discovery port for custom port ${port}; ` +
                `the browser extension may not find this server automatically.`,
            );
          }
        }
        return port;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
          const owner = await probeServerOwner(port);
          if (owner) {
            throw new Error(
              `Gemini Web local server is already running on 127.0.0.1:${port} (${owner}).`,
            );
          }
        }
        // Busy or foreign port: fall through to the next candidate.
      }
    }
    throw new Error("Gemini Web: no free loopback port for the local server.");
  }

  private debugLog(message: string): void {
    const debug = vscode.workspace.getConfiguration("geminiWeb").get<boolean>("debug", false);
    if (debug) this.log(message);
  }

  /** Ask the browser extension to fetch and parse the Gemini account usage page. */
  requestUsageViaRelay(
    input: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<GeminiUsageInfo> {
    if (!this.relayConnected) {
      return Promise.reject(
        new Error(
          "Browser relay is not connected. Open Chrome/Edge with the Gemini Web companion extension installed.",
        ),
      );
    }
    if (input.signal?.aborted) return Promise.reject(new Error("Usage request aborted."));
    const requestId = crypto.randomUUID();
    return new Promise<GeminiUsageInfo>((resolve, reject) => {
      const timeoutMs = input.timeoutMs ?? 15_000;
      let entry: PendingUsageRequest;
      const onAbort = (): void => {
        if (!this.usageRequests.delete(requestId)) return;
        clearTimeout(entry.timer);
        entry.cleanup();
        reject(new Error("Usage request aborted."));
      };
      const timer = setTimeout(() => {
        if (!this.usageRequests.delete(requestId)) return;
        entry.cleanup();
        reject(
          new Error("Timed out waiting for the browser extension to fetch Gemini usage."),
        );
      }, timeoutMs);
      const cleanup = (): void => {
        input.signal?.removeEventListener("abort", onAbort);
      };
      entry = {
        id: requestId,
        resolve,
        reject,
        timer,
        cleanup,
        dispatchedAt: 0,
      };
      this.usageRequests.set(requestId, entry);
      input.signal?.addEventListener("abort", onAbort, { once: true });
      this.debugLog(`usage request ${requestId.slice(0, 8)} queued for browser relay`);
      this.notifyPollWaiters();
    });
  }

  private nextUsageRequest(): PendingUsageRequest | undefined {
    const now = Date.now();
    for (const entry of this.usageRequests.values()) {
      if (entry.dispatchedAt === 0 || now - entry.dispatchedAt >= 5_000) return entry;
    }
    return undefined;
  }

  private async handleUsageReply(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const parsed = await this.readJsonBody<RelayUsageReply>(req);
    if (parsed.error || !parsed.value?.requestId) {
      this.sendJson(res, parsed.error === "too-large" ? 413 : 400, {
        ok: false,
        error: parsed.error === "too-large" ? "Payload too large" : "invalid usage reply",
      });
      return;
    }
    const body = parsed.value;
    const entry = this.usageRequests.get(body.requestId);
    if (!entry) {
      this.sendJson(res, 404, { ok: false, error: "unknown or expired usage request" });
      return;
    }
    this.usageRequests.delete(body.requestId);
    clearTimeout(entry.timer);
    entry.cleanup();
    if (body.usage && Array.isArray(body.usage.pools) && body.usage.pools.length > 0) {
      entry.resolve(body.usage);
    } else {
      entry.reject(
        new Error(body.error?.trim() || "Browser relay could not read Gemini usage data."),
      );
    }
    this.sendJson(res, 200, { ok: true });
  }

  runRelayJob(input: {
    prompt: string;
    model: WebModelDef;
    hl?: string;
    signal?: AbortSignal;
  }): AsyncIterable<RelayChunk> {
    if (!this.relayConnected) {
      throw new Error(
        "Browser relay is not connected. Open Chrome/Edge with the Gemini Web companion extension installed.",
      );
    }
    const jobId = crypto.randomUUID();
    const now = Date.now();
    const job: RelayJob = {
      id: jobId,
      prompt: input.prompt,
      model: input.model,
      hl: input.hl,
      createdAt: now,
      pickedUp: false,
      queue: [],
      waiters: [],
      done: false,
      cancelled: false,
      hasOutput: false,
      citations: [],
      lastActivityAt: now,
      chunkCount: 0,
      textChars: 0,
      thoughtsChars: 0,
    };
    this.jobs.set(jobId, job);
    this.scheduleWatchdog(job);
    this.pendingJobs.push(jobId);
    this.notifyPollWaiters();
    const onAbort = () => this.cancelJob(jobId);
    input.signal?.addEventListener("abort", onAbort, { once: true });
    const server = this;
    server.debugLog(
      `relay job ${jobId.slice(0, 8)}: model=${input.model.id} prompt=${input.prompt.length} chars`,
    );
    const startedAt = Date.now();
    return {
      async *[Symbol.asyncIterator](): AsyncGenerator<RelayChunk> {
        try {
          for (;;) {
            const next = job.queue.shift();
            if (next) {
              yield next;
              continue;
            }
            if (job.done) {
              if (job.cancelled) return;
              if (job.error) {
                throw job.errorCode
                  ? new GeminiWebError(job.error, { code: job.errorCode })
                  : new Error(job.error);
              }
              if (job.citations.length > 0) {
                yield { citations: job.citations };
              }
              return;
            }
            await server.waitForWake(job, 5_000);
          }
        } finally {
          server.debugLog(
            `relay job ${jobId.slice(0, 8)} done in ${Date.now() - startedAt}ms: ` +
              `pickedUp=${job.pickedUp ? `${(job.pickedUpAt ?? now) - job.createdAt}ms` : "no"} ` +
              `firstOutput=${job.firstOutputAt ? `${job.firstOutputAt - now}ms` : "no"} ` +
              `chunks=${job.chunkCount} text=${job.textChars} chars, thoughts=${job.thoughtsChars} chars` +
              `${job.error ? ` error="${job.error}"` : ""}${job.cancelled ? " cancelled" : ""}`,
          );
          input.signal?.removeEventListener("abort", onAbort);
          server.cleanupJob(job);
        }
      },
    };
  }

  private scheduleWatchdog(job: RelayJob): void {
    if (job.done) return;
    if (job.watchdog) clearTimeout(job.watchdog);
    const now = Date.now();
    const hardDeadline = job.createdAt + RELAY_JOB_TIMEOUT_MS;
    let deadline: number;
    let message: string;
    if (!job.pickedUp) {
      deadline = job.createdAt + PICKUP_TIMEOUT_MS;
      message =
        "Browser relay did not pick up the job (is the browser still open with the companion extension?)";
    } else if (!job.hasOutput) {
      deadline = (job.pickedUpAt ?? job.createdAt) + RELAY_FIRST_RESPONSE_TIMEOUT_MS;
      message =
        `Gemini web request timed out: no response within ` +
        `${Math.round(RELAY_FIRST_RESPONSE_TIMEOUT_MS / 1000)} seconds.`;
    } else {
      deadline = job.lastActivityAt + RELAY_IDLE_TIMEOUT_MS;
      message =
        `Gemini web request stalled: no output for ` +
        `${Math.round(RELAY_IDLE_TIMEOUT_MS / 1000)} seconds.`;
    }
    if (hardDeadline <= deadline) {
      deadline = hardDeadline;
      message = "Gemini web request timed out after 5 minutes.";
    }
    job.watchdog = setTimeout(() => {
      if (job.done) return;
      this.failJobAndCancelBrowser(job, message);
    }, Math.max(0, deadline - now));
  }

  /** Fail a job on timeout/stall and tell the browser to abort its fetch. */
  private failJobAndCancelBrowser(job: RelayJob, message: string): void {
    if (job.done) return;
    job.error = message;
    const pendingIndex = this.pendingJobs.indexOf(job.id);
    if (pendingIndex >= 0) this.pendingJobs.splice(pendingIndex, 1);
    if (job.pickedUp) this.cancelledJobIds.add(job.id);
    this.notifyPollWaiters();
    this.debugLog(
      `relay job ${job.id.slice(0, 8)} watchdog fired after ` +
        `${Date.now() - job.createdAt}ms: ${message}`,
    );
    this.finishJob(job);
  }

  cancelJob(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job || job.done) return;
    job.cancelled = true;
    if (job.pickedUp) this.cancelledJobIds.add(jobId);
    const pendingIndex = this.pendingJobs.indexOf(jobId);
    if (pendingIndex >= 0) this.pendingJobs.splice(pendingIndex, 1);
    this.notifyPollWaiters();
    this.debugLog(`relay job ${jobId.slice(0, 8)} cancelled by client`);
    this.finishJob(job);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const entry of this.usageRequests.values()) {
      clearTimeout(entry.timer);
      entry.cleanup();
      entry.reject(new Error("Local server shutting down."));
    }
    this.usageRequests.clear();
    this.notifyPollWaiters();
    for (const job of this.jobs.values()) {
      job.cancelled = true;
      this.finishJob(job);
    }
    const servers = this.httpServers.splice(0);
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            (
              server as http.Server & { closeAllConnections?: () => void }
            ).closeAllConnections?.();
          }),
      ),
    );
  }

  private cleanupJob(job: RelayJob): void {
    if (job.watchdog) {
      clearTimeout(job.watchdog);
      job.watchdog = undefined;
    }
    this.jobs.delete(job.id);
    this.wake(job);
  }

  private finishJob(job: RelayJob): void {
    if (job.done) return;
    job.done = true;
    if (job.watchdog) {
      clearTimeout(job.watchdog);
      job.watchdog = undefined;
    }
    this.wake(job);
  }

  private wake(job: RelayJob): void {
    const waiters = job.waiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  private waitForWake(job: RelayJob, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const waiter = (): void => {
        clearTimeout(timer);
        const index = job.waiters.indexOf(waiter);
        if (index >= 0) job.waiters.splice(index, 1);
        resolve();
      };
      const timer = setTimeout(waiter, ms);
      job.waiters.push(waiter);
    });
  }

  private notifyPollWaiters(): void {
    const waiters = [...this.pollWaiters];
    this.pollWaiters.clear();
    for (const waiter of waiters) waiter();
  }

  private waitForPollWake(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const waiter = (): void => {
        clearTimeout(timer);
        this.pollWaiters.delete(waiter);
        resolve();
      };
      const timer = setTimeout(waiter, ms);
      this.pollWaiters.add(waiter);
    });
  }

  private listen(port: number): Promise<http.Server> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleHttp(req, res);
      });
      const onError = (error: Error): void => {
        server.removeListener("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.removeListener("error", onError);
        resolve(server);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, "127.0.0.1");
    });
  }

  /** Browser stopped reporting an active job (e.g. MV3 worker restarted). */
  private failAbandonedJobs(active: ReadonlySet<string>): void {
    const now = Date.now();
    for (const job of this.jobs.values()) {
      if (job.done || !job.pickedUp) continue;
      if (
        !active.has(job.id) &&
        job.pickedUpAt !== undefined &&
        now - job.pickedUpAt > ABANDONED_GRACE_MS
      ) {
        job.error = "Browser relay dropped the job (service worker restarted or browser closed).";
        this.debugLog(`relay job ${job.id.slice(0, 8)} abandoned by browser`);
        this.finishJob(job);
      }
    }
  }

  private async handlePoll(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<void> {
    if (Date.now() - this.lastPollAt >= RELAY_FRESH_MS) {
      this.log("Browser relay connected.");
    }
    this.lastPollAt = Date.now();
    const waitParam = Number.parseInt(url.searchParams.get("wait") ?? "", 10);
    const waitS = Number.isFinite(waitParam)
      ? Math.min(Math.max(waitParam, 0), POLL_MAX_WAIT_S)
      : 20;
    const active = new Set(
      (url.searchParams.get("active") ?? "").split(",").filter(Boolean),
    );
    this.failAbandonedJobs(active);
    const hasDeliverable = () =>
      this.pendingJobs.length > 0 ||
      this.nextUsageRequest() !== undefined ||
      [...active].some((id) => this.cancelledJobIds.has(id));
    if (!hasDeliverable()) {
      await this.waitForPollWake(waitS * 1000);
    }
    this.lastPollAt = Date.now();
    if (this.disposed) {
      this.sendJson(res, 503, { ok: false, error: "server shutting down" });
      return;
    }
    const cancels = [...active].filter((id) => this.cancelledJobIds.delete(id));
    let jobRequest: RelayJobRequest | undefined;
    while (this.pendingJobs.length > 0 && !jobRequest) {
      const jobId = this.pendingJobs.shift()!;
      const job = this.jobs.get(jobId);
      if (job && !job.done) {
        job.pickedUp = true;
        job.pickedUpAt = Date.now();
        job.lastActivityAt = job.pickedUpAt;
        this.scheduleWatchdog(job);
        this.debugLog(
          `relay job ${job.id.slice(0, 8)} picked up after ${job.pickedUpAt - job.createdAt}ms`,
        );
        jobRequest = {
          jobId: job.id,
          prompt: job.prompt,
          model: job.model,
          ...(job.hl ? { hl: job.hl } : {}),
        };
      }
    }
    let usageRequest: RelayUsageRequest | undefined;
    const pendingUsage = this.nextUsageRequest();
    if (pendingUsage) {
      pendingUsage.dispatchedAt = Date.now();
      usageRequest = { requestId: pendingUsage.id };
    }
    const body: RelayPollResponse = {
      ...(jobRequest ? { job: jobRequest } : {}),
      ...(cancels.length > 0 ? { cancels } : {}),
      ...(usageRequest ? { usageRequest } : {}),
    };
    this.sendJson(res, 200, body);
  }

  private async readJsonBody<T>(
    req: http.IncomingMessage,
  ): Promise<{ value?: T; error?: "too-large" | "invalid" }> {
    let raw: string;
    try {
      raw = await this.readBody(req);
    } catch (error) {
      return { error: error instanceof PayloadTooLargeError ? "too-large" : "invalid" };
    }
    try {
      return { value: JSON.parse(raw) as T };
    } catch {
      return { error: "invalid" };
    }
  }

  private async handleChunk(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const parsed = await this.readJsonBody<RelayChunkBody>(req);
    if (parsed.error) {
      this.sendJson(res, parsed.error === "too-large" ? 413 : 400, {
        ok: false,
        error: parsed.error === "too-large" ? "Payload too large" : "invalid chunk",
      });
      return;
    }
    const body = parsed.value;
    if (!body?.jobId) {
      this.sendJson(res, 400, { ok: false, error: "invalid chunk" });
      return;
    }
    const job = this.jobs.get(body.jobId);
    if (!job || job.done) {
      this.sendJson(res, 404, { ok: false, error: "unknown or expired job" });
      return;
    }
    const hasDelta = Boolean(body.text || body.thoughts);
    if (hasDelta) {
      if (body.text) {
        job.textChars += body.text.length;
      }
      if (body.thoughts) {
        job.thoughtsChars += body.thoughts.length;
      }
      job.chunkCount += 1;
      if (!job.hasOutput) {
        job.hasOutput = true;
        job.firstOutputAt = Date.now();
        this.debugLog(
          `relay job ${job.id.slice(0, 8)} first output after ` +
            `${job.firstOutputAt - job.createdAt}ms`,
        );
      }
      job.lastActivityAt = Date.now();
      job.queue.push({
        ...(body.text ? { text: body.text } : {}),
        ...(body.thoughts ? { thoughts: body.thoughts } : {}),
      });
      this.scheduleWatchdog(job);
      this.wake(job);
    } else if (job.hasOutput) {
      // Empty body from the browser is a liveness heartbeat while upstream
      // sends frames without new text; it keeps the idle timer alive.
      job.lastActivityAt = Date.now();
      this.scheduleWatchdog(job);
    }
    if (Array.isArray(body.citations) && body.citations.length > 0) {
      const byId = new Map(job.citations.map((citation) => [citation.id, citation]));
      for (const citation of body.citations) {
        if (
          citation &&
          typeof citation.id === "number" &&
          typeof citation.url === "string" &&
          citation.url
        ) {
          byId.set(citation.id, {
            id: citation.id,
            url: citation.url,
            ...(typeof citation.title === "string" && citation.title
              ? { title: citation.title }
              : {}),
          });
        }
      }
      job.citations = [...byId.values()].sort((a, b) => a.id - b.id);
    }
    this.sendJson(res, 200, { ok: true });
  }

  private async handleDone(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const parsed = await this.readJsonBody<RelayDoneBody>(req);
    if (parsed.error) {
      this.sendJson(res, parsed.error === "too-large" ? 413 : 400, {
        ok: false,
        error: parsed.error === "too-large" ? "Payload too large" : "invalid done",
      });
      return;
    }
    const body = parsed.value;
    if (!body?.jobId) {
      this.sendJson(res, 400, { ok: false, error: "invalid done" });
      return;
    }
    const job = this.jobs.get(body.jobId);
    if (job && !job.done) {
      if (body.error) {
        job.error = body.error;
        if (body.code) job.errorCode = body.code;
      }
      if (Array.isArray(body.citations) && body.citations.length > 0) {
        const byId = new Map(job.citations.map((citation) => [citation.id, citation]));
        for (const citation of body.citations) {
          if (
            citation &&
            typeof citation.id === "number" &&
            typeof citation.url === "string" &&
            citation.url
          ) {
            byId.set(citation.id, citation);
          }
        }
        job.citations = [...byId.values()].sort((a, b) => a.id - b.id);
      }
      this.finishJob(job);
    }
    this.sendJson(res, 200, { ok: true });
  }

  private async handleHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    this.applyCors(req, res);
    const originAllowed = isAllowedOrigin(req.headers.origin);
    if (req.method === "OPTIONS") {
      res.writeHead(originAllowed ? 204 : 403);
      res.end();
      return;
    }
    if (!originAllowed) {
      this.sendJson(res, 403, { ok: false, error: "Origin not allowed" });
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      const body: HealthResponse = {
        ok: true,
        app: "gemini-vscode",
        service: "gemini-vscode",
        version: SERVER_VERSION,
        protocol: RELAY_PROTOCOL_VERSION,
        relayConnected: this.relayConnected,
        relayLastPollAt: this.lastPollAt || undefined,
        activeRelayJobs: this.jobs.size,
        hasSession: await this.store.hasWebSession(),
        port: this.port,
      };
      this.sendJson(res, 200, body);
      return;
    }
    if (req.method === "POST" && url.pathname === "/sync") {
      await this.handleSync(req, res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/signout") {
      // Deep sign-out requested by the browser companion: drop the web
      // session stored in VS Code but keep any Gemini API key.
      await this.store.clearWebSession();
      this.log("Web session cleared by browser deep sign-out.");
      this.sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/relay/poll") {
      await this.handlePoll(req, res, url);
      return;
    }
    if (req.method === "POST" && url.pathname === "/relay/chunk") {
      await this.handleChunk(req, res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/relay/done") {
      await this.handleDone(req, res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/relay/usage") {
      await this.handleUsageReply(req, res);
      return;
    }
    this.sendJson(res, 404, { ok: false, error: "not found" });
  }

  private async handleSync(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    let raw: string;
    try {
      raw = await this.readBody(req);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        this.sendJson(res, 413, { ok: false, error: "Payload too large" });
      } else {
        this.sendJson(res, 400, { ok: false, error: "could not read body" });
      }
      return;
    }
    let payload: SyncPayload;
    try {
      payload = JSON.parse(raw) as SyncPayload;
    } catch {
      this.sendJson(res, 400, { ok: false, error: "invalid json" });
      return;
    }
    if (payload.cookies && hasSessionCookie(payload.cookies)) {
      await this.store.setCookies(payload.cookies);
    }
    if (payload.tokens?.at) {
      await this.store.setTokens(payload.tokens);
    }
    if (typeof payload.expiresAt === "number" && Number.isFinite(payload.expiresAt)) {
      await this.store.setSessionExpiry(payload.expiresAt);
    }
    this.log(`Session synced from ${payload.source ?? "browser"}.`);
    this.sendJson(res, 200, { ok: true });
  }

  private readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let failed = false;
      req.on("data", (chunk: Buffer) => {
        if (failed) return;
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          failed = true;
          reject(new PayloadTooLargeError());
          // Drain the rest instead of destroying the socket, so the handler
          // can still deliver a proper 413 response to the browser.
          req.resume();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (!failed) resolve(Buffer.concat(chunks).toString("utf8"));
      });
      req.on("error", (error) => {
        if (!failed) reject(error);
      });
    });
  }

  private applyCors(req: http.IncomingMessage, res: http.ServerResponse): void {
    const origin = req.headers.origin ?? "";
    if (origin && isAllowedOrigin(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Vary", "Origin");
    }
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    body: unknown,
  ): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }
}
