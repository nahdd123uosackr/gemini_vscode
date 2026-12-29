import {
  buildGenerateRequest,
  deltaFromSnapshot,
  extractEvents,
  extractInitTokens,
  FrameParser,
  INIT_URL,
  isGeminiServerHealth,
  locateGeminiServer,
  messageForErrorCode,
  pickSessionCookies,
  randomUuid,
  SERVER_PORTS,
  SESSION_COOKIE_NAMES,
  type BrowserToServer,
  type InitTokens,
  type ServerToBrowser,
  type SessionCookies,
  type SyncPayload,
  type WebModelDef,
} from "@gemini-vscode/core";

interface Status {
  relayConnected: boolean;
  lastSyncAt?: number;
  lastError: string;
}

const TOKEN_CACHE_MS = 4 * 60 * 1000;
const ALARM_NAME = "gemini-web-keepalive";
const HEALTH_TIMEOUT_MS = 900;

let socket: WebSocket | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
const activeJobs = new Map<string, AbortController>();

async function setStatus(partial: Partial<Status>): Promise<void> {
  const data: Record<string, unknown> = {};
  if (partial.relayConnected !== undefined) data.gw_relay = partial.relayConnected;
  if (partial.lastSyncAt !== undefined) data.gw_lastSyncAt = partial.lastSyncAt;
  if (partial.lastError !== undefined) data.gw_lastError = partial.lastError;
  await chrome.storage.local.set(data);
}

async function readHealth(port: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: controller.signal,
    });
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Find the VS Code server with no pairing secret (the M365 companion model):
 * probe the candidate ports and trust only the one answering as ours.
 */
async function locateServerPort(): Promise<number | null> {
  const stored = await chrome.storage.local.get(["gw_serverPort"]);
  const cached = typeof stored.gw_serverPort === "number" ? stored.gw_serverPort : null;
  if (cached) {
    const health = await readHealth(cached).catch(() => null);
    if (isGeminiServerHealth(health)) return cached;
  }
  const found = await locateGeminiServer(readHealth, SERVER_PORTS).catch(() => null);
  if (!found) return null;
  await chrome.storage.local.set({ gw_serverPort: found.port });
  return found.port;
}

