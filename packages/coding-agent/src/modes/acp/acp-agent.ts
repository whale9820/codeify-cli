import { readFileSync } from "node:fs";
import {
	type AgentApp,
	type AgentContext,
	type ContentBlock,
	agent as createAgentApp,
	type InitializeResponse,
	type ListSessionsResponse,
	methods,
	type PermissionOption,
	PROTOCOL_VERSION,
	type PromptResponse,
	RequestError,
	type SessionConfigOption,
	type SessionModeState,
	type SessionUpdate,
	type StopReason,
	type ToolCallContent,
} from "@agentclientprotocol/sdk";
import type { BeforeToolCallContext, BeforeToolCallResult, ThinkingLevel } from "codeify-agent-core";
import { type Api, type AssistantMessage, formatErrorMessageForDisplay, type Model } from "codeify-ai";
import type { AgentSession, AgentSessionEvent } from "../../core/agent-session.ts";
import { resolveToCwd } from "../../core/tools/path-utils.ts";
import { historyUpdates, promptToInput, textBlock, toolResultContent } from "./acp-content.ts";
import {
	canonicalToolName,
	isFileMutationTool,
	permissionScopeKey,
	previewFileMutation,
	requiresPermission,
	toolKind,
	toolLocations,
	toolPathArg,
	toolTitle,
} from "./acp-tools.ts";

export type AcpPermissionMode = "ask" | "bypass";

export const ACP_OAUTH_METHOD_ID = "codeify-oauth";
export const ACP_TERMINAL_LOGIN_METHOD_ID = "codeify-login";

export interface AcpSessionSummary {
	id: string;
	cwd: string;
	title?: string;
	updatedAt?: Date;
}

export interface CodeifyAcpAgentOptions {
	version: string;
	hasCredential(): boolean;
	login(signal: AbortSignal): Promise<void>;
	createSession(cwd: string): Promise<AgentSession>;
	loadSession(cwd: string, sessionId: string): Promise<AgentSession | undefined>;
	listSessions(cwd: string | undefined): Promise<AcpSessionSummary[]>;
	defaultMode?: AcpPermissionMode;
}

const MODES: SessionModeState["availableModes"] = [
	{ id: "ask", name: "Ask", description: "Ask before edits, commands, and other changes" },
	{ id: "bypass", name: "Bypass", description: "Run every tool without asking" },
];

const PERMISSION_OPTIONS: PermissionOption[] = [
	{ optionId: "allow_once", name: "Allow", kind: "allow_once" },
	{ optionId: "allow_always", name: "Always allow", kind: "allow_always" },
	{ optionId: "reject_once", name: "Reject", kind: "reject_once" },
	{ optionId: "reject_always", name: "Always reject", kind: "reject_always" },
];

const THINKING_LABELS: Record<string, string> = {
	off: "Off",
	on: "On",
	minimal: "Minimal",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Max",
};

