import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildCookieHeader,
  buildGenerateRequest,
  buildModelHeader,
  deltaFromSnapshot,
  describeApiModel,
  describeWebModel,
  extractEvents,
  extractInitTokens,
  findApiModel,
  findWebModel,
  flattenTranscript,
  TRANSCRIPT_LIMITS,
  transcriptLimitsFor,
  CHARS_PER_TOKEN,
  MAX_CONTEXT_CHARS,
  GeminiWebError,
  incompleteCallNotice,
  INCOMPLETE_CALL_RETRY_NOTE,
  looksLikeFakeCompletion,
  looksLikeGiveUp,
  looksLikeProgressOnly,
  looksLikeRemoteSandbox,
  parseFencedBody,
  toolForceNote,
  toolFreeProblem,
  geminiInitUrl,
  FrameParser,
  isGeminiServerHealth,
  isTransientRelayFailure,
  locateGeminiServer,
  RELAY_FIRST_RESPONSE_TIMEOUT_MS,
  RELAY_IDLE_TIMEOUT_MS,
  RELAY_JOB_TIMEOUT_MS,
  SERVER_PORTS,
  serverPortFromHealth,
  parseApiSseLine,
  parseCookieInput,
  parseGoogleAccounts,
  pickSessionCookies,
  parseResponseText,
  buildToolCatalog,
  buildToolProtocolInstructions,
  buildToolProtocolReminder,
  collectPathCandidates,
  normalizeFileLinks,
  repairToolCallPaths,
  ToolCallDecoder,
  renderCallFor,
  fenceFor,
  getField,
  extractCitations,
  normalizeEditItem,
  normalizeApplyEditsInput,
  MAX_APPLY_EDIT_ITEMS,
  normalizeSeverityFilter,
  matchesSeverity,
  formatDiagnostics,
  MAX_DIAGNOSTIC_ENTRIES,
  streamGeminiWeb,
  buildEnvironmentBlock,
  buildLanguageInstruction,
  buildConcisenessInstruction,
  buildMarkdownInstruction,
  MARKDOWN_REMINDER,
  RunawayRepetitionGuard,
  renderSkillsPrompt,
  stripMarkdownFence,
  cleanCompletionText,
  extractUrls,
  parseReviewFindings,
  isConventionalCommit,
  cleanCommitMessage,
  buildProjectIndex,
  searchProjectIndex,
  projectMap,
  fileOutline,
  retrieveProjectContext,
  languageForPath,
  splitIdentifierTerms,
  extractSymbols,
  extractImports,
  resolveImportPath,
  compareVersions,
  normalizeVersion,
  isNewerVersion,
  parseLatestRelease,
  parseGeminiUsageHtml,
  releaseAssetUrl,
  GITHUB_RELEASES_URL,
  VSCODE_VSIX_ASSET,
  CHROME_ZIP_ASSET,
} from "../dist/index.js";

function frame(parts) {
  const json = JSON.stringify(parts);
  // Real Google framing: the length counts the newline after the digits
  // plus the JSON plus its trailing newline.
  return `${json.length + 2}\n${json}\n`;
}

function candidate(text, thoughts = "", completed = false) {
  const c = ["rc1", [text]];
  c[37] = [[thoughts]];
  c[8] = [completed ? 2 : 1];
  return c;
}

function part(candidates, cid = "c123", rid = "r456") {
  const inner = [null, [cid, rid], null, null, candidates];
  return [null, null, JSON.stringify(inner)];
}

test("extractInitTokens reads WIZ_global_data fields", () => {
  const html = `<script>{"SNlM0e":"at-token","cfb2h":"bl-123","FdrFJe":"fsid-9","TuX5cc":"ko"}</script>`;
  assert.deepEqual(extractInitTokens(html), {
    at: "at-token",
    bl: "bl-123",
    fsid: "fsid-9",
    hl: "ko",
  });
});

test("extractInitTokens reads the signed-in account email", () => {
  const html = `<script>{"SNlM0e":"at-token","oPEP7c":"nahdd1234@gmail.com"}</script>`;
  assert.deepEqual(extractInitTokens(html), {
    at: "at-token",
    email: "nahdd1234@gmail.com",
  });
});

test("Gemini URLs switch Google account via the /u/<index>/ path", () => {
  assert.equal(geminiInitUrl(0), "https://gemini.google.com/app");
  assert.equal(geminiInitUrl(undefined), "https://gemini.google.com/app");
  assert.equal(geminiInitUrl(1), "https://gemini.google.com/u/1/app");
  assert.equal(geminiInitUrl(4), "https://gemini.google.com/u/4/app");

  const req = buildGenerateRequest({
    prompt: "hi",
    model: findWebModel("gemini-3-pro"),
    tokens: { at: "AT", bl: "BL", hl: "en", authuser: 1 },
    sessionId: "s",
    uuid: "00000000-0000-4000-8000-000000000000",
    reqId: 1,
  });
  assert.ok(
    req.url.startsWith(
      "https://gemini.google.com/u/1/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?",
    ),
    req.url,
  );
  assert.equal(req.headers.Referer, "https://gemini.google.com/u/1/app");
  assert.equal(req.headers.Origin, "https://gemini.google.com");
});

test("parseGoogleAccounts decodes ListAccounts postMessage payloads", () => {
  const payload = JSON.stringify([
    "gaia.l.a.r",
    [
      [
        "gaia.l.a",
        1,
        "고해성사",
        "nahdd123@gmail.com",
        "https://lh3.googleusercontent.com/photo-a.jpg",
        1,
        1,
        0,
        null,
        1,
        "id-a",
      ],
      [
        "gaia.l.a",
        1,
        "나형동",
        "nahdd1234@gmail.com",
        "https://lh3.googleusercontent.com/photo-b.jpg",
        0,
        0,
        1,
        null,
        1,
        "id-b",
      ],
    ],
  ]);
  const escaped = payload.replace(/[\[\]"'\\/]/g, (char) => {
    return `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`;
  });
  const html = `<html><body><script>window.parent.postMessage('${escaped}', 'https:\/\/gemini.google.com');</script></body></html>`;
  assert.deepEqual(parseGoogleAccounts(html), [
    {
      index: 0,
      email: "nahdd123@gmail.com",
      name: "고해성사",
      photo: "https://lh3.googleusercontent.com/photo-a.jpg",
    },
    {
      index: 1,
      email: "nahdd1234@gmail.com",
      name: "나형동",
      photo: "https://lh3.googleusercontent.com/photo-b.jpg",
    },
  ]);
  assert.deepEqual(parseGoogleAccounts("<html>no payload</html>"), []);
  assert.deepEqual(parseGoogleAccounts("postMessage('not json', '*')"), []);
});

test("cookie helpers keep only the 1PSID pair", () => {
  assert.deepEqual(
    parseCookieInput("__Secure-1PSID=abc; OTHER=x; __Secure-1PSIDTS=ts;"),
    { "__Secure-1PSID": "abc", "__Secure-1PSIDTS": "ts" },
  );
  assert.deepEqual(parseCookieInput("raw-psid"), { "__Secure-1PSID": "raw-psid" });
  assert.equal(
    buildCookieHeader({ "__Secure-1PSID": "a", "__Secure-1PSIDTS": "b", NOPE: "n" }),
    "__Secure-1PSID=a; __Secure-1PSIDTS=b",
  );
});

test("pickSessionCookies keeps only session cookies from a cookie list", () => {
  const picked = pickSessionCookies([
    { name: "__Secure-1PSID", value: "a" },
    { name: "NID", value: "tracking" },
    { name: "__Secure-1PSIDTS", value: "b" },
    { name: "SID", value: "c" },
  ]);
  assert.deepEqual(picked, { "__Secure-1PSID": "a", "__Secure-1PSIDTS": "b" });
  assert.deepEqual(pickSessionCookies([]), {});
});

test("buildModelHeader encodes id, tier and thinking flag", () => {
  const flash = findWebModel("gemini-3-flash");
  const header = JSON.parse(buildModelHeader(flash, "SESS"));
  assert.equal(header[4], "fbb127bbb056c959");
  assert.equal(header[11], 1);
  assert.equal(header[14], 1);
  assert.equal(header[15], 1);
  assert.equal(header[16], "SESS");

  const thinking = findWebModel("gemini-3-flash-thinking");
  assert.equal(JSON.parse(buildModelHeader(thinking, "S"))[15], 2);
});

test("model descriptions reflect sign-in state (models always registered)", () => {
  const flash = findWebModel("gemini-3-flash");
  const signedOut = describeWebModel(flash, false);
  assert.match(signedOut.detail, /Sign in/);
  assert.match(signedOut.tooltip, /Sign in with Browser/);
  const signedIn = describeWebModel(flash, true);
  assert.equal(signedIn.detail, flash.detail);
  const apiModel = { id: "api-gemini-2.5-flash", detail: "D" };
  assert.match(describeApiModel(apiModel, false).detail, /API key/);
  assert.equal(describeApiModel(apiModel, true).detail, "D");
});

test("buildGenerateRequest shapes f.req like the web app", () => {
  const model = findWebModel("gemini-3-pro");
  const req = buildGenerateRequest({
    prompt: "hello",
    model,
    tokens: { at: "AT", bl: "BL", fsid: "FS", hl: "en" },
    sessionId: "sess",
    uuid: "11111111-2222-3333-4444-555555555555",
    reqId: 42,
  });
  assert.match(req.url, /bl=BL/);
  assert.doesNotMatch(req.url, /f\.sid=/);
  const body = new URLSearchParams(req.body);
  assert.equal(body.get("at"), "AT");
  const outer = JSON.parse(body.get("f.req"));
  const inner = JSON.parse(outer[1]);
  assert.deepEqual(inner[0], ["hello", 0, null, null, null, null, 0]);
  assert.deepEqual(inner[1], ["en"]);
  assert.equal(inner[7], 1);
  assert.deepEqual(inner[6], [0]);
  assert.deepEqual(inner[17], [[4]]);
  // Pro (mode 3) needs the anti-hang slot on a temporary-chat request.
  assert.deepEqual(inner[41], [1]);
  assert.equal(inner[45], 1);
  assert.equal(inner[49], 40);
  assert.equal(inner[79], 3);
  assert.equal(inner[80], 1);
  assert.equal(inner[59], "11111111-2222-3333-4444-555555555555");
  const modelHeader = JSON.parse(req.headers["x-goog-ext-525001261-jspb"]);
  assert.equal(modelHeader[4], "9d8ca3786ebdfbea");
  assert.equal(modelHeader[15], 1);
  assert.equal(modelHeader[16], "11111111-2222-3333-4444-555555555555");
});

