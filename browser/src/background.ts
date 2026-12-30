import {
  buildGenerateRequest,
  CHROME_ZIP_ASSET,
  deltaFromSnapshot,
  extractEvents,
  extractInitTokens,
  FrameParser,
  GeminiWebError,
  geminiBaseUrl,
  geminiInitUrl,
  GITHUB_LATEST_RELEASE_API,
  GITHUB_RELEASES_URL,
  isGeminiServerHealth,
  isNewerVersion,
  locateGeminiServer,
  messageForErrorCode,
  parseGoogleAccounts,
  parseGeminiUsageHtml,
  parseLatestRelease,
  pickSessionCookies,
  releaseAssetUrl,
  randomUuid,
  RELAY_FIRST_RESPONSE_TIMEOUT_MS,
  RELAY_IDLE_TIMEOUT_MS,
  RELAY_JOB_TIMEOUT_MS,
  RELAY_SYNC_COOLDOWN_MS,
  SERVER_PORTS,
  serverPortFromHealth,
  SESSION_COOKIE_NAMES,
  type GoogleAccount,
  type InitTokens,
  type RelayChunkBody,
  type RelayDoneBody,
  type RelayPollResponse,
  type RelayUsageReply,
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
const SELECTED_ACCOUNT_KEY = "gw_authuser";
const ACCOUNT_FETCH_TAB_URL = "https://gemini.google.com/robots.txt";
const ACCOUNT_FETCH_TIMEOUT_MS = 12_000;
const ACCOUNT_CHOOSER_URL =
  "https://accounts.google.com/AccountChooser?service=wise&continue=" +
  encodeURIComponent("https://gemini.google.com/app");
const HEALTH_TIMEOUT_MS = 1_500;
const POLL_WAIT_S = 20;
const POLL_TIMEOUT_MS = 26_000;
const POLL_RETRY_MS = 3_000;
const RELAY_POST_TIMEOUT_MS = 10_000;
const RELAY_POST_ATTEMPTS = 4;
const HEARTBEAT_POST_GAP_MS = 25_000;
const SYNC_STATE_KEY = "gw_syncState";
const EXPIRY_KEY = "gw_expiresAt";
const LAST_RENEW_KEY = "gw_lastRenewAt";
const RENEW_WINDOW_MS = 24 * 60 * 60 * 1000;
const RENEW_MIN_INTERVAL_MS = 60 * 60 * 1000;
const RENEW_TAB_TIMEOUT_MS = 20_000;
const RENEW_SETTLE_MS = 2_000;
let renewing = false;

interface SyncState {
  lastAttemptAt?: number;
  lastSuccessAt?: number;
  lastStamp?: string;
  lastError?: string;
}

let polling = false;
let relayConnected = false;
const activeJobs = new Map<string, AbortController>();
const activeUsageRequests = new Set<string>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getSelectedAuthuser(): Promise<number> {
  const stored = await chrome.storage.local.get([SELECTED_ACCOUNT_KEY]);
  const value = stored[SELECTED_ACCOUNT_KEY];
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

async function setStatus(partial: Partial<Status>): Promise<void> {
  const data: Record<string, unknown> = {};
  if (partial.relayConnected !== undefined) data.gw_relay = partial.relayConnected;
  if (partial.lastSyncAt !== undefined) data.gw_lastSyncAt = partial.lastSyncAt;
  if (partial.lastError !== undefined) data.gw_lastError = partial.lastError;
  await chrome.storage.local.set(data);
}

async function setBadgeFor(hasSession: boolean, expiry?: number): Promise<void> {
  const expired = hasSession && expiry !== undefined && expiry <= Date.now();
  try {
    if (!hasSession || expired) {
      await chrome.action.setBadgeBackgroundColor({ color: "#E8332E" });
      await chrome.action.setBadgeText({ text: "!" });
      await chrome.action.setTitle({
        title: expired
          ? "Gemini Web: session expired — sign in and sync"
          : "Gemini Web: sign in to gemini.google.com",
      });
    } else {
      await chrome.action.setBadgeText({ text: "" });
      await chrome.action.setTitle({ title: "Gemini Web for VS Code" });
    }
  } catch {
    // Badge APIs are best-effort (e.g. during extension unload).
  }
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
async function locateServerPort(forceRefresh = false): Promise<number | null> {
  const stored = await chrome.storage.local.get(["gw_serverPort"]);
  const cached = typeof stored.gw_serverPort === "number" ? stored.gw_serverPort : null;
  if (!forceRefresh && cached) {
    const health = await readHealth(cached).catch(() => null);
    if (isGeminiServerHealth(health)) {
      const target = serverPortFromHealth(cached, health);
      if (target !== cached) await chrome.storage.local.set({ gw_serverPort: target });
      return target;
    }
  }
  const found = await locateGeminiServer(readHealth, SERVER_PORTS).catch(() => null);
  if (!found) return null;
  const target = serverPortFromHealth(found.port, found.health);
  await chrome.storage.local.set({ gw_serverPort: target });
  return target;
}

/**
 * POST to the loopback server with M365-style recovery: if the cached port
 * answers no more (VS Code restarted on a fallback port), re-locate it and
 * retry the request once on the new port.
 */
async function postJsonToServer(path: string, body: unknown): Promise<Response> {
  let port = await locateServerPort();
  if (!port) {
    throw new Error("VS Code not reachable on 127.0.0.1 (open VS Code with Gemini Web enabled).");
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      lastError = error;
      const next = await locateServerPort(true).catch(() => null);
      if (!next || next === port) break;
      port = next;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function postSync(payload: SyncPayload): Promise<boolean> {
  try {
    const response = await postJsonToServer("/sync", payload);
    if (response.ok) {
      await setStatus({ lastSyncAt: Date.now(), lastError: "" });
      return true;
    }
    await setStatus({ lastError: `VS Code rejected the sync (HTTP ${response.status}).` });
    return false;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await setStatus({
      lastError: message.includes("not reachable")
        ? message
        : `Could not reach the VS Code server: ${message}`,
    });
    return false;
  }
}

function fingerprint(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${value.length}:${(hash >>> 0).toString(16)}`;
}

async function getSyncState(): Promise<SyncState> {
  const stored = await chrome.storage.local.get([SYNC_STATE_KEY]);
  const value = stored[SYNC_STATE_KEY];
  return value && typeof value === "object" ? (value as SyncState) : {};
}

async function putSyncState(state: SyncState): Promise<void> {
  await chrome.storage.local.set({ [SYNC_STATE_KEY]: state });
}

async function collectSessionData(): Promise<{ cookies: SessionCookies; expiresAt?: number }> {
  // __Secure-1PSID lives on the parent .google.com domain, so a URL query
  // scoped to gemini.google.com (and a host permission for only that host)
  // hides it from chrome.cookies. Query both and merge.
  const [byUrl, byDomain] = await Promise.all([
    chrome.cookies.getAll({ url: "https://gemini.google.com/" }),
    chrome.cookies.getAll({ domain: "google.com" }),
  ]);
  const all = [...byDomain, ...byUrl];
  const cookies = pickSessionCookies(all);
  let expiresAt: number | undefined;
  for (const cookie of all) {
    if (!(SESSION_COOKIE_NAMES as readonly string[]).includes(cookie.name)) continue;
    if (typeof cookie.expirationDate === "number" && Number.isFinite(cookie.expirationDate)) {
      const ms = Math.floor(cookie.expirationDate * 1000);
      if (!expiresAt || ms < expiresAt) expiresAt = ms;
    }
  }
  return { cookies, expiresAt };
}

async function collectCookies(): Promise<SessionCookies> {
  return (await collectSessionData()).cookies;
}

function cookieHeader(cookies: SessionCookies): string {
  return SESSION_COOKIE_NAMES.filter((name) => cookies[name])
    .map((name) => `${name}=${cookies[name]}`)
    .join("; ");
}

async function syncCookies(force = false): Promise<{ ok: boolean; error?: string }> {
  const { cookies, expiresAt } = await collectSessionData();
  if (!cookies["__Secure-1PSID"]) {
    await chrome.storage.local.remove([EXPIRY_KEY]);
    await setBadgeFor(false);
    await setStatus({
      lastError:
        "Not signed in: no __Secure-1PSID cookie readable for google.com. Sign in at gemini.google.com in this browser profile, then sync again.",
    });
    return { ok: false, error: "not-signed-in" };
  }
  await chrome.storage.local.set({ [EXPIRY_KEY]: expiresAt ?? 0 });
  await setBadgeFor(true, expiresAt);
  const stamp = `cookies:${fingerprint(cookieHeader(cookies))}:${expiresAt ?? 0}`;
  const now = Date.now();
  const state = await getSyncState();
  // Already synced this exact session: avoid a POST every heartbeat.
  if (!force && state.lastStamp === stamp && state.lastSuccessAt) {
    return { ok: true };
  }
  // Throttle failures/changes so a closed VS Code is not hammered.
  if (
    !force &&
    state.lastAttemptAt !== undefined &&
    now - state.lastAttemptAt >= 0 &&
    now - state.lastAttemptAt < RELAY_SYNC_COOLDOWN_MS
  ) {
    return { ok: false, error: "cooldown" };
  }
  await putSyncState({ ...state, lastAttemptAt: now });
  const ok = await postSync({ cookies, expiresAt, source: "chrome-extension" });
  const latest = await getSyncState();
  if (ok) {
    await putSyncState({
      lastAttemptAt: now,
      lastSuccessAt: Date.now(),
      lastStamp: stamp,
      lastError: undefined,
    });
    return { ok: true };
  }
  await putSyncState({ ...latest, lastAttemptAt: now, lastError: "sync-failed" });
  return { ok: false, error: "sync-failed" };
}

async function syncTokens(tokens: InitTokens, source: string): Promise<boolean> {
  const stored = await chrome.storage.local.get([EXPIRY_KEY]);
  const expiresAt =
    typeof stored[EXPIRY_KEY] === "number" && stored[EXPIRY_KEY] > 0
      ? (stored[EXPIRY_KEY] as number)
      : undefined;
  return postSync({ tokens, expiresAt, source });
}

async function ensureTokens(force = false, signal?: AbortSignal): Promise<InitTokens> {
  const authuser = await getSelectedAuthuser();
  if (!force) {
    const stored = await chrome.storage.local.get(["gw_tokens", "gw_tokensAt"]);
    const at = typeof stored.gw_tokensAt === "number" ? stored.gw_tokensAt : 0;
    const tokens = stored.gw_tokens as InitTokens | undefined;
    if (tokens?.at && tokens.authuser === authuser && Date.now() - at < TOKEN_CACHE_MS) {
      return tokens;
    }
  }
  const response = await fetch(geminiInitUrl(authuser), {
    credentials: "include",
    signal: signal ?? AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new Error(`Failed to load gemini.google.com (HTTP ${response.status}).`);
  }
  if (new URL(response.url).hostname !== "gemini.google.com") {
    throw new Error(`Google account #${authuser} is not signed in in this browser profile.`);
  }
  const tokens: InitTokens = { ...extractInitTokens(await response.text()), authuser };
  if (!tokens.at) {
    throw new Error("No SNlM0e token: sign in at gemini.google.com and try again.");
  }
  await chrome.storage.local.set({ gw_tokens: tokens, gw_tokensAt: Date.now() });
  void syncTokens(tokens, "chrome-extension-init");
  return tokens;
}

function waitForTabComplete(tabId: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error("Gemini tab load timed out."));
    }, timeoutMs);
    const listener = (id: number, info: { status?: string }) => {
      if (id === tabId && info.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
    void chrome.tabs.get(tabId).then(
      (tab) => {
        if (tab.status === "complete") {
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      },
      () => {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        reject(new Error("Gemini tab was closed."));
      },
    );
  });
}

async function fetchAccountsFromTab(tabId: number): Promise<GoogleAccount[]> {
  const reply = (await chrome.tabs.sendMessage(tabId, { type: "fetchGoogleAccounts" })) as
    | { ok: boolean; html?: string; error?: string }
    | undefined;
  if (!reply?.ok || !reply.html) {
    throw new Error(reply?.error ?? "Content script did not respond.");
  }
  return parseGoogleAccounts(reply.html);
}

async function listGoogleAccounts(): Promise<GoogleAccount[]> {
  // Prefer an already-open Gemini tab whose content script can query Google
  // with the page's own origin/cookies.
  const openTabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" }).catch(() => []);
  for (const tab of openTabs) {
    if (tab.id === undefined) continue;
    try {
      return await fetchAccountsFromTab(tab.id);
    } catch {
      // Old tabs opened before the extension reload may not have the content
      // script yet; fall through to a fresh background tab.
    }
  }
  const tab = await chrome.tabs.create({ url: ACCOUNT_FETCH_TAB_URL, active: false });
  const tabId = tab.id;
  if (tabId === undefined) throw new Error("Could not open a temporary Gemini tab.");
  try {
    await waitForTabComplete(tabId, ACCOUNT_FETCH_TIMEOUT_MS);
    const deadline = Date.now() + ACCOUNT_FETCH_TIMEOUT_MS;
    let lastError = "Content script did not respond.";
    while (Date.now() < deadline) {
      try {
        return await fetchAccountsFromTab(tabId);
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        await sleep(200);
      }
    }
    throw new Error(lastError);
  } finally {
    void chrome.tabs.remove(tabId).catch(() => {
      // The user may already have closed the temporary tab.
    });
  }
}

async function switchGoogleAccount(index: number): Promise<{ ok: boolean; error?: string; email?: string }> {
  await chrome.storage.local.set({ [SELECTED_ACCOUNT_KEY]: index });
  await chrome.storage.local.remove(["gw_tokens", "gw_tokensAt"]);
  const cookies = await collectCookies();
  if (!cookies["__Secure-1PSID"]) {
    await setStatus({
      lastError:
        "Not signed in: no __Secure-1PSID cookie readable for google.com. Sign in at gemini.google.com in this browser profile, then try again.",
    });
    return { ok: false, error: "not-signed-in" };
  }
  // Best-effort sync of cookies; switching still works while VS Code is closed
  // and the tokens are re-synced by ensureTokens / the next heartbeat.
  await syncCookies(true);
  try {
    const tokens = await ensureTokens(true);
    ensurePolling();
    return { ok: true, email: tokens.email ?? "" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await setStatus({ lastError: `Account switch failed: ${message}` });
    return { ok: false, error: message };
  }
}

/**
 * HTTP relay (M365 companion model): jobs arrive via long-polling and
 * results are posted back. A Manifest V3 service worker cannot hold a
 * WebSocket open, so there is no socket to flap — the pending poll fetch
 * is the keepalive, and the 30s alarm restarts polling after a worker
 * restart. Posts retry with port re-discovery instead of dropping a delta
 * silently, and a per-job watchdog aborts a stalled upstream fetch.
 */
async function postRelay(
  portRef: { port: number },
  path: "/relay/chunk" | "/relay/done" | "/relay/usage",
  body: RelayChunkBody | RelayDoneBody | RelayUsageReply,
  attempts = RELAY_POST_ATTEMPTS,
): Promise<void> {
  let lastError: Error | undefined;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let relocate = false;
    try {
      const response = await fetch(`http://127.0.0.1:${portRef.port}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(RELAY_POST_TIMEOUT_MS),
      });
      if (response.ok) return;
      if (response.status === 404) {
        throw new Error(`Relay server rejected ${path}: job expired (HTTP 404).`);
      }
      // The server answered: retry the same port on transient HTTP errors.
      lastError = new Error(`relay post ${path} failed (HTTP ${response.status})`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("job expired")) throw error instanceof Error ? error : new Error(message);
      lastError = error instanceof Error ? error : new Error(message);
      // Network/timeout failure: VS Code may have restarted on another port.
      relocate = true;
    }
    if (attempt < attempts - 1) {
      await sleep(200 * 2 ** attempt);
      if (relocate) {
        const located = await locateServerPort(true).catch(() => null);
        if (located) portRef.port = located;
      }
    }
  }
  throw lastError ?? new Error(`relay post ${path} failed`);
}

async function handleUsageRequest(port: number, requestId: string): Promise<void> {
  if (activeUsageRequests.has(requestId)) return;
  activeUsageRequests.add(requestId);
  const portRef = { port };
  try {
    const authuser = await getSelectedAuthuser();
    const response = await fetch(
      `${geminiBaseUrl(authuser)}/usage`,
      {
        credentials: "include",
        headers: { Accept: "text/html,application/xhtml+xml" },
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!response.ok) {
      throw new Error(`Gemini usage page failed (HTTP ${response.status}).`);
    }
    const html = await response.text();
    const usage = parseGeminiUsageHtml(html, Date.now());
    if (!usage) {
      throw new Error(
        "Gemini usage page did not include quota data. Sign in at gemini.google.com again.",
      );
    }
    await postRelay(portRef, "/relay/usage", { requestId, usage });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[gemini-web] usage request ${requestId.slice(0, 8)} failed: ${message}`);
    await postRelay(portRef, "/relay/usage", { requestId, error: message }).catch(
      (postError) => {
        console.warn(
          `[gemini-web] usage reply ${requestId.slice(0, 8)} could not be delivered:`,
          postError,
        );
      },
    );
  } finally {
    activeUsageRequests.delete(requestId);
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
  const portRef = { port: input.port };
  const requestController = new AbortController();
  let abortFailure: string | undefined;
  const onExternalAbort = (): void => {
    requestController.abort();
  };
  if (input.signal.aborted) requestController.abort();
  else input.signal.addEventListener("abort", onExternalAbort, { once: true });

  let firstTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let gotFirstOutput = false;
  const clearTimers = (): void => {
    if (firstTimer) clearTimeout(firstTimer);
    if (idleTimer) clearTimeout(idleTimer);
    if (hardTimer) clearTimeout(hardTimer);
    firstTimer = undefined;
    idleTimer = undefined;
    hardTimer = undefined;
  };
  const abortWithReason = (reason: string): void => {
    if (input.signal.aborted || requestController.signal.aborted) return;
    abortFailure = reason;
    requestController.abort();
  };
  const armIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(
      () =>
        abortWithReason(
          `Gemini web response stalled: no data for ${Math.round(RELAY_IDLE_TIMEOUT_MS / 1000)} seconds.`,
        ),
      RELAY_IDLE_TIMEOUT_MS,
    );
  };
  firstTimer = setTimeout(
    () =>
      abortWithReason(
        `Gemini web request timed out: no response within ` +
          `${Math.round(RELAY_FIRST_RESPONSE_TIMEOUT_MS / 1000)} seconds.`,
      ),
    RELAY_FIRST_RESPONSE_TIMEOUT_MS,
  );
  hardTimer = setTimeout(
    () => abortWithReason("Gemini web request timed out after 5 minutes."),
    RELAY_JOB_TIMEOUT_MS,
  );

  try {
    const tokens = await ensureTokens(input.retried !== true, requestController.signal);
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
      signal: requestController.signal,
    });
    if ((response.status === 401 || response.status === 400) && !input.retried) {
      clearTimers();
      await ensureTokens(true, requestController.signal);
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
    let lastCitations = "[]";
    const citationMap = new Map<number, { id: number; url: string; title?: string }>();
    let chunkCount = 0;
    let postFailure: string | undefined;
    let lastEnqueueAt = Date.now();
    // Chunks must reach the server in stream order; chain the posts.
    let postChain: Promise<void> = Promise.resolve();
    const enqueuePost = (chunk: RelayChunkBody): void => {
      lastEnqueueAt = Date.now();
      postChain = postChain.then(async () => {
        if (postFailure) return;
        try {
          await postRelay(portRef, "/relay/chunk", chunk);
        } catch (error) {
          postFailure = error instanceof Error ? error.message : String(error);
          abortWithReason(`Failed to deliver relay chunk: ${postFailure}`);
        }
      });
    };
    const startedAt = Date.now();
    console.log(
      `[gemini-web] relay job ${jobId.slice(0, 8)}: model=${input.model.id} prompt=${input.prompt.length} chars (HTTP ${response.status})`,
    );
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // Any upstream data means the stream is alive; reset the idle watchdog.
      armIdle();
      let postedDelta = false;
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
        for (const citation of first.citations) {
          if (!citationMap.has(citation.id)) citationMap.set(citation.id, citation);
        }
        const citationsNow = JSON.stringify([...citationMap.values()].sort((a, b) => a.id - b.id));
        const citationsChanged = citationsNow !== lastCitations;
        if (citationsChanged) lastCitations = citationsNow;
        if (textDelta.delta || thoughtsDelta.delta || citationsChanged) {
          chunkCount += 1;
          if (!gotFirstOutput) {
            gotFirstOutput = true;
            if (firstTimer) {
              clearTimeout(firstTimer);
              firstTimer = undefined;
            }
          }
          armIdle();
          enqueuePost({
            jobId,
            ...(textDelta.delta ? { text: textDelta.delta } : {}),
            ...(thoughtsDelta.delta ? { thoughts: thoughtsDelta.delta } : {}),
            ...(citationsChanged
              ? {
                  citations: [...citationMap.values()].sort((a, b) => a.id - b.id),
                }
              : {}),
          });
          postedDelta = true;
        }
      }
      if (!postedDelta && Date.now() - lastEnqueueAt >= HEARTBEAT_POST_GAP_MS) {
        // Upstream sent frames without text: tell the server the job is alive
        // so its idle watchdog does not mistake it for a stuck request.
        enqueuePost({ jobId });
      }
    }
    clearTimers();
    await postChain;
    if (postFailure) throw new Error(postFailure);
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
    await postRelay(portRef, "/relay/done", {
      jobId,
      cid: cid || undefined,
      rid: rid || undefined,
      ...(citationMap.size > 0
        ? { citations: [...citationMap.values()].sort((a, b) => a.id - b.id) }
        : {}),
    });
  } catch (error) {
    clearTimers();
    if (input.signal.aborted) return;
    const message = abortFailure ?? (error instanceof Error ? error.message : String(error));
    console.error(`[gemini-web] relay job ${jobId.slice(0, 8)} failed: ${message}`);
    await postRelay(portRef, "/relay/done", {
      jobId,
      error: message,
      ...(error instanceof GeminiWebError && error.code ? { code: error.code } : {}),
    }).catch((postError) => {
      console.warn(
        `[gemini-web] relay job ${jobId.slice(0, 8)} could not report failure:`,
        postError,
      );
    });
  } finally {
    clearTimers();
    input.signal.removeEventListener("abort", onExternalAbort);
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
      if (poll.usageRequest) {
        void handleUsageRequest(port, poll.usageRequest.requestId);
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

/**
 * Refresh the Google session cookie before it expires by loading
 * gemini.google.com in a short-lived background tab (Google renews the
 * session cookies on the response). Rate-limited so a stuck session does
 * not open tabs repeatedly; users' own tabs are never reloaded.
 */
async function renewSessionIfNeeded(expiresAt: number | undefined): Promise<void> {
  if (renewing || !expiresAt) return;
  const now = Date.now();
  if (expiresAt <= now || expiresAt - now > RENEW_WINDOW_MS) return;
  const stored = await chrome.storage.local.get([LAST_RENEW_KEY]);
  const last = typeof stored[LAST_RENEW_KEY] === "number" ? (stored[LAST_RENEW_KEY] as number) : 0;
  if (now - last < RENEW_MIN_INTERVAL_MS) return;
  renewing = true;
  await chrome.storage.local.set({ [LAST_RENEW_KEY]: now });
  try {
    const tab = await chrome.tabs.create({
      url: `https://gemini.google.com/app?hl=en&u=${await getSelectedAuthuser()}`,
      active: false,
    });
    const tabId = tab.id;
    if (tabId === undefined) return;
    try {
      await waitForTabComplete(tabId, RENEW_TAB_TIMEOUT_MS);
      await sleep(RENEW_SETTLE_MS);
    } finally {
      await chrome.tabs.remove(tabId).catch(() => {
        // Tab already closed.
      });
    }
    await syncCookies(true);
    console.log("[gemini-web] proactive session renewal attempt finished");
  } catch (error) {
    console.warn("[gemini-web] proactive session renewal failed:", error);
  } finally {
    renewing = false;
  }
}

interface BrowserReleaseInfo {
  ok: boolean;
  current: string;
  latestTag?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  zipUrl?: string;
  releaseUrl?: string;
  error?: string;
}

async function checkBrowserUpdate(): Promise<BrowserReleaseInfo> {
  const current = chrome.runtime.getManifest().version;
  try {
    const response = await fetch(GITHUB_LATEST_RELEASE_API, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "gemini-web-chrome-updater",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`GitHub API returned HTTP ${response.status}`);
    const release = parseLatestRelease(await response.json());
    if (!release) throw new Error("Latest GitHub release has no valid version tag.");
    return {
      ok: true,
      current,
      latestTag: release.tag,
      latestVersion: release.version,
      updateAvailable: isNewerVersion(release.version, current),
      zipUrl: releaseAssetUrl(release, CHROME_ZIP_ASSET) ?? "",
      releaseUrl: release.htmlUrl || GITHUB_RELEASES_URL,
    };
  } catch (error) {
    return {
      ok: false,
      current,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function heartbeat(): Promise<void> {
  const sync = await syncCookies();
  if (sync.ok) {
    const stored = await chrome.storage.local.get([EXPIRY_KEY]);
    const expiry =
      typeof stored[EXPIRY_KEY] === "number" && stored[EXPIRY_KEY] > 0
        ? (stored[EXPIRY_KEY] as number)
        : undefined;
    await renewSessionIfNeeded(expiry);
  }
  ensurePolling();
}

/** Deep sign-out: remove google.com cookies and local extension session data, then clear VS Code's web session too. */
async function deepSignOut(): Promise<{ ok: boolean; cookiesRemoved: number; vscodeCleared: boolean }> {
  const cookies = await chrome.cookies.getAll({ domain: "google.com" }).catch(() => []);
  let cookiesRemoved = 0;
  for (const cookie of cookies) {
    const host = cookie.domain.replace(/^\./, "");
    const scheme = cookie.secure ? "https" : "http";
    const url = `${scheme}://${host}${cookie.path || "/"}`;
    try {
      await chrome.cookies.remove({ url, name: cookie.name, storeId: cookie.storeId });
      cookiesRemoved += 1;
    } catch {
      // Some cookies are partitioned or already gone.
    }
  }
  await chrome.storage.local.remove([
    "gw_tokens",
    "gw_tokensAt",
    SYNC_STATE_KEY,
    "gw_lastSyncAt",
    "gw_lastError",
    EXPIRY_KEY,
    LAST_RENEW_KEY,
    SELECTED_ACCOUNT_KEY,
  ]);
  await setBadgeFor(false);
  let vscodeCleared = false;
  try {
    const port = await locateServerPort();
    if (port) {
      const response = await fetch(`http://127.0.0.1:${port}/signout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(10_000),
      });
      vscodeCleared = response.ok;
    }
  } catch {
    // VS Code may be closed; local browser sign-out still succeeded.
  }
  return { ok: true, cookiesRemoved, vscodeCleared };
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
      const selected = await getSelectedAuthuser();
      const incoming = message.tokens as InitTokens;
      const account = typeof incoming.authuser === "number" ? incoming.authuser : selected;
      if (account !== selected) {
        // A Gemini tab for another Google account must not overwrite the
        // tokens of the account selected in the extension popup.
        sendResponse({ ok: false, ignored: true });
        return;
      }
      const tokens: InitTokens = { ...incoming, authuser: selected };
      await chrome.storage.local.set({
        gw_tokens: tokens,
        gw_tokensAt: Date.now(),
      });
      await syncTokens(tokens, "chrome-extension-content");
      await syncCookies();
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === "listAccounts") {
      const selected = await getSelectedAuthuser();
      try {
        const accounts = await listGoogleAccounts();
        sendResponse({ ok: true, accounts, selected });
      } catch (error) {
        sendResponse({
          ok: false,
          accounts: [],
          selected,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    if (message?.type === "switchAccount" && Number.isInteger(message.index)) {
      sendResponse(await switchGoogleAccount(message.index as number));
      return;
    }
    if (message?.type === "openAccountChooser") {
      await chrome.tabs.create({ url: ACCOUNT_CHOOSER_URL });
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === "syncNow") {
      const sync = await syncCookies(true);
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
      await chrome.tabs.create({ url: geminiInitUrl(await getSelectedAuthuser()) });
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === "signOutGoogle") {
      try {
        sendResponse(await deepSignOut());
      } catch (error) {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    if (message?.type === "checkForUpdates") {
      sendResponse(await checkBrowserUpdate());
      return;
    }
    if (message?.type === "downloadUpdate") {
      const info = await checkBrowserUpdate();
      if (!info.ok || !info.updateAvailable || !info.zipUrl) {
        sendResponse({ ok: false, error: info.error ?? "No newer release is available." });
        return;
      }
      try {
        const downloadId = await chrome.downloads.download({
          url: info.zipUrl,
          filename: `gemini-web-chrome-${info.latestVersion}.zip`,
          saveAs: false,
        });
        sendResponse({ ok: true, downloadId, version: info.latestVersion });
      } catch (error) {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    if (message?.type === "openReleases") {
      await chrome.tabs.create({ url: GITHUB_RELEASES_URL });
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === "getStatus") {
      const stored = await chrome.storage.local.get([
        "gw_serverPort",
        "gw_lastSyncAt",
        "gw_lastError",
        "gw_tokens",
        EXPIRY_KEY,
      ]);
      const { cookies, expiresAt: cookieExpiry } = await collectSessionData();
      const storedExpiry =
        typeof stored[EXPIRY_KEY] === "number" && stored[EXPIRY_KEY] > 0
          ? (stored[EXPIRY_KEY] as number)
          : undefined;
      const tokens = stored.gw_tokens as InitTokens | undefined;
      sendResponse({
        port: stored.gw_serverPort ?? 0,
        relayConnected,
        hasGoogleSession: Boolean(cookies["__Secure-1PSID"]),
        lastSyncAt: stored.gw_lastSyncAt ?? 0,
        lastError: stored.gw_lastError ?? "",
        accountIndex: await getSelectedAuthuser(),
        accountEmail: tokens?.email ?? "",
        expiresAt: cookieExpiry ?? storedExpiry,
      });
    }
  })();
  return true;
});

void bootstrap();
