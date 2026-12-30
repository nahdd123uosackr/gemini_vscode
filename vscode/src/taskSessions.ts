import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { findApiModel, findWebModel, type ChatMessageLike } from "@gemini-vscode/core";
import { runGeminiTurn } from "./provider.js";
import type { LocalServer } from "./server.js";
import type { SessionStore } from "./store.js";
import type { ContextUsageInput } from "./usage.js";

/**
 * Task sessions (chatSessionsProvider proposal): resumable Gemini Web
 * conversations listed in the Chat sessions view, backed by ordinary
 * flattened-transcript turns. v1 is text-only: no tool calling inside a
 * task session, and the per-session model is fixed at creation time.
 */

export const TASK_SESSION_TYPE = "gemini-web";
export const TASK_SESSION_SCHEME = "gemini-web-task";
const PARTICIPANT_ID = "gemini-web.task";
const STORAGE_KEY = "geminiWeb.taskSessions.v1";
const DEFAULT_MODEL_ID = "gemini-auto";
const MAX_SESSIONS = 50;
const MAX_TURNS_PER_SESSION = 60;
const MAX_TURN_CHARS = 100_000;

export interface TaskTurn {
  role: "user" | "assistant";
  text: string;
  thoughts?: string;
}

export interface TaskSessionMeta {
  id: string;
  title: string;
  modelId: string;
  cid?: string;
  rid?: string;
  createdAt: number;
  updatedAt: number;
  lastRequestStarted?: number;
  lastRequestEnded?: number;
  archived?: boolean;
  turns: TaskTurn[];
}

interface StateStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void>;
}

export function sessionResource(id: string): vscode.Uri {
  return vscode.Uri.from({ scheme: TASK_SESSION_SCHEME, path: `/${encodeURIComponent(id)}` });
}

export function idFromResource(resource: vscode.Uri): string {
  return decodeURIComponent(resource.path.replace(/^\/+/, ""));
}

function titleFromPrompt(prompt: string): string {
  const firstLine = prompt.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  const title = firstLine.replace(/\s+/g, " ");
  return title ? title.slice(0, 60) : "New Gemini task";
}

function validModelId(modelId: string | undefined): string {
  return modelId && (findWebModel(modelId) || findApiModel(modelId))
    ? modelId
    : DEFAULT_MODEL_ID;
}

function capTurns(turns: TaskTurn[]): TaskTurn[] {
  return turns.slice(-MAX_TURNS_PER_SESSION).map((turn) => ({
    role: turn.role,
    text: turn.text.slice(0, MAX_TURN_CHARS),
    ...(turn.thoughts ? { thoughts: turn.thoughts.slice(0, MAX_TURN_CHARS) } : {}),
  }));
}

export class TaskSessionStore {
  private cache: Map<string, TaskSessionMeta> | undefined;

  constructor(private readonly state: StateStore) {}

  private load(): Map<string, TaskSessionMeta> {
    if (!this.cache) {
      const stored = this.state.get<TaskSessionMeta[]>(STORAGE_KEY) ?? [];
      this.cache = new Map(stored.map((meta) => [meta.id, meta]));
    }
    return this.cache;
  }

  private async save(): Promise<void> {
    const all = [...this.load().values()].sort((a, b) => b.updatedAt - a.updatedAt);
    const kept = all.slice(0, MAX_SESSIONS);
    this.cache = new Map(kept.map((meta) => [meta.id, meta]));
    await this.state.update(STORAGE_KEY, kept);
  }