test("Gemini 4 web and API models are registered", () => {
  const helium = findWebModel("gemini-helium");
  assert.equal(helium.headerId, "56fdd199312815e2");
  assert.equal(helium.modelNumber, 1);
  const neon = findWebModel("gemini-4-neon");
  assert.equal(neon.headerId, "e6fa609c3fa255c0");
  assert.equal(neon.modelNumber, 3);
  const carbon = findWebModel("gemini-4-carbon");
  assert.equal(carbon.headerId, "f44d2958d1f0189a");
  assert.equal(carbon.modelNumber, 8);
  assert.equal(findWebModel("gemini-4-argon").headerId, "95a4c0abcba24364");
  assert.equal(findWebModel("gemini-auto").headerId, "cf41b0e0dd7d53e5");
  assert.equal(findWebModel("gemini-flash-lite"), undefined);
  assert.equal(findApiModel("api-gemini-helium").apiModel, "gemini-helium");
  assert.equal(findApiModel("api-gemini-4-neon").apiModel, "gemini-4-neon");
  assert.equal(findApiModel("api-gemini-4-carbon").apiModel, "gemini-4-carbon");
  assert.equal(findApiModel("api-gemini-4-hydrogen").apiModel, "gemini-4-hydrogen");
  assert.equal(findApiModel("api-gemini-3.5-flash-lite").apiModel, "gemini-3.5-flash-lite");
});

test("streamGeminiWeb reports diagnostics via onLog, including empty streams", async () => {
  const logs = [];
  const body =
    ")]}'\n" +
    frame([part([candidate("", "", true)])]) +
    frame([part([candidate("Hello", "", true)])]);
  const fetchFn = async () =>
    new Response(body, { status: 200, headers: { "Content-Type": "text/plain" } });
  const result = await streamGeminiWeb({
    fetchFn,
    cookies: { "__Secure-1PSID": "x" },
    tokens: { at: "AT", bl: "BL", hl: "en" },
    model: findWebModel("gemini-3-pro"),
    prompt: "hi",
    callbacks: { onLog: (m) => logs.push(m) },
  });
  assert.equal(result.text, "Hello");
  assert.ok(logs.some((m) => m.includes("HTTP 200")), logs.join("\n"));
  assert.ok(logs.some((m) => m.includes("text=5 chars")), logs.join("\n"));
  assert.ok(!logs.some((m) => m.includes("EMPTY")), logs.join("\n"));

  const emptyLogs = [];
  const emptyBody = ")]}'\n" + frame([part([candidate("", "", true)])]);
  const emptyFetch = async () =>
    new Response(emptyBody, { status: 200, headers: { "Content-Type": "text/plain" } });
  const empty = await streamGeminiWeb({
    fetchFn: emptyFetch,
    cookies: { "__Secure-1PSID": "x" },
    tokens: { at: "AT", bl: "BL", hl: "en" },
    model: findWebModel("gemini-3-pro"),
    prompt: "hi",
    callbacks: { onLog: (m) => emptyLogs.push(m) },
  });
  assert.equal(empty.text, "");
  assert.ok(
    emptyLogs.some((m) => m.includes("EMPTY")),
    emptyLogs.join("\n"),
  );
});

test("FrameParser parses captured real Google framing (length includes both newlines)", () => {
  const body =
    ")]}'\n\n177\n" +
    '[["wrb.fr",null,"[null,[\\"c_c619bcc5a50331a0\\",\\"r_c6143c0e6d807668\\"],{\\"18\\":\\"r_c6143c0e6d807668\\",\\"21\\":[\\"TJ6UZQHMMGJL7zepvWrHyLE1s-ElUn6P8yLRxN3eydg\\"],\\"44\\":true}]" ]]\n'.replace("] ]", "]]") +
    "116\n" +
    '[["wrb.fr",null,"[null,[\\"c_c619bcc5a50331a0\\",\\"r_c6143c0e6d807668\\"],{\\"11\\":[\\"Say OK only.\\"],\\"44\\":true}]"]]\n';
  const parser = new FrameParser();
  const frames = parser.feed(body);
  frames.push(...parser.feed(""));
  const events = extractEvents(frames);
  assert.ok(events.length >= 2, `expected >=2 events, got ${events.length}`);
  assert.equal(events[0].cid, "c_c619bcc5a50331a0");
});

test("FrameParser handles split chunks and the anti-XSSI prefix", () => {
  const parser = new FrameParser();
  const body = ")]}'\n" + frame([part([candidate("Hel")])]) + frame([part([candidate("Hello")])]);
  const frames = [];
  for (let i = 0; i < body.length; i += 7) frames.push(...parser.feed(body.slice(i, i + 7)));
  assert.equal(frames.length, 2);
  const events = extractEvents(frames);
  assert.equal(events[0].candidates[0].text, "Hel");
  assert.equal(events[1].candidates[0].text, "Hello");
  assert.equal(events[1].cid, "c123");
});

test("deltaFromSnapshot diffs cumulative candidate text", () => {
  assert.equal(deltaFromSnapshot("Hel", "Hello").delta, "lo");
  assert.equal(deltaFromSnapshot("", "Hi").delta, "Hi");
  assert.equal(deltaFromSnapshot("Hello", "Hello!").delta, "!");
});

test("error codes surface from part[5]", () => {
  const errPart = [null, null, null, null, null, [null, null, [[null, [1037]]]]];
  const events = extractEvents([errPart]);
  assert.equal(events[0].errorCode, 1037);
});

test("parseResponseText parses a full body", () => {
  const body = ")]}'\n" + frame([part([candidate("done", "", true)])]);
  const events = parseResponseText(body);
  assert.equal(events.at(-1).candidates[0].text, "done");
  assert.equal(events.at(-1).candidates[0].completed, true);
});

test("flattenTranscript keeps a single user prompt clean", () => {
  assert.equal(flattenTranscript([{ role: "user", text: "hi" }]), "hi");
  const withSystem = flattenTranscript([
    { role: "system", text: "Be terse." },
    { role: "user", text: "hi" },
  ]);
  assert.match(withSystem, /Be terse\./);
});

test("flattenTranscript labels multi-turn history and caps size", () => {
  const out = flattenTranscript([
    { role: "user", text: "a" },
    { role: "assistant", text: "b" },
    { role: "user", text: "c" },
  ]);
  assert.match(out, /User: a/);
  assert.match(out, /Assistant: b/);
  assert.match(out, /Assistant:\s*$/);
  const capped = flattenTranscript(
    [
      { role: "user", text: "x".repeat(50) },
      { role: "user", text: "y".repeat(50) },
    ],
    40,
  );
  assert.ok(capped.length <= 40 + 40);
});

test("normalizeFileLinks decodes file:// attachments into plain paths", () => {
  const text =
    "[line-design-system.md](file:///home/corp/%EB%8B%A4%EC%9A%B4%EB%A1%9C%EB%93%9C/line-design-system.md) " +
    "https://eugenecorp.co.kr/ 확인";
  assert.equal(
    normalizeFileLinks(text),
    "/home/corp/다운로드/line-design-system.md https://eugenecorp.co.kr/ 확인",
  );
  assert.equal(
    normalizeFileLinks("see file:///tmp/hello%20world.md."),
    "see /tmp/hello world.md.",
  );
  assert.equal(normalizeFileLinks("[a](file:///C:/Users/me/a%20b.txt)"), "C:/Users/me/a b.txt");
  assert.equal(
    normalizeFileLinks("[site](https://example.com/a%20b)"),
    "[site](https://example.com/a%20b)",
  );
});

test("flattenTranscript sends plain attachment paths instead of file:// links", () => {
  const out = flattenTranscript([
    {
      role: "user",
      text: "[line-design-system.md](file:///home/corp/%EB%8B%A4%EC%9A%B4%EB%A1%9C%EB%93%9C/line-design-system.md) 수정해봐",
    },
  ]);
  assert.ok(out.includes("/home/corp/다운로드/line-design-system.md"));
  assert.ok(!out.includes("file://"));
});

test("repairToolCallPaths restores [invalid URL] paths from the conversation", () => {
  const messages = [
    {
      role: "user",
      text: "[line-design-system.md](file:///home/corp/%EB%8B%A4%EC%9A%B4%EB%A1%9C%EB%93%9C/line-design-system.md) 수정해봐",
    },
  ];
  const candidates = collectPathCandidates(messages);
  assert.ok(candidates.includes("/home/corp/다운로드/line-design-system.md"));

  const repaired = repairToolCallPaths(
    { path: "/home/corp/다운로드/line-design-[invalid URL]" },
    candidates,
  );
  assert.deepEqual(repaired.input, { path: "/home/corp/다운로드/line-design-system.md" });
  assert.equal(repaired.repairs.length, 1);
  assert.equal(repaired.repairs[0].field, "path");

  const nested = repairToolCallPaths(
    {
      edits: [
        { path: "/home/corp/다운로드/line-design-[invalid URL]", oldText: "x" },
        { path: "file:///home/corp/%EB%8B%A4%EC%9A%B4%EB%A1%9C%EB%93%9C/line-design-system.md" },
      ],
    },
    candidates,
  );
  assert.deepEqual(nested.input, {
    edits: [
      { path: "/home/corp/다운로드/line-design-system.md", oldText: "x" },
      { path: "/home/corp/다운로드/line-design-system.md" },
    ],
  });

  const content = repairToolCallPaths(
    {
      file_text: "keep [invalid URL]",
      path: "/home/corp/다운로드/line-design-[invalid URL]",
    },
    candidates,
  );
  assert.equal(content.input.file_text, "keep [invalid URL]");
  assert.equal(content.input.path, "/home/corp/다운로드/line-design-system.md");

  const unknown = repairToolCallPaths({ path: "/tmp/[invalid URL]" }, []);
  assert.deepEqual(unknown.input, { path: "/tmp/[invalid URL]" });
  assert.equal(unknown.repairs.length, 0);

  const instructions = buildToolProtocolInstructions(
    buildToolCatalog([{ name: "view", inputSchema: { type: "object", properties: { path: { type: "string" } } } }]),
  );
  assert.ok(instructions.includes("[invalid URL]"));
});

