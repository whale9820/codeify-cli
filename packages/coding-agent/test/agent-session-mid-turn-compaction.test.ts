import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentTool } from "codeify-agent-core";
import type { Context, Usage } from "codeify-ai";
import { type AssistantMessage, type AssistantMessageEvent, EventStream, getModel } from "codeify-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentSession, type AgentSessionEvent } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { convertToLlm } from "../src/core/messages.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

class MockAssistantStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	constructor() {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("Unexpected event type");
			},
		);
	}
}

function usage(input: number, output: number): Usage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function textOf(context: Context, index: number): string {
	const content = context.messages[index]?.content;
	if (typeof content === "string") return content;
	return (content ?? [])
		.filter((block) => block.type === "text")
		.map((block) => (block.type === "text" ? block.text : ""))
		.join("\n");
}

// Long enough that the compaction cut lands on it when keepRecentTokens is 50.
const PROMPT = "Search the repository. ".repeat(20);

describe("AgentSession mid-turn auto-compaction", () => {
	let session: AgentSession | undefined;
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `codeify-mid-turn-compaction-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		session?.dispose();
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true });
		}
	});

	/** Runs one prompt whose first response is a tool call reporting `contextFraction` of the context window as used. */
	async function promptWithToolCall(contextFraction: number): Promise<{
		modelContextWindow: number;
		contexts: Context[];
		events: AgentSessionEvent[];
	}> {
		const model = getModel("anthropic", "claude-sonnet-4-6")!;
		const toolCallInput = Math.floor(model.contextWindow * contextFraction);
		const echoTool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text back",
			parameters: Type.Object({ text: Type.String() }),
			execute: async () => ({ content: [{ type: "text", text: "echoed" }], details: undefined }),
		};
		const assistant = (overrides: Partial<AssistantMessage>): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: usage(10, 5),
			stopReason: "stop",
			timestamp: Date.now(),
			...overrides,
		});

		const contexts: Context[] = [];
		let callCount = 0;
		const agent = new Agent({
			initialState: { model, systemPrompt: "Test", tools: [] },
			convertToLlm,
			streamFn: (_model, context) => {
				callCount++;
				contexts.push(context);
				const stream = new MockAssistantStream();
				queueMicrotask(() => {
					const msg =
						callCount === 1
							? assistant({
									content: [
										{ type: "text", text: "Looking that up now." },
										{ type: "toolCall", id: "call_1", name: "echo", arguments: { text: "hello" } },
									],
									usage: usage(toolCallInput, 10),
									stopReason: "toolUse",
								})
							: callCount === 2
								? // Compaction summary request.
									assistant({ content: [{ type: "text", text: "COMPACTED SUMMARY" }] })
								: assistant({ content: [{ type: "text", text: "Final answer." }], usage: usage(50, 5) });
					stream.push({ type: "start", partial: msg });
					stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
				});
				return stream;
			},
		});

		const sessionManager = SessionManager.inMemory();
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		settingsManager.applyOverrides({ compaction: { keepRecentTokens: 50 } });
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);

		session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader(),
			baseToolsOverride: { echo: echoTool },
		});

		// Earlier exchange that becomes the summarized history.
		const now = Date.now();
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Earlier prompt" }],
			timestamp: now - 2000,
		});
		sessionManager.appendMessage(
			assistant({ content: [{ type: "text", text: "Earlier reply" }], timestamp: now - 1000 }),
		);
		session.agent.state.messages = sessionManager.buildSessionContext().messages;

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));
		await session.prompt(PROMPT);

		return { modelContextWindow: model.contextWindow, contexts, events };
	}

	it("compacts before the next provider request when a tool-call response crosses the threshold", async () => {
		const { modelContextWindow, contexts, events } = await promptWithToolCall(0.85);
		expect(modelContextWindow).toBeGreaterThan(0);

		// Tool-call response, compaction summary, final answer.
		expect(contexts).toHaveLength(3);

		// The summary request ran after the tool result was recorded and summarized the earlier exchange.
		expect(textOf(contexts[1]!, contexts[1]!.messages.length - 1)).toContain("Earlier prompt");

		// The next provider request in the same run already uses the compacted transcript.
		expect(contexts[2]!.messages.map((message) => message.role)).toEqual(["user", "user", "assistant", "toolResult"]);
		expect(textOf(contexts[2]!, 0)).toContain("COMPACTED SUMMARY");
		expect(textOf(contexts[2]!, 1)).toBe(PROMPT);

		// Threshold compaction ran between tool batches, before the run ended.
		const types = events.map((event) => event.type);
		expect(types.indexOf("compaction_start")).toBeGreaterThan(types.indexOf("turn_end"));
		expect(types.indexOf("compaction_end")).toBeLessThan(types.lastIndexOf("turn_start"));
		expect(types.filter((type) => type === "compaction_start")).toHaveLength(1);
		expect(events.find((event) => event.type === "compaction_start")).toEqual({
			type: "compaction_start",
			reason: "threshold",
		});

		// No duplicate transcript entries after the loop adopted the compacted context.
		expect(session!.agent.state.messages.map((message) => message.role)).toEqual([
			"compactionSummary",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(session!.isStreaming).toBe(false);
	});

	it("does not compact mid-turn while a tool-call response stays below the threshold", async () => {
		const { modelContextWindow, contexts, events } = await promptWithToolCall(0.5);
		expect(modelContextWindow).toBeGreaterThan(0);

		expect(contexts).toHaveLength(2);
		expect(events.some((event) => event.type === "compaction_start" || event.type === "compaction_end")).toBe(false);
		expect(session!.agent.state.messages.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
	});
});
