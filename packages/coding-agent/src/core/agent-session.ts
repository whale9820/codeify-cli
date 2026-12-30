/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
	Agent,
	AgentEvent,
	AgentMessage,
	AgentState,
	AgentTool,
	PrepareNextTurnContext,
	ThinkingLevel,
} from "codeify-agent-core";
import {
	buildCitationSources,
	contentText,
	isMalformedJsonError,
	MAX_ASSISTANT_RETRIES,
	NETWORK_UNSTABLE_ERROR_MESSAGE,
	renderInlineCitations,
	resolveAssistantRetryLimit,
} from "codeify-ai";
import type {
	AssistantMessage,
	AuthResult,
	ImageContent,
	Model,
	ProviderHeaders,
	TextContent,
	Usage,
} from "codeify-ai/compat";
import {
	clampThinkingLevel,
	cleanupSessionResources,
	getSupportedThinkingLevels,
	isContextOverflow,
	isRetryableAssistantError,
	modelsAreEqual,
	type RetryCallbacks,
	resetApiProviders,
	streamSimple,
} from "codeify-ai/compat";
import { getThemeByName, theme } from "../modes/interactive/theme/theme.ts";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { resolvePath } from "../utils/paths.ts";
import { sleep } from "../utils/sleep.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import { type BackgroundTask, BackgroundTaskManager, buildCompletionMessage } from "./background-tasks.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import {
	type CompactionResult,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	estimateContextTokens,
	estimateTokens,
	generateBranchSummary,
	prepareCompaction,
	shouldCompact,
} from "./compaction/index.ts";
import { DEFAULT_THINKING_LEVEL } from "./defaults.ts";
import { exportSessionToHtml, type ToolHtmlRenderer } from "./export-html/index.ts";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.ts";
import {
	type ExtensionCommandContextActions,
	type ExtensionError,
	type ExtensionMode,
	ExtensionRunner,
	type ExtensionUIContext,
	emitSessionShutdownEvent,
	type InputSource,
	type SessionStartEvent,
	wrapRegisteredTools,
} from "./extensions/index.ts";
import { createGoal, type Goal } from "./goal.ts";
import type { BashExecutionMessage, CustomMessage } from "./messages.ts";
import { ModelRegistry } from "./model-registry.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import { expandPromptTemplate, type PromptTemplate } from "./prompt-templates.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import type { BranchSummaryEntry, SessionEntry, SessionManager } from "./session-manager.ts";
import { CURRENT_SESSION_VERSION, getLatestCompactionEntry, type SessionHeader } from "./session-manager.ts";
import type { SettingsManager } from "./settings-manager.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";
import { createSyntheticSourceInfo, type SourceInfo } from "./source-info.ts";
import { SshManager } from "./ssh-manager.ts";
import { type BuildSystemPromptOptions, buildSystemPrompt } from "./system-prompt.ts";
import { hasTextToolCall } from "./text-tool-call.ts";
import { BackgroundOutputPollGuard, createBackgroundTaskToolDefinition } from "./tools/background-task.ts";
import { type BashBackgroundHost, type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createBrowserToolDefinition } from "./tools/browser.ts";
import { BrowserBridge } from "./tools/browser-bridge.ts";
import { createCodeifyModelToolDefinition } from "./tools/codeify-model.ts";
import { type ContextUsageSnapshot, createContextUsageToolDefinition } from "./tools/context-usage.ts";
import { createUpdateGoalToolDefinition } from "./tools/goal.ts";
import { createAllToolDefinitions } from "./tools/index.ts";
import { createRequestUserInputToolDefinition } from "./tools/request-user-input.ts";
import { createSshManageToolDefinition, createSshToolDefinition } from "./tools/ssh.ts";
import { createToolDefinitionFromAgentTool, wrapToolDefinition } from "./tools/tool-definition-wrapper.ts";
import { defineTool, type ToolDefinition, type ToolExecutionContext, type ToolInfo } from "./tools/types.ts";
import { addUsageToTotals, createUsageTotals } from "./usage-totals.ts";
import { UserInputManager, type UserInputRequest } from "./user-input.ts";

// ============================================================================
// Skill Block Parsing
// ============================================================================

/** Parsed skill block from a user message */
export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

function parseOutputTokenLimit(errorMessage: string | undefined): number | undefined {
	const match = errorMessage?.match(/Output token limit must be between\s+1\s+and\s+(\d+)/iu);
	const limit = match ? Number(match[1]) : undefined;
	return typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
}

/**
 * Parse a skill block from message text.
 * Returns null if the text doesn't contain a skill block.
 */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
	if (!match) return null;
	return {
		name: match[1],
		location: match[2],
		content: match[3],
		userMessage: match[4]?.trim() || undefined,
	};
}

/** Session-specific events that extend the core AgentEvent */
export type AgentSessionEvent =
	| Exclude<AgentEvent, { type: "agent_end" }>
	| {
			type: "agent_end";
			messages: AgentMessage[];
			willRetry: boolean;
	  }
	| { type: "agent_settled" }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| { type: "compaction_requested"; rationale: string }
	| { type: "goal_updated"; goal: Goal | undefined }
	| { type: "background_tasks_updated" }
	| { type: "user_input_requested"; request: UserInputRequest }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| { type: "summarization_retry_finished" };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

// ============================================================================
// Types
// ============================================================================

function withoutDeletedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}

