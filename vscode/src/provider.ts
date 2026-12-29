import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import {
  API_MODELS,
  buildToolCatalog,
  buildToolProtocolInstructions,
  buildToolProtocolReminder,
  collectPathCandidates,
  describeApiModel,
  describeWebModel,
  findApiModel,
  findWebModel,
  flattenTranscript,
  GeminiWebError,
  incompleteCallNotice,
  INCOMPLETE_CALL_RETRY_NOTE,
  isTransientRelayFailure,
  repairToolCallPaths,
  streamGeminiApi,
  streamGeminiWeb,
  ToolCallDecoder,
  toolForceNote,
  toolFreeProblem,
  WEB_MODELS,
  type ChatMessageLike,
  type SessionCookies,
  type ToolCatalog,
  type ToolFreeProblem,
} from "@gemini-vscode/core";
import type { LocalServer } from "./server.js";
import type { SessionStore } from "./store.js";

const MAX_OUTPUT_TOKENS = 65_536;
const FRESH_TOKEN_MS = 10 * 60 * 1000;

type Transport = "auto" | "direct" | "relay";

export function getTransport(): Transport {
  return vscode.workspace
    .getConfiguration("geminiWeb")
    .get<Transport>("transport", "auto");
}

export function isDebug(): boolean {
  return vscode.workspace.getConfiguration("geminiWeb").get<boolean>("debug", false);
}

export function getHl(): string | undefined {
  const hl = vscode.workspace
    .getConfiguration("geminiWeb")
    .get<string>("hl", "")
    .trim();
  return hl || undefined;
}

const MAX_TOOL_RESULT_CHARS = 20_000;

/** Tool result parts can be non-text (prompt-tsx trees, binary data); keep the text, summarize the rest in one line. */
function toolResultToText(content: readonly unknown[]): string {
  const out: string[] = [];
  for (const part of content) {
    if (part instanceof vscode.LanguageModelTextPart) {
      out.push(part.value);
    } else if (part instanceof vscode.LanguageModelDataPart) {
      out.push(`[binary data: ${part.mimeType}]`);
    } else if (part && typeof part === "object" && "value" in part) {
      const value = (part as { value: unknown }).value;
      out.push(typeof value === "string" ? value : safeJson(value));
    } else {
      out.push(safeJson(part));
    }
  }
  const text = out.filter(Boolean).join("\n");
  return text.length > MAX_TOOL_RESULT_CHARS
    ? `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n… (tool result truncated)`
    : text;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "(unserializable result)";
  } catch {
    return "(unserializable result)";
  }
}

/** Flatten VS Code chat message parts into the core message shape. */
export function toChatMessages(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
): ChatMessageLike[] {
  const callNames = new Map<string, string>();
  for (const message of messages) {
    for (const part of message.content) {
      if (part instanceof vscode.LanguageModelToolCallPart) {
        callNames.set(part.callId, part.name);
      }
    }
  }
  return messages.map((message) => {
    const chunks: string[] = [];
    const toolCalls: NonNullable<ChatMessageLike["toolCalls"]>[number][] = [];
    const toolResults: NonNullable<ChatMessageLike["toolResults"]>[number][] = [];
    for (const part of message.content) {
      if (part instanceof vscode.LanguageModelTextPart) {
        chunks.push(part.value);
      } else if (part instanceof vscode.LanguageModelDataPart) {
        // The web protocol needs a separate upload flow; note it instead of
        // dropping the attachment silently.
        chunks.push(`[attached ${part.mimeType} image]`);
      } else if (part instanceof vscode.LanguageModelToolCallPart) {
        toolCalls.push({ name: part.name, input: part.input });
      } else if (part instanceof vscode.LanguageModelToolResultPart) {
        toolResults.push({
          name: callNames.get(part.callId) ?? part.callId,
          text: toolResultToText(part.content),
        });
      }
    }
    const base: ChatMessageLike = {
      role:
        message.role === vscode.LanguageModelChatMessageRole.Assistant
          ? "assistant"
          : "user",
      text: chunks.join(""),
    };
    if (toolCalls.length) base.toolCalls = toolCalls;
    if (toolResults.length) base.toolResults = toolResults;
    return base;
  });
}