  list(): TaskSessionMeta[] {
    return [...this.load().values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): TaskSessionMeta | undefined {
    return this.load().get(id);
  }

  async create(title: string, modelId = DEFAULT_MODEL_ID): Promise<TaskSessionMeta> {
    const now = Date.now();
    const meta: TaskSessionMeta = {
      id: randomUUID(),
      title,
      modelId: validModelId(modelId),
      createdAt: now,
      updatedAt: now,
      turns: [],
    };
    this.load().set(meta.id, meta);
    await this.save();
    return meta;
  }

  async put(meta: TaskSessionMeta): Promise<void> {
    meta.modelId = validModelId(meta.modelId);
    meta.turns = capTurns(meta.turns);
    meta.updatedAt = Date.now();
    this.load().set(meta.id, meta);
    await this.save();
  }

  async getOrCreate(id: string, title: string): Promise<TaskSessionMeta> {
    const existing = this.get(id);
    if (existing) return existing;
    const now = Date.now();
    const meta: TaskSessionMeta = {
      id,
      title,
      modelId: DEFAULT_MODEL_ID,
      createdAt: now,
      updatedAt: now,
      turns: [],
    };
    this.load().set(id, meta);
    await this.save();
    return meta;
  }

  async remove(id: string): Promise<void> {
    this.load().delete(id);
    await this.save();
  }
}

type LogFn = (message: string) => void;

export class GeminiTaskSessions implements vscode.Disposable {
  private readonly store: TaskSessionStore;
  private controller: vscode.ChatSessionItemController | undefined;
  private participant: vscode.ChatParticipant | undefined;
  private disposables: vscode.Disposable[] = [];

  constructor(
    private readonly deps: {
      sessionStore: SessionStore;
      server: LocalServer;
      onContextUsage?: (usage: ContextUsageInput) => void;
    },
    state: StateStore,
    private readonly log: LogFn,
  ) {
    this.store = new TaskSessionStore(state);
  }

