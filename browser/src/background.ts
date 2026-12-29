import {
  buildGenerateRequest,
  DEFAULT_PORT,
  deltaFromSnapshot,
  extractEvents,
  extractInitTokens,
  FrameParser,
  INIT_URL,
  messageForErrorCode,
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

interface Settings {
  pairing: string;
  port: number;
}

interface Status {
  relayConnected: boolean;
  lastSyncAt?: number;
  lastError: string;
}

const TOKEN_CACHE_MS = 4 * 60 * 1000;
const ALARM_NAME = "gemini-web-keepalive";

let socket: WebSocket | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let portCursor = 0;
const activeJobs = new Map<string, AbortController>();

async function getSettings(): Promise<Settings> {
  const stored = await chrome.storage.local.get(["gw_pairing", "gw_port"]);
  return {
    pairing: typeof stored.gw_pairing === "string" ? stored.gw_pairing : "",
    port: typeof stored.gw_port === "number" ? stored.gw_port : DEFAULT_PORT,
  };
}

async function setStatus(partial: Partial<Status>): Promise<void> {
  const data: Record<string, unknown> = {};
  if (partial.relayConnected !== undefined) data.gw_relay = partial.relayConnected;
  if (partial.lastSyncAt !== undefined) data.gw_lastSyncAt = partial.lastSyncAt;
  if (partial.lastError !== undefined) data.gw_lastError = partial.lastError;
  await chrome.storage.local.set(data);
}

function candidatePorts(preferred: number): number[] {
  const ports = [preferred, ...SERVER_PORTS.filter((p) => p !== preferred)];
  return [...new Set(ports)];
}

async function postSync(
  payload: Omit<SyncPayload, "pairing">,
): Promise<boolean> {
  const { pairing, port } = await getSettings();
  if (!pairing) {
    await setStatus({ lastError: "Pairing token is not set." });
    return false;
  }
  for (const candidate of candidatePorts(port)) {
    try {
      const response = await fetch(`http://127.0.0.1:${candidate}/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, pairing } satisfies SyncPayload),
      });
      if (response.ok) {
        await chrome.storage.local.set({ gw_port: candidate });
        await setStatus({ lastSyncAt: Date.now(), lastError: "" });
        return true;
      }
      await setStatus({ lastError: `VS Code rejected the sync (HTTP ${response.status}).` });
      return false;
    } catch {
      // Port not listening yet; try the next candidate.
    }
  }
  await setStatus({ lastError: "Could not reach the VS Code pairing server." });
  return false;
}

async function collectCookies(): Promise<SessionCookies> {
  const all = await chrome.cookies.getAll({ url: "https://gemini.google.com/" });
  const cookies: SessionCookies = {};
  for (const cookie of all) {
    if ((SESSION_COOKIE_NAMES as readonly string[]).includes(cookie.name)) {
      cookies[cookie.name] = cookie.value;
    }
  }
  return cookies;
}

async function syncCookies(): Promise<{ ok: boolean; error?: string }> {
  const cookies = await collectCookies();
  if (!cookies["__Secure-1PSID"]) {
    await setStatus({ lastError: "Not signed in: no __Secure-1PSID cookie for gemini.google.com." });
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
    throw new Error(
      "No SNlM0e token: sign in at gemini.google.com and try again.",
    );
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
          send({
            type: "chunk",
            jobId,
            ...(textDelta.delta ? { text: textDelta.delta } : {}),
            ...(thoughtsDelta.delta ? { thoughts: thoughtsDelta.delta } : {}),
          });
        }
      }
    }
    send({ type: "done", jobId, cid: cid || undefined, rid: rid || undefined });
  } catch (error) {
    if (input.signal.aborted) return;
    const message = error instanceof Error ? error.message : String(error);
    send({ type: "error", jobId, message });
  } finally {
    activeJobs.delete(jobId);
  }
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connectRelay();
  }, 3000);
}

async function connectRelay(): Promise<void> {
  const { pairing, port } = await getSettings();
  if (!pairing) return;
  if (socket && socket.readyState <= WebSocket.OPEN) return;
  const ports = candidatePorts(port);
  const target = ports[portCursor % ports.length];
  portCursor++;

  const ws = new WebSocket(`ws://127.0.0.1:${target}/relay?token=${encodeURIComponent(pairing)}`);
  ws.onopen = () => {
    socket = ws;
    portCursor = 0;
    void chrome.storage.local.set({ gw_port: target });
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

async function bootstrap(): Promise<void> {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing) {
    await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  }
  const { pairing } = await getSettings();
  if (pairing) {
    await syncCookies();
    await connectRelay();
  }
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
  if (alarm.name !== ALARM_NAME) return;
  void (async () => {
    const { pairing } = await getSettings();
    if (!pairing) return;
    await syncCookies();
    await connectRelay();
  })();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  void (async () => {
    if (message?.type === "initTokens" && message.tokens?.at) {
      await chrome.storage.local.set({
        gw_tokens: message.tokens as InitTokens,
        gw_tokensAt: Date.now(),
      });
      await syncCookies();
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === "saveSettings") {
      await chrome.storage.local.set({
        gw_pairing: String(message.pairing ?? ""),
        gw_port: Number(message.port) || DEFAULT_PORT,
      });
      socket?.close();
      socket = undefined;
      portCursor = 0;
      const sync = await syncCookies();
      await connectRelay();
      sendResponse({ ok: sync.ok });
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
      sendResponse(sync);
      return;
    }
    if (message?.type === "openGemini") {
      await chrome.tabs.create({ url: INIT_URL });
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === "getStatus") {
      const stored = await chrome.storage.local.get([
        "gw_pairing",
        "gw_port",
        "gw_lastSyncAt",
        "gw_lastError",
      ]);
      sendResponse({
        pairingSet: Boolean(stored.gw_pairing),
        port: stored.gw_port ?? DEFAULT_PORT,
        relayConnected: socket?.readyState === WebSocket.OPEN,
        lastSyncAt: stored.gw_lastSyncAt ?? 0,
        lastError: stored.gw_lastError ?? "",
      });
    }
  })();
  return true;
});

void bootstrap();
