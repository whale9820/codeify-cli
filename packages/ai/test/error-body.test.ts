// Unit tests for the shared provider error-body normalizer.
//
// See issues/provider-error-body-passthrough. These cover one synthesized error
// object per SDK shape (Mistral, openai APIError, @google/genai ApiError, AWS
// Bedrock ServiceException), plus the non-Error fallback, truncation, the empty
// parsed-body edge case, and the formatProviderError compose helper.

import { describe, expect, it } from "vitest";
import {
	formatErrorMessageForDisplay,
	formatProviderError,
	MAX_PROVIDER_ERROR_BODY_CHARS,
	normalizeProviderError,
} from "../src/utils/error-body.ts";

describe("normalizeProviderError", () => {
	it("extracts status and body from a Mistral-shaped error", () => {
		const error = Object.assign(new Error("Mistral request failed"), {
			statusCode: 403,
			body: '{"error":"blocked by gateway WAF"}',
		});

		const norm = normalizeProviderError(error);

		expect(norm.status).toBe(403);
		expect(norm.body).toBe('{"error":"blocked by gateway WAF"}');
		expect(norm.messageCarriesBody).toBe(false);
	});

	it("reads the parsed body off an openai APIError when the message is opaque", () => {
		// makeMessage(status, error, message) yields "<status> status code (no body)"
		// when the parsed body is unparsed, while the body stays on error.error.
		const error = Object.assign(new Error("403 status code (no body)"), {
			status: 403,
			error: { error: "blocked by gateway WAF" },
		});

		const norm = normalizeProviderError(error);

		expect(norm.status).toBe(403);
		expect(norm.body).toBe('{"error":"blocked by gateway WAF"}');
		expect(norm.messageCarriesBody).toBe(false);
	});

	it("preserves the message when @google/genai already folds the body into it", () => {
		const body = { error: { code: 403, message: "Permission denied" } };
		const error = Object.assign(new Error(JSON.stringify(body)), {
			status: 403,
		});

		const norm = normalizeProviderError(error);

		expect(norm.status).toBe(403);
		expect(norm.messageCarriesBody).toBe(true);
		expect(norm.message).toBe(JSON.stringify(body));
	});

	it("extracts status and body from a Bedrock-shaped ServiceException", () => {
		const error = Object.assign(new Error("UnknownError"), {
			name: "UnknownError",
			$metadata: { httpStatusCode: 403 },
			$response: { statusCode: 403, body: '{"message":"blocked by gateway WAF"}' },
		});

		const norm = normalizeProviderError(error);

		expect(norm.status).toBe(403);
		expect(norm.body).toBe('{"message":"blocked by gateway WAF"}');
		expect(norm.messageCarriesBody).toBe(false);
	});

	it("JSON-stringifies a non-Error thrown value", () => {
		const norm = normalizeProviderError({ reason: "boom" });

		expect(norm.status).toBeUndefined();
		expect(norm.body).toBeUndefined();
		expect(norm.message).toBe('{"reason":"boom"}');
		expect(norm.messageCarriesBody).toBe(false);
	});

	it("treats an empty parsed body object as no body", () => {
		const error = Object.assign(new Error("403 status code (no body)"), {
			status: 403,
			error: {},
		});

		const norm = normalizeProviderError(error);

		expect(norm.body).toBeUndefined();
		expect(norm.messageCarriesBody).toBe(true);
	});

	it("truncates the body at the cap", () => {
		const longBody = "x".repeat(MAX_PROVIDER_ERROR_BODY_CHARS + 50);
		const error = Object.assign(new Error("failed"), {
			statusCode: 500,
			body: longBody,
		});

		const norm = normalizeProviderError(error);

		expect(norm.body).toContain("... [truncated 50 chars]");
		expect(norm.body?.length).toBeLessThan(longBody.length);
	});

	it("sets messageCarriesBody when the message already contains the extracted body", () => {
		const error = Object.assign(new Error("500: upstream exploded"), {
			statusCode: 500,
			body: "upstream exploded",
		});

		const norm = normalizeProviderError(error);

		expect(norm.messageCarriesBody).toBe(true);
	});
});

