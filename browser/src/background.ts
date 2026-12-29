import {
  buildGenerateRequest,
  deltaFromSnapshot,
  extractEvents,
  extractInitTokens,
  FrameParser,
  GeminiWebError,
  INIT_URL,
  isGeminiServerHealth,
  locateGeminiServer,
  messageForErrorCode,
  pickSessionCookies,
  randomUuid,
  SERVER_PORTS,
  SESSION_COOKIE_NAMES,
  type InitTokens,
  type RelayChunkBody,
  type RelayDoneBody,
  type RelayPollResponse,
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
const POLL_WAIT_S = 20;
const POLL_TIMEOUT_MS = 26_000;
const POLL_RETRY_MS = 3_000;

let polling = false;
let relayConnected = false;
const activeJobs = new Map<string, AbortController>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

/**
 * HTTP relay (M365 companion model): jobs arrive via long-polling and
 * results are posted back. A Manifest V3 service worker cannot hold a
 * WebSocket open, so there is no socket to flap — the pending poll fetch
 * is the keepalive, and the 30s alarm restarts polling after a worker
 * restart.
 */
async function postRelay(
  port: number,
  path: "/relay/chunk" | "/relay/done",
  body: RelayChunkBody | RelayDoneBody,
): Promise<void> {
  try {
    await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (error) {
    console.warn(`[gemini-web] relay post ${path} failed:`, error);
  }
}

async function runGenerate(input: {
  jobId: string;
  port: number;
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
    // Chunks must reach the server in stream order; chain the posts.
    let postChain: Promise<void> = Promise.resolve();
    const postChunk = (chunk: RelayChunkBody): void => {
      postChain = postChain.then(() => postRelay(input.port, "/relay/chunk", chunk));
    };
    const startedAt = Date.now();
    console.log(
      `[gemini-web] relay job ${jobId.slice(0, 8)}: model=${input.model.id} prompt=${input.prompt.length} chars (HTTP ${response.status})`,
    );
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const event of extractEvents(parser.feed(decoder.decode(value, { stream: true })))) {
        if (event.errorCode) {
          throw new GeminiWebError(messageForErrorCode(event.errorCode), {
            code: event.errorCode,
          });
        }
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
          postChunk({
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
    await postChain;
    await postRelay(input.port, "/relay/done", {
      jobId,
      cid: cid || undefined,
      rid: rid || undefined,
    });
  } catch (error) {
    if (input.signal.aborted) return;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[gemini-web] relay job ${jobId.slice(0, 8)} failed: ${message}`);
    await postRelay(input.port, "/relay/done", {
      jobId,
      error: message,
      ...(error instanceof GeminiWebError && error.code ? { code: error.code } : {}),
    });
  } finally {
    activeJobs.delete(jobId);
  }
}

/** Returns null when the server is shutting down (HTTP 503): the pending
 * poll is answered as the extension host disposes, which is routine on
 * every window reload — retry silently instead of logging an error. */
async function pollOnce(port: number): Promise<RelayPollResponse | null> {
  const active = [...activeJobs.keys()].join(",");
  const url =
    `http://127.0.0.1:${port}/relay/poll?wait=${POLL_WAIT_S}` +
    (active ? `&active=${encodeURIComponent(active)}` : "");
  const response = await fetch(url, { signal: AbortSignal.timeout(POLL_TIMEOUT_MS) });
  if (response.status === 503) return null;
  if (!response.ok) {
    throw new Error(`relay poll failed (HTTP ${response.status})`);
  }
  return (await response.json()) as RelayPollResponse;
}

async function pollLoop(): Promise<void> {
  let port: number | undefined;
  for (;;) {
    try {
      port ??= (await locateServerPort()) ?? undefined;
      if (!port) {
        await sleep(POLL_RETRY_MS);
        continue;
      }
      const poll = await pollOnce(port);
      if (poll === null) {
        port = undefined;
        await sleep(POLL_RETRY_MS);
        continue;
      }
      if (!relayConnected) {
        relayConnected = true;
        await setStatus({ relayConnected: true, lastError: "" });
      }
      for (const jobId of poll.cancels ?? []) {
        activeJobs.get(jobId)?.abort();
      }
      if (poll.job) {
        const controller = new AbortController();
        activeJobs.set(poll.job.jobId, controller);
        void runGenerate({
          jobId: poll.job.jobId,
          port,
          prompt: poll.job.prompt,
          model: poll.job.model,
          hl: poll.job.hl,
          signal: controller.signal,
        });
      }
    } catch (error) {
      port = undefined;
      if (relayConnected) {
        relayConnected = false;
        await setStatus({ relayConnected: false });
      }
      console.warn("[gemini-web] relay poll failed, retrying:", error);
      await sleep(POLL_RETRY_MS);
    }
  }
}

function ensurePolling(): void {
  if (polling) return;
  polling = true;
  void pollLoop().finally(() => {
    polling = false;
  });
}

async function heartbeat(): Promise<void> {
  await syncCookies();
  ensurePolling();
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
      ensurePolling();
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
        relayConnected,
        hasGoogleSession: Boolean(cookies["__Secure-1PSID"]),
        lastSyncAt: stored.gw_lastSyncAt ?? 0,
        lastError: stored.gw_lastError ?? "",
      });
    }
  })();
  return true;
});

void bootstrap();
