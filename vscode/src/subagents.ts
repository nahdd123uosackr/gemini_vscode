import * as vscode from "vscode";
import { resolveFeatureModelId } from "./provider.js";
import type { SessionStore } from "./store.js";
import type { LocalServer } from "./server.js";

export interface SubagentTask {
  task: string;
  label?: string;
}

export interface SubagentResult {
  label: string;
  summary: string;
  steps: number;
  error?: string;
}

export interface SubagentDeps {
  store: SessionStore;
  server: LocalServer;
  log: (message: string) => void;
}

const READ_ONLY_TOOLS = new Set([
  "gemini_list_files",
  "gemini_search_text",
  "gemini_read_file",
  "gemini_get_diagnostics",
  "gemini_git_info",
  "gemini_search_project",
  "gemini_project_map",
  "gemini_last_terminal_command",
  "gemini_web_search",
]);

function toolResultToText(result: vscode.LanguageModelToolResult): string {
  const chunks: string[] = [];
  for (const part of result.content) {
    if (part instanceof vscode.LanguageModelTextPart) chunks.push(part.value);
    else if (part && typeof part === "object" && "value" in part) {
      const value = (part as { value: unknown }).value;
      chunks.push(typeof value === "string" ? value : JSON.stringify(value));
    } else {
      try {
        chunks.push(JSON.stringify(part));
      } catch {
        chunks.push(String(part));
      }
    }
  }
  return chunks.join("\n").slice(0, 20_000);
}

function availableTools(): vscode.LanguageModelChatTool[] {
  return vscode.lm.tools
    .filter(
      (tool) =>
        tool.name.startsWith("gemini_") && tool.name !== "gemini_spawn_agents",
    )
    .slice(0, 20)
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
}