async function postSync(payload: SyncPayload): Promise<boolean> {
  const port = await locateServerPort();
  if (!port) {
    await setStatus({
      lastError: "VS Code not reachable on 127.0.0.1 (open VS Code with Gemini Web enabled).",
    });
    return false;
  }
  try {
    const response = await fetch(`http://127.0.0.1:${port}/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (response.ok) {
      await setStatus({ lastSyncAt: Date.now(), lastError: "" });
      return true;
    }
    await setStatus({ lastError: `VS Code rejected the sync (HTTP ${response.status}).` });
    return false;
  } catch {
    await setStatus({ lastError: "Could not reach the VS Code server." });
    return false;
  }
}

async function collectCookies(): Promise<SessionCookies> {
  // __Secure-1PSID lives on the parent .google.com domain, so a URL query
  // scoped to gemini.google.com (and a host permission for only that host)
  // hides it from chrome.cookies. Query both and merge.
  const [byUrl, byDomain] = await Promise.all([
    chrome.cookies.getAll({ url: "https://gemini.google.com/" }),
    chrome.cookies.getAll({ domain: "google.com" }),
  ]);
  return pickSessionCookies([...byDomain, ...byUrl]);
}

function cookieHeader(cookies: SessionCookies): string {
  return SESSION_COOKIE_NAMES.filter((name) => cookies[name])
    .map((name) => `${name}=${cookies[name]}`)
    .join("; ");
}

async function syncCookies(): Promise<{ ok: boolean; error?: string }> {
  const cookies = await collectCookies();
  if (!cookies["__Secure-1PSID"]) {
    await setStatus({
      lastError:
        "Not signed in: no __Secure-1PSID cookie readable for google.com. Sign in at gemini.google.com in this browser profile, then sync again.",
    });
    return { ok: false, error: "not-signed-in" };
  }
  const ok = await postSync({ cookies, source: "chrome-extension" });
  return ok ? { ok: true } : { ok: false, error: "sync-failed" };
}

async function ensureTokens(force = false): Promise<InitTokens> {
  if (!force) {
    const stored = await chrome.storage.local.get(["gw_tokens", "gw_tokensAt"]);
    const at = typeof stored.gw_tokensAt === "number" ? stored.gw_tokensAt : 0;
    const tokens = stored.gw_tokens as InitTokens | undefined;
    if (tokens?.at && Date.now() - at < TOKEN_CACHE_MS) return tokens;
  }
  const response = await fetch(INIT_URL, { credentials: "include" });
  if (!response.ok) {
    throw new Error(`Failed to load gemini.google.com (HTTP ${response.status}).`);
  }
  const tokens = extractInitTokens(await response.text());
  if (!tokens.at) {
    throw new Error("No SNlM0e token: sign in at gemini.google.com and try again.");
  }
  await chrome.storage.local.set({ gw_tokens: tokens, gw_tokensAt: Date.now() });
  void postSync({ tokens, source: "chrome-extension-init" });
  return tokens;
}

function send(message: BrowserToServer): void {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

async function runGenerate(input: {
  jobId: string;
  prompt: string;
  model: WebModelDef;
  hl?: string;
  signal: AbortSignal;
  retried?: boolean;
}): Promise<void> {
  const { jobId } = input;
  try {
    const tokens = await ensureTokens(input.retried !== true);
    const req = buildGenerateRequest({
      prompt: input.prompt,
      model: input.model,
      tokens,
      hl: input.hl,
      sessionId: randomUuid(),
      uuid: randomUuid(),
      reqId: Math.floor(Math.random() * 1_000_000),
    });
    const response = await fetch(req.url, {
      method: "POST",
      headers: req.headers,
      body: req.body,
      credentials: "include",
      signal: input.signal,
    });
    if ((response.status === 401 || response.status === 400) && !input.retried) {
      await ensureTokens(true);
      await runGenerate({ ...input, retried: true });
      return;
    }
    if (!response.ok) {
      throw new Error(`Gemini web request failed (HTTP ${response.status}).`);
    }
    if (!response.body) throw new Error("Gemini web request returned an empty body.");
    const parser = new FrameParser();
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    let lastText = "";
    let lastThoughts = "";
    let cid = "";
    let rid = "";
    let chunkCount = 0;
    const startedAt = Date.now();
    console.log(
      `[gemini-web] relay job ${jobId.slice(0, 8)}: model=${input.model.id} prompt=${input.prompt.length} chars (HTTP ${response.status})`,
    );
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const event of extractEvents(parser.feed(decoder.decode(value, { stream: true })))) {
        if (event.errorCode) throw new Error(messageForErrorCode(event.errorCode));
        if (event.cid) cid = event.cid;
        if (event.rid) rid = event.rid;
        const first = event.candidates[0];
        if (!first) continue;
        const textDelta = deltaFromSnapshot(lastText, first.text);
        const thoughtsDelta = deltaFromSnapshot(lastThoughts, first.thoughts);
        lastText = textDelta.full;
        lastThoughts = thoughtsDelta.full;
        if (textDelta.delta || thoughtsDelta.delta) {
          chunkCount += 1;
          send({
            type: "chunk",
            jobId,
            ...(textDelta.delta ? { text: textDelta.delta } : {}),
            ...(thoughtsDelta.delta ? { thoughts: thoughtsDelta.delta } : {}),
          });
        }
      }
    }
    console.log(
      `[gemini-web] relay job ${jobId.slice(0, 8)} done in ${Date.now() - startedAt}ms: ` +
        `chunks=${chunkCount} text=${lastText.length} chars, thoughts=${lastThoughts.length} chars`,
    );
    if (!lastText && !lastThoughts) {
      console.warn(
        `[gemini-web] relay job ${jobId.slice(0, 8)} EMPTY: upstream returned no text/thoughts ` +
          "(free-tier quota, context overflow, or model downgrade)",
      );
    }
    send({ type: "done", jobId, cid: cid || undefined, rid: rid || undefined });
  } catch (error) {
    if (input.signal.aborted) return;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[gemini-web] relay job ${jobId.slice(0, 8)} failed: ${message}`);
    send({ type: "error", jobId, message });
  } finally {
    activeJobs.delete(jobId);
  }
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    void connectRelay();
  }, 3000);
}