export interface AgentSessionConfig {
	agentDir?: string;
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for skills, prompts, themes, context files, and system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/** Optional allowlist of tool names. When provided, only these tool names are exposed. */
	allowedToolNames?: string[];
	/** Optional denylist of tool names. When provided, these tool names are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	mode?: ExtensionMode;
	commandContextActions?: ExtensionCommandContextActions;
	shutdownHandler?: () => void;
	onError?: (error: ExtensionError) => void;
	sessionStartReason?: SessionStartEvent["reason"];
	previousSessionFile?: string;
}

/** Options for AgentSession.prompt() */
export interface PromptOptions {
	/** Whether to expand file-based prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Source of the input for extension input events (default: "interactive") */
	source?: InputSource;
	/** Internal hook used by RPC mode to observe prompt preflight acceptance or rejection. */
	preflightResult?: (success: boolean) => void;
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

export interface ContextUsage {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}

interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

function estimateMessagesTokens(messages: AgentMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

// ============================================================================
// Constants
// ============================================================================

/** Standard thinking levels */
const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high"];

// ============================================================================
// AgentSession Class
// ============================================================================

export class AgentSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	// Event subscription state
	private _unsubscribeAgent?: () => void;
	private _eventListeners: AgentSessionEventListener[] = [];
	private _isAgentRunActive = false;
	private _abortRequested = false;
	private _wakeTaskWaiter: (() => void) | undefined;
	private _deliveringBackgroundWaitInput = false;
	private _idleWaitPromise: Promise<void> | undefined;
	private _resolveIdleWait: (() => void) | undefined;

	/** Tracks pending steering messages for UI display. Removed when delivered. */
	private _steeringMessages: string[] = [];
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	private _followUpMessages: string[] = [];
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: CustomMessage[] = [];

	// Compaction state
	private _compactionAbortController: AbortController | undefined = undefined;
	private _autoCompactionAbortController: AbortController | undefined = undefined;
	private _overflowRecoveryAttempted = false;
	// Set when the model asks the user to approve compaction. Consumed by the host after the
	// turn settles, since compaction aborts the agent and cannot run inside a tool call.
	private _pendingCompactionRequest: string | undefined = undefined;
	private _goal: Goal | undefined = undefined;
	/** Foreground bash commands that can still be moved to the background. */
	private _foregroundCommands = new Set<() => void>();
	private _pendingBackgroundTaskNotifications = new Set<string>();
	private _userInput = new UserInputManager();
	private _userInputEnabled = false;
	private _backgroundTasks = new BackgroundTaskManager(
		(task) => this._reportBackgroundTask(task),
		() => this._emit({ type: "background_tasks_updated" }),
	);
	private _backgroundTaskOutputPollGuard = new BackgroundOutputPollGuard();

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;
	private _sessionOutputTokenCap: number | undefined;
	private readonly _outputTokenOverrides = new Map<string, { value: number; original: number }>();
	private _textToolRecoveryAttempts = 0;
	private _textToolRecoveryCandidates = new Set<string>();

	// Bash execution state
	private _bashAbortController: AbortController | undefined = undefined;
	private _pendingBashMessages: BashExecutionMessage[] = [];

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private _cwd: string;
	private _initialActiveToolNames?: string[];
	private _browserBridge = new BrowserBridge();
	private _sshManager: SshManager;
	private _allowedToolNames?: Set<string>;
	private _excludedToolNames?: Set<string>;
	private _baseToolsOverride?: Record<string, AgentTool>;

	private _modelRuntime: ModelRuntime;
	private _modelRegistry: ModelRegistry;
	private _extensionRunner: ExtensionRunner | undefined;
	private _extensionBindings: ExtensionBindings | undefined;
	private _unsubscribeExtensionError: (() => void) | undefined;

	// Tool registry
	private _toolRegistry: Map<string, AgentTool> = new Map();
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();

	// Base system prompt used to apply fresh appends each turn
	private _baseSystemPrompt = "";
	private _baseSystemPromptOptions!: BuildSystemPromptOptions;

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.sessionManager = config.sessionManager;
		this.settingsManager = config.settingsManager;
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._modelRuntime = config.modelRuntime;
		this._modelRegistry = new ModelRegistry(config.modelRuntime);
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._allowedToolNames = config.allowedToolNames ? new Set(config.allowedToolNames) : undefined;
		this._excludedToolNames = config.excludedToolNames ? new Set(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sshManager = new SshManager(config.agentDir);

		// Always subscribe to agent events for internal handling
		// (session persistence, auto-compaction, retry logic)
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installAgentNextTurnRefresh();

		this._buildRuntime({ activeToolNames: this._initialActiveToolNames });
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	get modelRegistry(): ModelRegistry {
		return this._modelRegistry;
	}

	get extensionRunner(): ExtensionRunner | undefined {
		return this._extensionRunner;
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		this._extensionBindings = { ...bindings };
		this._applyExtensionBindings(bindings);
		if (this._extensionRunner) {
			await this._extensionRunner.emit({
				type: "session_start",
				reason: bindings.sessionStartReason ?? "startup",
				previousSessionFile: bindings.previousSessionFile,
			});
			const discovered = await this._extensionRunner.emitResourcesDiscover(this._cwd, "startup");
			this._applyDiscoveredResources(discovered);
		}
	}

	private _applyExtensionBindings(bindings: ExtensionBindings): void {
		const runner = this._extensionRunner;
		if (!runner) return;
		this._unsubscribeExtensionError?.();
		this._unsubscribeExtensionError = bindings.onError ? runner.onError(bindings.onError) : undefined;
		runner.setUIContext(bindings.uiContext, bindings.mode ?? "print");
		runner.bindCommandContext(bindings.commandContextActions);
	}

	private _applyDiscoveredResources(discovered: {
		skillPaths: Array<{ path: string; extensionPath: string }>;
		promptPaths: Array<{ path: string; extensionPath: string }>;
		themePaths: Array<{ path: string; extensionPath: string }>;
	}): void {
		if (
			discovered.skillPaths.length === 0 &&
			discovered.promptPaths.length === 0 &&
			discovered.themePaths.length === 0
		) {
			return;
		}
		this._resourceLoader.extendResources?.({
			skillPaths: discovered.skillPaths.map((entry) => ({
				path: entry.path,
				metadata: { source: entry.extensionPath, scope: "temporary", origin: "top-level" },
			})),
			promptPaths: discovered.promptPaths.map((entry) => ({
				path: entry.path,
				metadata: { source: entry.extensionPath, scope: "temporary", origin: "top-level" },
			})),
			themePaths: discovered.themePaths.map((entry) => ({
				path: entry.path,
				metadata: { source: entry.extensionPath, scope: "temporary", origin: "top-level" },
			})),
		});
		this._baseSystemPrompt = this._rebuildSystemPrompt(this.getActiveToolNames());
		this.agent.state.systemPrompt = this._baseSystemPrompt;
	}

	getSlashCommands(): SlashCommandInfo[] {
		const commands: SlashCommandInfo[] = [];
		for (const cmd of this._extensionRunner?.getRegisteredCommands() ?? []) {
			commands.push({
				name: cmd.invocationName,
				description: cmd.description,
				source: "extension",
				sourceInfo: cmd.sourceInfo,
			});
		}
		for (const prompt of this.promptTemplates) {
			commands.push({
				name: prompt.name,
				description: prompt.description,
				source: "prompt",
				sourceInfo: prompt.sourceInfo,
			});
		}
		if (this.settingsManager.getEnableSkillCommands()) {
			for (const skill of this.resourceLoader.getSkills().skills) {
				commands.push({
					name: `skill:${skill.name}`,
					description: skill.description,
					source: "skill",
					sourceInfo: skill.sourceInfo,
				});
			}
		}
		return commands;
	}

	private async _getRequiredRequestAuth(model: Model<any>): Promise<{
		apiKey: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model);
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result?.auth.apiKey) {
			return {
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	private async _getSummarizationRequestAuth(model: Model<any>): Promise<{
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		if (this.agent.streamFunction === streamSimple) {
			return this._getRequiredRequestAuth(model);
		}

		try {
			const result = await this._modelRuntime.getAuth(model);
			return result
				? { apiKey: result.auth.apiKey, headers: withoutDeletedHeaders(result.auth.headers), env: result.env }
				: {};
		} catch {
			return {};
		}
	}

	private _installAgentNextTurnRefresh(): void {
		const previousPrepareNextTurnWithContext =
			this.agent.prepareNextTurnWithContext ??
			(this.agent.prepareNextTurn
				? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await this.agent.prepareNextTurn?.(signal)
				: undefined);
		this.agent.prepareNextTurnWithContext = async (turn, signal) => {
			const previousSnapshot = await previousPrepareNextTurnWithContext?.(turn, signal);
			const previousContext = previousSnapshot?.context ?? turn.context;
			const compacted = await this._compactAfterToolCalls(turn, signal);

			return {
				...previousSnapshot,
				context: {
					...previousContext,
					// The loop appends to context.messages itself, so hand it a copy of the compacted transcript.
					...(compacted ? { messages: this.agent.state.messages.slice() } : {}),
					systemPrompt: this._baseSystemPrompt,
					tools: this.agent.state.tools.slice(),
				},
				model: this.agent.state.model,
				thinkingLevel: this.agent.state.thinkingLevel,
			};
		};
	}

	/**
	 * Compact between tool batches when an assistant message that ended in tool calls pushed context past the
	 * threshold, so the next provider request in the same run already uses the compacted context. Turns that end
	 * without tool calls are checked on agent_end instead. Returns whether the agent transcript was replaced.
	 */
	private async _compactAfterToolCalls(turn: PrepareNextTurnContext, signal?: AbortSignal): Promise<boolean> {
		if (turn.toolResults.length === 0 || signal?.aborted) return false;

		const onAbort = () => this.abortCompaction();
		signal?.addEventListener("abort", onAbort);
		const messagesBefore = this.agent.state.messages;
		try {
			await this._checkCompaction(turn.message);
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
		// The state setter copies the array, so a replacement means compaction was applied.
		return this.agent.state.messages !== messagesBefore;
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	/** Emit an event to all listeners */
	private _emit(event: AgentSessionEvent): void {
		for (const l of this._eventListeners) {
			l(event);
		}
	}

	private _emitQueueUpdate(): void {
		this._emit({
			type: "queue_update",
			steering: [...this._steeringMessages],
			followUp: [...this._followUpMessages],
		});
	}

	private _getIdleWaitPromise(): Promise<void> {
		if (!this._idleWaitPromise) {
			this._idleWaitPromise = new Promise((resolve) => {
				this._resolveIdleWait = resolve;
			});
		}
		return this._idleWaitPromise;
	}

	private _resolveIdleWaitIfIdle(): void {
		if (this._isAgentRunActive || !this._resolveIdleWait) {
			return;
		}
		const resolve = this._resolveIdleWait;
		this._idleWaitPromise = undefined;
		this._resolveIdleWait = undefined;
		resolve();
	}

	private async _emitAgentSettled(): Promise<void> {
		this._isAgentRunActive = false;
		try {
			await this._extensionRunner?.emit({ type: "agent_settled" });
			this._emit({ type: "agent_settled" });
		} finally {
			this._resolveIdleWaitIfIdle();
		}
	}

	// Track last assistant message for auto-compaction check
	private _lastAssistantMessage: AssistantMessage | undefined = undefined;

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private _handleAgentEvent = async (event: AgentEvent): Promise<void> => {
		if (event.type === "tool_execution_end" && event.toolName !== "background_task" && !event.isError) {
			this._backgroundTaskOutputPollGuard.resetConsecutive();
		}
		// When a user message starts, check if it's from either queue and remove it BEFORE emitting
		// This ensures the UI sees the updated queue state
		if (event.type === "message_start" && event.message.role === "user") {
			this._deliveringBackgroundWaitInput = false;
			this._overflowRecoveryAttempted = false;
			this._textToolRecoveryAttempts = 0;
			this._textToolRecoveryCandidates.clear();
			const messageText = contentText(event.message.content, "");
			if (messageText) {
				// Check steering queue first
				const steeringIndex = this._steeringMessages.indexOf(messageText);
				if (steeringIndex !== -1) {
					this._steeringMessages.splice(steeringIndex, 1);
					this._emitQueueUpdate();
				} else {
					// Check follow-up queue
					const followUpIndex = this._followUpMessages.indexOf(messageText);
					if (followUpIndex !== -1) {
						this._followUpMessages.splice(followUpIndex, 1);
						this._emitQueueUpdate();
					}
				}
			}
		}

		if (event.type === "message_end" && event.message.role === "assistant") {
			const message = event.message as AssistantMessage;
			const settings = this.settingsManager.getRetrySettings();
			if (
				isMalformedJsonError(message.errorMessage ?? "") &&
				isRetryableAssistantError(message) &&
				(!settings.enabled || this._retryAttempt >= resolveAssistantRetryLimit(undefined, settings.maxRetries))
			) {
				message.diagnostics = [
					...(message.diagnostics ?? []),
					{ type: "malformed_json", timestamp: Date.now(), error: { message: message.errorMessage! } },
				];
				message.errorMessage = NETWORK_UNSTABLE_ERROR_MESSAGE;
			}
		}

		// Notify all listeners
		this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);
		if (this._extensionRunner) {
			if (event.type === "message_end") {
				const modifiedMessage = await this._extensionRunner.emitMessageEnd({
					type: "message_end",
					message: event.message,
				});
				if (modifiedMessage) {
					event.message = modifiedMessage;
				}
			} else {
				await this._extensionRunner.emit(event as any);
			}
		}

		// Handle session persistence
		if (event.type === "message_end") {
			// Check if this is a custom message
			if (event.message.role === "custom") {
				if (event.message.customType === "background_task") {
					const details = event.message.details as BackgroundTask | undefined;
					if (details?.id) this._pendingBackgroundTaskNotifications.delete(details.id);
				}
				// Persist as CustomMessageEntry
				this.sessionManager.appendCustomMessageEntry(
					event.message.customType,
					event.message.content,
					event.message.display,
					event.message.details,
				);
			} else if (
				event.message.role === "user" ||
				event.message.role === "assistant" ||
				event.message.role === "toolResult"
			) {
				if (event.message.role !== "assistant" || !this.hidesRetryingAssistantError(event.message)) {
					this.sessionManager.appendMessage(event.message);
				}
			}
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			// Track assistant message for auto-compaction (checked on agent_end)
			if (event.message.role === "assistant") {
				this._lastAssistantMessage = event.message;

				const assistantMsg = event.message as AssistantMessage;
				if (assistantMsg.stopReason !== "error") {
					this._overflowRecoveryAttempted = false;
				}

				// Reset retry counter immediately on successful assistant response
				// This prevents accumulation across multiple LLM calls within a turn
				if (assistantMsg.stopReason !== "error" && this._retryAttempt > 0) {
					this._emit({
						type: "auto_retry_end",
						success: true,
						attempt: this._retryAttempt,
					});
					this._retryAttempt = 0;
				}
				if (
					assistantMsg.stopReason !== "error" &&
					assistantMsg.stopReason !== "aborted" &&
					this._goal?.status === "active" &&
					this._goal.errors > 0
				) {
					this._goal = { ...this._goal, errors: 0 };
				}
			}
		}
	};

	willRetryAssistantMessage(message: AssistantMessage): boolean {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) return false;
		const maxRetries = resolveAssistantRetryLimit(message.errorMessage, settings.maxRetries);
		return this._retryAttempt < maxRetries && this._isRetryableError(message);
	}

	hidesRetryingAssistantError(message: AssistantMessage): boolean {
		return isMalformedJsonError(message.errorMessage ?? "") && this.willRetryAssistantMessage(message);
	}

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role === "assistant") {
				return this.willRetryAssistantMessage(message as AssistantMessage);
			}
		}
		return false;
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		this._eventListeners.push(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/**
	 * Temporarily disconnect from agent events.
	 * User listeners are preserved and will receive events again after resubscribe().
	 * Used internally during operations that need to pause event processing.
	 */
	private _disconnectFromAgent(): void {
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
	}

	/**
	 * Reconnect to agent events after _disconnectFromAgent().
	 * Preserves all existing listeners.
	 */
	private _reconnectToAgent(): void {
		if (this._unsubscribeAgent) return; // Already connected
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
	}

	/**
	 * Remove all listeners and disconnect from agent.
	 * Call this when completely done with the session.
	 */
	dispose(): void {
		try {
			this.abortRetry();
			this.abortCompaction();
			this.abortBranchSummary();
			this.abortBash();
			this._backgroundTasks.detach();
			this.agent.abort();
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}

		this._browserBridge.dispose();
		this._sshManager.dispose();
		this._unsubscribeExtensionError?.();
		this._unsubscribeExtensionError = undefined;
		this._extensionRunner?.invalidate();
		this._disconnectFromAgent();
		this._eventListeners = [];
		cleanupSessionResources(this.sessionId);
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		const current = this.agent.state.model;
		if (!current) return undefined;
		return this._applySessionOutputTokenCap(this._modelRuntime.getModel(current.provider, current.id) ?? current);
	}

	setMaxOutputTokens(value: number | undefined): void {
		if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
			throw new RangeError("Max output tokens must be a positive integer.");
		}
		const model = this.agent.state.model;
		const key = `${model.provider}/${model.id}`;
		const original =
			this._modelRuntime.getModel(model.provider, model.id)?.maxTokens ??
			this._outputTokenOverrides.get(key)?.original ??
			model.maxTokens;
		if (value === undefined) {
			this._outputTokenOverrides.delete(key);
		} else {
			this._outputTokenOverrides.set(key, { value, original });
		}
		this.agent.state.model = this._applySessionOutputTokenCap({ ...model, maxTokens: original });
	}

	private _applySessionOutputTokenCap<T extends Model<any>>(model: T): T {
		let maxTokens = this._outputTokenOverrides.get(`${model.provider}/${model.id}`)?.value ?? model.maxTokens;
		const cap = this._sessionOutputTokenCap;
		if (cap !== undefined && (maxTokens <= 0 || maxTokens > cap)) maxTokens = cap;
		return maxTokens === model.maxTokens ? model : { ...model, maxTokens };
	}

	private _applyOutputTokenLimit(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		const limit = parseOutputTokenLimit(message.errorMessage);
		if (limit === undefined || (this._sessionOutputTokenCap !== undefined && limit >= this._sessionOutputTokenCap)) {
			return false;
		}

		this._sessionOutputTokenCap = limit;
		this.agent.state.model = this._applySessionOutputTokenCap(this.agent.state.model);
		return true;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._isAgentRunActive;
	}

	get isDeliveringBackgroundWaitInput(): boolean {
		return this._deliveringBackgroundWaitInput;
	}

	/** Whether the session has no active agent run, retry, auto-compaction, or queued continuation. */
	get isIdle(): boolean {
		return !this._isAgentRunActive;
	}

	/** Current effective system prompt */
	get systemPrompt(): string {
		return this.agent.state.systemPrompt;
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools.
	 * Returns the names of tools currently set on the agent.
	 */
	getActiveToolNames(): string[] {
		return this.agent.state.tools.map((t) => t.name);
	}

	/**
	 * Get all configured tools with name, description, parameter schema, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			promptGuidelines: definition.promptGuidelines,
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		const direct = this._toolDefinitions.get(name)?.definition;
		if (direct) return direct;
		const lower = name.toLowerCase();
		const caseMatch = this._toolDefinitions.get(lower)?.definition;
		if (caseMatch) return caseMatch;
		const aliasMap: Record<string, string> = {
			view_file: "read",
			view: "read",
			replace_file_content: "edit",
			write_to_file: "write",
			run_command: "bash",
			execute_command: "bash",
			grep_search: "grep",
			find_by_name: "find",
			list_dir: "ls",
			read_url_content: "web_fetch",
			fetch_web_page: "web_fetch",
			search_web: "web_search",
			websearch: "web_search",
		};
		const targetName = aliasMap[lower];
		if (targetName) {
			return this._toolDefinitions.get(targetName)?.definition;
		}
		return undefined;
	}

	setUserInputEnabled(): void {
		if (this._userInputEnabled) return;
		this._userInputEnabled = true;
		const activeToolNames = this.getActiveToolNames();
		if (activeToolNames.length > 0) activeToolNames.push("request_user_input");
		this._buildRuntime({ activeToolNames });
	}

	getPendingUserInput(): UserInputRequest | undefined {
		return this._userInput.getPending();
	}

	answerUserInput(id: string, answers: string[]): void {
		this._userInput.answer(id, answers);
	}

	/**
	 * Set active tools by name.
	 * Only tools in the registry can be enabled. Unknown tool names are ignored.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		const tools: AgentTool[] = [];
		const validToolNames: string[] = [];
		for (const name of toolNames) {
			const tool = this._toolRegistry.get(name);
			if (tool) {
				tools.push(tool);
				validToolNames.push(name);
			}
		}
		this.agent.state.tools = tools;

		// Rebuild base system prompt with new tool set
		this._baseSystemPrompt = this._rebuildSystemPrompt(validToolNames);
		this.agent.state.systemPrompt = this._baseSystemPrompt;
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._autoCompactionAbortController !== undefined ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	private _rebuildSystemPrompt(toolNames: string[]): string {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		const promptGuidelines: string[] = [];
		for (const name of validToolNames) {
			const snippet = this._toolPromptSnippets.get(name);
			if (snippet) {
				toolSnippets[name] = snippet;
			}

			const toolGuidelines = this._toolPromptGuidelines.get(name);
			if (toolGuidelines) {
				promptGuidelines.push(...toolGuidelines);
			}
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt =
			loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : undefined;
		const loadedSkills = this._resourceLoader.getSkills().skills;
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;

		this._baseSystemPromptOptions = {
			cwd: this._cwd,
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			toolSnippets,
			promptGuidelines,
		};
		return buildSystemPrompt(this._baseSystemPromptOptions);
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	private async _runAgentPrompt(messages: AgentMessage | AgentMessage[]): Promise<void> {
		this._isAgentRunActive = true;
		this._abortRequested = false;
		this._textToolRecoveryAttempts = 0;
		this._textToolRecoveryCandidates.clear();
		try {
			await this.agent.prompt(messages);
			while ((await this._handlePostAgentRun()) || (await this._waitForBackgroundTasks())) {
				await this.agent.continue();
			}
		} finally {
			this._deliveringBackgroundWaitInput = false;
			this._flushPendingBashMessages();
			await this._emitAgentSettled();
		}
	}

	private async _waitForBackgroundTasks(): Promise<boolean> {
		while (!this._abortRequested && this._backgroundTasks.runningCount() > 0 && !this.agent.hasQueuedMessages()) {
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 250);
				this._wakeTaskWaiter = () => {
					clearTimeout(timer);
					resolve();
				};
			});
			this._wakeTaskWaiter = undefined;
		}
		return !this._abortRequested && this.agent.hasQueuedMessages();
	}

	private async _handlePostAgentRun(): Promise<boolean> {
		const msg = this._lastAssistantMessage;
		this._lastAssistantMessage = undefined;
		if (!msg) {
			return false;
		}

		if (this._applyOutputTokenLimit(msg) && (await this._prepareRetry(msg, true))) {
			return true;
		}

		if (this._isRetryableError(msg) && (await this._prepareRetry(msg))) {
			return true;
		}

		if (msg.stopReason === "error" && this._retryAttempt > 0) {
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt: this._retryAttempt,
				finalError: msg.errorMessage,
			});
			this._retryAttempt = 0;
		}

		if (await this._checkCompaction(msg)) {
			return true;
		}

		if (
			msg.stopReason !== "error" &&
			msg.stopReason !== "aborted" &&
			!this._abortRequested &&
			!this.agent.hasQueuedMessages() &&
			this._textToolRecoveryAttempts < 2
		) {
			const text = contentText(msg.content).trim();
			const lastUser = this.agent.state.messages
				.slice()
				.reverse()
				.find((message) => message.role === "user");
			if (
				!this._textToolRecoveryCandidates.has(text) &&
				hasTextToolCall(msg, this.getActiveToolNames(), lastUser ? contentText(lastUser.content) : "")
			) {
				this._textToolRecoveryAttempts++;
				this._textToolRecoveryCandidates.add(text);
				await this.sendCustomMessage(
					{
						customType: "tool_call_recovery",
						content:
							"Your last response appears to contain a tool invocation emitted as text. No structured tool call was received for that response. If you intended to invoke a tool, reissue it through the available tool interface with valid arguments. Otherwise, finish your response. Continue only within the user's existing request and permissions.",
						display: true,
					},
					{ deliverAs: "followUp" },
				);
				return !this._abortRequested;
			}
		}

		// The agent loop drains both queues before emitting agent_end. Any messages
		// here were queued by agent_end handlers and need a continuation.
		return this.agent.hasQueuedMessages();
	}

	/**
	 * Send a prompt to the agent.
	 * - Expands slash commands immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;
		let messages: AgentMessage[] | undefined;

		try {
			let currentText = text;
			let currentImages = options?.images;

			// Extension slash commands execute immediately (even while streaming)
			if (expandPromptTemplates && currentText.startsWith("/") && this._extensionRunner) {
				const spaceIndex = currentText.indexOf(" ");
				const commandName = spaceIndex === -1 ? currentText.slice(1) : currentText.slice(1, spaceIndex);
				const commandArgs = spaceIndex === -1 ? "" : currentText.slice(spaceIndex + 1).trim();
				const extensionCommand = this._extensionRunner.getCommand(commandName);
				if (extensionCommand) {
					preflightResult?.(true);
					await extensionCommand.handler(commandArgs, this._extensionRunner.createCommandContext());
					return;
				}
			}

			// Allow extensions to observe, transform, or handle input
			if (this._extensionRunner?.hasHandlers("input")) {
				const inputResult = await this._extensionRunner.emitInput(
					currentText,
					currentImages,
					options?.source ?? "interactive",
					options?.streamingBehavior,
				);
				if (inputResult.action === "handled") {
					preflightResult?.(true);
					return;
				}
				if (inputResult.action === "transform") {
					currentText = inputResult.text;
					currentImages = inputResult.images;
				}
			}

			// Expand skill commands (/skill:name args) and prompt templates (/template args)
			let expandedText = currentText;
			if (expandPromptTemplates) {
				expandedText = this._expandSkillCommand(expandedText);
				expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
			}

			// If streaming, queue via steer() or followUp() based on option
			if (this.isStreaming) {
				if (!options?.streamingBehavior) {
					throw new Error(
						"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
					);
				}
				if (options.streamingBehavior === "followUp") {
					await this._queueFollowUp(expandedText, currentImages);
				} else {
					await this._queueSteer(expandedText, currentImages);
				}
				preflightResult?.(true);
				return;
			}

			// Flush any pending bash messages before the new prompt
			this._flushPendingBashMessages();

			// Validate model
			if (!this.model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const hasConfiguredAuth =
				this._modelRuntime.hasConfiguredAuth(this.model.provider) ||
				(await this._modelRuntime.checkAuth(this.model.provider)) !== undefined;
			if (!hasConfiguredAuth) {
				const isOAuth = this._modelRuntime.isUsingOAuth(this.model.provider);
				if (isOAuth) {
					throw new Error(
						`Authentication failed for "${this.model.provider}". ` +
							`Credentials may have expired or network is unavailable. ` +
							`Run '/login ${this.model.provider}' to re-authenticate.`,
					);
				}
				throw new Error(formatNoApiKeyFoundMessage(this.model.provider));
			}

			// Check if we need to compact before sending (catches aborted responses).
			// The user's new prompt is sent below, so do not call agent.continue() here.
			const lastAssistant = this._findLastAssistantMessage();
			if (lastAssistant) {
				await this._checkCompaction(lastAssistant, false);
			}

			// Build messages array (custom message if any, then user message)
			messages = [];

			// Add user message
			const userContent: (TextContent | ImageContent)[] = [{ type: "text", text: expandedText }];
			if (currentImages) {
				userContent.push(...currentImages);
			}
			messages.push({
				role: "user",
				content: userContent,
				timestamp: Date.now(),
			});

			// Inject any pending "nextTurn" messages as context alongside the user message
			for (const msg of this._pendingNextTurnMessages) {
				messages.push(msg);
			}
			this._pendingNextTurnMessages = [];

			// Emit before_agent_start to extensions for dynamic system prompt sections/overrides and injected messages
			const turnSystemPromptOptions: BuildSystemPromptOptions = {
				...this._baseSystemPromptOptions,
				sections: { ...(this._baseSystemPromptOptions.sections ?? {}) },
			};
			let effectiveSystemPrompt = this._baseSystemPrompt;
			if (this._extensionRunner?.hasHandlers("before_agent_start")) {
				const beforeResult = await this._extensionRunner.emitBeforeAgentStart(
					expandedText,
					currentImages,
					effectiveSystemPrompt,
					turnSystemPromptOptions,
				);
				if (beforeResult?.messages) {
					for (const msg of beforeResult.messages) {
						messages.push({
							role: "custom",
							customType: msg.customType,
							content: msg.content ?? [],
							display: msg.display,
							details: msg.details,
							timestamp: Date.now(),
						});
					}
				}
				if (beforeResult?.systemPrompt !== undefined) {
					effectiveSystemPrompt = beforeResult.systemPrompt;
				} else if (turnSystemPromptOptions.sections && Object.keys(turnSystemPromptOptions.sections).length > 0) {
					effectiveSystemPrompt = buildSystemPrompt(turnSystemPromptOptions);
				}
			}

			this.agent.state.systemPrompt = effectiveSystemPrompt;
		} catch (error) {
			preflightResult?.(false);
			throw error;
		}

		if (!messages) {
			return;
		}

		preflightResult?.(true);
		await this._runAgentPrompt(messages);
	}

	/**
	 * Expand skill commands (/skill:name args) to their full content.
	 * Returns the expanded text, or the original text if not a skill command or skill not found.
	 * Emits errors if file read fails.
	 */
	private _expandSkillCommand(text: string): string {
		if (!text.startsWith("/skill:")) return text;

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
		if (!skill) return text; // Unknown skill, pass through

		try {
			const content = readFileSync(skill.filePath, "utf-8");
			const body = stripFrontmatter(content).trim();
			const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
			return args ? `${skillBlock}\n\n${args}` : skillBlock;
		} catch {
			return text; // Return original on error
		}
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * Expands skill commands and prompt templates.
	 * @param images Optional image attachments to include with the message
	 */
	async steer(text: string, images?: ImageContent[]): Promise<void> {
		// Expand skill commands and prompt templates
		let expandedText = this._expandSkillCommand(text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		await this._queueSteer(expandedText, images);
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates.
	 * @param images Optional image attachments to include with the message
	 */
	async followUp(text: string, images?: ImageContent[]): Promise<void> {
		// Expand skill commands and prompt templates
		let expandedText = this._expandSkillCommand(text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		await this._queueFollowUp(expandedText, images);
	}

	/**
	 * Internal: Queue a steering message (already expanded).
	 */
	private async _queueSteer(text: string, images?: ImageContent[]): Promise<void> {
		if (this._wakeTaskWaiter) this._deliveringBackgroundWaitInput = true;
		this._steeringMessages.push(text);
		this._emitQueueUpdate();
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		this.agent.steer({
			role: "user",
			content,
			timestamp: Date.now(),
		});
		this._wakeTaskWaiter?.();
	}

	/**
	 * Internal: Queue a follow-up message (already expanded).
	 */
	private async _queueFollowUp(text: string, images?: ImageContent[]): Promise<void> {
		if (this._wakeTaskWaiter) this._deliveringBackgroundWaitInput = true;
		this._followUpMessages.push(text);
		this._emitQueueUpdate();
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		this.agent.followUp({
			role: "user",
			content,
			timestamp: Date.now(),
		});
		this._wakeTaskWaiter?.();
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles three cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		const appMessage = {
			role: "custom" as const,
			customType: message.customType,
			// Normalize optional content at ingestion.
			content: message.content ?? [],
			display: message.display,
			details: message.details,
			timestamp: Date.now(),
		} satisfies CustomMessage<T>;
		if (options?.deliverAs === "nextTurn") {
			this._pendingNextTurnMessages.push(appMessage);
		} else if (this.isStreaming) {
			if (options?.deliverAs === "followUp") {
				this.agent.followUp(appMessage);
			} else {
				this.agent.steer(appMessage);
			}
		} else if (options?.triggerTurn) {
			await this._runAgentPrompt(appMessage);
		} else {
			this.agent.state.messages.push(appMessage);
			this.sessionManager.appendCustomMessageEntry(
				message.customType,
				message.content,
				message.display,
				message.details,
			);
			this._emit({ type: "message_start", message: appMessage });
			this._emit({ type: "message_end", message: appMessage });
		}
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		await this.prompt(text, {
			expandPromptTemplates: options?.expandPromptTemplates ?? false,
			streamingBehavior: options?.deliverAs,
			source: "extension",
			images,
		});
	}

	/**
	 * Clear all queued messages and return them.
	 * Useful for restoring to editor when user aborts.
	 * @returns Object with steering and followUp arrays
	 */
	clearQueue(): { steering: string[]; followUp: string[] } {
		this._deliveringBackgroundWaitInput = false;
		const steering = [...this._steeringMessages];
		const followUp = [...this._followUpMessages];
		this._steeringMessages = [];
		this._followUpMessages = [];
		this.agent.clearAllQueues();
		this._pendingBackgroundTaskNotifications.clear();
		this._emitQueueUpdate();
		return { steering, followUp };
	}

	/** Number of pending messages (includes both steering and follow-up) */
	get pendingMessageCount(): number {
		return this._steeringMessages.length + this._followUpMessages.length;
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return this._steeringMessages;
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		return this._followUpMessages;
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 */
	async abort(): Promise<void> {
		this.abortRetry();
		this._abortRequested = true;
		this._wakeTaskWaiter?.();
		this.agent.abort();
		await this.waitForIdle();
	}

	async waitForIdle(): Promise<void> {
		if (this.isIdle) {
			return;
		}
		await this._getIdleWaitPromise();
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	/**
	 * Set model directly.
	 * Validates that auth is configured, saves to session and settings.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>): Promise<void> {
		if (!(await this._modelRuntime.checkAuth(model.provider))) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const thinkingLevel = this._getThinkingLevelForModelSwitch(model);
		this.agent.state.model = this._applySessionOutputTokenCap(model);
		this.sessionManager.appendModelChange(model.provider, model.id);
		this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);

		// Re-clamp thinking level for new model's capabilities
		this.setThinkingLevel(thinkingLevel);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(direction: "forward" | "backward" = "forward"): Promise<ModelCycleResult | undefined> {
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction);
		}
		return this._cycleAvailableModel(direction);
	}

	private async _cycleScopedModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const checks = await Promise.all(
			this._scopedModels.map(async (scoped) => ({
				scoped,
				auth: await this._modelRuntime.checkAuth(scoped.model.provider),
			})),
		);
		const scopedModels = checks.filter(({ auth }) => auth !== undefined).map(({ scoped }) => scoped);
		if (scopedModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = scopedModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.model, next.thinkingLevel);

		// Apply model
		this.agent.state.model = this._applySessionOutputTokenCap(next.model);
		this.sessionManager.appendModelChange(next.model.provider, next.model.id);
		this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);

		// Apply thinking level.
		// - Explicit scoped model thinking level overrides current session level
		// - Undefined scoped model thinking level uses the level last saved for that model,
		//   otherwise inherits the current session preference
		// setThinkingLevel clamps to model capabilities.
		this.setThinkingLevel(thinkingLevel);

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const availableModels = await this._modelRuntime.getAvailable();
		if (availableModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = availableModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const nextModel = availableModels[nextIndex];

		const thinkingLevel = this._getThinkingLevelForModelSwitch(nextModel);
		this.agent.state.model = this._applySessionOutputTokenCap(nextModel);
		this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
		this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);

		// Re-clamp thinking level for new model's capabilities
		this.setThinkingLevel(thinkingLevel);

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves to session and settings only if the level actually changes.
	 * Also remembers the level for the current model so switching back restores it.
	 */
	setThinkingLevel(level: ThinkingLevel): void {
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.agent.state.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;

		this.agent.state.thinkingLevel = effectiveLevel;

		if (this.model && this.supportsThinking()) {
			this.settingsManager.setModelThinkingLevel(this.model.provider, this.model.id, effectiveLevel);
		}

		if (isChanging) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			if (this.supportsThinking() || effectiveLevel !== "off") {
				this.settingsManager.setDefaultThinkingLevel(effectiveLevel);
			}
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
		}
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return THINKING_LEVELS;
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(nextModel: Model<any>, explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		const savedLevel = this.settingsManager.getModelThinkingLevel(nextModel.provider, nextModel.id);
		if (savedLevel !== undefined) {
			return savedLevel;
		}
		if (!this.supportsThinking()) {
			return this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
		}
		return this.thinkingLevel;
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		return this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : "off";
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.agent.steeringMode = mode;
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.agent.followUpMode = mode;
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Compaction
	// =========================================================================

	/**
	 * Manually compact the session context.
	 * Aborts current agent operation first.
	 * @param customInstructions Optional instructions for the compaction summary
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		this._disconnectFromAgent();
		await this.abort();
		this._compactionAbortController = new AbortController();
		this._emit({ type: "compaction_start", reason: "manual" });

		try {
			if (!this.model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const { apiKey, headers, env } = await this._getSummarizationRequestAuth(this.model);

			const pathEntries = this.sessionManager.getBranch();
			const settings = this.settingsManager.getCompactionSettings();

			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				// Check why we can't compact
				const lastEntry = pathEntries[pathEntries.length - 1];
				if (lastEntry?.type === "compaction") {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}

			const result = await compact(
				preparation,
				this.model,
				apiKey,
				headers,
				customInstructions,
				this._compactionAbortController.signal,
				this.thinkingLevel,
				this.agent.streamFunction,
				env,
				this.settingsManager.getRetrySettings(),
				this._summarizationRetryCallbacks({ source: "compaction", reason: "manual" }),
			);
			const { summary, firstKeptEntryId, tokensBefore, usage, details } = result;

			if (this._compactionAbortController.signal.aborted) {
				throw new Error("Compaction cancelled");
			}

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, false, usage);
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;
			const estimatedTokensAfter = estimateMessagesTokens(sessionContext.messages);

			const compactionResult: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: compactionResult,
				aborted: false,
				willRetry: false,
			});
			return compactionResult;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const aborted = message === "Compaction cancelled" || (error instanceof Error && error.name === "AbortError");
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: undefined,
				aborted,
				willRetry: false,
				errorMessage: aborted ? undefined : `Compaction failed: ${message}`,
			});
			throw error;
		} finally {
			this._compactionAbortController = undefined;
			this._reconnectToAgent();
		}
	}

	/**
	 * Cancel in-progress compaction (manual or auto).
	 */
	abortCompaction(): void {
		this._compactionAbortController?.abort();
		this._autoCompactionAbortController?.abort();
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this._branchSummaryAbortController?.abort();
	}

	/**
	 * Check if compaction is needed and run it.
	 * Called after agent_end, between tool batches, and before prompt submission.
	 *
	 * Two cases:
	 * 1. Overflow: LLM returned context overflow error, remove error message from agent state, compact, auto-retry
	 * 2. Threshold: Context over threshold, compact, NO auto-retry (user continues manually)
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 */
	private async _checkCompaction(assistantMessage: AssistantMessage, skipAbortedCheck = true): Promise<boolean> {
		const settings = this.settingsManager.getCompactionSettings();
		if (!settings.enabled) return false;

		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;

		const contextWindow = this.model?.contextWindow ?? 0;

		// Skip overflow check if the message came from a different model.
		// This handles the case where user switched from a smaller-context model (e.g. opus)
		// to a larger-context model (e.g. codex) - the overflow error from the old model
		// shouldn't trigger compaction for the new model.
		const sameModel =
			this.model && assistantMessage.provider === this.model.provider && assistantMessage.model === this.model.id;

		// Skip compaction checks if this assistant message is older than the latest
		// compaction boundary. This prevents a stale pre-compaction usage/error
		// from retriggering compaction on the first prompt after compaction.
		const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
		const assistantIsFromBeforeCompaction =
			compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
		if (assistantIsFromBeforeCompaction) {
			return false;
		}

		// Case 1: Overflow - LLM returned context overflow error, or reported usage exceeded
		// the configured window. A successful response over the configured window should compact
		// but must not retry: the assistant answer already completed and agent.continue() cannot
		// continue from an assistant message.
		if (sameModel && isContextOverflow(assistantMessage, contextWindow)) {
			const willRetry = assistantMessage.stopReason !== "stop";

			if (!willRetry) {
				return await this._runAutoCompaction("overflow", false);
			}

			if (this._overflowRecoveryAttempted) {
				this._emit({
					type: "compaction_end",
					reason: "overflow",
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage:
						"Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
				});
				return false;
			}

			this._overflowRecoveryAttempted = true;
			// Remove the error message from agent state (it IS saved to session for history,
			// but we don't want it in context for the retry)
			const messages = this.agent.state.messages;
			if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
				this.agent.state.messages = messages.slice(0, -1);
			}
			return await this._runAutoCompaction("overflow", willRetry);
		}

		// Case 2: Threshold - context is getting large
		// For error messages or all-zero usage messages, estimate from the last valid response.
		// This ensures sessions that hit persistent API errors (e.g. 529) or malformed zero-usage
		// responses can still compact and do not reset context accounting.
		let contextTokens: number;
		const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
		if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
			const messages = this.agent.state.messages;
			const estimate = estimateContextTokens(messages);
			if (estimate.lastUsageIndex === null) return false; // No usage data at all
			// Verify the usage source is post-compaction. Kept pre-compaction messages
			// have stale usage reflecting the old (larger) context and would falsely
			// trigger compaction right after one just finished.
			const usageMsg = messages[estimate.lastUsageIndex];
			if (
				compactionEntry &&
				usageMsg.role === "assistant" &&
				(usageMsg as AssistantMessage).timestamp <= new Date(compactionEntry.timestamp).getTime()
			) {
				return false;
			}
			contextTokens = estimate.tokens;
		} else {
			contextTokens = directContextTokens;
		}
		if (shouldCompact(contextTokens, contextWindow, settings)) {
			return await this._runAutoCompaction("threshold", false);
		}
		return false;
	}

	/**
	 * Internal: Run auto-compaction with events.
	 */
	private async _runAutoCompaction(reason: "overflow" | "threshold", willRetry: boolean): Promise<boolean> {
		const settings = this.settingsManager.getCompactionSettings();
		let started = false;

		try {
			if (!this.model) {
				return false;
			}

			let apiKey: string | undefined;
			let headers: Record<string, string> | undefined;
			let env: Record<string, string> | undefined;
			if (this.agent.streamFunction === streamSimple) {
				const authResult = await this._modelRuntime.getAuth(this.model);
				if (!authResult?.auth.apiKey) return false;
				apiKey = authResult.auth.apiKey;
				headers = withoutDeletedHeaders(authResult.auth.headers);
				env = authResult.env;
			} else {
				({ apiKey, headers, env } = await this._getSummarizationRequestAuth(this.model));
			}

			const pathEntries = this.sessionManager.getBranch();

			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				return false;
			}

			this._emit({ type: "compaction_start", reason });
			this._autoCompactionAbortController = new AbortController();
			started = true;

			const compactResult = await compact(
				preparation,
				this.model,
				apiKey,
				headers,
				undefined,
				this._autoCompactionAbortController.signal,
				this.thinkingLevel,
				this.agent.streamFunction,
				env,
				this.settingsManager.getRetrySettings(),
				this._summarizationRetryCallbacks({ source: "compaction", reason }),
			);
			const { summary, firstKeptEntryId, tokensBefore, usage, details } = compactResult;

			if (this._autoCompactionAbortController.signal.aborted) {
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted: true,
					willRetry: false,
				});
				return false;
			}

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, false, usage);
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;
			const estimatedTokensAfter = estimateMessagesTokens(sessionContext.messages);

			const result: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			this._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });

			if (willRetry) {
				const messages = this.agent.state.messages;
				const lastMsg = messages[messages.length - 1];
				if (lastMsg?.role === "assistant" && (lastMsg as AssistantMessage).stopReason === "error") {
					this.agent.state.messages = messages.slice(0, -1);
				}
				return true;
			}

			// Auto-compaction can complete while follow-up/steering/custom messages are waiting.
			// Continue once so queued messages are delivered.
			return this.agent.hasQueuedMessages();
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : "compaction failed";
			if (started) {
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage:
						reason === "overflow"
							? `Context overflow recovery failed: ${errorMessage}`
							: `Auto-compaction failed: ${errorMessage}`,
				});
			}
			return false;
		} finally {
			this._autoCompactionAbortController = undefined;
		}
	}

