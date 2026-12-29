// Vendored subset of vscode.proposed.chatSessionsProvider.d.ts (proposal
// "chatSessionsProvider", fetched from microsoft/vscode main). Only the
// members this extension uses are declared; runtime shapes must match the
// host implementation (see the Copilot built-in extension's usage).

declare module "vscode" {
	export enum ChatSessionStatus {
		Failed = 0,
		Completed = 1,
		InProgress = 2,
		NeedsInput = 3,
	}

	export interface ChatSessionItem {
		readonly resource: Uri;
		label: string;
		iconPath?: IconPath;
		description?: string | MarkdownString;
		badge?: string | MarkdownString;
		status?: ChatSessionStatus;
		tooltip?: string | MarkdownString;
		archived?: boolean;
		timing?: {
			readonly created: number;
			readonly lastRequestStarted?: number;
			readonly lastRequestEnded?: number;
			readonly startTime?: number;
			readonly endTime?: number;
		};
		changes?: readonly ChatSessionChangedFile[];
		metadata?: { readonly [key: string]: any };
	}

	export class ChatSessionChangedFile {
		readonly uri: Uri;
		readonly originalUri: Uri | undefined;
		readonly modifiedUri: Uri | undefined;
		insertions: number;
		deletions: number;
		constructor(uri: Uri, originalUri: Uri | undefined, modifiedUri: Uri | undefined, insertions: number, deletions: number);
	}

	export interface ChatSessionInputState {
		readonly [key: string]: unknown;
	}

	export type ChatSessionItemControllerRefreshHandler = (token: CancellationToken) => Thenable<void>;

	export interface ChatSessionItemControllerNewItemHandlerContext {
		readonly request: {
			readonly prompt: string;
			readonly command?: string;
		};
		readonly inputState: ChatSessionInputState;
	}

	export type ChatSessionItemControllerNewItemHandler = (
		context: ChatSessionItemControllerNewItemHandlerContext,
		token: CancellationToken,
	) => Thenable<ChatSessionItem>;

	export interface ChatSessionItemCollection extends Iterable<readonly [id: Uri, chatSessionItem: ChatSessionItem]> {
		readonly size: number;
		replace(items: readonly ChatSessionItem[]): void;
		add(item: ChatSessionItem): void;
		delete(resource: Uri): void;
		get(resource: Uri): ChatSessionItem | undefined;
	}

	export interface ChatSessionItemController {
		readonly id: string;
		dispose(): void;
		readonly items: ChatSessionItemCollection;
		createChatSessionItem(resource: Uri, label: string): ChatSessionItem;
		readonly refreshHandler: ChatSessionItemControllerRefreshHandler;
		readonly onDidChangeChatSessionItemState: Event<ChatSessionItem>;
		newChatSessionItemHandler?: ChatSessionItemControllerNewItemHandler;
		resolveChatSessionItem?: (item: ChatSessionItem, token: CancellationToken) => Thenable<void>;
		createChatSessionInputState(groups: readonly unknown[]): ChatSessionInputState;
	}

	export class ChatRequestTurn2 {
		readonly prompt: string;
		readonly command?: string;
		readonly references: ChatPromptReference[];
		readonly participant: string;
		readonly toolReferences: readonly ChatLanguageModelToolReference[];
		isRequestHidden?: boolean;
		constructor(
			prompt: string,
			command: string | undefined,
			references: ChatPromptReference[],
			participant: string,
			toolReferences: readonly ChatLanguageModelToolReference[],
			...rest: unknown[]
		);
	}

	export class ChatResponseTurn2 {
		readonly response: ReadonlyArray<ChatResponseMarkdownPart>;
		readonly result: ChatResult;
		readonly participant: string;
		constructor(
			response: ReadonlyArray<ChatResponseMarkdownPart>,
			result: ChatResult,
			participant: string,
		);
	}

	export interface ChatSession {
		readonly title?: string;
		readonly history: ReadonlyArray<ChatRequestTurn2 | ChatResponseTurn2>;
		readonly options?: Record<string, string>;
		readonly activeResponseCallback?: (
			stream: ChatResponseStream,
			token: CancellationToken,
		) => Thenable<void>;
		readonly requestHandler: ChatRequestHandler | undefined;
	}

	export interface ChatSessionContentProvider {
		provideChatSessionContent(
			resource: Uri,
			token: CancellationToken,
			context: { readonly inputState: ChatSessionInputState },
		): Thenable<ChatSession> | ChatSession;
	}

	export interface ChatSessionCapabilities {
		supportsInterruptions?: boolean;
	}

	export namespace chat {
		export function createChatSessionItemController(
			chatSessionType: string,
			refreshHandler: ChatSessionItemControllerRefreshHandler,
		): ChatSessionItemController;

		export function registerChatSessionContentProvider(
			scheme: string,
			provider: ChatSessionContentProvider,
			defaultChatParticipant: ChatParticipant,
			capabilities?: ChatSessionCapabilities,
		): Disposable;
	}
}
