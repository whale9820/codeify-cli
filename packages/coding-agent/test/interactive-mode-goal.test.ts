import { fauxAssistantMessage, fauxToolCall, SAFEGUARD_BLOCK_MESSAGE } from "codeify-ai";
import type { TUI } from "codeify-tui";
import { describe, expect, test, vi } from "vitest";
import { createGoal, type Goal, MAX_GOAL_ERRORS } from "../src/core/goal.ts";
import { RetryStatusIndicator } from "../src/modes/interactive/components/status-indicator.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

interface GoalHost {
	goalRetryAbortController?: AbortController;
	retryEscapeHandler?: () => void;
	isInitialized: boolean;
	footer: { invalidate: () => void };
	defaultEditor: { onEscape?: () => void };
	settingsManager: { getRetrySettings: () => { enabled: boolean; maxRetries: number; baseDelayMs: number } };
	ui: TUI;
	session: {
		getGoal: () => Goal | undefined;
		pauseGoal: () => boolean;
		recordGoalContinuation: (stalled: boolean) => void;
		recordGoalError: () => void;
		abortRetry: () => void;
		prompt: (text: string) => Promise<void>;
		messages: unknown[];
		model: { contextWindow: number };
		isStreaming: boolean;
		isCompacting: boolean;
		pendingMessageCount: number;
	};
	showStatus: ReturnType<typeof vi.fn>;
	showWarning: ReturnType<typeof vi.fn>;
	showError: ReturnType<typeof vi.fn>;
	showStatusIndicator: ReturnType<typeof vi.fn>;
	clearStatusIndicator: ReturnType<typeof vi.fn>;
	cancelGoalRetry: () => void;
	waitForGoalErrorRetry: (attempt: number, delayMs: number) => Promise<"ready" | "cancelled" | "interrupted">;
}

const continueGoal = Reflect.get(InteractiveMode.prototype, "continueGoal") as (
	this: GoalHost,
	options?: { resumed?: boolean },
) => Promise<void>;
const cancelGoalRetry = Reflect.get(InteractiveMode.prototype, "cancelGoalRetry") as (this: GoalHost) => void;
const waitForGoalErrorRetry = Reflect.get(InteractiveMode.prototype, "waitForGoalErrorRetry") as (
	this: GoalHost,
	attempt: number,
	delayMs: number,
) => Promise<"ready" | "cancelled" | "interrupted">;
const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
	this: GoalHost,
	event: Record<string, unknown>,
) => Promise<void>;

function createGoalHost(options: { messages: unknown[]; baseDelayMs?: number; goal?: Goal }): {
	host: GoalHost;
	getGoal: () => Goal | undefined;
	promptCalls: string[];
} {
	initTheme("dark");
	let goal: Goal | undefined = options.goal ?? createGoal("finish the migration");
	const promptCalls: string[] = [];
	const host: GoalHost = {
		isInitialized: true,
		footer: { invalidate: vi.fn() },
		defaultEditor: { onEscape: vi.fn() },
		settingsManager: {
			getRetrySettings: () => ({ enabled: true, maxRetries: 2, baseDelayMs: options.baseDelayMs ?? 0 }),
		},
		ui: { requestRender: vi.fn() } as unknown as TUI,
		session: {
			getGoal: () => goal,
			pauseGoal: vi.fn(() => {
				if (goal?.status !== "active") return false;
				goal = { ...goal, status: "paused" };
				return true;
			}),
			recordGoalContinuation: vi.fn((stalled: boolean) => {
				if (goal?.status !== "active") return;
				goal = {
					...goal,
					continuations: goal.continuations + 1,
					stalls: stalled ? goal.stalls + 1 : 0,
					errors: 0,
				};
			}),
			recordGoalError: vi.fn(() => {
				if (goal?.status !== "active") return;
				goal = { ...goal, errors: goal.errors + 1 };
			}),
			abortRetry: vi.fn(),
			prompt: vi.fn(async (text: string) => {
				promptCalls.push(text);
			}),
			messages: options.messages,
			model: { contextWindow: 100_000 },
			isStreaming: false,
			isCompacting: false,
			pendingMessageCount: 0,
		},
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		showError: vi.fn(),
		showStatusIndicator: vi.fn((indicator: { dispose?: () => void }) => indicator.dispose?.()),
		clearStatusIndicator: vi.fn(),
		cancelGoalRetry() {
			cancelGoalRetry.call(this);
		},
		waitForGoalErrorRetry(attempt: number, delayMs: number) {
			return waitForGoalErrorRetry.call(this, attempt, delayMs);
		},
	};
	return { host, getGoal: () => goal, promptCalls };
}

