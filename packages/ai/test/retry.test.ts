import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import {
	isPermanentProviderError,
	isReconnectableProviderError,
	isRetryableAssistantError,
	type RetryPolicy,
	resolveAssistantRetryLimit,
	retryAssistantCall,
} from "../src/utils/retry.ts";

const openAIExplicitRetryMessage =
	"An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists. Please include the request ID req_******** in your message.";
const bedrockExplicitRetryMessage =
	'{"message":"The system encountered an unexpected error during processing. Try your request again."}';
const nvidiaNIMResourceExhaustedMessage = "ResourceExhausted: Worker local total request limit reached (288/48)";
const bunFetchSocketClosedMessage =
	"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
const openAIResponsesEarlyEofMessage = "OpenAI Responses stream ended before a terminal response event";
const invalidToolCallArgumentsMessage =
	"Error: 上游生成的工具调用参数不是合法 JSON，本轮**未执行任何工具**；网关已按协议返回失败，请重试该轮。上游详情：upstream tool-call echo  \n contains invalid JSON arguments; no tools were emitted";
const dahlStreamInterruptedMessage =
	'Error: {"type": "error", "error": {"type": "server_tool_error", "code": "upstream_error", "message": "Dahl stream interrupted"}}';

describe("provider retry classification", () => {
	it("matches explicit provider retry guidance", () => {
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: openAIExplicitRetryMessage }),
			),
		).toBe(true);
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: bedrockExplicitRetryMessage }),
			),
		).toBe(true);
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: nvidiaNIMResourceExhaustedMessage }),
			),
		).toBe(true);
	});

	it("matches Bun fetch socket drop wording", () => {
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: bunFetchSocketClosedMessage }),
			),
		).toBe(true);
	});

	it("matches OpenAI Responses streams that end before terminal events", () => {
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: openAIResponsesEarlyEofMessage }),
			),
		).toBe(true);
	});

	it("matches transport stream read errors", () => {
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "Error: stream_read_error" }),
			),
		).toBe(true);
	});

	it.each([
		"Expected ':' after property name in JSON at position 4058 (line 1 column 4059)",
		"Error: Expected ',' or '}' after property value in JSON at position 4077 (line 1 column 4078)",
		"Expected ',' or '}' after property value in JSON at position 8184 (line 1 column 8185)",
		"Error: Expected ',' or ']' after array element in JSON at position 4083 (line 1 column 4084)",
		"Error: Unterminated string in JSON at position 2621 (line 1 column 2622)",
		"Expected double-quoted property name in JSON at position 21751 (line 1 column 21752)",
		"server_tool_stream_failed: JSONDecodeError: Illegal trailing comma before end of array: line 1 column 1705 (char 1704)",
		"server_tool_stream_failed: JSONDecodeError: Expecting ',' delimiter: line 1 column 12 (char 11)",
		"JSONDecodeError: Unterminated string starting at: line 1 column 4 (char 3)",
		"JSONDecodeError: Expecting value: line 1 column 1 (char 0)",
		"server_tool_stream_failed: upstream tool stream closed",
		invalidToolCallArgumentsMessage,
	])("matches malformed JSON error %s", (errorMessage) => {
		expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(true);
	});

	it("keeps provider limit errors non-retryable", () => {
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 quota exceeded" }),
			),
		).toBe(false);
	});

	it.each([
		"API Error (522): 522 status code (no body)",
		"522 status code (no body)",
		"521 status code (no body)",
		"500 status code (no body)",
		"Request timed out.",
		"Error: Request timed out.",
		"No reply was received after a long waiting time. Try again or start a new session.",
		'Error: {"error":{"message":"No reply was received after a long waiting time. Try again or start a new session."}}',
		"no output within 30s",
		"Error: no output within 30s",
		"upstream_error: connection reset",
		"Error: upstream_error: timeout",
		"Error: upstream stream failed: ReadError: ReadError",
		"upstream stream failed: ReadError: ReadError",
		"Error: upstream stream failed: RemoteProtocolError: peer closed connection without sending complete message body (incomplete chunked read)",
		"Error: upstream_http2_stream_error: Upstream HTTP/2 stream failed",
		"Error: Upstream HTTP/2 stream failed",
		"Error: Upstream response stream was interrupted",
		dahlStreamInterruptedMessage,
		"Dahl stream interrupted",
		"RemoteProtocolError: peer closed connection without sending complete message body (incomplete chunked read)",
		"unexpected EOF",
		"Error: unexpected eof",
		"UnexpectedEOF",
	])("reconnects on %s", (errorMessage) => {
		expect(isReconnectableProviderError(errorMessage)).toBe(true);
		expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(true);
		expect(resolveAssistantRetryLimit(errorMessage, 1)).toBe(1);
		expect(resolveAssistantRetryLimit(errorMessage, 8)).toBe(2);
		expect(resolveAssistantRetryLimit(errorMessage, 0)).toBe(0);
	});

	it("does not treat client errors or unrelated timeouts as reconnects", () => {
		expect(isReconnectableProviderError("API Error (403): 403 status code (no body)")).toBe(false);
		expect(isReconnectableProviderError("context window 1500 tokens exceeded")).toBe(false);
		expect(isReconnectableProviderError("Codex SSE response headers timed out after 1000ms")).toBe(false);
		expect(isReconnectableProviderError("upstream_error: ANYTHING_HERE")).toBe(false);
		expect(isReconnectableProviderError("unknown: Unable to forward upstream stream")).toBe(false);
	});

	it.each([
		"Provider returned error",
		"upstream_error: model returned an unknown error",
		"Unknown model with 500 available tokens",
		"400 invalid_request_error: timeout must be a number",
		"API Error (403): provider returned internal server error text",
		"HTTP 404: model 503 is unknown",
		// 429 is also used for billing/account exhaustion; the status alone must never retry.
		'Error: 429: {"code":"1113","message":"Insufficient balance or no resource package. Please recharge."}',
		"429 status code (no body)",
		'Error: 429: {"error":{"type":"insufficient_balance","message":"Insufficient balance"}}',
		"408 status code (no body)",
	])("does not retry unlisted and permanent errors: %s", (errorMessage) => {
		expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(false);
	});

	it.each([
		"429 too many requests",
		"Error: 429: rate limit exceeded",
		"HTTP 429: rate limit exceeded; api_key=secret-key",
		"API Error (429): overloaded_error",
		"408 Request Timeout",
		"408 request_timeout",
		"408: No reply was received after a long waiting time. Try again or start a new session.",
	])("retries 408/429 only when the body names a listed transient condition: %s", (errorMessage) => {
		expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(true);
	});

	it("classifies permanent vs recoverable provider errors", () => {
		for (const errorMessage of [
			"Blocked by model safeguards: policy",
			"401 Unauthorized",
			"API Error (403): Forbidden",
			"400 invalid_request_error: bad parameter",
			"404 model not found",
			"429 quota exceeded",
			'Error: 429: {"error":{"type":"insufficient_balance","message":"Insufficient balance"}}',
			"Insufficient balance",
			"429 status code (no body)",
		]) {
			expect(
				isPermanentProviderError(fauxAssistantMessage("", { stopReason: "error", errorMessage })),
				errorMessage,
			).toBe(true);
		}

		for (const errorMessage of [
			"No reply was received after a long waiting time. Try again or start a new session.",
			"Request timed out.",
			"504 Gateway Timeout",
			"429 too many requests",
			"408 status code (no body)",
			"overloaded_error",
			"network unstable please try again",
			"Temporary upstream interruption",
		]) {
			expect(
				isPermanentProviderError(fauxAssistantMessage("", { stopReason: "error", errorMessage })),
				errorMessage,
			).toBe(false);
		}

		expect(isPermanentProviderError(fauxAssistantMessage("ok"))).toBe(false);
		expect(
			isPermanentProviderError(fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "Aborted" })),
		).toBe(false);
	});

	it("classifies assistant error messages", () => {
		expect(
			isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" })),
		).toBe(true);
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "524 status code (no body)" }),
			),
		).toBe(true);
		expect(isRetryableAssistantError(fauxAssistantMessage("not an error"))).toBe(false);
	});
});

