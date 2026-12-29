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
  GeminiWebError,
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
  streamGeminiWeb,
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
  assert.ok(instructions.includes('"type":"object"'));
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
  assert.ok(instructions.includes("never finish a completed task with plain text alone"));
  assert.ok(instructions.includes("task_complete"));
  const reminder = buildToolProtocolReminder(catalog);
  assert.ok(reminder.includes("task_complete"));
  assert.ok(reminder.includes("same reply"));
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

test("ToolCallDecoder flushes an incomplete call as text on finish", () => {
  const { decoder, texts, calls } = collectDecoder(["read_file"]);
  decoder.push("intro\n```read_file\n{\"path\": ");
  decoder.finish();
  assert.equal(calls.length, 0);
  assert.ok(texts.join("").includes("read_file"));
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
  assert.ok(full.includes("D".repeat(500)));
  assert.ok(!compact.includes("D".repeat(500)));
  assert.ok(compact.length < full.length / 4);
  assert.ok(compact.includes("huge_tool"));
});