export class GeminiChatProvider
  implements vscode.LanguageModelChatProvider<vscode.LanguageModelChatInformation>
{
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeLanguageModelChatInformation = this.emitter.event;

  constructor(
    private readonly store: SessionStore,
    private readonly server: LocalServer,
    private readonly log: (message: string) => void,
  ) {
    store.onDidChange(() => this.refresh());
  }

  refresh(): void {
    this.emitter.fire();
  }

  async provideLanguageModelChatInformation(
    _options: vscode.PrepareLanguageModelChatModelOptions,
    _token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelChatInformation[]> {
    // Every model is registered from install time, signed in or not, so the
    // Copilot Chat picker shows them immediately; sign-in state only changes
    // the detail/tooltip text (and whether a request can actually run).
    const signedIn = await this.store.hasWebSession();
    const hasApiKey = Boolean(await this.store.getApiKey());
    const models: vscode.LanguageModelChatInformation[] = [];
    for (const model of WEB_MODELS) {
      const text = describeWebModel(model, signedIn);
      models.push({
        id: model.id,
        name: model.name,
        family: model.family,
        version: "web",
        detail: text.detail,
        tooltip: text.tooltip,
        maxInputTokens: model.maxInputTokens,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        capabilities: { imageInput: false, toolCalling: true },
      });
    }
    for (const model of API_MODELS) {
      const text = describeApiModel(model, hasApiKey);
      models.push({
        id: model.id,
        name: model.name,
        family: model.family,
        version: "api",
        detail: text.detail,
        tooltip: text.tooltip,
        maxInputTokens: model.maxInputTokens,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        capabilities: { imageInput: false, toolCalling: true },
      });
    }
    return models;
  }

  async provideLanguageModelChatResponse(
    model: vscode.LanguageModelChatInformation,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const abort = new AbortController();
    const cancellation = token.onCancellationRequested(() => abort.abort());
    // The turn ends as soon as a tool call is complete: VS Code runs the tool
    // and re-invokes us with its result, so trailing invented output is cut.
    const turnAbort = new AbortController();
    abort.signal.addEventListener("abort", () => turnAbort.abort(), { once: true });

    const debug = isDebug();
    const debugLog = (message: string): void => {
      if (debug) this.log(message);
    };
    const chatMessages = toChatMessages(messages);
    const pathCandidates = collectPathCandidates(chatMessages);
    let textChars = 0;
    let responseText = "";
    let thoughtsChars = 0;
    let chunkCount = 0;
    let toolCallEmitted = false;
    const startedAt = Date.now();
    // All tools active this turn (editor natives, agent mode, MCP, other
    // extensions) arrive in options.tools; describe them all in the prompt.
    const catalog: ToolCatalog = buildToolCatalog(options.tools);
    const toolsRequired =
      options.toolMode === vscode.LanguageModelChatToolMode.Required;
    const toolContext: TurnToolContext = {
      instructions: buildToolProtocolInstructions(catalog),
      reminder: buildToolProtocolReminder(catalog, toolsRequired),
      shrink: (level: number) => {
        const limits =
          level <= 1
            ? { maxSchemaChars: 800, maxDescriptionChars: 300 }
            : { maxSchemaChars: 250, maxDescriptionChars: 120 };
        return {
          instructions: buildToolProtocolInstructions(catalog, limits),
          reminder: buildToolProtocolReminder(catalog, toolsRequired),
        };
      },
    };
    debugLog(
      `chat request: model=${model.id} messages=${messages.length} ` +
        `tools=${catalog.entries.length} toolMode=${toolsRequired ? "required" : "auto"}`,
    );

    // Reasoning streams as native thinking parts (rendered collapsed in
    // Copilot Chat) when the host exposes them. Markdown <details> would
    // render expanded, so without the class thoughts stay out of the UI.
    const ThinkingPart = (
      vscode as unknown as {
        LanguageModelThinkingPart?: typeof vscode.LanguageModelThinkingPart;
      }
    ).LanguageModelThinkingPart;
    let thinkingOpen = false;
    const closeThinking = (): void => {
      if (!thinkingOpen || !ThinkingPart) return;
      thinkingOpen = false;
      progress.report(new ThinkingPart("", "", { vscode_reasoning_done: true }));
    };
    // Gemini Web streams many small snapshot deltas. Forwarding each one as a
    // separate LanguageModelTextPart makes the agent host render each part as
    // its own assistant message/bubble, splitting one sentence into pieces.
    // Buffer prose and flush it once per turn (or right before a tool call) so
    // one response becomes one coherent text part.
    let pendingText = "";
    const flushText = (): void => {
      if (!pendingText) return;
      const text = pendingText;
      pendingText = "";
      chunkCount += 1;
      progress.report(new vscode.LanguageModelTextPart(text));
    };
    const toolsOffered = catalog.callable.size > 0;
    const toolsRan = chatMessages.some((message) => (message.toolResults?.length ?? 0) > 0);
    let finalProblem: ToolFreeProblem | null = null;
    let finalIncomplete: string | null = null;
    let forceNote = "";

    let outcome: TurnOutcome | undefined;
    try {
      // One forced retry when the model only announced a plan / gave up /
      // claimed fake work, or when its tool block was cut off. The first
      // attempt's prose stays buffered and is discarded unseen on retry.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        textChars = 0;
        responseText = "";
        chunkCount = 0;
        pendingText = "";
        toolCallEmitted = false;
        finalProblem = null;
        finalIncomplete = null;

        const attemptDecoder = new ToolCallDecoder(
          catalog.callable,
          (delta) => {
            if (!delta) return;
            textChars += delta.length;
            responseText += delta;
            closeThinking();
            pendingText += delta;
          },
          (call) => {
            toolCallEmitted = true;
            closeThinking();
            const repaired = repairToolCallPaths(call.input, pathCandidates);
            if (repaired.repairs.length > 0) {
              for (const repair of repaired.repairs) {
                debugLog(
                  `tool path repaired (${repair.field}): ${repair.before} -> ${repair.after}`,
                );
              }
              call.input = repaired.input;
            }
            debugLog(`tool call: ${call.name} ${JSON.stringify(call.input).slice(0, 200)}`);
            this.log(`Tool call requested: ${call.name}`);
            flushText();
            progress.report(
              new vscode.LanguageModelToolCallPart(randomUUID(), call.name, call.input),
            );
            turnAbort.abort();
          },
          catalog.fenced,
        );
        const callbacks = {
          onText: (delta: string) => attemptDecoder.push(delta),
          onThoughts: (delta: string) => {
            thoughtsChars += delta.length;
            if (ThinkingPart) {
              thinkingOpen = true;
              progress.report(new ThinkingPart(delta));
            }
          },
          onLog: (message: string) => debugLog(message),
          signal: turnAbort.signal,
        };
        const context: TurnToolContext | undefined = toolContext
          ? { ...toolContext, forceNote }
          : undefined;
        outcome = await runGeminiTurn(
          { store: this.store, server: this.server },
          model.id,
          chatMessages,
          callbacks,
          context,
        );
        attemptDecoder.finish();
        if (toolCallEmitted) break;
        const incomplete = attemptDecoder.incompleteCall ?? attemptDecoder.malformedCall;
        if (incomplete) {
          if (attempt === 0) {
            this.log(`Gemini tool call was incomplete (${incomplete}); retrying once.`);
            closeThinking();
            forceNote = INCOMPLETE_CALL_RETRY_NOTE;
            continue;
          }
          finalIncomplete = incomplete;
          break;
        }
        const problem =
          toolsOffered && textChars > 0
            ? toolFreeProblem(responseText, false, toolsRan)
            : null;
        if (problem && attempt === 0) {
          this.log(`Gemini replied without a tool call (${problem}); retrying once.`);
          debugLog(`discarded tool-free reply (${problem}): ${responseText.slice(0, 200)}`);
          closeThinking();
          forceNote = toolForceNote(problem);
          continue;
        }
        finalProblem = problem;
        break;
      }
      closeThinking();
      if (finalIncomplete && !toolCallEmitted) {
        const notice = incompleteCallNotice(finalIncomplete);
        pendingText += notice;
        textChars += notice.length;
        flushText();
        this.log(`Gemini tool call remained incomplete (${finalIncomplete}).`);
      } else {
        flushText();
        if (!toolCallEmitted && finalProblem) {
          this.log(
            `Gemini finished without a tool block after retry (${finalProblem}); leaving the task open.`,
          );
        } else if (!toolCallEmitted && textChars > 0 && catalog.callable.has("task_complete")) {
          // Autopilot mode expects an explicit task_complete call; if the
          // model answered in plain text instead, emit it in the same round
          // so VS Code does not nudge into a new round and hide the final
          // answer as an intermediate response.
          toolCallEmitted = true;
          const summary = taskCompleteSummary(responseText);
          debugLog(`task_complete: ${summary}`);
          progress.report(
            new vscode.LanguageModelToolCallPart(randomUUID(), "task_complete", { summary }),
          );
        }
      }
      debugLog(
        `chat done: model=${model.id} in ${Date.now() - startedAt}ms ` +
          `text=${textChars} chars, thoughts=${thoughtsChars} chars, chunks=${chunkCount}` +
          `${toolCallEmitted ? ", tool call emitted" : ""}` +
          `${finalProblem ? `, tool-free=${finalProblem}` : ""}` +
          `${finalIncomplete ? `, incomplete=${finalIncomplete}` : ""}`,
      );
      if (!toolCallEmitted && textChars === 0 && thoughtsChars === 0) {
        // Completing with no parts makes VS Code show a generic empty-response
        // error; surface the likely cause instead (and it is in the log above).
        this.log(
          `Chat request for ${model.id} returned an empty response ` +
            `(transport=${outcome?.transport ?? "-"}, prompt=${outcome?.promptChars ?? 0} chars). ` +
            "Likely free-tier quota for this model or a prompt over the context window.",
        );
        throw new Error(
          `Gemini returned an empty response for “${model.name}”. ` +
            "The web session may have hit the free-tier limit for this model, or the prompt exceeded its context window. " +
            "Try Gemini Auto or Gemini Helium, start a new chat, or shorten the prompt. " +
            "Details: run “Gemini Web: Show Debug Log” (enable geminiWeb.debug) and retry.",
        );
      }
    } catch (error) {
      flushText();
      if (abort.signal.aborted || toolCallEmitted) return;
      const message = error instanceof Error ? error.message : String(error);
      this.log(`Chat request failed (model=${model.id}): ${message}`);
      throw error instanceof Error ? error : new Error(message);
    } finally {
      cancellation.dispose();
    }
  }

  provideTokenCount(
    _model: vscode.LanguageModelChatInformation,
    text: string | vscode.LanguageModelChatRequestMessage,
    _token: vscode.CancellationToken,
  ): Thenable<number> {
    const value =
      typeof text === "string"
        ? text
        : toChatMessages([text]).map((m) => m.text).join("");
    return Promise.resolve(Math.max(1, Math.ceil(value.length / 4)));
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function taskCompleteSummary(text: string): string {
  const line = text
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => value.length > 0 && !value.startsWith("```"));
  const summary = (line ?? "Task completed").replace(/^#+\s*/, "").replace(/^[-*]\s+/, "");
  return summary.length > 200 ? `${summary.slice(0, 200)}…` : summary;
}

export interface TurnOutcome {
  transport: "api" | "relay" | "direct";
  promptChars: number;
  cid?: string;
  rid?: string;
}

export interface TurnCallbacks {
  onText: (delta: string) => void;
  onThoughts: (delta: string) => void;
  onLog?: (message: string) => void;
  signal: AbortSignal;
}

export interface TurnToolContext {
  instructions: string;
  reminder: string;
  /** Extra note appended on a forced retry (give-up/progress/incomplete call). */
  forceNote?: string;
  /** Compact the tool protocol further when a prompt is rejected as too large. */
  shrink?: (level: number) => { instructions: string; reminder: string };
}

/**
 * One Gemini turn (API-key, relay, or direct web) shared by the chat-model
 * provider and the task-session provider. Returns transport diagnostics and,
 * for the direct path, the web conversation ids for continuation.
 */
export async function runGeminiTurn(
  deps: { store: SessionStore; server: LocalServer },
  modelId: string,
  baseMessages: readonly ChatMessageLike[],
  callbacks: TurnCallbacks,
  toolContext?: TurnToolContext,
): Promise<TurnOutcome> {
  const withToolContext = (
    context: TurnToolContext | undefined,
  ): ChatMessageLike[] => {
    if (!context?.instructions) return [...baseMessages];
    const reminder = [context.reminder, context.forceNote]
      .filter((value): value is string => Boolean(value && value.trim()))
      .join("\n\n");
    return [
      { role: "system", text: context.instructions },
      ...baseMessages,
      ...(reminder
        ? [{ role: "user" as const, text: reminder, synthetic: true }]
        : []),
    ];
  };
  const chatMessages = withToolContext(toolContext);
  const apiModel = findApiModel(modelId);
  if (apiModel) {
    const promptChars = chatMessages.reduce((sum, m) => sum + m.text.length, 0);
    callbacks.onLog?.(
      `dispatch: transport=api model=${apiModel.id} messageChars=${promptChars}`,
    );
    const apiKey = await deps.store.getApiKey();
    if (!apiKey) {
      throw new Error("No Gemini API key stored. Run “Gemini Web: Set Gemini API Key”.");
    }
    await streamGeminiApi({ apiKey, model: apiModel, messages: chatMessages, callbacks });
    return { transport: "api", promptChars };
  }

  const webModel = findWebModel(modelId);
  if (!webModel) {
    throw new Error(`Unknown Gemini Web model: ${modelId}`);
  }
  const configuredCap = vscode.workspace
    .getConfiguration("geminiWeb")
    .get<number>("maxTranscriptChars", 120_000);
  const hl = getHl();
  const transport = getTransport();
  const usedTransport =
    transport === "relay" || (transport === "auto" && deps.server.relayConnected)
      ? "relay"
      : "direct";

  // Error 1173 rejects the prompt before generation when it exceeds the
  // model's limit (chars are a poor proxy, especially for CJK text). Retry
  // with a halved transcript cap and a compacted tool catalog while nothing
  // was emitted yet. The cookies error stays outside the retry: it is a
  // configuration problem, not a size problem.
  const caps: number[] = [];
  for (let cap = configuredCap; cap >= 4_000 && caps.length < 5; cap = Math.floor(cap / 2)) {
    caps.push(cap);
  }
  if (caps.length === 0) caps.push(configuredCap);

  let directCookies: SessionCookies | undefined;
  if (usedTransport === "direct") {
    directCookies = await deps.store.getCookies();
    if (!directCookies) {
      throw new Error(
        "No Gemini web session. Run “Gemini Web: Sign in with Browser” and sync from the Chrome extension, or paste session cookies.",
      );
    }
  }

  let transientRetries = 0;
  for (let attempt = 0; attempt < caps.length; attempt++) {
    const cap = caps[attempt];
    const baseContext =
      attempt === 0 ? toolContext : (toolContext?.shrink?.(attempt) ?? toolContext);
    const context =
      baseContext && toolContext?.forceNote
        ? { ...baseContext, forceNote: toolContext.forceNote }
        : baseContext;
    const prompt = flattenTranscript(withToolContext(context), cap);
    callbacks.onLog?.(
      `dispatch: transport=${usedTransport} model=${webModel.id} prompt=${prompt.length} chars` +
        ` system=${context?.instructions.length ?? 0}` +
        (attempt > 0 ? ` (retry ${attempt} with cap ${cap})` : ""),
    );
    let emitted = false;
    const attemptCallbacks: TurnCallbacks = {
      onText: (delta) => {
        emitted = true;
        callbacks.onText(delta);
      },
      onThoughts: (delta) => {
        emitted = true;
        callbacks.onThoughts(delta);
      },
      onLog: callbacks.onLog,
      signal: callbacks.signal,
    };
    try {
      if (usedTransport === "relay") {
        for await (const chunk of await deps.server.runRelayJob({
          prompt,
          model: webModel,
          hl,
          signal: callbacks.signal,
        })) {
          if (chunk.thoughts) attemptCallbacks.onThoughts(chunk.thoughts);
          if (chunk.text) attemptCallbacks.onText(chunk.text);
        }
        return { transport: "relay", promptChars: prompt.length };
      }
      const freshTokens =
        (await deps.store.tokensAgeMs()) < FRESH_TOKEN_MS
          ? await deps.store.getTokens()
          : undefined;
      const result = await streamGeminiWeb({
        cookies: directCookies!, // set and validated above on the direct path
        tokens: freshTokens?.at ? freshTokens : undefined,
        model: webModel,
        prompt,
        hl,
        callbacks: attemptCallbacks,
      });
      await deps.store.setTokens(result.tokens);
      return {
        transport: "direct",
        promptChars: prompt.length,
        cid: result.cid || undefined,
        rid: result.rid || undefined,
      };
    } catch (error) {
      if (callbacks.signal.aborted) throw error;
      // Older browser companions drop the numeric code on the relay, so also
      // recognize the 1173 text in the error message.
      const message = error instanceof Error ? error.message : String(error ?? "");
      const tooLarge =
        (error instanceof GeminiWebError && error.code === 1173) ||
        message.includes("(1173)") ||
        message.includes("error 1173");
      if (tooLarge) {
        if (emitted || attempt === caps.length - 1) throw error;
        callbacks.onLog?.(
          `Gemini error 1173 at cap ${cap} chars (prompt ${prompt.length}); retrying shorter`,
        );
        continue;
      }
      // Like M365's streamCopilotTurnWithRetry: retry a transient stall/relay
      // failure once, but never after any text/thoughts reached the user.
      if (!emitted && transientRetries < 1 && isTransientRelayFailure(error)) {
        transientRetries += 1;
        callbacks.onLog?.(
          `transient ${usedTransport} failure at cap ${cap} (${message}); retrying once in 1.2s`,
        );
        await delay(1_200, callbacks.signal);
        if (callbacks.signal.aborted) throw error;
        attempt -= 1;
        continue;
      }
      throw error;
    }
  }
  throw new Error("Gemini request failed after transcript shrink retries.");
}