describe("retryAssistantCall", () => {
	const disabled: RetryPolicy = { enabled: false, maxRetries: 3, baseDelayMs: 0 };
	const enabled: RetryPolicy = { enabled: true, maxRetries: 3, baseDelayMs: 0 };

	it("limits JSONDecodeError Extra data retries to one", () => {
		expect(resolveAssistantRetryLimit("JSONDecodeError: Extra data: line 1 column 83 (char 82)", 3)).toBe(1);
		expect(resolveAssistantRetryLimit("JSONDecodeError: Extra data: line 1 column 83 (char 82)", 0)).toBe(0);
	});

	it.each([
		"Expected double-quoted property name in JSON at position 21751",
		"Error: Expected ',' or '}' after property value in JSON at position 4077 (line 1 column 4078)",
		"Expected ',' or '}' after property value in JSON at position 8184 (line 1 column 8185)",
		"Error: Expected ',' or ']' after array element in JSON at position 4083 (line 1 column 4084)",
		"server_tool_stream_failed: JSONDecodeError: Illegal trailing comma before end of array: line 1 column 1705 (char 1704)",
		"server_tool_stream_failed: upstream tool stream closed",
		invalidToolCallArgumentsMessage,
	])("caps malformed JSON retries at two and retains the final diagnostic for %s", async (errorMessage) => {
		const produce = vi.fn(async () => fauxAssistantMessage("", { stopReason: "error", errorMessage }));
		const onRetryFinished = vi.fn();
		const result = await retryAssistantCall(produce, { ...enabled, maxRetries: 10 }, undefined, { onRetryFinished });
		expect(produce).toHaveBeenCalledTimes(3);
		expect(result.errorMessage).toBe("network unstable please try again");
		expect(result.diagnostics).toMatchObject([{ type: "malformed_json", error: { message: errorMessage } }]);
		expect(onRetryFinished).toHaveBeenCalledWith(false, 2, "network unstable please try again");
	});

	it("returns a successful response immediately without retrying", async () => {
		const produce = vi.fn(async () => fauxAssistantMessage("ok"));
		const res = await retryAssistantCall(produce, enabled, undefined);
		expect(res.content).toEqual([{ type: "text", text: "ok" }]);
		expect(produce).toHaveBeenCalledTimes(1);
	});

	it("does not retry an aborted message", async () => {
		const produce = vi.fn(async () => fauxAssistantMessage("", { stopReason: "aborted" }));
		const onRetryScheduled = vi.fn();
		const res = await retryAssistantCall(produce, enabled, undefined, { onRetryScheduled });
		expect(res.stopReason).toBe("aborted");
		expect(produce).toHaveBeenCalledTimes(1);
		expect(onRetryScheduled).not.toHaveBeenCalled();
	});

	it("does not retry a non-retryable error (quota/billing)", async () => {
		const produce = vi.fn(async () =>
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "insufficient_quota" }),
		);
		const onRetryScheduled = vi.fn();
		const onRetryFinished = vi.fn();
		const res = await retryAssistantCall(produce, enabled, undefined, { onRetryScheduled, onRetryFinished });
		expect(res.stopReason).toBe("error");
		expect(produce).toHaveBeenCalledTimes(1);
		expect(onRetryScheduled).not.toHaveBeenCalled();
		expect(onRetryFinished).not.toHaveBeenCalled();
	});

	it.each([
		'Error: 429: {"code":"1113","message":"Insufficient balance or no resource package. Please recharge."}',
		"429 status code (no body)",
		"408 status code (no body)",
	])("does not retry a 4xx whose body is not on the allowlist: %s", async (errorMessage) => {
		const produce = vi.fn(async () => fauxAssistantMessage("", { stopReason: "error", errorMessage }));
		const onRetryScheduled = vi.fn();
		const res = await retryAssistantCall(produce, enabled, undefined, { onRetryScheduled });
		expect(res.stopReason).toBe("error");
		expect(res.errorMessage).toBe(errorMessage);
		expect(produce).toHaveBeenCalledTimes(1);
		expect(onRetryScheduled).not.toHaveBeenCalled();
	});

	it("retries a transient error up to maxRetries then returns the final error", async () => {
		const produce = vi.fn(async () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" }));
		const onRetryScheduled = vi.fn();
		const onRetryFinished = vi.fn();
		const res = await retryAssistantCall(produce, { ...enabled, maxRetries: 1 }, undefined, {
			onRetryScheduled,
			onRetryFinished,
		});
		expect(res.stopReason).toBe("error");
		expect(produce).toHaveBeenCalledTimes(2);
		expect(onRetryScheduled).toHaveBeenCalledTimes(1);
		expect(onRetryFinished).toHaveBeenCalledWith(false, 1, "terminated");
	});

	it("stops retrying once a call succeeds", async () => {
		let n = 0;
		const produce = vi.fn(async () => {
			n++;
			return n < 3
				? fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" })
				: fauxAssistantMessage("recovered");
		});
		const onRetryFinished = vi.fn();
		const res = await retryAssistantCall(produce, enabled, undefined, { onRetryFinished });
		expect(res.content).toEqual([{ type: "text", text: "recovered" }]);
		expect(produce).toHaveBeenCalledTimes(3);
		expect(onRetryFinished).toHaveBeenCalledWith(true, 2);
	});

	it("retries a request that could not be completed", async () => {
		const produce = vi
			.fn()
			.mockResolvedValueOnce(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "Error: Request could not be completed" }),
			)
			.mockResolvedValueOnce(fauxAssistantMessage("recovered"));
		const result = await retryAssistantCall(produce, enabled, undefined);
		expect(result.content).toEqual([{ type: "text", text: "recovered" }]);
		expect(produce).toHaveBeenCalledTimes(2);
	});

	it.each([
		"upstream_account_unavailable",
		"No upstream account is currently available. Please retry later.",
		'Error: {"type":"error","code":"upstream_account_unavailable","message":"No upstream account is currently available. Please retry later.","param":null,"error":{"message":"No upstream account is currently available. Please retry later.","type":"upstream_error","code":"upstream_account_unavailable"}}',
	])("retries unavailable upstream accounts within the configured budget: %s", async (errorMessage) => {
		const produce = vi.fn(async () => fauxAssistantMessage("", { stopReason: "error", errorMessage }));
		const onRetryScheduled = vi.fn();
		const onRetryFinished = vi.fn();
		const result = await retryAssistantCall(produce, enabled, undefined, { onRetryScheduled, onRetryFinished });
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(errorMessage);
		expect(produce).toHaveBeenCalledTimes(3);
		expect(onRetryScheduled).toHaveBeenCalledTimes(2);
		expect(onRetryFinished).toHaveBeenCalledWith(false, 2, errorMessage);
	});

	it("reports an aborted retried call as unsuccessful", async () => {
		let n = 0;
		const produce = vi.fn(async () => {
			n++;
			return n === 1
				? fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" })
				: fauxAssistantMessage("", { stopReason: "aborted" });
		});
		const onRetryFinished = vi.fn();
		const res = await retryAssistantCall(produce, enabled, undefined, { onRetryFinished });
		expect(res.stopReason).toBe("aborted");
		expect(produce).toHaveBeenCalledTimes(2);
		expect(onRetryFinished).toHaveBeenCalledWith(false, 1);
	});

	it("retries reconnectable failures at most twice", async () => {
		for (const errorMessage of [
			"API Error (522): 522 status code (no body)",
			"Request timed out.",
			"no output within 30s",
			"upstream_error: connection reset",
			"Error: upstream stream failed: ReadError: ReadError",
			"Error: upstream stream failed: RemoteProtocolError: peer closed connection without sending complete message body (incomplete chunked read)",
			"Error: upstream_http2_stream_error: Upstream HTTP/2 stream failed",
			"Error: Upstream response stream was interrupted",
			dahlStreamInterruptedMessage,
			"unexpected EOF",
		]) {
			const produce = vi.fn(async () => fauxAssistantMessage("", { stopReason: "error", errorMessage }));
			const onRetryScheduled = vi.fn();
			const res = await retryAssistantCall(produce, enabled, undefined, { onRetryScheduled });
			expect(res.stopReason).toBe("error");
			expect(produce).toHaveBeenCalledTimes(3);
			expect(onRetryScheduled).toHaveBeenCalledTimes(2);
			expect(onRetryScheduled).toHaveBeenLastCalledWith(2, 2, 0, errorMessage);
		}
	});

	it("does not retry a 522 when policy is disabled", async () => {
		const produce = vi.fn(async () =>
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "API Error (522): 522 status code (no body)" }),
		);
		const res = await retryAssistantCall(produce, disabled, undefined);
		expect(res.stopReason).toBe("error");
		expect(produce).toHaveBeenCalledTimes(1);
	});

	it("does not retry when policy is disabled", async () => {
		const produce = vi.fn(async () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" }));
		const onRetryScheduled = vi.fn();
		const onRetryFinished = vi.fn();
		const res = await retryAssistantCall(produce, disabled, undefined, { onRetryScheduled, onRetryFinished });
		expect(res.stopReason).toBe("error");
		expect(produce).toHaveBeenCalledTimes(1);
		expect(onRetryScheduled).not.toHaveBeenCalled();
		expect(onRetryFinished).not.toHaveBeenCalled();
	});

	it("emits onRetryAttemptStart after backoff before each retried call", async () => {
		const events: string[] = [];
		let n = 0;
		const produce = vi.fn(async () => {
			events.push(`produce:${n}`);
			n++;
			return n < 3
				? fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" })
				: fauxAssistantMessage("recovered");
		});
		const onRetryScheduled = vi.fn((attempt: number) => {
			events.push(`retry:${attempt}`);
		});
		const onRetryAttemptStart = vi.fn(() => {
			events.push("attempt-start");
		});
		const res = await retryAssistantCall(produce, enabled, undefined, { onRetryScheduled, onRetryAttemptStart });
		expect(res.content).toEqual([{ type: "text", text: "recovered" }]);
		expect(onRetryScheduled).toHaveBeenCalledTimes(2);
		expect(onRetryAttemptStart).toHaveBeenCalledTimes(2);
		expect(events).toEqual([
			"produce:0",
			"retry:1",
			"attempt-start",
			"produce:1",
			"retry:2",
			"attempt-start",
			"produce:2",
		]);
	});

	it("aborts backoff sleep via signal, returns an aborted message, and emits onRetryFinished(false)", async () => {
		const controller = new AbortController();
		const produce = vi.fn(async () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" }));
		const policy: RetryPolicy = { enabled: true, maxRetries: 5, baseDelayMs: 10_000 };
		const onRetryFinished = vi.fn();
		const p = retryAssistantCall(produce, policy, controller.signal, { onRetryFinished });
		// Let one error call resolve and the first backoff sleep start, then abort.
		await vi.waitFor(() => expect(produce).toHaveBeenCalled());
		controller.abort();
		const res = await p;
		expect(res.stopReason).toBe("aborted");
		expect(res.errorMessage).toBeUndefined();
		expect(produce).toHaveBeenCalledTimes(1);
		expect(onRetryFinished).toHaveBeenCalledWith(false, 1, "terminated");
	});
});