async function connectRelay(): Promise<void> {
  if (socket && socket.readyState <= WebSocket.OPEN) return;
  const port = await locateServerPort();
  if (!port) {
    scheduleReconnect();
    return;
  }
  const ws = new WebSocket(`ws://127.0.0.1:${port}/relay`);
  ws.onopen = () => {
    socket = ws;
    void chrome.storage.local.set({ gw_serverPort: port });
    void setStatus({ relayConnected: true, lastError: "" });
    send({ type: "ready" });
  };
  ws.onmessage = (event) => {
    let message: ServerToBrowser;
    try {
      message = JSON.parse(String(event.data)) as ServerToBrowser;
    } catch {
      return;
    }
    if (message.type === "ping") {
      send({ type: "pong", nonce: message.nonce });
    } else if (message.type === "cancel") {
      activeJobs.get(message.jobId)?.abort();
    } else if (message.type === "generate") {
      const controller = new AbortController();
      activeJobs.set(message.jobId, controller);
      void runGenerate({
        jobId: message.jobId,
        prompt: message.prompt,
        model: message.model,
        hl: message.hl,
        signal: controller.signal,
      });
    }
  };
  const onDown = (): void => {
    if (socket === ws) socket = undefined;
    void setStatus({ relayConnected: false });
    scheduleReconnect();
  };
  ws.onclose = onDown;
  ws.onerror = () => ws.close();
}

async function heartbeat(): Promise<void> {
  await syncCookies();
  await connectRelay();
}

async function bootstrap(): Promise<void> {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing) {
    await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  }
  await heartbeat();
}

let syncDebounce: ReturnType<typeof setTimeout> | undefined;
chrome.cookies.onChanged.addListener((change) => {
  if (!(SESSION_COOKIE_NAMES as readonly string[]).includes(change.cookie.name)) return;
  if (syncDebounce) clearTimeout(syncDebounce);
  syncDebounce = setTimeout(() => {
    void syncCookies();
  }, 500);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) void heartbeat();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  void (async () => {
    if (message?.type === "initTokens" && message.tokens?.at) {
      await chrome.storage.local.set({
        gw_tokens: message.tokens as InitTokens,
        gw_tokensAt: Date.now(),
      });
      await postSync({ tokens: message.tokens as InitTokens, source: "chrome-extension-content" });
      await syncCookies();
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === "syncNow") {
      const sync = await syncCookies();
      if (sync.ok) {
        try {
          await ensureTokens(true);
        } catch {
          // Cookies synced; tokens refresh lazily on the next relay job.
        }
      }
      await connectRelay();
      sendResponse(sync);
      return;
    }
    if (message?.type === "copyCookies") {
      const cookies = await collectCookies();
      sendResponse({ cookieHeader: cookieHeader(cookies) });
      return;
    }
    if (message?.type === "openGemini") {
      await chrome.tabs.create({ url: INIT_URL });
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === "getStatus") {
      const stored = await chrome.storage.local.get([
        "gw_serverPort",
        "gw_lastSyncAt",
        "gw_lastError",
      ]);
      const cookies = await collectCookies();
      sendResponse({
        port: stored.gw_serverPort ?? 0,
        relayConnected: socket?.readyState === WebSocket.OPEN,
        hasGoogleSession: Boolean(cookies["__Secure-1PSID"]),
        lastSyncAt: stored.gw_lastSyncAt ?? 0,
        lastError: stored.gw_lastError ?? "",
      });
    }
  })();
  return true;
});

void bootstrap();