test("parseApiSseLine extracts text deltas", () => {
  const line = 'data: {"candidates":[{"content":{"parts":[{"text":"Hel"},{"text":"lo"}]}}]}';
  assert.equal(parseApiSseLine(line), "Hello");
  assert.equal(parseApiSseLine("data: [DONE]"), "");
  assert.equal(parseApiSseLine("event: x"), "");
});

test("isGeminiServerHealth only accepts our service marker", () => {
  assert.equal(isGeminiServerHealth({ service: "gemini-vscode" }), true);
  assert.equal(isGeminiServerHealth({ service: "gemini-vscode-x" }), true);
  assert.equal(isGeminiServerHealth({ service: "something-else" }), false);
  assert.equal(isGeminiServerHealth({ ok: true }), false);
  assert.equal(isGeminiServerHealth(null), false);
  assert.equal(isGeminiServerHealth("gemini-vscode"), false);
});

test("locateGeminiServer finds our port among strangers", async () => {
  const readHealth = async (port) => {
    if (port === 47831) throw new Error("connection refused");
    if (port === 47832) return { service: "other-app", port };
    return { service: "gemini-vscode", port };
  };
  const found = await locateGeminiServer(readHealth, [47831, 47832, 47833]);
  assert.equal(found.port, 47833);
  const none = await locateGeminiServer(async () => null, [47831]);
  assert.equal(none, null);
});

test("shared relay port list covers all fallback ports and advertised port", () => {
  assert.deepEqual([...SERVER_PORTS], [47831, 47832, 47833, 47834, 47835]);
  assert.ok(RELAY_FIRST_RESPONSE_TIMEOUT_MS < RELAY_IDLE_TIMEOUT_MS);
  assert.ok(RELAY_IDLE_TIMEOUT_MS < RELAY_JOB_TIMEOUT_MS);
  assert.equal(
    serverPortFromHealth(47831, { service: "gemini-vscode", port: 50000 }),
    50000,
  );
  assert.equal(serverPortFromHealth(47831, { service: "gemini-vscode", port: 0 }), 47831);
  assert.equal(
    serverPortFromHealth(47831, { service: "gemini-vscode", port: "bad" }),
    47831,
  );
});

test("isTransientRelayFailure retries stalls but not auth or prompt errors", () => {
  assert.equal(isTransientRelayFailure(new Error("Gemini web request timed out: no response within 60 seconds.")), true);
  assert.equal(isTransientRelayFailure(new Error("Browser relay dropped the job (service worker restarted or browser closed).")), true);
  assert.equal(isTransientRelayFailure(new Error("Failed to fetch")), true);
  assert.equal(isTransientRelayFailure(new Error("Gemini web request failed (HTTP 503).")), true);
  assert.equal(isTransientRelayFailure(new GeminiWebError("temporary", { code: 1013 })), true);
  assert.equal(isTransientRelayFailure(new GeminiWebError("too large", { code: 1173 })), false);
  assert.equal(isTransientRelayFailure(new GeminiWebError("quota", { code: 1037 })), false);
  assert.equal(isTransientRelayFailure(new GeminiWebError("auth", { status: 401 })), false);
  assert.equal(isTransientRelayFailure(new GeminiWebError("bad request", { status: 400 })), false);
  assert.equal(isTransientRelayFailure(new Error("No Gemini web session. Sign in first.")), false);
  assert.equal(isTransientRelayFailure(new Error("Gemini rejected the session (401).")), false);
});

test("streamGeminiWeb streams cumulative snapshots as deltas", async () => {
  const body =
    ")]}'\n" +
    frame([part([candidate("Hel", "thinking")])]) +
    frame([part([candidate("Hello", "thinking hard", true)])]);
  const seen = [];
  const fetchFn = async () =>
    new Response(body, { status: 200, headers: { "Content-Type": "text/plain" } });
  const result = await streamGeminiWeb({
    fetchFn,
    cookies: { "__Secure-1PSID": "x" },
    tokens: { at: "AT", bl: "BL", hl: "en" },
    model: findWebModel("gemini-3-flash"),
    prompt: "hi",
    callbacks: { onText: (d) => seen.push(d) },
  });
  assert.equal(seen.join(""), "Hello");
  assert.equal(result.text, "Hello");
  assert.equal(result.cid, "c123");
});

test("buildToolCatalog dedupes and instructions describe the fenced protocol", () => {
  const catalog = buildToolCatalog([
    { name: "read_file", description: "Read a file", inputSchema: { type: "object" } },
    { name: "read_file", description: "duplicate" },
    { name: "", description: "nameless" },
    { name: "run_in_terminal" },
  ]);
  assert.deepEqual([...catalog.callable].sort(), ["read_file", "run_in_terminal"]);
  const instructions = buildToolProtocolInstructions(catalog);
  assert.ok(instructions.includes("read_file"));
  assert.ok(instructions.includes("```read_file"));
  assert.ok(instructions.includes("read_file: Read a file"));
  assert.ok(!instructions.includes("Input schema (JSON):"));
  assert.ok(buildToolProtocolReminder(catalog, true).includes("reply with just that"));
  assert.equal(buildToolProtocolInstructions(buildToolCatalog(undefined)), "");
});

test("tool protocol asks autopilot to call task_complete with the final answer", () => {
  const catalog = buildToolCatalog([
    { name: "read_file", description: "Read a file", inputSchema: { type: "object" } },
    {
      name: "task_complete",
      description: "Signal that the task is complete",
      inputSchema: {
        type: "object",
        properties: { summary: { type: "string" } },
        required: ["summary"],
      },
    },
  ]);
  const instructions = buildToolProtocolInstructions(catalog);
  assert.ok(instructions.includes("SAME reply"));
  assert.ok(instructions.includes("never end a completed task with plain text alone"));
  assert.ok(instructions.includes("task_complete"));
  const reminder = buildToolProtocolReminder(catalog);
  assert.ok(reminder.includes("task_complete"));
  assert.ok(reminder.includes("same reply"));
  assert.ok(instructions.includes("task_complete") && reminder.length < 180);
});

function collectDecoder(names) {
  const texts = [];
  const calls = [];
  const decoder = new ToolCallDecoder(
    new Set(names),
    (d) => texts.push(d),
    (c) => calls.push(c),
  );
  return { decoder, texts, calls };
}

test("ToolCallDecoder passes prose through untouched when no call appears", () => {
  const { decoder, texts, calls } = collectDecoder(["read_file"]);
  decoder.push("Here is " );
  decoder.push("the summary.");
  decoder.finish();
  assert.equal(texts.join(""), "Here is the summary.");
  assert.equal(calls.length, 0);
});

test("ToolCallDecoder detects a fenced call split across chunks", () => {
  const { decoder, texts, calls } = collectDecoder(["read_file"]);
  const pieces = [
    "I'll read it first.\n\n``",
    "`read_file\n{\"path\": ",
    "\"src/index.ts\"}\n```",
    "\nTrailing prose that must be dropped.",
  ];
  for (const piece of pieces) decoder.push(piece);
  decoder.finish();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "read_file");
  assert.deepEqual(calls[0].input, { path: "src/index.ts" });
  assert.ok(texts.join("").startsWith("I'll read it first."));
  assert.ok(!texts.join("").includes("Trailing prose"));
});

test("ToolCallDecoder accepts the marker form and rejects unknown tools", () => {
  const ok = collectDecoder(["read_file"]);
  ok.decoder.push('go <gemini_tool_call>{"name":"read_file","input":{"path":"a.ts"}}');
  ok.decoder.finish();
  assert.equal(ok.calls.length, 1);
  assert.deepEqual(ok.calls[0].input, { path: "a.ts" });

  const unknown = collectDecoder(["read_file"]);
  unknown.decoder.push("```other_tool\n{\"x\":1}\n```");
  unknown.decoder.finish();
  assert.equal(unknown.calls.length, 0);
  assert.ok(unknown.texts.join("").includes("other_tool"));
});

test("ToolCallDecoder marks an incomplete call without leaking its JSON", () => {
  const { decoder, texts, calls } = collectDecoder(["read_file"]);
  decoder.push("intro\n```read_file\n{\"path\": ");
  decoder.finish();
  assert.equal(calls.length, 0);
  assert.equal(decoder.incompleteCall, "read_file");
  assert.ok(texts.join("").includes("intro"));
  assert.ok(!texts.join("").includes("```read_file"));
  assert.ok(!texts.join("").includes('"path"'));

  const marker = collectDecoder(["read_file"]);
  marker.decoder.push('intro <gemini_tool_call>{"name":"read_file","input":{"path":"a');
  marker.decoder.finish();
  assert.equal(marker.calls.length, 0);
  assert.equal(marker.decoder.incompleteCall, "read_file");
  assert.ok(marker.texts.join("").includes("intro"));
  assert.ok(!marker.texts.join("").includes("gemini_tool_call"));
});

test("ToolCallDecoder accepts a fence closed by end-of-stream (cleanText strips trailing fence)", () => {
  const { decoder, texts, calls } = collectDecoder(["read_file"]);
  decoder.push("\n\n```read_file\n{\"path\": \"a.ts\"}");
  decoder.finish();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].input, { path: "a.ts" });
  assert.ok(!texts.join("").includes("read_file"));
});

test("flattenTranscript renders tool calls and results, keeps tool-only turns", () => {
  const out = flattenTranscript(
    [
      { role: "user", text: "summarize src/index.ts" },
      {
        role: "assistant",
        text: "",
        toolCalls: [{ name: "read_file", input: { path: "src/index.ts" } }],
      },
      {
        role: "user",
        text: "",
        toolResults: [{ name: "read_file", text: "export const x = 1;" }],
      },
    ],
    120_000,
  );
  assert.ok(out.includes("```read_file"));
  assert.ok(out.includes('"path":"src/index.ts"'));
  assert.ok(out.includes('<tool_response name="read_file">'));
  assert.ok(out.includes("export const x = 1;"));
});