describe("formatProviderError", () => {
	it("surfaces status and body without a prefix", () => {
		const norm = normalizeProviderError(
			Object.assign(new Error("403 status code (no body)"), {
				status: 403,
				error: { error: "blocked by gateway WAF" },
			}),
		);

		const formatted = formatProviderError(norm);

		expect(formatted).toContain("403");
		expect(formatted).toContain("blocked by gateway WAF");
		expect(formatted).not.toBe("403 status code (no body)");
	});

	it("applies a provider prefix with status and body", () => {
		const norm = normalizeProviderError(
			Object.assign(new Error("403 status code (no body)"), {
				status: 403,
				error: { error: "blocked by gateway WAF" },
			}),
		);

		expect(formatProviderError(norm, "API Error")).toBe('API Error (403): {"error":"blocked by gateway WAF"}');
	});

	it("preserves the message (with prefix + status) when it already carries the body", () => {
		const body = JSON.stringify({ error: { message: "Permission denied" } });
		const norm = normalizeProviderError(Object.assign(new Error(body), { status: 403 }));

		expect(formatProviderError(norm, "API Error")).toBe(`API Error (403): ${body}`);
	});

	it("returns the bare message for a non-Error value", () => {
		const norm = normalizeProviderError({ reason: "boom" });

		expect(formatProviderError(norm)).toBe('{"reason":"boom"}');
	});
});

describe("formatErrorMessageForDisplay", () => {
	const premiumModeMessage =
		"Claude Uncensored variants are not available in Premium Mode to avoid abuse detection by the stronger provider.";
	const dualEnvelopeJson = JSON.stringify({
		type: "error",
		code: "model_not_allowed",
		message: premiumModeMessage,
		param: "model",
		error: {
			message: premiumModeMessage,
			type: "invalid_request_error",
			param: "model",
			code: "model_not_allowed",
		},
	});

	it("extracts just the message from the dual top-level and nested error JSON envelope", () => {
		expect(formatErrorMessageForDisplay(dualEnvelopeJson)).toBe(premiumModeMessage);
	});

	it("extracts the message when prefixed with HTTP status, API Error, or Error:", () => {
		expect(formatErrorMessageForDisplay(`400 ${dualEnvelopeJson}`)).toBe(premiumModeMessage);
		expect(formatErrorMessageForDisplay(`400: ${dualEnvelopeJson}`)).toBe(premiumModeMessage);
		expect(formatErrorMessageForDisplay(`API Error (400): ${dualEnvelopeJson}`)).toBe(premiumModeMessage);
		expect(formatErrorMessageForDisplay(`Error: ${dualEnvelopeJson}`)).toBe(premiumModeMessage);
	});

	it("extracts the message from unwrapped OpenAI SDK error bodies and standard envelopes", () => {
		const unwrappedOpenAI = JSON.stringify({
			message: premiumModeMessage,
			type: "invalid_request_error",
			param: "model",
			code: "model_not_allowed",
		});
		expect(formatErrorMessageForDisplay(`400: ${unwrappedOpenAI}`)).toBe(premiumModeMessage);
		expect(formatErrorMessageForDisplay(`API Error (400): ${unwrappedOpenAI}`)).toBe(premiumModeMessage);

		const anthropicEnvelope = JSON.stringify({
			type: "error",
			error: { type: "invalid_request_error", message: "Your credit balance is too low" },
		});
		expect(formatErrorMessageForDisplay(`400 ${anthropicEnvelope}`)).toBe("Your credit balance is too low");

		const topLevelOnly = JSON.stringify({
			type: "error",
			code: "model_not_allowed",
			message: "Model disabled",
		});
		expect(formatErrorMessageForDisplay(topLevelOnly)).toBe("Model disabled");
	});

	it("leaves plain text, invalid JSON, gateway string errors, and OpenRouter metadata untouched", () => {
		expect(formatErrorMessageForDisplay("Request timed out.")).toBe("Request timed out.");
		expect(formatErrorMessageForDisplay('403: {"error":"blocked by gateway WAF"}')).toBe(
			'403: {"error":"blocked by gateway WAF"}',
		);
		const withMetadata = '403: {"message":"Provider returned error","code":403,"metadata":{"raw":"WAF blocked"}}';
		expect(formatErrorMessageForDisplay(withMetadata)).toBe(withMetadata);
		expect(formatErrorMessageForDisplay('{"status":"ok","message":"not an error"}')).toBe(
			'{"status":"ok","message":"not an error"}',
		);
		expect(formatErrorMessageForDisplay('{"type":"error","message":"   "}')).toBe('{"type":"error","message":"   "}');
		expect(formatErrorMessageForDisplay('{"type":"error","message":"truncated')).toBe(
			'{"type":"error","message":"truncated',
		);
	});
});