describe("InteractiveMode goal continuation", () => {
	test("continues an active goal after a long waiting time provider error", async () => {
		const failedTurn = fauxAssistantMessage([fauxToolCall("bash", { command: "npm test" })], {
			stopReason: "error",
			errorMessage: "No reply was received after a long waiting time. Try again or start a new session.",
		});
		const { host, getGoal, promptCalls } = createGoalHost({ messages: [failedTurn] });

		await continueGoal.call(host);

		expect(getGoal()?.status).toBe("active");
		expect(getGoal()?.errors).toBe(1);
		expect(getGoal()?.continuations).toBe(0);
		expect(getGoal()?.stalls).toBe(0);
		expect(host.session.pauseGoal).not.toHaveBeenCalled();
		expect(host.showStatus).not.toHaveBeenCalled();
		expect(promptCalls).toHaveLength(1);
		expect(promptCalls[0]).toContain("Continue working toward the active goal: finish the migration");
	});

	test("continues an active goal on unlisted transient gateway errors", async () => {
		const failedTurn = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "Temporary upstream interruption",
		});
		const { host, getGoal, promptCalls } = createGoalHost({ messages: [failedTurn] });

		await continueGoal.call(host);

		expect(getGoal()?.status).toBe("active");
		expect(getGoal()?.errors).toBe(1);
		expect(promptCalls).toHaveLength(1);
	});

	test("pauses the goal after MAX_GOAL_ERRORS consecutive errors", async () => {
		const failedTurn = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "No reply was received after a long waiting time. Try again or start a new session.",
		});
		const { host, getGoal, promptCalls } = createGoalHost({
			messages: [failedTurn],
			goal: { ...createGoal("finish the migration"), errors: MAX_GOAL_ERRORS },
		});

		await continueGoal.call(host);

		expect(getGoal()?.status).toBe("paused");
		expect(promptCalls).toHaveLength(0);
		expect(host.showWarning).toHaveBeenCalledWith(
			`Goal paused after ${MAX_GOAL_ERRORS} consecutive errors. Use /goal resume to continue.`,
		);
	});

	test("still pauses immediately on user abort", async () => {
		const abortedTurn = fauxAssistantMessage("", {
			stopReason: "aborted",
			errorMessage: "Operation aborted",
		});
		const { host, getGoal, promptCalls } = createGoalHost({ messages: [abortedTurn] });

		await continueGoal.call(host);

		expect(getGoal()?.status).toBe("paused");
		expect(promptCalls).toHaveLength(0);
		expect(host.showStatus).toHaveBeenCalledWith("Goal paused after interruption. Use /goal resume to continue.");
	});

	test("still pauses immediately on safeguard blocks", async () => {
		const blockedTurn = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: `${SAFEGUARD_BLOCK_MESSAGE}: refusal`,
		});
		const { host, getGoal, promptCalls } = createGoalHost({ messages: [blockedTurn] });

		await continueGoal.call(host);

		expect(getGoal()?.status).toBe("paused");
		expect(promptCalls).toHaveLength(0);
		expect(host.showWarning).toHaveBeenCalledWith(
			"Goal paused: model safeguards blocked the last response. Rephrase, /revert, or switch models.",
		);
	});

	test("still pauses immediately on permanent provider errors and context overflow", async () => {
		for (const errorMessage of [
			"401 Unauthorized",
			"429 quota exceeded",
			'Error: 429: {"error":{"type":"insufficient_balance","message":"Insufficient balance"}}',
			"prompt is too long: 213462 tokens > 200000 maximum",
		]) {
			const failedTurn = fauxAssistantMessage("", { stopReason: "error", errorMessage });
			const { host, getGoal, promptCalls } = createGoalHost({ messages: [failedTurn] });

			await continueGoal.call(host);

			expect(getGoal()?.status, errorMessage).toBe("paused");
			expect(promptCalls, errorMessage).toHaveLength(0);
			expect(host.showWarning, errorMessage).toHaveBeenCalledWith(
				"Goal paused after non-recoverable error. Use /goal resume to continue.",
			);
		}
	});

	test("pauses the goal when Escape cancels error recovery backoff", async () => {
		const failedTurn = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "No reply was received after a long waiting time. Try again or start a new session.",
		});
		const { host, getGoal, promptCalls } = createGoalHost({ messages: [failedTurn], baseDelayMs: 5_000 });
		const originalEscape = host.defaultEditor.onEscape;

		const pending = continueGoal.call(host);
		expect(host.showStatusIndicator.mock.calls[0]?.[0]).toBeInstanceOf(RetryStatusIndicator);
		expect(host.defaultEditor.onEscape).not.toBe(originalEscape);

		host.defaultEditor.onEscape?.();
		await pending;

		expect(getGoal()?.status).toBe("paused");
		expect(promptCalls).toHaveLength(0);
		expect(host.defaultEditor.onEscape).toBe(originalEscape);
		expect(host.showStatus).toHaveBeenCalledWith("Goal paused after interruption. Use /goal resume to continue.");
	});

	test("pauses an active goal when Escape cancels auto-retry", async () => {
		const { host, getGoal } = createGoalHost({ messages: [] });

		await handleEvent.call(host, {
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 2,
			delayMs: 2_000,
			errorMessage: "No reply was received after a long waiting time. Try again or start a new session.",
		});

		host.defaultEditor.onEscape?.();

		expect(getGoal()?.status).toBe("paused");
		expect(host.session.abortRetry).toHaveBeenCalledTimes(1);
		expect(host.showStatus).toHaveBeenCalledWith("Goal paused after interruption. Use /goal resume to continue.");
	});
});
