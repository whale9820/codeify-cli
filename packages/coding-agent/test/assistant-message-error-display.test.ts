import type { AssistantMessage } from "codeify-ai";
import { describe, expect, it, vi } from "vitest";
import { historyUpdates } from "../src/modes/acp/acp-content.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const PREMIUM_MODE_MESSAGE =
	"Claude Uncensored variants are not available in Premium Mode to avoid abuse detection by the stronger provider.";

const STRUCTURED_ERROR_JSON = JSON.stringify({
	type: "error",
	code: "model_not_allowed",
	message: PREMIUM_MODE_MESSAGE,
	param: "model",
	error: {
		message: PREMIUM_MODE_MESSAGE,
		type: "invalid_request_error",
		param: "model",
		code: "model_not_allowed",
	},
});

function makeErrorAssistantMessage(errorMessage: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "codeify",
		model: "claude-opus-4-6-uncensored",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage,
		timestamp: 0,
	};
}

describe("structured provider error display", () => {
	it("shows only the extracted message in AssistantMessageComponent", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent(makeErrorAssistantMessage(STRUCTURED_ERROR_JSON), false);
		const rendered = component
			.render(200)
			.map((line) => stripAnsi(line).trim())
			.filter(Boolean)
			.join(" ");

		expect(rendered).toBe(`Error: ${PREMIUM_MODE_MESSAGE}`);
		expect(rendered).not.toContain('"model_not_allowed"');
		expect(rendered).not.toContain('"invalid_request_error"');
	});

	it("shows only the extracted message in InteractiveMode.showError", () => {
		initTheme("dark");
		const added: Array<{ render: (width: number) => string[] }> = [];
		const fakeThis = {
			chatContainer: {
				addChild: (child: { render: (width: number) => string[] }) => added.push(child),
			},
			ui: { requestRender: vi.fn() },
		};

		InteractiveMode.prototype.showError.call(fakeThis as unknown as InteractiveMode, STRUCTURED_ERROR_JSON);

		const text = added
			.flatMap((child) => child.render(200))
			.map((line) => stripAnsi(line).trim())
			.filter(Boolean)
			.join(" ");

		expect(text).toBe(`Error: ${PREMIUM_MODE_MESSAGE}`);
		expect(text).not.toContain('"type":"error"');
	});

	it("shows only the extracted message in ACP history replay", () => {
		const updates = historyUpdates([makeErrorAssistantMessage(STRUCTURED_ERROR_JSON)], "/tmp");
		expect(updates).toEqual([
			{
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `\n\nError: ${PREMIUM_MODE_MESSAGE}` },
			},
		]);
	});
});
