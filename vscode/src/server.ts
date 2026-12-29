import * as http from "node:http";
import * as vscode from "vscode";
import {
  DEFAULT_PORT,
  GeminiWebError,
  hasSessionCookie,
  SERVER_PORTS,
  type HealthResponse,
  type RelayChunkBody,
  type RelayDoneBody,
  type RelayJobRequest,
  type RelayPollResponse,
  type SyncPayload,
  type WebModelDef,
} from "@gemini-vscode/core";
import type { SessionStore } from "./store.js";

export interface RelayChunk {
  text?: string;
  thoughts?: string;
}

interface RelayJob {
  id: string;
  prompt: string;
  model: WebModelDef;
  hl?: string;
  createdAt: number;
  pickedUp: boolean;
  queue: RelayChunk[];
  waiters: Array<() => void>;
  done: boolean;
  cancelled: boolean;
  error?: string;
  errorCode?: number;
  timer: NodeJS.Timeout;
}

const JOB_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
const SERVER_VERSION = "0.9.8";
/** A browser that polls at least this often counts as connected. */
const RELAY_FRESH_MS = 45_000;
const PICKUP_TIMEOUT_MS = 45_000;
const POLL_MAX_WAIT_S = 25;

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

/**
 * Loopback-only local server. The browser extension pushes session
 * cookies/bootstrap tokens to POST /sync and executes relay jobs fetched
 * via HTTP long-polling at GET /relay/poll (results go to POST
 * /relay/chunk and /relay/done). No shared secret: the browser verifies
 * the server via /health's `service` marker, and the server verifies the
 * caller via the Origin allowlist above.
 */