test("flattenTranscript keeps the system protocol while trimming long history", () => {
  const out = flattenTranscript(
    [
      { role: "system", text: "SYSTEM RULES" },
      { role: "user", text: "a".repeat(500) },
      { role: "assistant", text: "b".repeat(500) },
      { role: "user", text: "LATEST QUESTION" },
    ],
    700,
  );
  assert.ok(out.startsWith("System instructions:\nSYSTEM RULES"));
  assert.ok(out.includes("LATEST QUESTION"));
  assert.ok(out.includes("[Earlier conversation omitted]"));
  assert.ok(out.length <= 700);
});

test("buildToolProtocolInstructions honors compact retry limits", () => {
  const catalog = buildToolCatalog([
    {
      name: "huge_tool",
      description: "D".repeat(2_000),
      inputSchema: { type: "object", description: "S".repeat(5_000) },
    },
  ]);
  const full = buildToolProtocolInstructions(catalog);
  const compact = buildToolProtocolInstructions(catalog, {
    maxSchemaChars: 300,
    maxDescriptionChars: 120,
  });
  const fullAbout = full.match(/huge_tool: ([^\n]+)/)?.[1] ?? "";
  const compactAbout = compact.match(/huge_tool: ([^\n]+)/)?.[1] ?? "";
  assert.ok(fullAbout.length <= 320);
  assert.ok(fullAbout.startsWith("D"));
  assert.ok(compactAbout.length <= 120);
  assert.ok(!full.includes("S".repeat(100)));
  const fullTool = full.slice(full.indexOf("huge_tool"));
  const compactTool = compact.slice(compact.indexOf("huge_tool"));
  assert.ok(compactTool.length < fullTool.length);
  assert.ok(compact.length < full.length);
  assert.ok(compact.includes("huge_tool"));
});

test("buildToolCatalog advertises at most 20 tools and 8000 chars while keeping all callable", () => {
  const tools = [];
  for (let index = 0; index < 45; index += 1) {
    tools.push({
      name: `extra_tool_${index}`,
      description: `Tool number ${index} ` + "D".repeat(400),
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "P".repeat(120) },
          note: { type: "string", description: "N".repeat(120) },
        },
        required: ["path"],
      },
    });
  }
  const catalog = buildToolCatalog(tools);
  assert.ok(catalog.entries.length > 0);
  assert.ok(catalog.entries.length <= 20);
  assert.equal(catalog.callable.size, 45);
  assert.equal(catalog.omitted.length, 45 - catalog.entries.length);
  const instructions = buildToolProtocolInstructions(catalog);
  const marker = "The blocks you can send:\n\n";
  const toolSection = instructions.slice(instructions.indexOf(marker) + marker.length);
  assert.ok(toolSection.length <= 8_000);

  const tiny = buildToolCatalog(tools, { maxTools: 4, maxCatalogChars: 2000 });
  assert.ok(tiny.entries.length <= 4);
  const tinyInstructions = buildToolProtocolInstructions(tiny);
  const tinySection = tinyInstructions.slice(tinyInstructions.indexOf(marker) + marker.length);
  assert.ok(tinySection.length <= 2_000);
});

test("compact templates fit 20 realistic tools in 8000 chars and describe nested/empty schemas", () => {
  const tools = [];
  for (let index = 0; index < 20; index += 1) {
    tools.push({
      name: `tool_${index}`,
      description: `Tool number ${index} ` + "D".repeat(200),
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative path " + "P".repeat(60) },
          options: {
            type: "array",
            items: {
              type: "object",
              required: ["search", "replace"],
              properties: { search: { type: "string" }, replace: { type: "string" } },
            },
          },
        },
        required: ["path"],
      },
    });
  }
  const catalog = buildToolCatalog(tools);
  assert.equal(catalog.entries.length, 20);
  const instructions = buildToolProtocolInstructions(catalog);
  const marker = "The blocks you can send:\n\n";
  const toolSection = instructions.slice(instructions.indexOf(marker) + marker.length);
  assert.ok(toolSection.length <= 8_000);
  assert.ok(toolSection.includes("options: <array<{search, replace}>, optional>"));

  const empty = buildToolProtocolInstructions(
    buildToolCatalog([
      { name: "gemini_last_terminal_command", description: "Last command", inputSchema: { type: "object", properties: {} } },
    ]),
  );
  assert.ok(empty.includes("```gemini_last_terminal_command\n```"));
});

test("buildToolCatalog de-duplicates by capability policy and keeps omitted tools fenced", () => {
  const tools = [
    {
      name: "read_file",
      description: "Editor read",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
    },
    {
      name: "gemini_read_file",
      description: "Own read",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
    },
    {
      name: "gemini_spawn_agents",
      description: "Delegate",
      inputSchema: { type: "object", properties: { tasks: { type: "array", items: { type: "string" } } } },
    },
    {
      name: "task_complete",
      description: "Finish",
      inputSchema: { type: "object", properties: { summary: { type: "string" } } },
    },
  ];
  const byEditor = buildToolCatalog(tools);
  assert.ok(byEditor.entries.some((entry) => entry.name === "read_file"));
  assert.ok(!byEditor.entries.some((entry) => entry.name === "gemini_read_file"));
  assert.ok(byEditor.callable.has("gemini_read_file"));
  assert.ok(byEditor.fenced.specs.has("gemini_read_file"));
  assert.ok(byEditor.omitted.includes("gemini_read_file"));
  assert.ok(byEditor.entries.some((entry) => entry.name === "gemini_spawn_agents"));

  const byGemini = buildToolCatalog(tools, { duplicates: "preferGemini" });
  assert.ok(!byGemini.entries.some((entry) => entry.name === "read_file"));
  assert.ok(byGemini.entries.some((entry) => entry.name === "gemini_read_file"));
  assert.ok(byGemini.callable.has("read_file"));

  const both = buildToolCatalog(tools, { duplicates: "both" });
  assert.ok(both.entries.some((entry) => entry.name === "read_file"));
  assert.ok(both.entries.some((entry) => entry.name === "gemini_read_file"));

  const ownOnly = buildToolCatalog(tools, { includeEditorTools: false });
  assert.ok(!ownOnly.entries.some((entry) => entry.name === "read_file"));
  assert.ok(ownOnly.entries.some((entry) => entry.name === "gemini_read_file"));
  assert.ok(ownOnly.entries.some((entry) => entry.name === "task_complete"));
});

test("tool schemas are compacted to bounded params, descriptions and enums", () => {
  const properties = {};
  for (let index = 0; index < 20; index += 1) {
    properties[`param_${index}`] = {
      type: "string",
      description: `Parameter ${index} ` + "P".repeat(300),
      enum: Array.from({ length: 20 }, (_, value) => `value_${index}_${value}`),
    };
  }
  const catalog = buildToolCatalog([
    {
      name: "verbose_tool",
      description: "V".repeat(1000),
      inputSchema: { type: "object", properties, required: ["param_0"] },
    },
  ]);
  const instructions = buildToolProtocolInstructions(catalog);
  const toolSection = instructions.slice(instructions.indexOf("verbose_tool: "));
  assert.ok(toolSection.startsWith("verbose_tool: "));
  const template = toolSection.split("```verbose_tool\n")[1].split("\n```")[0];
  const headerLines = template.split("\n").filter((line) => line.includes(": "));
  assert.ok(headerLines.length <= 12);
  assert.ok(headerLines[0].startsWith("param_0: <string>"));
  assert.ok(headerLines[1].includes("optional"));
  assert.ok(template.length <= 800);
  assert.ok(!instructions.includes("P".repeat(91)));

  const enumCatalog = buildToolCatalog([
    {
      name: "enum_tool",
      description: "Enums",
      inputSchema: {
        type: "object",
        properties: {
          mode: {
            type: "string",
            description: "D".repeat(300),
            enum: Array.from({ length: 20 }, (_, value) => `value_${value}`),
          },
          note: { type: "string" },
        },
        required: ["mode"],
      },
    },
  ]);
  const enumText = buildToolProtocolInstructions(enumCatalog);
  const enumLine = enumText.split("\n").find((line) => line.startsWith("mode: <"));
  assert.ok(enumLine);
  assert.ok(enumLine.split("|").length <= 8);
  assert.ok(enumLine.includes("value_0"));
  assert.ok(!enumText.includes("D".repeat(91)));
});

test("transcriptLimitsFor scales from the 48k baseline and caps at 750k", () => {
  assert.equal(TRANSCRIPT_LIMITS.maxContextChars, 48_000);
  assert.equal(TRANSCRIPT_LIMITS.maxMessageChars, 12_000);
  assert.equal(TRANSCRIPT_LIMITS.maxRequestChars, 24_000);
  assert.equal(TRANSCRIPT_LIMITS.maxToolResultChars, 12_000);
  assert.equal(TRANSCRIPT_LIMITS.fullToolResults, 2);
  assert.equal(TRANSCRIPT_LIMITS.maxOldToolResultChars, 1_500);
  assert.equal(TRANSCRIPT_LIMITS.maxToolCallInputChars, 4_000);
  assert.equal(CHARS_PER_TOKEN, 3.5);

  const base = transcriptLimitsFor(10_000);
  assert.equal(base.maxContextChars, 48_000);
  assert.equal(base.maxRequestChars, 24_000);

  const scaled = transcriptLimitsFor(128_000);
  assert.equal(scaled.maxContextChars, 128_000 * CHARS_PER_TOKEN);
  assert.ok(scaled.maxMessageChars > TRANSCRIPT_LIMITS.maxMessageChars);
  assert.ok(scaled.maxRequestChars > TRANSCRIPT_LIMITS.maxRequestChars);
  assert.ok(scaled.maxToolResultChars > TRANSCRIPT_LIMITS.maxToolResultChars);
  assert.equal(scaled.fullToolResults, 2);

  const capped = transcriptLimitsFor(10_000_000);
  assert.equal(capped.maxContextChars, MAX_CONTEXT_CHARS);
  assert.equal(capped.maxContextChars, 750_000);
});