/** Shared lock that serialises tools with side effects across sub-agents. */
function createSerialiser(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<void> = Promise.resolve();
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

async function runOne(
  task: SubagentTask,
  deps: SubagentDeps,
  model: vscode.LanguageModelChat,
  options: {
    maxSteps: number;
    maxDurationMs: number;
    tools: vscode.LanguageModelChatTool[];
    serialise: <T>(fn: () => Promise<T>) => Promise<T>;
    parentToken: vscode.CancellationToken;
    toolInvocationToken: vscode.ChatParticipantToolToken | undefined;
  },
): Promise<SubagentResult> {
  const label = (task.label?.trim() || task.task.replace(/\s+/g, " ").slice(0, 60)).slice(0, 80);
  const cts = new vscode.CancellationTokenSource();
  const parentSub = options.parentToken.onCancellationRequested(() => cts.cancel());
  let timedOut = false;
  const timer =
    options.maxDurationMs > 0
      ? setTimeout(() => {
          timedOut = true;
          cts.cancel();
        }, options.maxDurationMs)
      : undefined;
  let steps = 0;
  try {
    const messages: vscode.LanguageModelChatMessage[] = [
      vscode.LanguageModelChatMessage.User(
        [
          "You are a focused sub-agent working in the user's workspace.",
          "Work only on the task below, use the available workspace tools when needed, and finish with a concise summary of what you found or changed.",
          "File edits go to the user's Keep/Undo review; commands and commits ask the user to confirm. Report anything left for review.",
          "Do not ask the user questions; make reasonable decisions and report anything left for review.",
          "",
          "Task:",
          task.task,
        ].join("\n"),
      ),
    ];
    let finalText = "";
    for (let round = 0; round < options.maxSteps; round += 1) {
      if (cts.token.isCancellationRequested) break;
      const response = await model.sendRequest(
        messages,
        {
          tools: options.tools,
          toolMode: vscode.LanguageModelChatToolMode.Auto,
          modelOptions: { geminiDisableExtraTools: true, geminiSkipProjectContext: true },
        },
        cts.token,
      );
      let text = "";
      const calls: vscode.LanguageModelToolCallPart[] = [];
      for await (const part of response.stream) {
        if (part instanceof vscode.LanguageModelTextPart) text += part.value;
        else if (part instanceof vscode.LanguageModelToolCallPart) calls.push(part);
      }
      if (calls.length === 0) {
        finalText = text.trim();
        break;
      }
      const assistantParts: Array<vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart> = [];
      if (text.trim()) assistantParts.push(new vscode.LanguageModelTextPart(text));
      assistantParts.push(...calls);
      messages.push(vscode.LanguageModelChatMessage.Assistant(assistantParts));
      let reachedLimit = false;
      for (const call of calls) {
        if (steps >= options.maxSteps) {
          reachedLimit = true;
          break;
        }
        steps += 1;
        const invoke = async (): Promise<string> => {
          if (cts.token.isCancellationRequested) throw new Error("cancelled");
          deps.log(`Sub-agent ${label}: tool ${call.name}`);
          const result = await vscode.lm.invokeTool(
            call.name,
            {
              input: call.input as object,
              toolInvocationToken: options.toolInvocationToken,
            },
            cts.token,
          );
          return toolResultToText(result);
        };
        let resultText: string;
        try {
          resultText = READ_ONLY_TOOLS.has(call.name)
            ? await invoke()
            : await options.serialise(invoke);
        } catch (error) {
          resultText = `Tool failed: ${error instanceof Error ? error.message : String(error)}`;
        }
        messages.push(
          vscode.LanguageModelChatMessage.User([
            new vscode.LanguageModelToolResultPart(call.callId, [
              new vscode.LanguageModelTextPart(resultText),
            ]),
          ]),
        );
      }
      if (reachedLimit) {
        finalText = text.trim() || "(step limit reached before a final summary)";
        break;
      }
      if (round === options.maxSteps - 1) {
        finalText = text.trim() || "(step limit reached before a final summary)";
      }
    }
    return {
      label,
      summary: finalText || (cts.token.isCancellationRequested ? (timedOut ? `Timed out after ${Math.round(options.maxDurationMs / 60_000)} minute(s).` : "Cancelled.") : "(no summary)"),
      steps,
      ...(timedOut ? { error: "timeout" } : {}),
    };
  } catch (error) {
    if (cts.token.isCancellationRequested) {
      return {
        label,
        summary: timedOut
          ? `Sub-agent timed out after ${Math.round(options.maxDurationMs / 60_000)} minute(s).`
          : "Sub-agent cancelled.",
        steps,
        ...(timedOut ? { error: "timeout" } : {}),
      };
    }
    return {
      label,
      summary: `Sub-agent failed after ${steps} tool call(s): ${error instanceof Error ? error.message : String(error)}`,
      steps,
      error: "failed",
    };
  } finally {
    if (timer) clearTimeout(timer);
    parentSub.dispose();
    cts.dispose();
  }
}

/** Run bounded sub-agent tasks in parallel, returning one summary per task. */
export async function runSubagents(
  tasks: readonly SubagentTask[],
  deps: SubagentDeps,
  parentToken: vscode.CancellationToken,
  toolInvocationToken?: vscode.ChatParticipantToolToken,
): Promise<SubagentResult[]> {
  if (tasks.length === 0) return [];
  const config = vscode.workspace.getConfiguration("geminiWeb");
  const maxConcurrent = Math.max(1, Math.min(config.get<number>("subagents.maxConcurrent", 3), 6));
  const maxSteps = Math.max(1, Math.min(config.get<number>("subagents.maxSteps", 6), 20));
  const minutes = config.get<number>("chat.maxDurationMinutes", 8);
  const maxDurationMs = minutes > 0 ? Math.min(minutes, 60) * 60_000 : 0;
  const modelId = await resolveFeatureModelId(deps.store, "subagents.model");
  const models = await vscode.lm.selectChatModels({ vendor: "geminiweb", id: modelId });
  const model = models[0] ?? (await vscode.lm.selectChatModels({ vendor: "geminiweb" }))[0];
  if (!model) throw new Error("No Gemini model is available for sub-agents.");
  const tools = availableTools();
  const serialise = createSerialiser();
  const results: SubagentResult[] = new Array(tasks.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(maxConcurrent, tasks.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= tasks.length) return;
      const task = tasks[index]!;
      deps.log(`Sub-agent started: ${task.label || task.task.slice(0, 60)}`);
      results[index] = await runOne(task, deps, model, {
        maxSteps,
        maxDurationMs,
        tools,
        serialise,
        parentToken,
        toolInvocationToken,
      });
      deps.log(`Sub-agent finished: ${results[index]!.label} (${results[index]!.steps} step(s))`);
    }
  });
  await Promise.all(workers);
  return results;
}