  /** Returns false when this VS Code build lacks the proposed API. */
  register(): boolean {
    const chat = vscode.chat as unknown as Record<string, unknown> | undefined;
    const vscodeAny = vscode as unknown as Record<string, unknown>;
    if (
      typeof chat?.createChatSessionItemController !== "function" ||
      typeof chat?.registerChatSessionContentProvider !== "function" ||
      typeof vscodeAny.ChatRequestTurn2 !== "function" ||
      typeof vscodeAny.ChatResponseTurn2 !== "function"
    ) {
      return false;
    }
    try {
      const controller = vscode.chat.createChatSessionItemController(
        TASK_SESSION_TYPE,
        async () => {
          this.refreshItems();
        },
      );
      this.controller = controller;
      controller.newChatSessionItemHandler = async (context, token) => {
        if (token.isCancellationRequested) {
          throw new vscode.CancellationError();
        }
        const meta = await this.store.create(titleFromPrompt(context.request.prompt));
        this.log(`task session created: ${meta.id} (${meta.modelId})`);
        return this.toItem(meta, vscode.ChatSessionStatus.InProgress);
      };
      this.disposables.push(
        controller.onDidChangeChatSessionItemState(async (item) => {
          const meta = this.store.get(idFromResource(item.resource));
          if (meta && meta.archived !== item.archived) {
            meta.archived = item.archived;
            await this.store.put(meta);
          }
        }),
      );
      this.participant = vscode.chat.createChatParticipant(PARTICIPANT_ID, async () => {});
      const provider: vscode.ChatSessionContentProvider = {
        provideChatSessionContent: (resource) => this.provideContent(resource),
      };
      this.disposables.push(
        vscode.chat.registerChatSessionContentProvider(
          TASK_SESSION_SCHEME,
          provider,
          this.participant,
        ),
      );
      this.refreshItems();
      return true;
    } catch (error) {
      this.log(
        `task sessions unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.dispose();
      return false;
    }
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
    this.participant?.dispose();
    this.participant = undefined;
    this.controller?.dispose();
    this.controller = undefined;
  }

  private refreshItems(): void {
    if (!this.controller) return;
    this.controller.items.replace(this.store.list().map((meta) => this.toItem(meta)));
  }

  private toItem(
    meta: TaskSessionMeta,
    status?: vscode.ChatSessionStatus,
  ): vscode.ChatSessionItem {
    const item = this.controller!.createChatSessionItem(sessionResource(meta.id), meta.title);
    item.description = meta.modelId;
    item.iconPath = new vscode.ThemeIcon("sparkle");
    item.status = status;
    item.archived = meta.archived;
    item.timing = {
      created: meta.createdAt,
      lastRequestStarted: meta.lastRequestStarted,
      lastRequestEnded: meta.lastRequestEnded,
    };
    item.metadata = { modelId: meta.modelId };
    return item;
  }

  private upsertItem(meta: TaskSessionMeta, status?: vscode.ChatSessionStatus): void {
    this.controller?.items.add(this.toItem(meta, status));
  }

  private provideContent(resource: vscode.Uri): vscode.ChatSession {
    const id = idFromResource(resource);
    const meta = this.store.get(id);
    const history: Array<vscode.ChatRequestTurn2 | vscode.ChatResponseTurn2> = [];
    const RequestTurn = vscode.ChatRequestTurn2!;
    const ResponseTurn = vscode.ChatResponseTurn2!;
    for (const turn of meta?.turns ?? []) {
      if (turn.role === "user") {
        history.push(new RequestTurn(turn.text, undefined, [], PARTICIPANT_ID, []));
      } else {
        const body = turn.thoughts
          ? `<details><summary>Thinking</summary>\n\n${turn.thoughts}\n\n</details>\n\n${turn.text}`
          : turn.text;
        history.push(
          new ResponseTurn([new vscode.ChatResponseMarkdownPart(body)], {}, PARTICIPANT_ID),
        );
      }
    }
    return {
      title: meta?.title,
      history,
      requestHandler: (request, _context, stream, token) =>
        this.handleRequest(id, request.prompt, stream, token),
    };
  }

  private async handleRequest(
    id: string,
    userText: string,
    stream: vscode.ChatResponseStream,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const meta = await this.store.getOrCreate(id, titleFromPrompt(userText));
    const priorTurns: ChatMessageLike[] = meta.turns.map((turn) => ({
      role: turn.role,
      text: turn.text,
    }));
    const messages: ChatMessageLike[] = [...priorTurns, { role: "user", text: userText }];

    const abort = new AbortController();
    const cancellation = token.onCancellationRequested(() => abort.abort());
    meta.lastRequestStarted = Date.now();
    await this.store.put(meta);
    this.upsertItem(meta, vscode.ChatSessionStatus.InProgress);

    let text = "";
    let thoughts = "";
    let thoughtsEmitted = false;
    const emitThoughts = (): void => {
      if (!thoughtsEmitted && thoughts) {
        thoughtsEmitted = true;
        stream.markdown(`<details><summary>Thinking</summary>\n\n${thoughts}\n\n</details>\n\n`);
      }
    };

    try {
      const outcome = await runGeminiTurn(
        { store: this.deps.sessionStore, server: this.deps.server },
        validModelId(meta.modelId),
        messages,
        {
          onText: (delta) => {
            emitThoughts();
            text += delta;
            stream.markdown(delta);
          },
          onThoughts: (delta) => {
            thoughts += delta;
          },
          onLog: (message) => this.log(`task ${id}: ${message}`),
          signal: abort.signal,
        },
        undefined,
        {
          onContext: (usage) => this.deps.onContextUsage?.(usage),
        },
      );
      emitThoughts();
      meta.cid = outcome.cid ?? meta.cid;
      meta.rid = outcome.rid ?? meta.rid;
      if (!text && !thoughts) {
        stream.markdown(
          "> ⚠️ Gemini returned an empty response. The web session may have hit the " +
            "free-tier limit for this model, or the prompt exceeded its context window.",
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`task session ${id} failed: ${message}`);
      if (!abort.signal.aborted) {
        emitThoughts();
        stream.markdown(`\n\n> ⚠️ ${message}`);
      }
    } finally {
      cancellation.dispose();
    }

    meta.turns.push({ role: "user", text: userText });
    if (text) {
      meta.turns.push({
        role: "assistant",
        text,
        ...(thoughts ? { thoughts } : {}),
      });
    }
    if (meta.title === "New Gemini task") {
      meta.title = titleFromPrompt(userText);
    }
    meta.lastRequestEnded = Date.now();
    await this.store.put(meta);
    this.upsertItem(
      meta,
      abort.signal.aborted ? undefined : vscode.ChatSessionStatus.Completed,
    );
  }
}
