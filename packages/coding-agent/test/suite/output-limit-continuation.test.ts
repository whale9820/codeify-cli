import { type Context, fauxAssistantMessage, fauxThinking, fauxToolCall } from "codeify-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import * as outputGuard from "../../src/core/output-guard.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { runPrintMode } from "../../src/modes/print-mode.ts";
import { createHarness, getAssistantTexts, getMessageText, getUserTexts, type Harness } from "./harness.ts";

describe("output token limit continuation", () => {
	let harness: Harness;
	const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }));

	beforeEach(async () => {
		execute.mockClear();
		harness = await createHarness({
			tools: [{ name: "write", label: "Write", description: "Test tool", parameters: Type.Object({}), execute }],
			settings: { compaction: { enabled: false }, retry: { enabled: false } },
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		harness.cleanup();
	});

	it("retains every partial response in the next request, events, and persisted history", async () => {
		const requests: Context[] = [];
		harness.setResponses([
			fauxAssistantMessage("First part", { stopReason: "length" }),
			(context) => {
				requests.push({ ...context, messages: structuredClone(context.messages) });
				return fauxAssistantMessage("Second part", { stopReason: "length" });
			},
			(context) => {
				requests.push({ ...context, messages: structuredClone(context.messages) });
				return fauxAssistantMessage("Final part");
			},
		]);

		await harness.session.prompt("Write a long answer");

		expect(harness.faux.state.callCount).toBe(3);
		expect(getAssistantTexts(harness)).toEqual(["First part", "Second part", "Final part"]);
		expect(requests[0].messages.map(getMessageText)).toContain("First part");
		expect(requests[1].messages.filter((message) => message.role === "assistant").map(getMessageText)).toEqual([
			"First part",
			"Second part",
		]);
		expect(getMessageText(requests[0].messages.at(-1))).toContain("Continue exactly where it stopped");
		expect(
			harness.sessionManager
				.buildSessionContext()
				.messages.filter((message) => message.role === "assistant")
				.map(getMessageText),
		).toEqual(["First part", "Second part", "Final part"]);
		expect(
			harness
				.eventsOfType("message_end")
				.filter((event) => event.message.role === "assistant")
				.map((event) => getMessageText(event.message)),
		).toEqual(["First part", "Second part", "Final part"]);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		expect(harness.session.isIdle).toBe(true);
	});

	it("continues when the output limit is reached during thinking", async () => {
		harness.setResponses([
			fauxAssistantMessage(fauxThinking("Partial reasoning"), { stopReason: "length" }),
			fauxAssistantMessage("Answer"),
		]);

		await harness.session.prompt("Solve the problem");

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.session.messages.find((message) => message.role === "assistant")?.content).toEqual([
			fauxThinking("Partial reasoning"),
		]);
		expect(getAssistantTexts(harness).at(-1)).toBe("Answer");
	});

	it("honors cancellation after receiving a truncated response", async () => {
		harness.setResponses([fauxAssistantMessage("Partial answer", { stopReason: "length" })]);
		harness.session.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "assistant") void harness.session.abort();
		});

		await harness.session.prompt("Write a long answer");

		expect(harness.faux.state.callCount).toBe(1);
		expect(getAssistantTexts(harness)).toEqual(["Partial answer"]);
		expect(getUserTexts(harness)).toEqual(["Write a long answer"]);
	});

	it("keeps /mot on the next request after /revert and resets to the original model limit", async () => {
		const { session } = harness;
		const original = harness.getModel().maxTokens;
		const mode = Object.create(InteractiveMode.prototype) as { setupEditorSubmitHandler(): void };
		const editor = { setText: vi.fn(), onSubmit: vi.fn() };
		const showError = vi.fn();
		const showStatus = vi.fn();
		Object.assign(mode, {
			runtimeHost: { session },
			defaultEditor: editor,
			editor,
			showError,
			showStatus,
			chatContainer: { clear: vi.fn() },
			renderInitialMessages: vi.fn(),
		});
		mode.setupEditorSubmitHandler();
		const limits: number[] = [];
		harness.setResponses([
			fauxAssistantMessage("First answer"),
			(_context, options, _state, model) => {
				limits.push(options?.maxTokens ?? model.maxTokens);
				return fauxAssistantMessage("Replacement answer");
			},
		]);

		await session.prompt("First prompt");
		await editor.onSubmit("/mot 512");
		expect(session.model?.maxTokens).toBe(512);
		await editor.onSubmit(`/mot ${original + 1}`);
		for (const invalid of ["0", "-1", "1.5", "1e3", "12 extra", "9007199254740992"]) {
			await editor.onSubmit(`/mot ${invalid}`);
		}
		expect(showError).toHaveBeenCalledTimes(6);
		await editor.onSubmit("/revert");
		expect(editor.setText).toHaveBeenLastCalledWith("First prompt");
		await editor.onSubmit("/mot");
		expect(showStatus).toHaveBeenLastCalledWith(expect.stringContaining(String(original + 1)));
		await session.prompt("Replacement prompt");
		expect(limits).toEqual([original + 1]);
		expect(harness.getModel().maxTokens).toBe(original);
		await editor.onSubmit("/mot reset");
		expect(session.state.model.maxTokens).toBe(original);
		expect(session.model?.maxTokens).toBe(original);
	});

	it("applies the override only when its model is active", async () => {
		harness.cleanup();
		harness = await createHarness({ models: [{ id: "first" }, { id: "second", maxTokens: 8192 }] });
		const { session } = harness;
		session.setMaxOutputTokens(2048);
		await session.setModel(harness.getModel("second")!);
		expect(session.state.model.maxTokens).toBe(8192);
		await session.cycleModel();
		expect(session.state.model.maxTokens).toBe(2048);
	});

	it("retries output token limit errors and keeps the discovered cap for the session", async () => {
		harness.cleanup();
		harness = await createHarness({
			models: [{ id: "faux-1", maxTokens: 262_144 }],
			settings: { compaction: { enabled: false }, retry: { enabled: false } },
		});
		const retriedRequests: Array<{ modelMaxTokens: number; effectiveMaxTokens: number }> = [];
		harness.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage:
					'Error: 400: {"type":"invalid_request_error","message":"Output token limit must be between 1 and 131072","code":"unsupported_request","param":null}',
			}),
			(_context, options, _state, model) => {
				retriedRequests.push({
					modelMaxTokens: model.maxTokens,
					effectiveMaxTokens: options?.maxTokens ?? model.maxTokens,
				});
				return fauxAssistantMessage("Recovered");
			},
			fauxAssistantMessage("Next turn"),
		]);

		await harness.session.prompt("First request");

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.session.state.model.maxTokens).toBe(131_072);
		expect(retriedRequests).toEqual([{ modelMaxTokens: 131_072, effectiveMaxTokens: 131_072 }]);
		expect(harness.eventsOfType("auto_retry_start").map((event) => event.errorMessage)).toEqual([
			'Error: 400: {"type":"invalid_request_error","message":"Output token limit must be between 1 and 131072","code":"unsupported_request","param":null}',
		]);

		await harness.session.prompt("Second request");

		expect(harness.faux.state.callCount).toBe(3);
		expect(harness.session.state.model.maxTokens).toBe(131_072);
		harness.session.setMaxOutputTokens(200_000);
		await harness.session.revertLastTurn();
		expect(harness.session.model?.maxTokens).toBe(131_072);
		harness.session.setMaxOutputTokens(4096);
		expect(harness.session.state.model.maxTokens).toBe(4096);
		harness.session.setMaxOutputTokens(undefined);
		expect(harness.session.state.model.maxTokens).toBe(131_072);
	});

	it.each(["steer", "followUp"] as const)("prioritizes queued %s input over the automatic prompt", async (method) => {
		harness.setResponses([
			fauxAssistantMessage("Partial answer", { stopReason: "length" }),
			fauxAssistantMessage("Updated answer"),
		]);
		harness.session.subscribe((event) => {
			if (
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				event.message.stopReason === "length"
			) {
				void harness.session[method]("Changed request");
			}
		});

		await harness.session.prompt("Write a long answer");

		expect(harness.faux.state.callCount).toBe(2);
		expect(getUserTexts(harness)).toEqual(["Write a long answer", "Changed request"]);
	});

	it("rejects truncated tool calls and executes only the complete reissued call", async () => {
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("write", {})], { stopReason: "length" }),
			fauxAssistantMessage([fauxToolCall("write", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("Done"),
		]);

		await harness.session.prompt("Write the file");

		expect(harness.faux.state.callCount).toBe(3);
		expect(execute).toHaveBeenCalledTimes(1);
		expect(harness.session.messages.filter((message) => message.role === "toolResult")).toMatchObject([
			{ isError: true },
			{ isError: false },
		]);
		expect(getUserTexts(harness)).toEqual(["Write the file"]);
	});

	it.each(["stop", "error", "aborted"] as const)(
		"does not automatically continue a %s response",
		async (stopReason) => {
			harness.setResponses([fauxAssistantMessage("Existing output", { stopReason })]);

			await harness.session.prompt("Answer");

			expect(harness.faux.state.callCount).toBe(1);
			expect(getAssistantTexts(harness)).toEqual(["Existing output"]);
		},
	);

	it.each(["stop", "error", "aborted"] as const)(
		"prints all continuation chunks when the final response has reason %s",
		async (stopReason) => {
			const output = vi.spyOn(outputGuard, "writeRawStdout").mockImplementation(() => {});
			vi.spyOn(outputGuard, "flushRawStdout").mockResolvedValue(undefined);
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			const runtime = {
				session: harness.session,
				setRebindSession: vi.fn(),
				dispose: vi.fn(async () => {}),
			} as unknown as AgentSessionRuntime;
			harness.setResponses([
				fauxAssistantMessage("First ", { stopReason: "length" }),
				fauxAssistantMessage("second ", { stopReason: "length" }),
				fauxAssistantMessage("last", {
					stopReason,
					errorMessage: stopReason === "stop" ? undefined : "Interrupted",
				}),
			]);

			const exitCode = await runPrintMode(runtime, { mode: "text", initialMessage: "Write a long answer" });

			expect(output.mock.calls.map(([text]) => text).join("")).toBe("First second last\n");
			expect(exitCode).toBe(stopReason === "stop" ? 0 : 1);
			expect(error).toHaveBeenCalledTimes(stopReason === "stop" ? 0 : 1);
		},
	);

	it("keeps print mode limited to the final answer after successful intermediate responses", async () => {
		const output = vi.spyOn(outputGuard, "writeRawStdout").mockImplementation(() => {});
		vi.spyOn(outputGuard, "flushRawStdout").mockResolvedValue(undefined);
		const runtime = {
			session: harness.session,
			setRebindSession: vi.fn(),
			dispose: vi.fn(async () => {}),
		} as unknown as AgentSessionRuntime;
		harness.setResponses([fauxAssistantMessage("Earlier answer"), fauxAssistantMessage("Final answer")]);

		const exitCode = await runPrintMode(runtime, {
			mode: "text",
			initialMessage: "First request",
			messages: ["Next request"],
		});

		expect(output.mock.calls.map(([text]) => text).join("")).toBe("Final answer\n");
		expect(exitCode).toBe(0);
	});
});