	/**
	 * Toggle auto-compaction setting.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}

	get smartModelUsageEnabled(): boolean {
		return this.settingsManager.getSmartModelUsage();
	}

	setSmartModelUsageEnabled(enabled: boolean): void {
		this.settingsManager.setSmartModelUsage(enabled);
		const activeToolNames = this.getActiveToolNames().filter((name) => name !== "codeify_model");
		if (enabled) activeToolNames.push("codeify_model");
		this._buildRuntime({ activeToolNames });
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[] }): void {
		const previousRegistryNames = new Set(this._toolRegistry.keys());
		const previousActiveToolNames = this.getActiveToolNames();
		const allowedToolNames = this._allowedToolNames;
		const excludedToolNames = this._excludedToolNames;
		const isAllowedTool = (name: string): boolean => {
			const lower = name.toLowerCase();
			const isAllowed =
				!allowedToolNames ||
				allowedToolNames.has(name) ||
				allowedToolNames.has(lower) ||
				Array.from(allowedToolNames).some((allowed) => allowed.toLowerCase() === lower);
			const isExcluded =
				!!excludedToolNames &&
				(excludedToolNames.has(name) ||
					excludedToolNames.has(lower) ||
					Array.from(excludedToolNames).some((excluded) => excluded.toLowerCase() === lower));
			return isAllowed && !isExcluded;
		};

		const extensionRegisteredTools = (this._extensionRunner?.getAllRegisteredTools() ?? []).filter((tool) =>
			isAllowedTool(tool.definition.name),
		);
		const allCustomTools = this._customTools
			.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			}))
			.filter((tool) => isAllowedTool(tool.definition.name));
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this._baseToolDefinitions.entries())
				.filter(([name]) => isAllowedTool(name))
				.map(([name, definition]) => [
					name,
					{
						definition,
						sourceInfo: createSyntheticSourceInfo(`<builtin:${name}>`, { source: "builtin" }),
					},
				]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		for (const tool of extensionRegisteredTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition as unknown as ToolDefinition,
				sourceInfo: tool.sourceInfo,
			});
		}
		this._toolDefinitions = definitionRegistry;
		this._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this._normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		this._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const toolContext = (): ToolExecutionContext => ({ cwd: this._cwd, model: this.model });
		const wrappedCustomTools = allCustomTools.map(({ definition }) => wrapToolDefinition(definition, toolContext));
		const wrappedExtensionTools = this._extensionRunner
			? wrapRegisteredTools(extensionRegisteredTools, this._extensionRunner)
			: [];
		const wrappedBuiltInTools = Array.from(this._baseToolDefinitions.values())
			.filter((definition) => isAllowedTool(definition.name))
			.map((definition) => wrapToolDefinition(definition, toolContext));

		const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
		for (const tool of wrappedCustomTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		for (const tool of wrappedExtensionTools) {
			toolRegistry.set(tool.name, tool);
		}
		this._toolRegistry = toolRegistry;

		const nextActiveToolNames = (
			options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
		).filter((name) => isAllowedTool(name));

		if (allowedToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				const lower = toolName.toLowerCase();
				if (
					allowedToolNames.has(toolName) ||
					allowedToolNames.has(lower) ||
					Array.from(allowedToolNames).some((allowed) => allowed.toLowerCase() === lower)
				) {
					nextActiveToolNames.push(toolName);
				}
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (!previousRegistryNames.has(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}

		this.setActiveToolsByName([...new Set(nextActiveToolNames)]);
	}

	private _buildRuntime(options: { activeToolNames?: string[] }): void {
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const background: BashBackgroundHost = {
			watch: () => {
				let request: () => void = () => {};
				const requested = new Promise<void>((resolve) => {
					request = resolve;
				});
				this._foregroundCommands.add(request);
				this._emit({ type: "background_tasks_updated" });
				return {
					requested,
					dispose: () => {
						this._foregroundCommands.delete(request);
						this._emit({ type: "background_tasks_updated" });
					},
				};
			},
			adopt: (options) => this._backgroundTasks.adopt(options),
		};
		const baseToolDefinitions: Record<string, ToolDefinition<any, any>> = this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this._cwd, {
					read: { autoResizeImages },
					bash: {
						forcedBackgroundShells: () => this.settingsManager.getForcedBackgroundShells(),
						hasPendingBackgroundTasks: () =>
							this._backgroundTasks.runningCount() > 0 || this._pendingBackgroundTaskNotifications.size > 0,
						commandPrefix: shellCommandPrefix,
						shellPath,
						background,
					},
				});
		let delegate: ReturnType<typeof createCodeifyModelToolDefinition> | undefined;
		if (!this._baseToolsOverride && this.settingsManager.getSmartModelUsage()) {
			delegate = createCodeifyModelToolDefinition(this._cwd, this._modelRuntime, {
				backgroundTasks: this._backgroundTasks,
				imagesBlocked: () => this.settingsManager.getBlockImages(),
				autoResizeImages: () => this.settingsManager.getImageAutoResize(),
				// context_usage reports the parent session's window, so it is meaningless to a
				// delegated agent running its own context.
				getDelegatedToolNames: () =>
					[...this._toolRegistry.keys()].filter(
						(name) =>
							name !== "codeify_model" &&
							name !== "context_usage" &&
							name !== "update_goal" &&
							name !== "background_task" &&
							name !== "request_user_input",
					),
				createDelegatedTools: () => ({
					tools: [...this._toolRegistry.values()].filter(
						(tool) =>
							tool.name !== "codeify_model" &&
							tool.name !== "context_usage" &&
							tool.name !== "update_goal" &&
							tool.name !== "background_task" &&
							tool.name !== "request_user_input",
					),
				}),
			});
			baseToolDefinitions.codeify_model = defineTool(delegate);
		}
		if (!this._baseToolsOverride) {
			baseToolDefinitions.ssh = createSshToolDefinition(this._cwd, this._sshManager, {
				hasPendingBackgroundTasks: () =>
					this._backgroundTasks.runningCount() > 0 || this._pendingBackgroundTaskNotifications.size > 0,
				background,
			});
			baseToolDefinitions.ssh_manage = createSshManageToolDefinition(this._sshManager);
			baseToolDefinitions.browser = createBrowserToolDefinition(this._cwd, this._browserBridge, {
				autoResizeImages: () => this.settingsManager.getImageAutoResize(),
			});
			baseToolDefinitions.context_usage = createContextUsageToolDefinition({
				getSnapshot: () => this.getContextUsageSnapshot(),
				requestCompaction: (rationale) => {
					// Compaction aborts the running agent, so it cannot run from inside a tool call.
					// Record the request and let the host prompt the user once the turn settles.
					this._pendingCompactionRequest = rationale;
					this._emit({ type: "compaction_requested", rationale });
				},
			});
			const bashOperations = createLocalBashOperations({ shellPath });
			baseToolDefinitions.background_task = createBackgroundTaskToolDefinition(
				{
					startCommand: (command, description, timeout) =>
						this._backgroundTasks.start({
							kind: "command",
							description,
							run: async ({ signal, append }) => {
								const prefixed = shellCommandPrefix ? `${shellCommandPrefix}\n${command}` : command;
								return bashOperations.exec(prefixed, this._cwd, {
									onData: (data) => append(data.toString("utf-8")),
									signal,
									timeout,
								});
							},
						}),
					startAgent: delegate
						? (model, task, allowedTools, description) =>
								delegate!.startTask(
									{ action: "run", model, task, allowedTools },
									{ cwd: this._cwd, model: this.model },
									description,
								)
						: undefined,
					list: () => this._backgroundTasks.list(),
					get: (id) => this._backgroundTasks.get(id),
					readOutput: (id) => this._backgroundTasks.readOutput(id),
					readNewOutput: (id) => this._backgroundTasks.readNewOutput(id),
					stop: (id) => this._backgroundTasks.stop(id),
				},
				{ pollGuard: this._backgroundTaskOutputPollGuard },
			);
			baseToolDefinitions.update_goal = createUpdateGoalToolDefinition({
				getGoal: () => this._goal,
				completeGoal: (summary) => this.completeGoal(summary),
				blockGoal: (reason) => this.blockGoal(reason),
			});
		}

		if (this._userInputEnabled) {
			baseToolDefinitions.request_user_input = createRequestUserInputToolDefinition((request, signal) =>
				this._userInput.request(request, signal, (pending) =>
					this._emit({ type: "user_input_requested", request: pending }),
				),
			);
		}

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);

		this._setupExtensionRunner();

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: [
					"read",
					"bash",
					"edit",
					"write",
					"ssh",
					"ssh_manage",
					"browser",
					"context_usage",
					"update_goal",
					"background_task",
				];
		const baseActiveToolNames = [...(options.activeToolNames ?? defaultActiveToolNames)];
		if (this.settingsManager.getSmartModelUsage()) baseActiveToolNames.push("codeify_model");
		if (this._extensionRunner) {
			for (const tool of this._extensionRunner.getAllRegisteredTools()) {
				if (!baseActiveToolNames.includes(tool.definition.name)) {
					baseActiveToolNames.push(tool.definition.name);
				}
			}
		}
		this._refreshToolRegistry({ activeToolNames: baseActiveToolNames });
	}

	private _setupExtensionRunner(): void {
		const extensionsResult = this._resourceLoader.getExtensions?.();
		if (!extensionsResult || extensionsResult.extensions.length === 0) {
			this._extensionRunner = undefined;
			this.agent.transformContext = undefined;
			this.agent.beforeToolCall = undefined;
			this.agent.afterToolCall = undefined;
			return;
		}
		const runner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this.sessionManager,
			this._modelRegistry,
		);
		runner.bindCore(
			{
				sendMessage: (message, opts) => {
					void this.sendCustomMessage(message, opts);
				},
				sendUserMessage: (content, opts) => {
					void this.sendUserMessage(content, opts);
				},
				appendEntry: (customType, data) => {
					this.sessionManager.appendCustomEntry(customType, data);
				},
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => this.sessionManager.getSessionName(),
				setLabel: (entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				setActiveTools: (toolNames) => {
					this.setActiveToolsByName(toolNames);
				},
				refreshTools: () => {
					this._refreshToolRegistry();
				},
				getCommands: () => this.getSlashCommands(),
				setModel: async (model) => {
					await this.setModel(model);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => {
					this.setThinkingLevel(level);
				},
			},
			{
				getModel: () => this.model,
				isIdle: () => !this.isStreaming,
				isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
				getSignal: () => undefined,
				abort: () => {
					void this.abort();
				},
				hasPendingMessages: () => this.pendingMessageCount > 0,
				shutdown: () => {
					this._extensionBindings?.shutdownHandler?.();
				},
				getContextUsage: () => this.getContextUsage(),
				compact: (opts) => {
					void this.compact(opts?.customInstructions)
						.then((result) => opts?.onComplete?.(result))
						.catch((error) => opts?.onError?.(error instanceof Error ? error : new Error(String(error))));
				},
				getSystemPrompt: () => this.agent.state.systemPrompt,
				getSystemPromptOptions: () => this._baseSystemPromptOptions,
			},
		);
		this._extensionRunner = runner;
		if (this._extensionBindings) {
			this._applyExtensionBindings(this._extensionBindings);
		}
		this.agent.transformContext = async (messages) => {
			if (!this._extensionRunner?.hasHandlers("context")) return messages;
			return this._extensionRunner.emitContext(messages);
		};
		this.agent.beforeToolCall = async (context) => {
			if (!this._extensionRunner?.hasHandlers("tool_call")) return undefined;
			const result = await this._extensionRunner.emitToolCall({
				type: "tool_call",
				toolCallId: context.toolCall.id,
				toolName: context.toolCall.name,
				input: context.args as Record<string, unknown>,
			} as any);
			if (result?.block) {
				return { block: true, reason: result.reason };
			}
			return undefined;
		};
		this.agent.afterToolCall = async (context) => {
			if (!this._extensionRunner?.hasHandlers("tool_result")) return undefined;
			const result = await this._extensionRunner.emitToolResult({
				type: "tool_result",
				toolCallId: context.toolCall.id,
				toolName: context.toolCall.name,
				input: context.args as Record<string, unknown>,
				content: context.result.content,
				details: context.result.details,
				isError: context.isError,
			} as any);
			if (!result) return undefined;
			return {
				content: result.content,
				details: result.details,
				isError: result.isError,
			};
		};
	}

	async reload(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
		if (this._extensionRunner) {
			await emitSessionShutdownEvent(this._extensionRunner, { type: "session_shutdown", reason: "reload" });
			this._extensionRunner.invalidate();
		}
		await this.settingsManager.reload();
		this.syncQueueModesFromSettings();
		resetApiProviders();
		await this._resourceLoader.reload();
		this._buildRuntime({ activeToolNames: this.getActiveToolNames() });
		await options?.beforeSessionStart?.();
		if (this._extensionRunner) {
			await this._extensionRunner.emit({ type: "session_start", reason: "reload" });
			const discovered = await this._extensionRunner.emitResourcesDiscover(this._cwd, "reload");
			this._applyDiscoveredResources(discovered);
		}
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	private _isRetryableError(message: AssistantMessage): boolean {
		// Context overflow is handled by compaction, not retry.
		if (isContextOverflow(message, this.model?.contextWindow ?? 0)) return false;
		return isRetryableAssistantError(message);
	}

	/**
	 * Retry policy + callbacks shared by compaction and branch-summary summarization calls.
	 * Uses the same `settings.retry` budget/backoff as agent-turn retries so a single transient
	 * stream drop no longer fails the whole operation. `source` carries the context
	 * the TUI needs to render the retry and recreate the underlying indicator.
	 */
	private _summarizationRetryCallbacks(
		source: { source: "branchSummary" } | { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
	): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				this._emit({
					type: "summarization_retry_scheduled",
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				this._emit({
					type: "summarization_retry_attempt_start",
					...source,
				});
			},
			onRetryFinished: () => {
				this._emit({ type: "summarization_retry_finished" });
			},
		};
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff.
	 * @returns true if the caller should continue the agent, false otherwise
	 */
	private async _prepareRetry(message: AssistantMessage, force = false): Promise<boolean> {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled && !force) {
			return false;
		}

		const maxRetries = resolveAssistantRetryLimit(
			message.errorMessage,
			force ? MAX_ASSISTANT_RETRIES : settings.maxRetries,
		);
		this._retryAttempt++;

		if (this._retryAttempt > maxRetries) {
			// Preserve the completed attempt count so post-run handling can emit the final failure.
			this._retryAttempt--;
			return false;
		}

		const delayMs = force ? 0 : settings.baseDelayMs * 2 ** (this._retryAttempt - 1);

		this._emit({
			type: "auto_retry_start",
			attempt: this._retryAttempt,
			maxAttempts: maxRetries,
			delayMs,
			errorMessage: message.errorMessage || "Unknown error",
		});

		// Remove error message from agent state (keep in session for history)
		const messages = this.agent.state.messages;
		if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
			this.agent.state.messages = messages.slice(0, -1);
		}