function decoderWithCatalog(tools) {
  const catalog = buildToolCatalog(tools);
  const texts = [];
  const calls = [];
  const decoder = new ToolCallDecoder(
    catalog.callable,
    (d) => texts.push(d),
    (c) => calls.push(c),
    catalog.fenced,
  );
  return { catalog, decoder, texts, calls };
}

test("ToolCallDecoder accepts a raw bash fence body and key:value arguments", () => {
  const { decoder, calls, texts } = decoderWithCatalog([
    {
      name: "bash",
      description: "Run a shell command",
      inputSchema: {
        type: "object",
        properties: { command: { type: "string" }, timeout: { type: "number" } },
        required: ["command"],
      },
    },
    {
      name: "read_file",
      description: "Read a file",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  ]);
  decoder.push('I\'ll check the file first.\n\n```bash\nls -la "/home/corp/다운로드/Excel (8).xls"\n```');
  decoder.finish();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "bash");
  assert.deepEqual(calls[0].input, {
    command: 'ls -la "/home/corp/다운로드/Excel (8).xls"',
  });
  assert.ok(texts.join("").includes("check the file first"));

  const keyValue = decoderWithCatalog([
    {
      name: "read_file",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  ]);
  keyValue.decoder.push("```read_file\npath: src/index.ts\n```");
  keyValue.decoder.finish();
  assert.equal(keyValue.calls.length, 1);
  assert.deepEqual(keyValue.calls[0].input, { path: "src/index.ts" });
});

test("raw bash fence with an offered bash tool accepts a stripped closing fence", () => {
  const tools = [
    {
      name: "bash",
      description: "Run a shell command",
      inputSchema: {
        type: "object",
        properties: { command: { type: "string" }, timeout: { type: "number" } },
        required: ["command"],
      },
    },
  ];
  // Gemini strips the trailing closing fence from snapshots; the raw command
  // body must still be treated as a shell call, not an incomplete call.
  const unclosed = decoderWithCatalog(tools);
  unclosed.decoder.push("```bash\npython3 - <<'PY'\nprint('read pdf')\nPY");
  unclosed.decoder.finish();
  assert.equal(unclosed.calls.length, 1);
  assert.equal(unclosed.calls[0].name, "bash");
  assert.equal(unclosed.calls[0].input.command, "python3 - <<'PY'\nprint('read pdf')\nPY");
  assert.equal(unclosed.decoder.incompleteCall, null);

  // A complete JSON body in a bash fence still parses as structured input.
  const json = decoderWithCatalog(tools);
  json.decoder.push('```bash\n{"command":"ls -la","timeout":5}\n```');
  json.decoder.finish();
  assert.equal(json.calls.length, 1);
  assert.deepEqual(json.calls[0].input, { command: "ls -la", timeout: 5 });

  // A cut-off JSON body must remain incomplete instead of running as a shell command.
  const cut = decoderWithCatalog(tools);
  cut.decoder.push('```bash\n{"command":"ls');
  cut.decoder.finish();
  assert.equal(cut.calls.length, 0);
  assert.equal(cut.decoder.incompleteCall, "bash");
});

test("shell language aliases map to the terminal tool only when the reply opens with it", () => {
  const tool = {
    name: "run_in_terminal",
    description: "Run a command",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" }, explain: { type: "string" } },
      required: ["command"],
    },
  };
  const { catalog, decoder, calls, texts } = decoderWithCatalog([tool]);
  assert.equal(catalog.fenced.shell?.name, "run_in_terminal");
  decoder.push("```sh\nls -la\n```");
  decoder.finish();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "run_in_terminal");
  assert.equal(calls[0].input.command, "ls -la");
  assert.equal(texts.join(""), "");

  const headed = decoderWithCatalog([tool]);
  headed.decoder.push("# Notes\n\n```sh\nls -la\n```");
  headed.decoder.finish();
  assert.equal(headed.calls.length, 0);
  assert.ok(headed.texts.join("").includes("ls -la"));
});

test("ToolCallDecoder drops restarted markers and malformed known tool blocks", () => {
  const restarted = collectDecoder(["read_file"]);
  restarted.decoder.push('<gemini_tool_call>{"name":"read_file","input":{"path":"a.ts"');
  restarted.decoder.push('<gemini_tool_call>{"name":"read_file","input":{"path":"b.ts"}}');
  restarted.decoder.finish();
  assert.equal(restarted.calls.length, 1);
  assert.deepEqual(restarted.calls[0].input, { path: "b.ts" });

  const invalid = decoderWithCatalog([
    {
      name: "search",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" }, limit: { type: "number" } },
        required: ["query"],
      },
    },
  ]);
  invalid.decoder.push('pre\n```search\n{"query":\n```');
  invalid.decoder.finish();
  assert.equal(invalid.calls.length, 0);
  assert.equal(invalid.decoder.malformedCall, "search");
  assert.ok(invalid.texts.join("").includes("pre"));
  assert.ok(!invalid.texts.join("").includes("```search"));
});

test("ToolCallDecoder handles a shell closing fence stuck to the command", () => {
  const { decoder, calls, texts } = decoderWithCatalog([
    {
      name: "run_in_terminal",
      inputSchema: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  ]);
  decoder.push("```bash\nls -la\n```");
  decoder.finish();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.command, "ls -la");
  assert.equal(texts.join(""), "");
});

test("tool protocol mentions shell blocks and long writes, and caps the catalog", () => {
  const tools = [
    {
      name: "bash",
      description: "Run a shell command",
      inputSchema: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
    {
      name: "edit_file",
      description: "Edit a file",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  ];
  for (let index = 0; index < 40; index += 1) {
    tools.push({ name: `extra_${index}`, description: "extra" });
  }
  const catalog = buildToolCatalog(tools);
  assert.equal(catalog.callable.size, 42);
  assert.ok(catalog.entries.length <= 30);
  assert.ok(catalog.entries.some((entry) => entry.name === "bash"));
  const instructions = buildToolProtocolInstructions(catalog);
  assert.ok(instructions.includes("```bash"));
  assert.ok(instructions.includes("write it in parts"));
  assert.ok(instructions.includes("Use the dedicated read/search/edit tools"));
  assert.ok(instructions.includes("not cat/grep/sed/redirection"));
  assert.ok(instructions.includes("call the edit tool directly"));
  assert.ok(instructions.includes("request matching lines with surrounding context"));
  assert.ok(!instructions.includes("Prefer dedicated read/search/edit tools"));
  assert.ok(!instructions.includes("For real shell commands only"));
});

test("flattenTranscript pins the current request and condenses old/duplicate tool results", () => {
  const huge = "x".repeat(9_000);
  const latestResult = "LATEST_RESULT " + "D".repeat(5_000);
  const messages = [
    { role: "system", text: "SYS" },
    { role: "user", text: "OLD " + huge },
    { role: "assistant", text: "old answer " + huge },
    {
      role: "user",
      text: "",
      toolResults: [
        { name: "bash", text: "OLD_UNIQUE " + "C".repeat(4_000) },
        { name: "bash", text: latestResult },
      ],
    },
    {
      role: "assistant",
      text: "",
      toolCalls: [{ name: "read_file", input: { path: "a.ts" } }],
    },
    {
      role: "user",
      text: "",
      toolResults: [
        { name: "read_file", text: "THIRD_RESULT " + "E".repeat(5_000) },
        { name: "bash", text: latestResult },
      ],
    },
    { role: "user", text: "CURRENT REQUEST " + "q".repeat(100) },
  ];
  const out = flattenTranscript(messages, 120_000);
  assert.ok(out.includes("User: CURRENT REQUEST"));
  assert.ok(out.includes("OLD_UNIQUE"));
  assert.ok(!out.includes("C".repeat(4_000)));
  assert.ok(out.includes("older result shortened"));
  assert.ok(out.includes("[Same result as a later call below]"));
  assert.ok(out.includes("THIRD_RESULT " + "E".repeat(5_000)));
  assert.ok(out.includes("LATEST_RESULT " + "D".repeat(5_000)));
  assert.ok(out.includes("Tool results:"));
});

test("flattenTranscript keeps the pinned request within a tight budget and outside synthetic reminders", () => {
  const out = flattenTranscript(
    [
      { role: "system", text: "RULES" },
      { role: "user", text: "OLD ".repeat(300) },
      { role: "assistant", text: "ANSWER ".repeat(300) },
      { role: "user", text: "PINNED_REQUEST_MARKER" },
      { role: "user", text: "REMINDER_MARKER", synthetic: true },
    ],
    900,
  );
  assert.ok(out.startsWith("System instructions:\nRULES"));
  assert.ok(out.includes("PINNED_REQUEST_MARKER"));
  assert.ok(out.includes("REMINDER_MARKER"));
  assert.ok(!out.includes("OLD ".repeat(300)));
  assert.ok(out.length <= 900);
  assert.ok(out.indexOf("REMINDER_MARKER") > out.indexOf("PINNED_REQUEST_MARKER"));
});

test("toolFreeProblem classifies progress-only, give-up, sandbox, and fake completion", () => {
  assert.equal(
    toolFreeProblem("`/home/corp/다운로드/Excel (8).xls` 파일의 형식, 시트 구성, 도구를 먼저 확인하겠습니다."),
    "progressOnly",
  );
  assert.equal(toolFreeProblem("I'll check the file first."), "progressOnly");
  assert.equal(looksLikeProgressOnly("작업을 완료했습니다. 필요하면 다시 확인하겠습니다."), false);
  assert.equal(
    toolFreeProblem("파일에 접근할 수 없습니다. 파일 내용을 붙여넣어 주세요."),
    "giveUp",
  );
  assert.equal(
    toolFreeProblem("I cannot access your files. Please paste the contents here."),
    "giveUp",
  );
  assert.equal(looksLikeGiveUp("ok"), false);
  assert.equal(looksLikeRemoteSandbox("saved in /mnt/data/out.xlsx"), true);
  assert.equal(toolFreeProblem("done in /mnt/data/out.xlsx"), "sandbox");
  assert.equal(looksLikeFakeCompletion("I have created the file."), true);
  assert.equal(toolFreeProblem("I have created the file.", false, false), "fakeCompletion");
  assert.equal(toolFreeProblem("I have created the file.", false, true), null);
  assert.equal(toolFreeProblem("The file is at src/index.ts."), null);
  assert.ok(toolForceNote("progressOnly").includes("block"));
  assert.ok(toolForceNote("giveUp").includes("access"));
  assert.ok(INCOMPLETE_CALL_RETRY_NOTE.includes("cut off"));
  assert.ok(incompleteCallNotice("bash").includes("bash"));
});

test("parseFencedBody supports JSON, key:value, and SEARCH/REPLACE forms", () => {
  const catalog = buildToolCatalog([
    {
      name: "edit_file",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          oldString: { type: "string" },
          newString: { type: "string" },
        },
        required: ["path", "oldString", "newString"],
      },
    },
  ]);
  const spec = catalog.fenced.specs.get("edit_file");
  assert.deepEqual(
    parseFencedBody(spec, '{"path":"a.ts","oldString":"x","newString":"y"}'),
    { path: "a.ts", oldString: "x", newString: "y" },
  );
  assert.deepEqual(
    parseFencedBody(spec, "path: a.ts\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE"),
    { path: "a.ts", oldString: "old", newString: "new" },
  );
});


