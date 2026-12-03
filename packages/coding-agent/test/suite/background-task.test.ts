import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "codeify-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

describe("background_task integration", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it.each([
		{ command: "echo bg-done", status: "completed", waitCommand: "sleep 2; touch slept" },
		{ command: "echo bg-done; exit 1", status: "failed", waitCommand: "sleep 2; touch slept" },
		{ command: "echo bg-done", status: "completed", waitCommand: "true" },
		{ command: "echo bg-done; exit 1", status: "failed", waitCommand: ":" },
	])(
		"blocks $waitCommand when a $status task notification is still queued",
		async ({ command, status, waitCommand }) => {
			const harness = await createHarness({ initialActiveToolNames: ["background_task", "bash"] });
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("background_task", { action: "start", command })], {
					stopReason: "toolUse",
				}),
				async () => {
					await vi.waitFor(() => expect(harness.session.getBackgroundTasks()[0]?.status).toBe(status));
					expect(harness.session.messages.some((message) => message.role === "custom")).toBe(false);
					return fauxAssistantMessage([fauxToolCall("bash", { command: waitCommand })], {
						stopReason: "toolUse",
					});
				},
				() => {
					const result = harness.session.messages.find(
						(message) => message.role === "toolResult" && message.toolName === "bash",
					);
					expect(result).toMatchObject({ isError: true });
					expect(getMessageText(result)).toContain("Just end your turn");
					const report = harness.session.messages.find(
						(message) => message.role === "custom" && message.customType === "background_task",
					);
					expect(getMessageText(report)).toContain("bg-done");
					return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0; echo allowed" })], {
						stopReason: "toolUse",
					});
				},
				fauxAssistantMessage("finished"),
			]);

			await harness.session.prompt("start a background task and then sleep");

			const results = harness.session.messages.filter(
				(message) => message.role === "toolResult" && message.toolName === "bash",
			);
			expect(results).toHaveLength(2);
			expect(results[1]).toMatchObject({ isError: false });
			expect(getMessageText(results[1])).toContain("allowed");
			expect(existsSync(join(harness.tempDir, "slept"))).toBe(false);
		},
	);

	it("waits without extra model calls when the agent yields for a required result", async () => {
		const harness = await createHarness({ initialActiveToolNames: ["background_task"] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("background_task", {
						action: "start",
						command: "while [ ! -f release ]; do sleep 0.01; done; echo bg-done",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Waiting for the required check."),
			fauxAssistantMessage("The check passed."),
		]);
		let settled = false;
		const pending = harness.session.prompt("run the check and wait for its result").then(() => {
			settled = true;
		});
		await vi.waitFor(() => expect(harness.eventsOfType("agent_end")).toHaveLength(1));

		expect(settled).toBe(false);
		expect(harness.session.isIdle).toBe(false);
		expect(harness.session.getBackgroundTasks()[0]?.status).toBe("running");
		expect(harness.getPendingResponseCount()).toBe(1);
		writeFileSync(join(harness.tempDir, "release"), "");
		await pending;

		expect(harness.session.getLastAssistantText()).toBe("The check passed.");
		expect(harness.session.isIdle).toBe(true);
		expect(harness.getPendingResponseCount()).toBe(0);
		expect(harness.eventsOfType("tool_execution_start")).toHaveLength(1);
	});

	it.each(["steer", "followUp"] as const)("delivers %s input while waiting for a background task", async (mode) => {
		const harness = await createHarness({ initialActiveToolNames: ["background_task"] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("background_task", {
						action: "start",
						command: "while [ ! -f release ]; do sleep 0.01; done",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Waiting."),
			fauxAssistantMessage("Received."),
			fauxAssistantMessage("Finished."),
		]);
		const pending = harness.session.prompt("start the task");
		await vi.waitFor(() => expect(harness.eventsOfType("agent_end")).toHaveLength(1));
		const deliveryStates: boolean[] = [];
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "queue_update" && event[mode === "steer" ? "steering" : "followUp"].includes("new input")) {
				deliveryStates.push(harness.session.isDeliveringBackgroundWaitInput);
			}
		});
		await harness.session.prompt("new input", { streamingBehavior: mode });
		await vi.waitFor(() =>
			expect(harness.session.messages.some((message) => getMessageText(message) === "Received.")).toBe(true),
		);
		expect(deliveryStates).toEqual([true]);
		unsubscribe();
		expect(
			harness.session.messages.filter(
				(message) => message.role === "user" && getMessageText(message) === "new input",
			),
		).toHaveLength(1);
		expect(harness.session.isDeliveringBackgroundWaitInput).toBe(false);
		writeFileSync(join(harness.tempDir, "release"), "");
		await pending;
	});

	it.each([
		{ command: "echo early-result", status: "completed" },
		{ command: "echo early-result; exit 1", status: "failed" },
	])("delivers $status results before the next working response", async ({ command, status }) => {
		const harness = await createHarness({ initialActiveToolNames: ["background_task", "bash"] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("background_task", { action: "start", command })], {
				stopReason: "toolUse",
			}),
			async () => {
				await vi.waitFor(() => expect(harness.session.getBackgroundTasks()[0]?.status).toBe(status));
				return fauxAssistantMessage([fauxToolCall("bash", { command: "echo foreground-result" })], {
					stopReason: "toolUse",
				});
			},
			() => {
				const reportIndex = harness.session.messages.findIndex(
					(message) => message.role === "custom" && message.customType === "background_task",
				);
				expect(reportIndex).toBeGreaterThan(0);
				expect(getMessageText(harness.session.messages[reportIndex])).toContain("early-result");
				expect(getMessageText(harness.session.messages[reportIndex])).toContain(status);
				expect(harness.session.messages[reportIndex - 1]?.role).toBe("toolResult");
				expect(getMessageText(harness.session.messages[reportIndex - 1])).toContain("foreground-result");
				return fauxAssistantMessage("finished with the background result included");
			},
		]);

		await harness.session.prompt("run a background check while continuing work");

		expect(harness.session.getLastAssistantText()).toBe("finished with the background result included");
		expect(harness.eventsOfType("agent_start")).toHaveLength(1);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("reports a finished task back to the agent and triggers a new turn", async () => {
		const harness = await createHarness({ initialActiveToolNames: ["background_task"] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("background_task", { action: "start", command: "echo bg-done" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("started it"),
			fauxAssistantMessage("saw the result"),
		]);

		await harness.session.prompt("run it in the background");

		await new Promise<void>((resolve, reject) => {
			const deadline = setTimeout(() => reject(new Error("no completion turn")), 8000);
			const check = () => {
				if (harness.session.messages.some((m) => getMessageText(m) === "saw the result")) {
					clearTimeout(deadline);
					resolve();
				} else {
					setTimeout(check, 25);
				}
			};
			check();
		});

		const report = harness.session.messages.find(
			(message) => message.role === "custom" && message.customType === "background_task",
		);
		expect(report).toBeDefined();
		expect(getMessageText(report)).toContain("completed");
		expect(getMessageText(report)).toContain("bg-done");
		expect(harness.session.getBackgroundTasks()[0]?.status).toBe("completed");
		expect(harness.eventsOfType("background_tasks_updated").length).toBeGreaterThanOrEqual(2);
	});

	it("errors on 3 consecutive background_task output calls and resets when another tool succeeds", async () => {
		const harness = await createHarness({ initialActiveToolNames: ["background_task", "bash"] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("background_task", {
						action: "start",
						command: "while [ ! -f release ]; do sleep 0.01; done; echo bg-done",
					}),
				],
				{ stopReason: "toolUse" },
			),
			// Two output calls + one successful bash call + two output calls -> all succeed.
			fauxAssistantMessage([fauxToolCall("background_task", { action: "output", id: "bg1", sinceLast: true })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("background_task", { action: "output", id: "bg1", sinceLast: true })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo work" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("background_task", { action: "output", id: "bg1", sinceLast: true })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("background_task", { action: "output", id: "bg1", sinceLast: true })], {
				stopReason: "toolUse",
			}),
			// 3rd consecutive output call -> blocked with polling error.
			fauxAssistantMessage([fauxToolCall("background_task", { action: "output", id: "bg1", sinceLast: true })], {
				stopReason: "toolUse",
			}),
			() => {
				writeFileSync(join(harness.tempDir, "release"), "");
				return fauxAssistantMessage("Waiting for completion.");
			},
			fauxAssistantMessage("Done."),
		]);

		await harness.session.prompt("poll output and then wait");

		const outputResults = harness.session.messages.filter(
			(message) => message.role === "toolResult" && message.toolName === "background_task",
		);
		// 1 start + 5 output calls
		expect(outputResults).toHaveLength(6);
		expect(outputResults[1]).toMatchObject({ isError: false });
		expect(outputResults[2]).toMatchObject({ isError: false });
		expect(outputResults[3]).toMatchObject({ isError: false });
		expect(outputResults[4]).toMatchObject({ isError: false });
		expect(outputResults[5]).toMatchObject({ isError: true });
		expect(getMessageText(outputResults[5])).toBe(
			"Stop continuously polling and naturally wait for the task to end.",
		);
	});
});
