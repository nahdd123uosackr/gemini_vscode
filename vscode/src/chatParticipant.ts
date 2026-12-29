import * as vscode from "vscode";
import { resolveFeatureModelId } from "./provider.js";
import type { SessionStore } from "./store.js";
import type { LocalServer } from "./server.js";
import type { TerminalHistoryService } from "./terminalHistory.js";

export interface ParticipantDeps {
  store: SessionStore;
  server: LocalServer;
  log: (message: string) => void;
  terminal: TerminalHistoryService;
}

function toolResultToText(result: vscode.LanguageModelToolResult): string {
  const chunks: string[] = [];
  for (const part of result.content) {
    if (part instanceof vscode.LanguageModelTextPart) chunks.push(part.value);
    else if (part && typeof part === "object" && "value" in part) {
      const value = (part as { value: unknown }).value;
      chunks.push(typeof value === "string" ? value : JSON.stringify(value));
    }
  }
  return chunks.join("\n").slice(0, 20_000);
}

function availableTools(): vscode.LanguageModelChatTool[] {
  return vscode.lm.tools
    .filter((tool) => tool.name.startsWith("gemini_"))
    .slice(0, 24)
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
}

function activeCodeContext(): string {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return "";
  const document = editor.document;
  if (document.uri.scheme !== "file" && document.uri.scheme !== "untitled") return "";
  const rel = vscode.workspace.asRelativePath(document.uri, false) || "untitled";
  let code = "";
  if (!editor.selection.isEmpty) {
    code = document.getText(editor.selection);
  } else {
    const text = document.getText();
    code = text.length > 12_000 ? text.slice(0, 12_000) : text;
  }
  if (!code.trim()) return "";
  return `\n\nCurrent file: ${rel} (${document.languageId})\n\`\`\`${document.languageId}\n${code}\n\`\`\``;
}

async function pickModel(deps: ParticipantDeps): Promise<vscode.LanguageModelChat> {
  const id = await resolveFeatureModelId(deps.store, "editor.model");
  const models = await vscode.lm.selectChatModels({ vendor: "geminiweb", id });
  const model = models[0] ?? (await vscode.lm.selectChatModels({ vendor: "geminiweb" }))[0];
  if (!model) throw new Error("No Gemini Web model is available.");
  return model;
}

function buildPrompt(request: vscode.ChatRequest, deps: ParticipantDeps): string {
  const command = request.command;
  const prompt = request.prompt.trim();
  const code = activeCodeContext();
  if (command === "terminal") {
    const last = deps.terminal.last;
    if (!last) {
      return "The user asked to explain the last terminal command, but no shell-integrated terminal command has been captured yet. Say so briefly and suggest running a command in a VS Code terminal first.";
    }
    return [
      "Explain the last terminal command and its output. Mention the exit code and likely next step if it failed.",
      "",
      `Command: ${last.command}`,
      `Working directory: ${last.cwd ?? "(unknown)"}`,
      `Exit code: ${last.exitCode ?? "(unknown)"}`,
      "",
      "Output:",
      "```",
      last.output.slice(-16_000),
      "```",
    ].join("\n");
  }
  if (command === "explain") {
    return `Explain the following code clearly and concisely.${code ? "" : `\n\nUser note: ${prompt}`}\n${code}`;
  }
  if (command === "fix") {
    return `Fix bugs or problems in the following code. If workspace edit tools are available, stage the fix with the editing tool; otherwise show the corrected code and explain the changes.${code ? "" : `\n\nUser note: ${prompt}`}\n${code}`;
  }
  if (command === "doc") {
    return `Add concise documentation comments to the following code without changing its behavior. Use the editing tool to stage the change when available; otherwise show the documented code.${code ? "" : `\n\nUser note: ${prompt}`}\n${code}`;
  }
  if (command === "tests") {
    return `Write thorough unit tests for the following code using the project's likely test framework. Explain briefly how to run them and where to place them.${code ? "" : `\n\nUser note: ${prompt}`}\n${code}`;
  }
  return `${prompt || "Help with the current workspace."}${code ? `\n\nUse this editor context when helpful:${code}` : ""}`;
}

async function handleParticipantRequest(
  deps: ParticipantDeps,
  request: vscode.ChatRequest,
  _context: vscode.ChatContext,
  response: vscode.ChatResponseStream,
  token: vscode.CancellationToken,
): Promise<vscode.ChatResult> {
  let model: vscode.LanguageModelChat;
  try {
    model = await pickModel(deps);
  } catch (error) {
    response.markdown(
      `Gemini Web is not ready: ${error instanceof Error ? error.message : String(error)}`,
    );
    return {};
  }
  const prompt = buildPrompt(request, deps);
  const tools = availableTools();
  const messages: vscode.LanguageModelChatMessage[] = [vscode.LanguageModelChatMessage.User(prompt)];
  const maxRounds = 8;
  try {
    for (let round = 0; round < maxRounds; round += 1) {
      if (token.isCancellationRequested) break;
      const result = await model.sendRequest(
        messages,
        {
          tools,
          toolMode: vscode.LanguageModelChatToolMode.Auto,
          modelOptions: { geminiDisableExtraTools: true },
        },
        token,
      );
      let text = "";
      const calls: vscode.LanguageModelToolCallPart[] = [];
      for await (const part of result.stream) {
        if (part instanceof vscode.LanguageModelTextPart) {
          text += part.value;
          response.markdown(part.value);
        } else if (part instanceof vscode.LanguageModelToolCallPart) {
          calls.push(part);
        }
      }
      if (calls.length === 0) break;
      const parts: Array<vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart> = [];
      if (text.trim()) parts.push(new vscode.LanguageModelTextPart(text));
      parts.push(...calls);
      messages.push(vscode.LanguageModelChatMessage.Assistant(parts));
      for (const call of calls) {
        if (token.isCancellationRequested) break;
        let output: string;
        try {
          deps.log(`Participant tool call: ${call.name}`);
          const invoked = await vscode.lm.invokeTool(
            call.name,
            {
              input: call.input as object,
              toolInvocationToken: request.toolInvocationToken,
            },
            token,
          );
          output = toolResultToText(invoked);
        } catch (error) {
          output = `Tool failed: ${error instanceof Error ? error.message : String(error)}`;
        }
        messages.push(
          vscode.LanguageModelChatMessage.User([
            new vscode.LanguageModelToolResultPart(call.callId, [
              new vscode.LanguageModelTextPart(output),
            ]),
          ]),
        );
      }
    }
  } catch (error) {
    if (!token.isCancellationRequested) {
      response.markdown(
        `\n\nGemini Web error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return {};
}

export function registerChatParticipant(deps: ParticipantDeps): vscode.Disposable {
  const participant = vscode.chat.createChatParticipant(
    "gemini-web.assistant",
    (request, context, response, token) =>
      handleParticipantRequest(deps, request, context, response, token),
  );
  participant.iconPath = new vscode.ThemeIcon("sparkle") as unknown as vscode.Uri;
  return participant;
}