test("assistant helpers: environment, language, skills, fences, completions", () => {
  const env = buildEnvironmentBlock({
    platform: "linux",
    shell: "/usr/bin/pwsh",
    workspaceRoot: "/work/app",
    date: "2026-12-29",
  });
  assert.ok(env.includes("Workspace root: /work/app"));
  assert.ok(env.includes("PowerShell 5.1"));
  assert.ok(buildLanguageInstruction("ko", "en-US").includes("Korean"));
  assert.ok(buildLanguageInstruction("auto", "es-ES").includes("Spanish"));
  assert.ok(buildLanguageInstruction("auto", "en-US").includes("same language"));
  const concise = buildConcisenessInstruction();
  assert.ok(concise.length >= 80 && concise.length <= 150);
  assert.ok(concise.includes("concise"));
  const skills = renderSkillsPrompt({ ponytail: true, agentSkills: true, graphify: false });
  assert.ok(skills.includes("ponytail"));
  assert.ok(skills.includes("AGENTS.md"));
  assert.ok(!skills.includes("graphify-out"));
  assert.equal(stripMarkdownFence("```ts\nconst x = 1;\n```"), "const x = 1;");
  assert.equal(cleanCompletionText("Sure, here you go:\n```ts\nreturn a + b;\n```", 6), "return a + b;");
  assert.equal(cleanCompletionText("one\ntwo\nthree", 2), "one\ntwo");
});

test("assistant helpers: URLs, review findings, commit messages", () => {
  assert.deepEqual(
    extractUrls("See https://example.com/a. and (https://example.com/b) https://example.com/a"),
    ["https://example.com/a", "https://example.com/b"],
  );
  const findings = parseReviewFindings(
    'Here is the review:\n```json\n[{"line": 4, "severity": "high", "message": "Null deref", "fix": "guard it"}, {"line": "x", "message": "bad"}]\n```',
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 4);
  assert.equal(findings[0].severity, "error");
  assert.equal(findings[0].suggestion, "guard it");
  assert.equal(parseReviewFindings('{"findings":[{"startLine":7,"level":"warn","message":"unused"}]}')[0].line, 7);
  assert.equal(isConventionalCommit("feat(ui): add review comments"), true);
  assert.equal(isConventionalCommit("fix: typo"), true);
  assert.equal(isConventionalCommit("updated code"), false);
  assert.equal(
    cleanCommitMessage("```\nfeat(api): add endpoint\n\nBody line\n```"),
    "feat(api): add endpoint\n\nBody line",
  );
  assert.equal(cleanCommitMessage("Commit message: fix: one bug\n---\nextra"), "fix: one bug");
});

test("project index extracts symbols, imports, terms and searches with BM25", () => {
  assert.equal(languageForPath("src/a.ts"), "typescript");
  const terms = splitIdentifierTerms("getUserToken get_user_token");
  assert.ok(terms.includes("user") && terms.includes("token"));
  const symbols = extractSymbols(
    "export async function loadThings() {}\nexport class Store {}\nconst helper = (x) => x;\n",
    "typescript",
  );
  assert.ok(symbols.includes("loadThings"));
  assert.ok(symbols.includes("Store"));
  assert.ok(symbols.includes("helper"));
  const imports = extractImports('import { a } from "./util.js";\nconst b = require("./db");', "typescript");
  assert.deepEqual(imports, ["./util.js", "./db"]);
  assert.equal(
    resolveImportPath("src/main.ts", "./util.js", new Set(["src/util.ts"])),
    "src/util.ts",
  );
  const files = [
    {
      path: "src/store.ts",
      text: "export function saveSession(token: string) { return token; }\nimport { Db } from './db';\n",
    },
    {
      path: "src/db.ts",
      text: "export class Db { write(value: string) { return value; } }\n",
    },
    {
      path: "src/main.ts",
      text: "import { saveSession } from './store';\nexport function main() { return saveSession('x'); }\n",
    },
    {
      path: "README.md",
      text: "# My App\nHow to store a session token safely.\n",
    },
  ];
  const index = buildProjectIndex(files);
  assert.equal(index.files.size, 4);
  assert.ok(index.files.get("src/store.ts").importers.includes("src/main.ts"));
  assert.ok(index.files.get("src/db.ts").importers.includes("src/store.ts"));
  const hits = searchProjectIndex(index, "where is the session token saved", { limit: 3 });
  assert.equal(hits[0].path, "src/store.ts");
  assert.ok(hits[0].snippet.toLowerCase().includes("session") || hits[0].snippet.includes("saveSession"));
  const map = projectMap(index, { maxChars: 4000 });
  assert.ok(map.includes("4 indexed file"));
  assert.ok(map.includes("src/store.ts"));
  assert.ok(map.includes("Most imported modules"));
  assert.ok(fileOutline(index, "src/db.ts").includes("Importers: src/store.ts"));
  assert.equal(fileOutline(index, "missing.ts"), undefined);
  const context = retrieveProjectContext(index, "saveSession token", 3000);
  assert.ok(context.includes("Project map"));
  assert.ok(context.includes("src/store.ts"));
  assert.ok(context.length <= 3000);
});


test("markdown instruction and final reminder stay compact", () => {
  const instruction = buildMarkdownInstruction();
  assert.ok(instruction.includes("Markdown"));
  assert.ok(instruction.includes("```"));
  assert.ok(instruction.length < 170, `markdown instruction too long: ${instruction.length}`);
  assert.ok(MARKDOWN_REMINDER.includes("Reminder"));
  assert.ok(MARKDOWN_REMINDER.includes("Markdown"));
  assert.ok(MARKDOWN_REMINDER.length < 100);
});

test("RunawayRepetitionGuard detects periodic loops and ignores normal prose", () => {
  const guard = new RunawayRepetitionGuard();
  for (const chunk of ["The quick brown fox ", "jumps over the lazy dog. ", "Again and again, ", "but never exactly the same. "]) {
    assert.equal(guard.push(chunk), false);
  }
  const loop = new RunawayRepetitionGuard();
  assert.equal(loop.push("abc".repeat(50)), false); // under the 400-char window
  assert.equal(loop.push("abc".repeat(100)), true);
  loop.reset();
  assert.equal(loop.push("abc".repeat(50)), false);
  const zero = new RunawayRepetitionGuard();
  assert.equal(zero.push("x".repeat(420)), true);
});