		// Wait with exponential backoff (abortable)
		this._retryAbortController = new AbortController();
		try {
			await sleep(delayMs, this._retryAbortController.signal);
		} catch {
			// Aborted during sleep - emit end event so UI can clean up
			const attempt = this._retryAttempt;
			this._retryAttempt = 0;
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt,
				finalError: "Retry cancelled",
			});
			return false;
		} finally {
			this._retryAbortController = undefined;
		}

		return true;
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		this._retryAbortController?.abort();
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._retryAbortController !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; operations?: BashOperations },
	): Promise<BashResult> {
		this._bashAbortController = new AbortController();

		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

		try {
			const result = await executeBashWithOperations(
				resolvedCommand,
				this.sessionManager.getCwd(),
				options?.operations ?? createLocalBashOperations({ shellPath }),
				{
					onChunk,
					signal: this._bashAbortController.signal,
				},
			);

			this.recordBashResult(command, result, options);
			return result;
		} finally {
			this._bashAbortController = undefined;
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and custom bash operations.
	 */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else {
			// Add to agent state immediately
			this.agent.state.messages.push(bashMessage);

			// Save to session
			this.sessionManager.appendMessage(bashMessage);
		}
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		this._bashAbortController?.abort();
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortController !== undefined;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		for (const bashMessage of this._pendingBashMessages) {
			// Add to agent state
			this.agent.state.messages.push(bashMessage);

			// Save to session
			this.sessionManager.appendMessage(bashMessage);
		}

		this._pendingBashMessages = [];
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this.sessionManager.appendSessionInfo(name);
		const event = { type: "session_info_changed", name: this.sessionManager.getSessionName() } as const;
		this._emit(event);
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		const oldLeafId = this.sessionManager.getLeafId();

		// No-op if already at target
		if (targetId === oldLeafId) {
			return { cancelled: false };
		}

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}

		// Collect entries to summarize (from old leaf to common ancestor)
		const { entries: entriesToSummarize } = collectEntriesForBranchSummary(this.sessionManager, oldLeafId, targetId);

		const customInstructions = options.customInstructions;
		const replaceInstructions = options.replaceInstructions;
		const label = options.label;

		// Set up abort controller for summarization
		this._branchSummaryAbortController = new AbortController();

		try {
			// Run default summarizer if needed
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			let summaryUsage: Usage | undefined;
			if (options.summarize && entriesToSummarize.length > 0) {
				const model = this.model!;
				const { apiKey, headers, env } = await this._getSummarizationRequestAuth(model);
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const result = await generateBranchSummary(entriesToSummarize, {
					model,
					apiKey,
					headers,
					env,
					signal: this._branchSummaryAbortController.signal,
					customInstructions,
					replaceInstructions,
					reserveTokens: branchSummarySettings.reserveTokens,
					streamFn: this.agent.streamFunction,
					retry: this.settingsManager.getRetrySettings(),
					callbacks: this._summarizationRetryCallbacks({ source: "branchSummary" }),
				});
				if (result.aborted) {
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryUsage = result.usage;
				summaryDetails = {
					readFiles: result.readFiles || [],
					modifiedFiles: result.modifiedFiles || [],
				};
			}

			// Determine the new leaf position based on target type
			let newLeafId: string | null;
			let editorText: string | undefined;

			if (targetEntry.type === "message" && targetEntry.message.role === "user") {
				// User message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText = contentText(targetEntry.message.content, "");
			} else if (targetEntry.type === "custom_message") {
				// Custom message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText = contentText(targetEntry.content, "");
			} else {
				// Non-user message: leaf = selected node
				newLeafId = targetId;
			}

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			let summaryEntry: BranchSummaryEntry | undefined;
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					false,
					summaryUsage,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

				// Attach label to the summary entry
				if (label) {
					this.sessionManager.appendLabelChange(summaryId, label);
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
			}

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (label && !summaryText) {
				this.sessionManager.appendLabelChange(targetId, label);
			}

			// Update agent state
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;

			await this._extensionRunner?.emit({
				type: "session_tree",
				newLeafId,
				oldLeafId,
				summaryEntry,
				fromExtension: false,
			});

			return { editorText, cancelled: false, summaryEntry };
		} finally {
			this._branchSummaryAbortController = undefined;
		}
	}

	async revertLastTurn(): Promise<{ editorText: string } | undefined> {
		await this.abort();
		const lastUser = this.getBranchUserMessages().at(-1);
		if (!lastUser) return undefined;
		this.pauseGoal();
		const result = await this.navigateTree(lastUser.entryId);
		if (result.cancelled) return undefined;
		return { editorText: result.editorText ?? lastUser.text };
	}

	/**
	 * User messages on the active branch, oldest first.
	 * Each /revert removes the last of these, so repeating /revert walks upward.
	 */
	getBranchUserMessages(): Array<{ entryId: string; text: string }> {
		const result: Array<{ entryId: string; text: string }> = [];
		for (const entry of this.sessionManager.getBranch()) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;
			const text = contentText(entry.message.content, "");
			if (text) result.push({ entryId: entry.id, text });
		}
		return result;
	}

	/**
	 * Get all user messages from session for fork selector.
	 */
	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = contentText(entry.message.content, "");
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	/**
	 * Get session statistics. Aggregates over ALL session entries (including
	 * history that was compacted away), so token/cost totals reflect what was
	 * actually billed across the session.
	 */
	getSessionStats(): SessionStats {
		let userMessages = 0;
		let assistantMessages = 0;
		let toolResults = 0;
		let totalMessages = 0;
		let toolCalls = 0;
		const usageTotals = createUsageTotals();

		for (const entry of this.sessionManager.getEntries()) {
			if (entry.type === "custom_message" && entry.customType === "background_task") {
				const task = entry.details as BackgroundTask | undefined;
				if (task?.usage) addUsageToTotals(usageTotals, task.usage);
			}
			if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
				addUsageToTotals(usageTotals, entry.usage);
			}
			if (entry.type !== "message") continue;
			totalMessages++;
			const message = entry.message;
			if (message.role === "user") {
				userMessages++;
			} else if (message.role === "toolResult") {
				toolResults++;
				if (message.usage) {
					addUsageToTotals(usageTotals, message.usage);
				}
			} else if (message.role === "assistant") {
				assistantMessages++;
				const assistantMsg = message as AssistantMessage;
				if (Array.isArray(assistantMsg.content)) {
					toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
				}
				addUsageToTotals(usageTotals, assistantMsg.usage);
			}
		}

		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages,
			tokens: {
				input: usageTotals.input,
				output: usageTotals.output,
				cacheRead: usageTotals.cacheRead,
				cacheWrite: usageTotals.cacheWrite,
				total: usageTotals.input + usageTotals.output + usageTotals.cacheRead + usageTotals.cacheWrite,
			},
			cost: usageTotals.cost,
			contextUsage: this.getContextUsage(),
		};
	}

	getContextUsage(): ContextUsage | undefined {
		const model = this.model;
		if (!model) return undefined;

		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;

		// After compaction, the last assistant usage reflects pre-compaction context size.
		// We can only trust usage from an assistant that responded after the latest compaction.
		// If no such assistant exists, context token count is unknown until the next LLM response.
		const branchEntries = this.sessionManager.getBranch();
		const latestCompaction = getLatestCompactionEntry(branchEntries);

		if (latestCompaction) {
			// Check if there's a valid assistant usage after the compaction boundary
			const compactionIndex = branchEntries.lastIndexOf(latestCompaction);
			let hasPostCompactionUsage = false;
			for (let i = branchEntries.length - 1; i > compactionIndex; i--) {
				const entry = branchEntries[i];
				if (entry.type === "message" && entry.message.role === "assistant") {
					const assistant = entry.message;
					if (assistant.stopReason !== "aborted" && assistant.stopReason !== "error") {
						const contextTokens = calculateContextTokens(assistant.usage);
						if (contextTokens > 0) {
							hasPostCompactionUsage = true;
							break;
						}
					}
				}
			}

			if (!hasPostCompactionUsage) {
				return { tokens: null, contextWindow, percent: null };
			}
		}

		const estimate = estimateContextTokens(this.messages);
		const percent = (estimate.tokens / contextWindow) * 100;

		return {
			tokens: estimate.tokens,
			contextWindow,
			percent,
		};
	}

	/**
	 * Context usage plus the session facts the model needs to reason about its own cost.
	 * Cost grows with the square of session length, since each turn resends the transcript.
	 */
	getContextUsageSnapshot(): ContextUsageSnapshot | undefined {
		const usage = this.getContextUsage();
		if (!usage) return undefined;
		const branchEntries = this.sessionManager.getBranch();
		let turns = 0;
		for (const entry of branchEntries) {
			if (entry.type === "message" && entry.message.role === "assistant") turns++;
		}
		return {
			tokens: usage.tokens,
			contextWindow: usage.contextWindow,
			percent: usage.percent,
			turns,
			compacted: getLatestCompactionEntry(branchEntries) !== null,
			costUsd: this.getSessionStats().cost,
		};
	}

	getBackgroundTasks(): BackgroundTask[] {
		return this._backgroundTasks.list();
	}

	getBackgroundTaskOutput(id: string): { text: string; droppedChars: number } | undefined {
		return this._backgroundTasks.readOutput(id);
	}

	stopBackgroundTask(id: string): boolean {
		return this._backgroundTasks.stop(id);
	}

	clearFinishedBackgroundTasks(): number {
		return this._backgroundTasks.clearFinished();
	}

	/** Number of foreground bash commands currently running that Ctrl+B could move to the background. */
	getForegroundCommandCount(): number {
		return this._foregroundCommands.size;
	}

	/** Move every running foreground bash command to the background. Returns how many were moved. */
	backgroundForegroundCommands(): number {
		const requests = [...this._foregroundCommands];
		for (const request of requests) request();
		return requests.length;
	}

	private _reportBackgroundTask(task: BackgroundTask): void {
		this._wakeTaskWaiter?.();
		if (task.status === "stopped") return;
		this._pendingBackgroundTaskNotifications.add(task.id);
		const output = this._backgroundTasks.readOutput(task.id) ?? { text: "", droppedChars: 0 };
		void this.sendCustomMessage(
			{
				customType: "background_task",
				content: buildCompletionMessage(task, output),
				display: true,
				details: task,
			},
			{ triggerTurn: true, deliverAs: "steer" },
		).catch(() => this._pendingBackgroundTaskNotifications.delete(task.id));
	}

	getGoal(): Goal | undefined {
		return this._goal;
	}

	setGoal(objective: string): Goal {
		this._goal = createGoal(objective);
		this._emit({ type: "goal_updated", goal: this._goal });
		return this._goal;
	}

	pauseGoal(): boolean {
		if (this._goal?.status !== "active") return false;
		this._goal = { ...this._goal, status: "paused" };
		this._emit({ type: "goal_updated", goal: this._goal });
		return true;
	}

	resumeGoal(): boolean {
		if (this._goal?.status !== "paused") return false;
		this._goal = { ...this._goal, status: "active", continuations: 0, stalls: 0, errors: 0, summary: undefined };
		this._emit({ type: "goal_updated", goal: this._goal });
		return true;
	}

	clearGoal(): boolean {
		if (!this._goal) return false;
		this._goal = undefined;
		this._emit({ type: "goal_updated", goal: undefined });
		return true;
	}

	blockGoal(reason?: string): void {
		if (this._goal?.status !== "active") return;
		this._goal = { ...this._goal, status: "paused", summary: reason };
		this._emit({ type: "goal_updated", goal: this._goal });
	}

	completeGoal(summary?: string): void {
		if (this._goal?.status !== "active") return;
		this._goal = { ...this._goal, status: "complete", summary };
		this._emit({ type: "goal_updated", goal: this._goal });
	}

	recordGoalContinuation(stalled: boolean): void {
		if (this._goal?.status !== "active") return;
		this._goal = {
			...this._goal,
			continuations: this._goal.continuations + 1,
			stalls: stalled ? this._goal.stalls + 1 : 0,
			errors: 0,
		};
	}

	recordGoalError(): void {
		if (this._goal?.status !== "active") return;
		this._goal = {
			...this._goal,
			errors: this._goal.errors + 1,
		};
	}

	/** Take the model's pending compaction request, if it made one. */
	takePendingCompactionRequest(): string | undefined {
		const rationale = this._pendingCompactionRequest;
		this._pendingCompactionRequest = undefined;
		return rationale;
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string): Promise<string> {
		const configuredThemeName = this.settingsManager.getTheme();
		const themeName = configuredThemeName && getThemeByName(configuredThemeName) ? configuredThemeName : undefined;

		// Create tool renderer for custom tool HTML rendering
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolDefinition: (name) => this.getToolDefinition(name),
			theme,
			cwd: this.sessionManager.getCwd(),
		});

		return await exportSessionToHtml(this.sessionManager, this.state, {
			outputPath,
			themeName,
			toolRenderer,
		});
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		const filePath = resolvePath(
			outputPath ?? `session-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`,
			process.cwd(),
		);
		const dir = dirname(filePath);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}

		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.sessionManager.getSessionId(),
			timestamp: new Date().toISOString(),
			cwd: this.sessionManager.getCwd(),
		};

		const branchEntries = this.sessionManager.getBranch();
		const lines = [JSON.stringify(header)];

		// Re-chain parentIds to form a linear sequence
		let prevId: string | null = null;
		for (const entry of branchEntries) {
			const linear = { ...entry, parentId: prevId };
			lines.push(JSON.stringify(linear));
			prevId = entry.id;
		}

		writeFileSync(filePath, `${lines.join("\n")}\n`);
		return filePath;
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of last assistant message.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.messages
			.slice()
			.reverse()
			.find((m) => {
				if (m.role !== "assistant") return false;
				const msg = m as AssistantMessage;
				// Skip aborted messages with no content
				if (msg.stopReason === "aborted" && msg.content.length === 0) return false;
				return true;
			});

		if (!lastAssistant) return undefined;

		const sources = buildCitationSources(this.messages);
		let text = "";
		for (const content of (lastAssistant as AssistantMessage).content) {
			if (content.type === "text") {
				text += renderInlineCitations(content.text, sources, content.citations);
			}
		}

		return text.trim() || undefined;
	}
}
