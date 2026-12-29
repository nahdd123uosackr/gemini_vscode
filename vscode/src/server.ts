import * as http from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import * as vscode from "vscode";
import {
  DEFAULT_PORT,
  hasSessionCookie,
  SERVER_PORTS,
  type BrowserToServer,
  type HealthResponse,
  type ServerToBrowser,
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
  queue: RelayChunk[];
  waiters: Array<() => void>;
  done: boolean;
  cancelled: boolean;
  error?: string;
  timer: NodeJS.Timeout;
}

const JOB_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
const SERVER_VERSION = "0.6.1";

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
 * cookies/bootstrap tokens to POST /sync and executes relay jobs over a
 * WebSocket at /relay. No shared secret: the browser verifies the server via
 * /health's `service` marker, and the server verifies the caller via the
 * Origin allowlist above.
 */
export class LocalServer {
  private httpServer?: http.Server;
  private wsServer?: WebSocketServer;
  private socket?: WebSocket;
  private pingTimer?: NodeJS.Timeout;
  private readonly jobs = new Map<string, RelayJob>();
  port: number = DEFAULT_PORT;

  constructor(
    private readonly store: SessionStore,
    private readonly log: (message: string) => void,
  ) {}

  get relayConnected(): boolean {
    return this.socket?.readyState === this.socket?.OPEN;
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
    if (!this.relayConnected || !this.socket) {
      throw new Error(
        "Browser relay is not connected. Open Chrome/Edge with the Gemini Web companion extension installed.",
      );
    }
    const jobId = crypto.randomUUID();
    const job: RelayJob = {
      id: jobId,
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
    const onAbort = () => this.cancelJob(jobId);
    input.signal?.addEventListener("abort", onAbort, { once: true });
    this.send({
      type: "generate",
      jobId,
      prompt: input.prompt,
      model: input.model,
      ...(input.hl ? { hl: input.hl } : {}),
    });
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
              if (job.error) throw new Error(job.error);
              return;
            }
            await new Promise<void>((resolve) => job.waiters.push(resolve));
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
    this.send({ type: "cancel", jobId });
    this.finishJob(job);
  }

  async dispose(): Promise<void> {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.socket?.close();
    this.wsServer?.close();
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

  private send(message: ServerToBrowser): void {
    const socket = this.socket;
    if (socket && socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify(message));
    }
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
        this.attachWebSocket(server);
        resolve();
      });
    });
  }

  private attachWebSocket(server: http.Server): void {
    const wss = new WebSocketServer({ noServer: true });
    this.wsServer = wss;
    server.on("upgrade", (request, socket, head) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (
        url.pathname !== "/relay" ||
        !isAllowedOrigin(request.headers.origin)
      ) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws));
    });
    wss.on("connection", (ws) => {
      this.socket?.close();
      this.socket = ws;
      this.log("Browser relay connected.");
      ws.on("message", (data) => this.handleSocketMessage(String(data)));
      ws.on("close", () => {
        if (this.socket === ws) this.socket = undefined;
        this.log("Browser relay disconnected.");
      });
      this.pingTimer = setInterval(() => {
        this.send({ type: "ping", nonce: Date.now() });
      }, 20_000);
    });
    wss.on("close", () => {
      if (this.pingTimer) clearInterval(this.pingTimer);
    });
  }

  private handleSocketMessage(raw: string): void {
    let message: BrowserToServer;
    try {
      message = JSON.parse(raw) as BrowserToServer;
    } catch {
      return;
    }
    if (message.type !== "chunk" && message.type !== "done" && message.type !== "error") {
      return;
    }
    const job = this.jobs.get(message.jobId);
    if (!job) return;
    if (message.type === "chunk") {
      job.queue.push({ text: message.text, thoughts: message.thoughts });
      this.wake(job);
    } else if (message.type === "done") {
      this.finishJob(job);
    } else {
      job.error = message.message;
      this.finishJob(job);
    }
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