test("tool protocol adds conditional edit/read/diagnostics rules", () => {
  const editCatalog = buildToolCatalog([
    {
      name: "read_file",
      description: "Read a file",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
    {
      name: "apply_edits",
      description: "Edit files",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
    },
    {
      name: "get_diagnostics",
      description: "Get problems",
      inputSchema: { type: "object" },
    },
  ]);
  const instructions = buildToolProtocolInstructions(editCatalog);
  assert.ok(instructions.includes("Look at a file before changing it"));
  assert.ok(instructions.includes("write it in parts"));
  assert.ok(instructions.includes("(````)"));
  assert.ok(instructions.includes("diagnostics tool"));
  assert.ok(instructions.includes("don't add an option I'd have to turn on"));
  const readOnly = buildToolProtocolInstructions(
    buildToolCatalog([
      { name: "read_file", description: "Read a file", inputSchema: { type: "object" } },
    ]),
  );
  assert.ok(!readOnly.includes("write it in parts"));
  assert.ok(!readOnly.includes("diagnostics tool"));
  assert.ok(!readOnly.includes("Look at a file before changing it"));
});

test("renderCallFor mirrors the fenced call style for each spec shape", () => {
  const fenced = {
    shell: { name: "run_command", commandParam: "command", defaults: {}, describedBy: [] },
    specs: new Map([
      ["read_file", { name: "read_file", types: { path: "string" }, header: ["path"] }],
      [
        "write_file",
        { name: "write_file", types: { path: "string", content: "string" }, header: ["path"], body: "content" },
      ],
      [
        "apply_edits",
        {
          name: "apply_edits",
          types: { path: "string", oldText: "string", newText: "string" },
          header: ["path"],
          editPair: { search: "oldText", replace: "newText" },
        },
      ],
    ]),
  };
  assert.equal(
    renderCallFor({ fenced }, "read_file", { path: "src/index.ts" }),
    "```read_file\npath: src/index.ts\n```",
  );
  assert.equal(
    renderCallFor({ fenced }, "run_command", { command: "echo hi" }),
    "```bash\necho hi\n```",
  );
  assert.equal(
    renderCallFor({ fenced }, "write_file", { path: "a.txt", content: "hello" }),
    "```write_file\npath: a.txt\n\nhello\n```",
  );
  assert.equal(
    renderCallFor({ fenced }, "apply_edits", { path: "a.ts", oldText: "a", newText: "b" }),
    "```apply_edits\npath: a.ts\n<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE\n```",
  );
  const tricky = renderCallFor({ fenced }, "run_command", { command: "printf '```'" });
  assert.ok(tricky.startsWith("````bash"));
  assert.equal(fenceFor("no backticks"), "```");
  assert.equal(fenceFor("```"), "````");
  assert.equal(fenceFor("````x"), "`````");
  assert.equal(renderCallFor({ fenced }, "unknown_tool", { a: 1 }), undefined);
  assert.equal(renderCallFor({ fenced }, "read_file", []), undefined);
});

test("flattenTranscript renders fenced calls and appends the final reminder", () => {
  const catalog = buildToolCatalog([
    {
      name: "read_file",
      description: "Read a file",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  ]);
  const out = flattenTranscript(
    [
      { role: "user", text: "summarize src/index.ts" },
      { role: "assistant", text: "", toolCalls: [{ name: "read_file", input: { path: "src/index.ts" } }] },
      { role: "user", text: "", toolResults: [{ name: "read_file", text: "export const x = 1;" }] },
      { role: "user", text: "now explain", synthetic: true },
    ],
    120_000,
    { fenced: catalog.fenced, reminder: MARKDOWN_REMINDER },
  );
  assert.ok(out.includes("```read_file\npath: src/index.ts\n```"));
  assert.ok(!out.includes('"path":"src/index.ts"'));
  assert.ok(out.includes(MARKDOWN_REMINDER));
  assert.ok(out.indexOf(MARKDOWN_REMINDER) > out.indexOf("now explain"));
  assert.ok(out.endsWith("Assistant:"));
});

test("normalizeApplyEditsInput accepts synonyms, operation styles and partial errors", () => {
  const result = normalizeApplyEditsInput({
    path: "src/a.ts",
    edits: [
      { oldText: "a", newText: "b" },
      { path: "src/b.ts", search: "x", replace: "y" },
      { operation: "create", path: "src/new.ts", content: "hello" },
      { operation: "delete", path: "src/old.ts" },
      { path: "src/bad.ts", search: "", replace: "y" },
    ],
    operations: [{ operation: "modify", path: "src/c.ts", find: "1", replacement: "2" }],
    writes: [{ path: "src/w.ts", newText: "w" }],
    deletes: ["src/d.ts"],
  });
  assert.equal(result.errors.length, 1);
  assert.ok(result.errors[0].includes("src/bad.ts"));
  assert.ok(result.errors[0].includes("search/oldText is empty"));
  assert.equal(result.items.length, 7);
  assert.deepEqual(result.items[0], { path: "src/a.ts", operation: "replace", search: "a", replace: "b" });
  assert.deepEqual(result.items[2], { path: "src/new.ts", operation: "create", content: "hello" });
  assert.deepEqual(result.items[3], { path: "src/old.ts", operation: "delete" });
  assert.deepEqual(result.items[4], { path: "src/c.ts", operation: "replace", search: "1", replace: "2" });
  assert.deepEqual(result.items[5], { path: "src/w.ts", operation: "create", content: "w" });
  assert.deepEqual(result.items[6], { path: "src/d.ts", operation: "delete" });
  const inferred = normalizeApplyEditsInput({ edits: [{ path: "x.ts", content: "full" }] });
  assert.deepEqual(inferred.items[0], { path: "x.ts", operation: "create", content: "full" });
  const invalid = normalizeEditItem({ operation: "replace", path: "x.ts" }, undefined, "edit", 0);
  assert.ok(invalid.error.includes("replace needs"));
  const usesTop = normalizeEditItem({ file: "x.ts", old_str: "a", new_string: "b" }, undefined);
  assert.deepEqual(usesTop.item, { path: "x.ts", operation: "replace", search: "a", replace: "b" });
});

test("normalizeApplyEditsInput rejects more than the 20-item cap", () => {
  assert.equal(MAX_APPLY_EDIT_ITEMS, 20);
  const writes = Array.from({ length: 21 }, (_, index) => ({ path: `f${index}.ts`, content: "x" }));
  const result = normalizeApplyEditsInput({ writes });
  assert.equal(result.tooMany, 21);
  assert.equal(result.items.length, 0);
  assert.ok(result.errors[0].includes("Too many changes"));
  assert.ok(result.errors[0].includes("20"));
});

test("formatDiagnostics filters severity, caps entries and truncates messages", () => {
  assert.equal(normalizeSeverityFilter("errors"), "error");
  assert.equal(normalizeSeverityFilter("warn"), "warning");
  assert.equal(normalizeSeverityFilter("anything"), "all");
  assert.equal(matchesSeverity("warning", "warning"), true);
  assert.equal(matchesSeverity("info", "warning"), false);
  assert.equal(matchesSeverity("error", "warning"), true);
  const entries = [
    { path: "a.ts", line: 1, column: 2, severity: "error", message: "bad", source: "ts" },
    { path: "b.ts", line: 3, column: 4, severity: "warning", message: "warn" },
    { path: "c.ts", line: 5, column: 6, severity: "info", message: "info" },
    { path: "d.ts", line: 7, column: 8, severity: "hint", message: "hint" },
  ];
  assert.equal(
    formatDiagnostics(entries, { severity: "error" }),
    "a.ts:1:2: [error] (ts) bad",
  );
  assert.ok(formatDiagnostics(entries, { severity: "warning" }).includes("warn"));
  assert.ok(!formatDiagnostics(entries, { severity: "warning" }).includes("info"));
  assert.ok(formatDiagnostics(entries, { severity: "all" }).includes("[hint] hint"));
  assert.equal(formatDiagnostics([], { path: "src/a.ts" }), "No diagnostics reported for src/a.ts.");
  assert.equal(formatDiagnostics([]), "No diagnostics reported in the workspace.");
  const many = Array.from({ length: MAX_DIAGNOSTIC_ENTRIES + 5 }, (_, index) => ({
    path: "a.ts",
    line: index + 1,
    column: 1,
    severity: "error",
    message: "x",
  }));
  const capped = formatDiagnostics(many);
  assert.equal(capped.split("\n").filter((line) => line.includes(": [error]")).length, MAX_DIAGNOSTIC_ENTRIES);
  assert.ok(capped.includes("(5 more diagnostics omitted)"));
  const long = formatDiagnostics([
    { path: "a.ts", line: 1, column: 1, severity: "error", message: "x".repeat(400) },
  ]);
  assert.ok(long.includes(`${"x".repeat(300)}...`));
  assert.ok(!long.endsWith("x".repeat(301)));
});

test("getField reads positional or sparse bundle fields", () => {
  const positional = [];
  positional[43] = ["value"];
  assert.deepEqual(getField(positional, 43), ["value"]);
  const sparse = ["text", null, { "44": { marker: true } }];
  assert.deepEqual(getField(sparse, 43), { marker: true });
  assert.equal(getField(undefined, 43), undefined);
  assert.equal(getField([], 43), undefined);
});

test("extractCitations resolves [cite:] markers, dedupes by id and sorts", () => {
  const entry = (url, title) => {
    const e = [];
    e[3] = [[null, url, title]];
    return e;
  };
  const groups = [
    [["[cite: 2, 1]"], [entry("https://two.example", "Two"), entry("https://one.example", "One")]],
    [["[cite: 2, 3]"], [entry("https://dup.example", "Dup"), entry("https://three.example", "Three")]],
    [["[cite: 4]"], [entry("", "No URL")]],
  ];
  assert.deepEqual(extractCitations(groups), [
    { id: 1, url: "https://one.example", title: "One" },
    { id: 2, url: "https://two.example", title: "Two" },
    { id: 3, url: "https://three.example", title: "Three" },
  ]);
  assert.deepEqual(extractCitations(undefined), []);
});

test("parseResponseText and streamGeminiWeb surface rich-content citations", async () => {
  const entry = [];
  entry[3] = [[null, "https://news.example/article", "Example News"]];
  const groups = [[["[cite: 1]"], [entry]]];
  const rich = ["rc1rich", null, { "44": groups }];
  const cited = candidate("Answer [cite: 1]", "", true);
  cited[12] = rich;
  const body = ")]}'\n" + frame([part([cited])]);
  const events = parseResponseText(body);
  assert.deepEqual(events.at(-1).candidates[0].citations, [
    { id: 1, url: "https://news.example/article", title: "Example News" },
  ]);
  const seen = [];
  const fetchFn = async () =>
    new Response(body, { status: 200, headers: { "Content-Type": "text/plain" } });
  const result = await streamGeminiWeb({
    fetchFn,
    cookies: { "__Secure-1PSID": "x" },
    tokens: { at: "AT", bl: "BL", hl: "en" },
    model: findWebModel("gemini-3-flash"),
    prompt: "search",
    callbacks: { onCitations: (citations) => seen.push(citations) },
  });
  assert.equal(result.text, "Answer [cite: 1]");
  assert.deepEqual(result.citations, [
    { id: 1, url: "https://news.example/article", title: "Example News" },
  ]);
  assert.ok(seen.length >= 1);
  assert.deepEqual(seen.at(-1), result.citations);
});

test("buildGenerateRequest honors an explicit hl override", () => {
  const req = buildGenerateRequest({
    prompt: "hello",
    model: findWebModel("gemini-3-flash"),
    tokens: { at: "AT", bl: "BL", hl: "en" },
    sessionId: "sess",
    uuid: "11111111-2222-3333-4444-555555555555",
    reqId: 1,
    hl: "ko",
  });
  const outer = JSON.parse(new URLSearchParams(req.body).get("f.req"));
  const inner = JSON.parse(outer[1]);
  assert.deepEqual(inner[1], ["ko"]);
});

test("completed snapshots keep their closing fence for trailing key:value calls", async () => {
  const callText =
    "파일에서 설치 위치를 찾아보겠습니다.\n\n```grep\npattern: 설치 위치\npath: pdf-ocr.md\n```";
  const body = ")]}'\n" + frame([part([candidate(callText, "", true)])]);
  const events = parseResponseText(body);
  assert.equal(events.at(-1).candidates[0].text, callText);

  const catalog = buildToolCatalog([
    {
      name: "grep",
      description: "Search files",
      inputSchema: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          path: { type: "string" },
          glob: { type: "string" },
        },
        required: ["pattern"],
      },
    },
    {
      name: "edit",
      description: "Edit a file",
      inputSchema: {
        type: "object",
        properties: {
          file_path: { type: "string" },
          old_string: { type: "string" },
          new_string: { type: "string" },
        },
        required: ["file_path", "old_string", "new_string"],
      },
    },
  ]);
  const texts = [];
  const calls = [];
  const decoder = new ToolCallDecoder(
    catalog.callable,
    (delta) => texts.push(delta),
    (call) => calls.push(call),
    catalog.fenced,
  );
  const fetchFn = async () =>
    new Response(body, { status: 200, headers: { "Content-Type": "text/plain" } });
  await streamGeminiWeb({
    fetchFn,
    cookies: { "__Secure-1PSID": "x" },
    tokens: { at: "AT", bl: "BL", hl: "en" },
    model: findWebModel("gemini-3-flash"),
    prompt: "edit",
    callbacks: { onText: (delta) => decoder.push(delta) },
  });
  decoder.finish();
  assert.equal(calls.length, 1, texts.join(""));
  assert.equal(calls[0].name, "grep");
  assert.deepEqual(calls[0].input, { pattern: "설치 위치", path: "pdf-ocr.md" });
  assert.equal(decoder.incompleteCall, null);
});

