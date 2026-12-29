import * as vscode from "vscode";
import {
  API_MODELS,
  describeApiModel,
  describeWebModel,
  findApiModel,
  findWebModel,
  flattenTranscript,
  streamGeminiApi,
  streamGeminiWeb,
  WEB_MODELS,
  type ChatMessageLike,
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

export function getHl(): string | undefined {
  const hl = vscode.workspace
    .getConfiguration("geminiWeb")
    .get<string>("hl", "")
    .trim();
  return hl || undefined;
}

/** Flatten VS Code chat message parts into the core message shape. */
export function toChatMessages(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
): ChatMessageLike[] {
  return messages.map((message) => {
    const chunks: string[] = [];
    for (const part of message.content) {
      if (part instanceof vscode.LanguageModelTextPart) {
        chunks.push(part.value);
      } else if (part instanceof vscode.LanguageModelDataPart) {
        // The web protocol needs a separate upload flow; note it instead of
        // dropping the attachment silently.
        chunks.push(`[attached ${part.mimeType} image]`);
      }
    }
    const text = chunks.join("");
    if (message.role === vscode.LanguageModelChatMessageRole.Assistant) {
      return { role: "assistant", text };
    }
    return { role: "user", text };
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
        capabilities: { imageInput: false, toolCalling: false },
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
        capabilities: { imageInput: false, toolCalling: false },
      });
    }
    return models;
  }

  async provideLanguageModelChatResponse(
    model: vscode.LanguageModelChatInformation,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    _options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const abort = new AbortController();
    const cancellation = token.onCancellationRequested(() => abort.abort());

    // Thoughts are buffered and emitted as a collapsible block before the
    // first text delta, so reasoning never pollutes the answer body.
    let thoughts = "";
    let thoughtsEmitted = false;
    const emitThoughts = (): void => {
      if (thoughtsEmitted || !thoughts) return;
      thoughtsEmitted = true;
      progress.report(
        new vscode.LanguageModelTextPart(
          `<details>\n<summary>Gemini thinking</summary>\n\n${thoughts}\n\n</details>\n\n`,
        ),
      );
    };
    const callbacks = {
      onText: (delta: string) => {
        emitThoughts();
        progress.report(new vscode.LanguageModelTextPart(delta));
      },
      onThoughts: (delta: string) => {
        thoughts += delta;
      },
      signal: abort.signal,
    };

    try {
      await this.dispatch(model, messages, callbacks);
      emitThoughts();
    } catch (error) {
      if (abort.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      this.log(`Chat request failed: ${message}`);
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

  private async dispatch(
    model: vscode.LanguageModelChatInformation,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    callbacks: {
      onText: (delta: string) => void;
      onThoughts: (delta: string) => void;
      signal: AbortSignal;
    },
  ): Promise<void> {
    const chatMessages = toChatMessages(messages);
    const apiModel = findApiModel(model.id);
    if (apiModel) {
      const apiKey = await this.store.getApiKey();
      if (!apiKey) {
        throw new Error("No Gemini API key stored. Run “Gemini Web: Set Gemini API Key”.");
      }
      await streamGeminiApi({ apiKey, model: apiModel, messages: chatMessages, callbacks });
      return;
    }

    const webModel = findWebModel(model.id);
    if (!webModel) {
      throw new Error(`Unknown Gemini Web model: ${model.id}`);
    }
    const maxChars = vscode.workspace
      .getConfiguration("geminiWeb")
      .get<number>("maxTranscriptChars", 120_000);
    const prompt = flattenTranscript(chatMessages, maxChars);
    const hl = getHl();
    const transport = getTransport();

    if (transport === "relay" || (transport === "auto" && this.server.relayConnected)) {
      for await (const chunk of await this.server.runRelayJob({
        prompt,
        model: webModel,
        hl,
        signal: callbacks.signal,
      })) {
        if (chunk.thoughts) callbacks.onThoughts(chunk.thoughts);
        if (chunk.text) callbacks.onText(chunk.text);
      }
      return;
    }

    const cookies = await this.store.getCookies();
    if (!cookies) {
      throw new Error(
        "No Gemini web session. Run “Gemini Web: Sign in with Browser” and sync from the Chrome extension, or paste session cookies.",
      );
    }
    const freshTokens =
      (await this.store.tokensAgeMs()) < FRESH_TOKEN_MS
        ? await this.store.getTokens()
        : undefined;
    const result = await streamGeminiWeb({
      cookies,
      tokens: freshTokens?.at ? freshTokens : undefined,
      model: webModel,
      prompt,
      hl,
      callbacks,
    });
    await this.store.setTokens(result.tokens);
  }
}