export class LocalServer {
  private httpServer?: http.Server;
  private readonly jobs = new Map<string, RelayJob>();
  private readonly pendingJobs: string[] = [];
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
    const candidates = [
      preferredPort,
      ...SERVER_PORTS.filter((p) => p !== preferredPort),
      preferredPort + 3,
      preferredPort + 4,
    ];
    for (const port of candidates) {
      try {
        await this.listen(port);
        this.port = port;
        return port;
      } catch {
        // Busy port: fall through to the next candidate.
      }
    }
    throw new Error("Gemini Web: no free loopback port for the local server.");
  }

  private debugLog(message: string): void {
    const debug = vscode.workspace.getConfiguration("geminiWeb").get<boolean>("debug", false);
    if (debug) this.log(message);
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
    const job: RelayJob = {
      id: jobId,
      prompt: input.prompt,
      model: input.model,
      hl: input.hl,
      createdAt: Date.now(),
      pickedUp: false,
      queue: [],
      waiters: [],
      done: false,
      cancelled: false,
      timer: setTimeout(() => {
        job.error = "Gemini web request timed out after 5 minutes.";
        this.finishJob(job);
      }, JOB_TIMEOUT_MS),
    };
    this.jobs.set(jobId, job);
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
        let chunks = 0;
        let textChars = 0;
        let thoughtsChars = 0;
        try {
          for (;;) {
            const next = job.queue.shift();
            if (next) {
              chunks += 1;
              textChars += next.text?.length ?? 0;
              thoughtsChars += next.thoughts?.length ?? 0;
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
              return;
            }
            if (!job.pickedUp && Date.now() - job.createdAt > PICKUP_TIMEOUT_MS) {
              job.error =
                "Browser relay did not pick up the job (is the browser still open with the companion extension?)";
              server.finishJob(job);
              continue;
            }
            await server.waitForWake(job, 5_000);
          }
        } finally {
          server.debugLog(
            `relay job ${jobId.slice(0, 8)} done in ${Date.now() - startedAt}ms: ` +
              `chunks=${chunks} text=${textChars} chars, thoughts=${thoughtsChars} chars` +
              `${job.error ? ` error="${job.error}"` : ""}${job.cancelled ? " cancelled" : ""}`,
          );
          input.signal?.removeEventListener("abort", onAbort);
          server.cleanupJob(job);
        }
      },
    };
  }

  cancelJob(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job || job.done) return;
    job.cancelled = true;
    this.cancelledJobIds.add(jobId);
    const pendingIndex = this.pendingJobs.indexOf(jobId);
    if (pendingIndex >= 0) this.pendingJobs.splice(pendingIndex, 1);
    this.notifyPollWaiters();
    this.finishJob(job);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.notifyPollWaiters();
    for (const job of this.jobs.values()) {
      job.cancelled = true;
      this.finishJob(job);
    }
    const server = this.httpServer;
    this.httpServer = undefined;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private cleanupJob(job: RelayJob): void {
    clearTimeout(job.timer);
    this.jobs.delete(job.id);
    this.wake(job);
  }

  private finishJob(job: RelayJob): void {
    if (job.done) return;
    job.done = true;
    clearTimeout(job.timer);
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

  private listen(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleHttp(req, res);
      });
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", reject);
        this.httpServer = server;
        resolve();
      });
    });
  }

  private async handlePoll(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<void> {
    if (!isAllowedOrigin(req.headers.origin)) {
      this.sendJson(res, 403, { ok: false, error: "Origin not allowed" });
      return;
    }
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
    const hasDeliverable = () =>
      this.pendingJobs.length > 0 || [...active].some((id) => this.cancelledJobIds.has(id));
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
        jobRequest = {
          jobId: job.id,
          prompt: job.prompt,
          model: job.model,
          ...(job.hl ? { hl: job.hl } : {}),
        };
      }
    }
    const body: RelayPollResponse = {
      ...(jobRequest ? { job: jobRequest } : {}),
      ...(cancels.length > 0 ? { cancels } : {}),
    };
    this.sendJson(res, 200, body);
  }

  private async readJsonBody<T>(req: http.IncomingMessage): Promise<T | undefined> {
    try {
      return JSON.parse(await this.readBody(req)) as T;
    } catch {
      return undefined;
    }
  }

  private async handleChunk(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!isAllowedOrigin(req.headers.origin)) {
      this.sendJson(res, 403, { ok: false, error: "Origin not allowed" });
      return;
    }
    const body = await this.readJsonBody<RelayChunkBody>(req);
    if (!body?.jobId) {
      this.sendJson(res, 400, { ok: false, error: "invalid chunk" });
      return;
    }
    const job = this.jobs.get(body.jobId);
    if (job && !job.done) {
      job.queue.push({
        ...(body.text ? { text: body.text } : {}),
        ...(body.thoughts ? { thoughts: body.thoughts } : {}),
      });
      this.wake(job);
    }
    this.sendJson(res, 200, { ok: true });
  }

  private async handleDone(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!isAllowedOrigin(req.headers.origin)) {
      this.sendJson(res, 403, { ok: false, error: "Origin not allowed" });
      return;
    }
    const body = await this.readJsonBody<RelayDoneBody>(req);
    if (!body?.jobId) {
      this.sendJson(res, 400, { ok: false, error: "invalid done" });
      return;
    }
    const job = this.jobs.get(body.jobId);
    if (job) {
      if (body.error) {
        job.error = body.error;
        if (body.code) job.errorCode = body.code;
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
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      const body: HealthResponse = {
        ok: true,
        app: "gemini-vscode",
        service: "gemini-vscode",
        version: SERVER_VERSION,
        relayConnected: this.relayConnected,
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
    this.sendJson(res, 404, { ok: false, error: "not found" });
  }

  private async handleSync(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const raw = await this.readBody(req);
    let payload: SyncPayload;
    try {
      payload = JSON.parse(raw) as SyncPayload;
    } catch {
      this.sendJson(res, 400, { ok: false, error: "invalid json" });
      return;
    }
    if (!isAllowedOrigin(req.headers.origin)) {
      this.log(`Rejected sync from disallowed origin ${req.headers.origin}.`);
      this.sendJson(res, 403, { ok: false, error: "Origin not allowed" });
      return;
    }
    if (payload.cookies && hasSessionCookie(payload.cookies)) {
      await this.store.setCookies(payload.cookies);
    }
    if (payload.tokens?.at) {
      await this.store.setTokens(payload.tokens);
    }
    this.log(`Session synced from ${payload.source ?? "browser"}.`);
    this.sendJson(res, 200, { ok: true });
  }

  private readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error("sync payload too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  private applyCors(req: http.IncomingMessage, res: http.ServerResponse): void {
    const origin = req.headers.origin ?? "";
    if (origin && isAllowedOrigin(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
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