test("unclosed key:value and SEARCH/REPLACE calls parse only when complete", () => {
  const catalog = buildToolCatalog([
    {
      name: "grep",
      description: "Search files",
      inputSchema: {
        type: "object",
        properties: { pattern: { type: "string" }, path: { type: "string" } },
        required: ["pattern"],
      },
    },
    {
      name: "edit",
      description: "Edit a file",
      inputSchema: {
        type: "object",
        properties: {
          file_path: { type: "string" },
          old_string: { type: "string" },
          new_string: { type: "string" },
        },
        required: ["file_path", "old_string", "new_string"],
      },
    },
    {
      name: "write_file",
      description: "Write a file",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
    },
  ]);
  const decode = (text) => {
    const decoder = new ToolCallDecoder(
      catalog.callable,
      () => undefined,
      (call) => calls.push(call),
      catalog.fenced,
    );
    const calls = [];
    decoder.push(text);
    decoder.finish();
    return { calls, incomplete: decoder.incompleteCall };
  };
  const grep = decode("```grep\npattern: 설치 위치\npath: pdf-ocr.md");
  assert.equal(grep.calls.length, 1);
  assert.deepEqual(grep.calls[0].input, { pattern: "설치 위치", path: "pdf-ocr.md" });
  const missingRequired = decode("```grep\npath: pdf-ocr.md");
  assert.equal(missingRequired.calls.length, 0);
  assert.equal(missingRequired.incomplete, "grep");
  const edit = decode(
    "```edit\nfile_path: pdf-ocr.md\n<<<<<<< SEARCH\n설치 위치\n=======\n설치 장소\n>>>>>>> REPLACE",
  );
  assert.equal(edit.calls.length, 1);
  assert.deepEqual(edit.calls[0].input, {
    file_path: "pdf-ocr.md",
    old_string: "설치 위치",
    new_string: "설치 장소",
  });
  const cutEdit = decode(
    "```edit\nfile_path: pdf-ocr.md\n<<<<<<< SEARCH\n설치 위치\n=======\n설치 장소",
  );
  assert.equal(cutEdit.calls.length, 0);
  assert.equal(cutEdit.incomplete, "edit");
  // Body-style writes must not be accepted without a closing fence (truncation risk).
  const write = decode("```write_file\npath: a.txt\nhello");
  assert.equal(write.calls.length, 0);
  assert.equal(write.incomplete, "write_file");
});


test("GitHub release version helpers compare dotted versions", () => {
  assert.equal(normalizeVersion("v0.11.4"), "0.11.4");
  assert.equal(normalizeVersion("0.11.4"), "0.11.4");
  assert.equal(normalizeVersion("not-a-version"), null);
  assert.ok(compareVersions("0.11.4", "0.11.3") > 0);
  assert.ok(compareVersions("0.11.10", "0.11.9") > 0);
  assert.ok(compareVersions("v1.0", "1.0.0") === 0);
  assert.ok(isNewerVersion("v0.11.4", "0.11.3"));
  assert.ok(!isNewerVersion("v0.11.3", "0.11.3"));
  assert.ok(!isNewerVersion("v0.11.2", "0.11.3"));
});

test("parseLatestRelease extracts version and assets with download fallback", () => {
  const release = parseLatestRelease({
    tag_name: "v0.12.0",
    name: "v0.12.0",
    html_url: "https://github.com/nahdd123uosackr/gemini_vscode/releases/tag/v0.12.0",
    published_at: "2026-12-30T00:00:00Z",
    assets: [
      {
        name: VSCODE_VSIX_ASSET,
        browser_download_url:
          "https://github.com/nahdd123uosackr/gemini_vscode/releases/download/v0.12.0/gemini-web-vscode.vsix",
        size: 1234,
      },
    ],
  });
  assert.ok(release);
  assert.equal(release.tag, "v0.12.0");
  assert.equal(release.version, "0.12.0");
  assert.equal(release.assets.length, 1);
  assert.equal(
    releaseAssetUrl(release, VSCODE_VSIX_ASSET),
    "https://github.com/nahdd123uosackr/gemini_vscode/releases/download/v0.12.0/gemini-web-vscode.vsix",
  );
  assert.equal(
    releaseAssetUrl(release, CHROME_ZIP_ASSET),
    "https://github.com/nahdd123uosackr/gemini_vscode/releases/download/v0.12.0/gemini-web-chrome.zip",
  );
  assert.equal(parseLatestRelease({ tag_name: "nightly", assets: [] }), null);
  assert.equal(parseLatestRelease(null), null);
  assert.equal(
    parseLatestRelease({ tag_name: "v1.0.0" }).htmlUrl,
    `${GITHUB_RELEASES_URL}/tag/v1.0.0`,
  );
});


test("parseGeminiUsageHtml extracts tier, pools, credits and reset times", () => {
  const chunk = JSON.stringify([
    {
      data: {
        viewer: {
          status: { featureGates: { canSeeUsageLimits: true } },
          if_can_see_usage_limits: {
            rpcs: {
              getUsageInfo: {
                subscriptionTier: "TIER0",
                pools: [
                  {
                    poolType: "GXU_WEEKLY",
                    percentageUsed: 0.25,
                    remainingCredits: "3600",
                    gxu: { windowRefreshesAt: "2027-01-05T03:21:58.128440Z" },
                  },
                  {
                    poolType: "BOUNDED_CAP_DAILY",
                    percentageUsed: 0.0,
                    remainingCredits: "15",
                    gxu: null,
                  },
                  {
                    poolType: "GXU_FIVE_HOURLY",
                    percentageUsed: 0.04,
                    remainingCredits: "600",
                    gxu: { windowRefreshesAt: "2026-12-30T09:21:58.128399Z" },
                  },
                ],
              },
              id: "ViewerRpcs__viewer_rpcs_v1",
            },
          },
        },
      },
    },
  ]);
  const page = JSON.stringify({
    events: [{ id: "usage:0", kind: "chunk", chunk }],
  });
  const html = `<html><body><script type="application/json">${page}</script></body></html>`;
  const now = Date.parse("2026-12-30T05:00:00Z");
  const usage = parseGeminiUsageHtml(html, now);
  assert.ok(usage);
  assert.equal(usage.subscriptionTier, "TIER0");
  assert.equal(usage.fetchedAt, now);
  assert.equal(usage.pools.length, 3);
  const weekly = usage.pools.find((pool) => pool.poolType === "GXU_WEEKLY");
  assert.equal(weekly.percentageUsed, 0.25);
  assert.equal(weekly.remainingCredits, 3600);
  assert.equal(weekly.resetsAt, Date.parse("2027-01-05T03:21:58.128440Z"));
  const fiveHour = usage.pools.find((pool) => pool.poolType === "GXU_FIVE_HOURLY");
  assert.equal(fiveHour.percentageUsed, 0.04);
  assert.equal(fiveHour.resetsAt, Date.parse("2026-12-30T09:21:58.128399Z"));
  const daily = usage.pools.find((pool) => pool.poolType === "BOUNDED_CAP_DAILY");
  assert.equal(daily.remainingCredits, 15);
  assert.equal(daily.resetsAt, undefined);
});

test("parseGeminiUsageHtml tolerates direct JSON and rejects login pages", () => {
  const direct = JSON.stringify({
    rpcs: {
      getUsageInfo: {
        subscriptionTier: "TIER0",
        pools: [{ poolType: "GXU_FIVE_HOURLY", percentageUsed: 0.5 }],
      },
    },
  });
  const usage = parseGeminiUsageHtml(
    `<script type="application/json">${direct}</script>`,
    123,
  );
  assert.ok(usage);
  assert.equal(usage.pools[0].percentageUsed, 0.5);
  assert.equal(usage.pools[0].remainingCredits, undefined);
  assert.equal(usage.pools[0].resetsAt, undefined);
  assert.equal(parseGeminiUsageHtml("<html>Sign in</html>"), null);
  assert.equal(
    parseGeminiUsageHtml('<script type="application/json">{"events":[]}</script>'),
    null,
  );
});

test("parseGeminiUsageHtml tolerates a streamed chunk missing its closing bracket", () => {
  const inner = JSON.stringify([
    {
      data: {
        viewer: {
          if_can_see_usage_limits: {
            rpcs: {
              getUsageInfo: {
                subscriptionTier: "TIER0",
                pools: [
                  {
                    poolType: "GXU_FIVE_HOURLY",
                    percentageUsed: 0.1,
                    remainingCredits: "540",
                    gxu: { windowRefreshesAt: "2026-12-30T09:21:58Z" },
                  },
                ],
              },
            },
          },
        },
      },
    },
  ]);
  // Real pages currently serve the chunk with the final `]` omitted.
  const truncatedChunk = inner.slice(0, -1);
  const page = JSON.stringify({
    events: [{ id: "usage:0", kind: "chunk", chunk: truncatedChunk }],
  });
  const usage = parseGeminiUsageHtml(
    `<script type="application/json">${page}</script>`,
    456,
  );
  assert.ok(usage);
  assert.equal(usage.subscriptionTier, "TIER0");
  assert.equal(usage.pools[0].poolType, "GXU_FIVE_HOURLY");
  assert.equal(usage.pools[0].percentageUsed, 0.1);
  assert.equal(usage.pools[0].remainingCredits, 540);
  assert.equal(usage.pools[0].resetsAt, Date.parse("2026-12-30T09:21:58Z"));
});