function modelKey(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

function isPermissionMode(value: string): value is AcpPermissionMode {
	return value === "ask" || value === "bypass";
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function readTextFile(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

interface FileSnapshot {
	path: string;
	oldText: string | undefined;
}

class AcpSession {
	readonly id: string;
	readonly session: AgentSession;
	readonly cwd: string;
	mode: AcpPermissionMode;
	private readonly client: AgentContext;
	private readonly hasCredential: () => boolean;
	private readonly alwaysAllow = new Set<string>();
	private readonly alwaysReject = new Set<string>();
	private readonly snapshots = new Map<string, FileSnapshot>();
	private readonly unsubscribe: () => void;
	private notifyTail: Promise<void> = Promise.resolve();
	private running = false;
	private cancelled = false;
	private lastStopReason: AssistantMessage["stopReason"] | undefined;

	constructor(session: AgentSession, client: AgentContext, mode: AcpPermissionMode, hasCredential: () => boolean) {
		this.session = session;
		this.id = session.sessionId;
		this.cwd = session.sessionManager.getCwd();
		this.client = client;
		this.mode = mode;
		this.hasCredential = hasCredential;
		this.unsubscribe = session.subscribe((event) => this.handleEvent(event));
		session.agent.beforeToolCall = (context, signal) => this.beforeToolCall(context, signal);
	}

	dispose(): void {
		this.unsubscribe();
		this.session.agent.beforeToolCall = undefined;
		void this.session.abort().catch(() => {});
		this.session.dispose();
	}

	notify(update: SessionUpdate): void {
		this.notifyTail = this.notifyTail
			.then(() => this.client.notify(methods.client.session.update, { sessionId: this.id, update }))
			.catch(() => {});
	}

	flush(): Promise<void> {
		return this.notifyTail;
	}

	modeState(): SessionModeState {
		return { currentModeId: this.mode, availableModes: MODES };
	}

	async configOptions(): Promise<SessionConfigOption[]> {
		const options: SessionConfigOption[] = [
			{
				id: "mode",
				name: "Mode",
				category: "mode",
				type: "select",
				currentValue: this.mode,
				options: MODES.map((mode) => ({ value: mode.id, name: mode.name, description: mode.description })),
			},
		];
		const available = [...(await this.session.modelRuntime.getAvailable())];
		const current = this.session.model;
		if (current && !available.some((model) => modelKey(model) === modelKey(current))) available.unshift(current);
		if (available.length > 0) {
			options.push({
				id: "model",
				name: "Model",
				category: "model",
				type: "select",
				currentValue: current ? modelKey(current) : modelKey(available[0]),
				options: available.map((model) => ({ value: modelKey(model), name: model.name || model.id })),
			});
		}
		const levels = this.session.getAvailableThinkingLevels();
		if (levels.length > 1) {
			options.push({
				id: "thought_level",
				name: "Reasoning",
				category: "thought_level",
				type: "select",
				currentValue: this.session.thinkingLevel,
				options: levels.map((level) => ({ value: level, name: THINKING_LABELS[level] ?? level })),
			});
		}
		return options;
	}

	async publishConfigOptions(): Promise<void> {
		this.notify({ sessionUpdate: "config_option_update", configOptions: await this.configOptions() });
	}

	setMode(mode: string): void {
		if (!isPermissionMode(mode)) throw RequestError.invalidParams({ modeId: mode }, `Unknown mode: ${mode}`);
		if (this.mode === mode) return;
		this.mode = mode;
		this.notify({ sessionUpdate: "current_mode_update", currentModeId: mode });
	}

	async setConfigOption(configId: string, value: unknown): Promise<SessionConfigOption[]> {
		if (typeof value !== "string") throw RequestError.invalidParams({ configId }, "Expected a select value");
		if (configId === "mode") {
			this.setMode(value);
		} else if (configId === "model") {
			const model = (await this.session.modelRuntime.getAvailable()).find((entry) => modelKey(entry) === value);
			if (!model) throw RequestError.invalidParams({ value }, `Unknown model: ${value}`);
			await this.session.setModel(model);
		} else if (configId === "thought_level") {
			const levels = this.session.getAvailableThinkingLevels();
			if (!levels.includes(value as ThinkingLevel)) {
				throw RequestError.invalidParams({ value }, `Unsupported reasoning level: ${value}`);
			}
			this.session.setThinkingLevel(value as ThinkingLevel);
		} else {
			throw RequestError.invalidParams({ configId }, `Unknown config option: ${configId}`);
		}
		return this.configOptions();
	}

	publishCommands(): void {
		const templates = this.session.promptTemplates.map((template) => ({
			name: template.name,
			description: template.description || `Run the ${template.name} prompt`,
			input: template.argumentHint ? { hint: template.argumentHint } : undefined,
		}));
		const skills = this.session.resourceLoader.getSkills().skills.map((skill) => ({
			name: `skill:${skill.name}`,
			description: skill.description || `Use the ${skill.name} skill`,
			input: { hint: "Optional instructions" },
		}));
		this.notify({ sessionUpdate: "available_commands_update", availableCommands: [...templates, ...skills] });
	}

	replayHistory(): void {
		for (const update of historyUpdates(this.session.messages, this.cwd)) this.notify(update);
	}

	async prompt(blocks: readonly ContentBlock[]): Promise<PromptResponse> {
		if (this.running) throw RequestError.invalidRequest(undefined, "A prompt is already running in this session");
		this.running = true;
		this.cancelled = false;
		this.lastStopReason = undefined;
		try {
			const input = promptToInput(blocks);
			try {
				await this.session.prompt(input.text, { images: input.images.length > 0 ? input.images : undefined });
			} catch (error) {
				if (this.cancelled) return { stopReason: "cancelled" };
				if (!this.hasCredential()) throw RequestError.authRequired(undefined, errorMessage(error));
				throw RequestError.internalError(undefined, errorMessage(error));
			}
			return { stopReason: this.stopReason() };
		} finally {
			this.running = false;
			await this.flush();
		}
	}

	private stopReason(): StopReason {
		if (this.cancelled || this.lastStopReason === "aborted") return "cancelled";
		if (this.lastStopReason === "length") return "max_tokens";
		return "end_turn";
	}

	async cancel(): Promise<void> {
		if (!this.running) return;
		this.cancelled = true;
		await this.session.abort();
	}

	private handleEvent(event: AgentSessionEvent): void {
		switch (event.type) {
			case "message_update": {
				if (event.message.role !== "assistant") return;
				const update = event.assistantMessageEvent;
				if (update.type === "text_delta" && update.delta.length > 0) {
					this.notify({ sessionUpdate: "agent_message_chunk", content: textBlock(update.delta) });
				} else if (update.type === "thinking_delta" && update.delta.length > 0) {
					this.notify({ sessionUpdate: "agent_thought_chunk", content: textBlock(update.delta) });
				}
				return;
			}
			case "message_end": {
				if (event.message.role !== "assistant") return;
				const message = event.message;
				this.lastStopReason = message.stopReason;
				if (
					message.stopReason === "error" &&
					message.errorMessage &&
					!this.session.willRetryAssistantMessage(message)
				) {
					this.notify({
						sessionUpdate: "agent_message_chunk",
						content: textBlock(`\n\nError: ${formatErrorMessageForDisplay(message.errorMessage)}`),
					});
				}
				const usage = this.session.getContextUsage();
				if (usage?.tokens !== null && usage?.tokens !== undefined && usage.contextWindow > 0) {
					this.notify({ sessionUpdate: "usage_update", used: usage.tokens, size: usage.contextWindow });
				}
				return;
			}
			case "tool_execution_start": {
				if (isFileMutationTool(event.toolName)) {
					const path = toolPathArg(event.args);
					if (path) {
						const absolute = resolveToCwd(path, this.cwd);
						this.snapshots.set(event.toolCallId, { path: absolute, oldText: readTextFile(absolute) });
					}
				}
				this.notify({
					sessionUpdate: "tool_call",
					toolCallId: event.toolCallId,
					title: toolTitle(event.toolName, event.args),
					kind: toolKind(event.toolName),
					status: "pending",
					locations: toolLocations(event.toolName, event.args, this.cwd),
					rawInput: event.args,
				});
				return;
			}
			case "tool_execution_update": {
				const content = toolResultContent(event.partialResult?.content);
				if (content.length > 0) {
					this.notify({ sessionUpdate: "tool_call_update", toolCallId: event.toolCallId, content });
				}
				return;
			}
			case "tool_execution_end": {
				const snapshot = this.snapshots.get(event.toolCallId);
				this.snapshots.delete(event.toolCallId);
				let content: ToolCallContent[] = toolResultContent(event.result?.content);
				if (snapshot && !event.isError) {
					const newText = readTextFile(snapshot.path);
					if (newText !== undefined) {
						content = [{ type: "diff", path: snapshot.path, oldText: snapshot.oldText ?? null, newText }];
					}
				}
				this.notify({
					sessionUpdate: "tool_call_update",
					toolCallId: event.toolCallId,
					status: event.isError ? "failed" : "completed",
					content,
				});
				return;
			}
			case "session_info_changed":
				this.notify({ sessionUpdate: "session_info_update", title: event.name ?? null });
				return;
			case "thinking_level_changed":
				void this.publishConfigOptions().catch(() => {});
				return;
			default:
				return;
		}
	}

	private async beforeToolCall(
		context: BeforeToolCallContext,
		signal: AbortSignal | undefined,
	): Promise<BeforeToolCallResult | undefined> {
		const { toolCall, args } = context;
		if (this.mode === "ask" && requiresPermission(toolCall.name, args)) {
			const key = permissionScopeKey(toolCall.name);
			if (this.alwaysReject.has(key)) {
				return {
					block: true,
					reason: `The user does not allow ${canonicalToolName(toolCall.name)} in this session.`,
				};
			}
			if (!this.alwaysAllow.has(key)) {
				const decision = await this.requestPermission(toolCall.id, toolCall.name, args, signal);
				if (decision === "allow_always") this.alwaysAllow.add(key);
				if (decision === "reject_always") this.alwaysReject.add(key);
				if (decision === "cancelled") return { block: true, reason: "The permission request was cancelled." };
				if (decision === "reject_once" || decision === "reject_always") {
					return {
						block: true,
						reason: "The user rejected this tool call. Ask how to proceed instead of retrying.",
					};
				}
			}
		}
		this.notify({ sessionUpdate: "tool_call_update", toolCallId: toolCall.id, status: "in_progress" });
		return undefined;
	}

	private async requestPermission(
		toolCallId: string,
		toolName: string,
		args: unknown,
		signal: AbortSignal | undefined,
	): Promise<PermissionOption["kind"] | "cancelled"> {
		const content: ToolCallContent[] = [];
		const snapshot = this.snapshots.get(toolCallId);
		if (snapshot) {
			const preview = previewFileMutation(toolName, args, snapshot.oldText);
			if (preview !== undefined) {
				content.push({ type: "diff", path: snapshot.path, oldText: snapshot.oldText ?? null, newText: preview });
			}
		}
		await this.flush();
		try {
			const response = await this.client.request(
				methods.client.session.requestPermission,
				{
					sessionId: this.id,
					toolCall: {
						toolCallId,
						title: toolTitle(toolName, args),
						kind: toolKind(toolName),
						status: "pending",
						content: content.length > 0 ? content : undefined,
						locations: toolLocations(toolName, args, this.cwd),
						rawInput: args,
					},
					options: PERMISSION_OPTIONS,
				},
				{ cancellationSignal: signal, stopWaitingOnCancel: true },
			);
			if (response.outcome.outcome !== "selected") return "cancelled";
			const selectedId = response.outcome.optionId;
			return PERMISSION_OPTIONS.find((option) => option.optionId === selectedId)?.kind ?? "cancelled";
		} catch {
			return "cancelled";
		}
	}
}

export class CodeifyAcpAgent {
	private readonly options: CodeifyAcpAgentOptions;
	private readonly sessions = new Map<string, AcpSession>();
	private loginController: AbortController | undefined;

	constructor(options: CodeifyAcpAgentOptions) {
		this.options = options;
	}

	createApp(): AgentApp {
		return createAgentApp({ name: "codeify" })
			.onRequest(methods.agent.initialize, () => this.initialize())
			.onRequest(methods.agent.authenticate, async ({ params, signal }) => {
				await this.authenticate(params.methodId, signal);
				return {};
			})
			.onRequest(methods.agent.session.new, async ({ params, client }) => {
				this.requireCredential();
				const session = await this.open(client, await this.options.createSession(params.cwd));
				setTimeout(() => session.publishCommands(), 0);
				return { sessionId: session.id, modes: session.modeState(), configOptions: await session.configOptions() };
			})
			.onRequest(methods.agent.session.load, async ({ params, client }) => {
				this.requireCredential();
				this.sessions.get(params.sessionId)?.dispose();
				this.sessions.delete(params.sessionId);
				const loaded = await this.options.loadSession(params.cwd, params.sessionId);
				if (!loaded) throw RequestError.sessionNotFound(params.sessionId);
				const session = await this.open(client, loaded);
				session.replayHistory();
				await session.flush();
				setTimeout(() => session.publishCommands(), 0);
				return { modes: session.modeState(), configOptions: await session.configOptions() };
			})
			.onRequest(methods.agent.session.list, async ({ params }) => this.listSessions(params.cwd ?? undefined))
			.onRequest(methods.agent.session.prompt, async ({ params }) =>
				this.getSession(params.sessionId).prompt(params.prompt),
			)
			.onNotification(methods.agent.session.cancel, async ({ params }) => {
				await this.sessions.get(params.sessionId)?.cancel();
			})
			.onRequest(methods.agent.session.setMode, async ({ params }) => {
				const session = this.getSession(params.sessionId);
				session.setMode(params.modeId);
				await session.publishConfigOptions();
				return {};
			})
			.onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
				const configOptions = await this.getSession(params.sessionId).setConfigOption(
					params.configId,
					params.value,
				);
				return { configOptions };
			});
	}

	dispose(): void {
		this.loginController?.abort();
		for (const session of this.sessions.values()) session.dispose();
		this.sessions.clear();
	}

	private initialize(): InitializeResponse {
		return {
			protocolVersion: PROTOCOL_VERSION,
			agentInfo: { name: "codeify", title: "Codeify", version: this.options.version },
			agentCapabilities: {
				loadSession: true,
				promptCapabilities: { image: true, embeddedContext: true },
				sessionCapabilities: { list: {} },
			},
			authMethods: [
				{
					id: ACP_OAUTH_METHOD_ID,
					name: "Sign in with Codeify",
					description: "Opens codeify.cc in your browser to sign in",
				},
				{
					id: ACP_TERMINAL_LOGIN_METHOD_ID,
					name: "Sign in from a terminal",
					description: "Sign in with Codeify OAuth or paste a Codeify API key",
					type: "terminal",
					args: ["--login"],
				},
			],
		};
	}

	private async authenticate(methodId: string, signal: AbortSignal): Promise<void> {
		if (methodId !== ACP_OAUTH_METHOD_ID) {
			throw RequestError.invalidParams({ methodId }, `Unsupported authentication method: ${methodId}`);
		}
		this.loginController?.abort();
		const controller = new AbortController();
		this.loginController = controller;
		const onAbort = () => controller.abort();
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			await this.options.login(controller.signal);
		} catch (error) {
			throw RequestError.internalError(undefined, `Codeify sign-in failed: ${errorMessage(error)}`);
		} finally {
			signal.removeEventListener("abort", onAbort);
			if (this.loginController === controller) this.loginController = undefined;
		}
	}

	private requireCredential(): void {
		if (!this.options.hasCredential()) throw RequestError.authRequired();
	}

	private async open(client: AgentContext, session: AgentSession): Promise<AcpSession> {
		const acpSession = new AcpSession(session, client, this.options.defaultMode ?? "ask", () =>
			this.options.hasCredential(),
		);
		this.sessions.set(acpSession.id, acpSession);
		return acpSession;
	}

	private getSession(sessionId: string): AcpSession {
		const session = this.sessions.get(sessionId);
		if (!session) throw RequestError.sessionNotFound(sessionId);
		return session;
	}

	private async listSessions(cwd: string | undefined): Promise<ListSessionsResponse> {
		const sessions = await this.options.listSessions(cwd);
		return {
			sessions: sessions.map((session) => ({
				sessionId: session.id,
				cwd: session.cwd,
				title: session.title ?? null,
				updatedAt: session.updatedAt?.toISOString() ?? null,
			})),
		};
	}
}
