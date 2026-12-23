import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { Api, AssistantMessage, Model, SimpleStreamOptions } from "../src/types.ts";
import { completeSummaryCall } from "../src/utils/summary-call.ts";

const model: Model<Api> = {
	id: "test",
	name: "test",
	api: "anthropic-messages",
	provider: "codeify",
	baseUrl: "https://example.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 64000,
};
const policy = { enabled: true, maxRetries: 2, baseDelayMs: 0 };
const malformed = "server_tool_stream_failed: JSONDecodeError: Expecting ',' delimiter: line 1 column 12 (char 11)";

function run(responses: AssistantMessage[], retry = policy, signal?: AbortSignal) {
	const produce = vi.fn(async (_options: SimpleStreamOptions) => responses.shift()!);
	const result = completeSummaryCall(produce, model, { maxTokens: 1000, reasoning: "high", signal }, retry);
	return { produce, result };
}

describe("completeSummaryCall", () => {
	it("returns a complete summary after one request", async () => {
		const { produce, result } = run([fauxAssistantMessage("summary")]);
		expect(await result).toMatchObject({ stopReason: "stop" });
		expect(produce).toHaveBeenCalledTimes(1);
	});

	it.each([
		["cut off", fauxAssistantMessage("partial", { stopReason: "length" })],
		["empty", fauxAssistantMessage("")],
	])("requests a %s summary again without reasoning and with the full output limit", async (_name, first) => {
		first.usage = { ...first.usage, output: 7 };
		const second = fauxAssistantMessage("complete");
		second.usage = { ...second.usage, output: 5 };
		const { produce, result } = run([first, second]);
		expect(await result).toMatchObject({ stopReason: "stop", content: second.content, usage: { output: 12 } });
		expect(produce).toHaveBeenCalledTimes(2);
		expect(produce.mock.calls[1][0].maxTokens).toBe(64000);
		expect(produce.mock.calls[1][0]).not.toHaveProperty("reasoning");
	});

	it.each([
		["cut off", () => fauxAssistantMessage("partial", { stopReason: "length" })],
		["empty", () => fauxAssistantMessage("")],
	])("fails when the summary is still %s", async (message, create) => {
		const { produce, result } = run([create(), create()]);
		expect(await result).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining(message) });
		expect(produce).toHaveBeenCalledTimes(2);
	});

	it("recovers from persistent malformed JSON with the changed request", async () => {
		const failed = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: malformed });
		const { produce, result } = run([failed(), failed(), failed(), fauxAssistantMessage("summary")]);
		expect(await result).toMatchObject({ stopReason: "stop" });
		expect(produce).toHaveBeenCalledTimes(4);
	});

	it("reports the actual error when every attempt fails", async () => {
		const failed = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: malformed });
		const { result } = run([failed(), failed(), failed(), failed()]);
		expect(await result).toMatchObject({ stopReason: "error", errorMessage: malformed });
	});

	it("does not repeat errors when retries are disabled", async () => {
		const { produce, result } = run([fauxAssistantMessage("", { stopReason: "error", errorMessage: malformed })], {
			...policy,
			enabled: false,
		});
		expect(await result).toMatchObject({ errorMessage: malformed });
		expect(produce).toHaveBeenCalledTimes(1);
	});

	it("does not send another request after cancellation", async () => {
		const { produce, result } = run(
			[fauxAssistantMessage("", { stopReason: "aborted" })],
			policy,
			AbortSignal.abort(),
		);
		expect(await result).toMatchObject({ stopReason: "aborted" });
		expect(produce).toHaveBeenCalledTimes(1);
	});
});
