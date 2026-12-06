/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `codeify -p "prompt"` - text output
 * - `codeify --mode json "prompt"` - JSON event stream
 */

import {
	type AssistantMessage,
	buildCitationSources,
	formatErrorMessageForDisplay,
	type ImageContent,
	renderInlineCitations,
} from "codeify-ai";
import type { AgentSessionRuntime } from "../core/agent-session-runtime.ts";
import { emitSessionShutdownEvent } from "../core/extensions/index.ts";
import { flushRawStdout, writeRawStdout } from "../core/output-guard.ts";
import { killTrackedDetachedChildren } from "../utils/shell.ts";

/**
 * Options for print mode.
 */
export interface PrintModeOptions {
	/** Output mode: "text" for final response only, "json" for all events */
	mode: "text" | "json";
	/** Array of additional prompts to send after initialMessage */
	messages?: string[];
	/** First message to send (may contain @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
}

/**
 * Run in print (single-shot) mode.
 * Sends prompts to the agent and outputs the result.
 */
export async function runPrintMode(runtimeHost: AgentSessionRuntime, options: PrintModeOptions): Promise<number> {
	const { mode, messages = [], initialMessage, initialImages } = options;
	let exitCode = 0;
	let session = runtimeHost.session;
	let outputMessages: AssistantMessage[] = [];
	let unsubscribe: (() => void) | undefined;
	let disposed = false;
	const signalCleanupHandlers: Array<() => void> = [];

	const disposeRuntime = async (): Promise<void> => {
		if (disposed) return;
		disposed = true;
		if (session.extensionRunner) {
			await emitSessionShutdownEvent(session.extensionRunner, { type: "session_shutdown", reason: "quit" });
		}
		unsubscribe?.();
		await runtimeHost.dispose();
	};

	const registerSignalHandlers = (): void => {
		const signals: NodeJS.Signals[] = ["SIGTERM"];
		if (process.platform !== "win32") {
			signals.push("SIGHUP");
		}

		for (const signal of signals) {
			const handler = () => {
				killTrackedDetachedChildren();
				void disposeRuntime().finally(() => {
					process.exit(signal === "SIGHUP" ? 129 : 143);
				});
			};
			process.on(signal, handler);
			signalCleanupHandlers.push(() => process.off(signal, handler));
		}
	};

	registerSignalHandlers();

	runtimeHost.setRebindSession(async () => {
		await rebindSession();
	});

	const rebindSession = async (): Promise<void> => {
		session = runtimeHost.session;
		outputMessages = [];
		unsubscribe?.();
		await session.bindExtensions({
			mode: mode === "json" ? "json" : "print",
			onError: (error) => {
				console.error(`Extension error (${error.extensionPath}): ${error.error}`);
			},
		});
		unsubscribe = session.subscribe((event) => {
			if (mode === "json") {
				writeRawStdout(`${JSON.stringify(event)}\n`);
			} else if (event.type === "message_end" && event.message.role === "assistant") {
				const previous = outputMessages.at(-1);
				if (previous?.stopReason !== "length" || previous.content.some((part) => part.type === "toolCall")) {
					outputMessages = [];
				}
				outputMessages.push(event.message);
			}
		});
	};

	try {
		if (mode === "json") {
			const header = session.sessionManager.getHeader();
			if (header) {
				writeRawStdout(`${JSON.stringify(header)}\n`);
			}
		}

		await rebindSession();

		if (initialMessage) {
			await session.prompt(initialMessage, { images: initialImages });
		}

		for (const message of messages) {
			await session.prompt(message);
		}

		if (mode === "text") {
			const state = session.state;
			const lastMessage = state.messages[state.messages.length - 1];

			if (lastMessage?.role === "assistant") {
				const assistantMsg = lastMessage as AssistantMessage;
				const sources = buildCitationSources(state.messages);
				const output = (outputMessages.length > 0 ? outputMessages : [assistantMsg])
					.map((message) =>
						message.content
							.filter((content) => content.type === "text")
							.map((content) => renderInlineCitations(content.text, sources, content.citations))
							.join("\n"),
					)
					.join("");
				if (output) writeRawStdout(`${output}\n`);
				if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
					const displayError = assistantMsg.errorMessage
						? formatErrorMessageForDisplay(assistantMsg.errorMessage)
						: undefined;
					console.error(displayError || `Request ${assistantMsg.stopReason}`);
					exitCode = 1;
				}
			}
		}

		return exitCode;
	} catch (error: unknown) {
		console.error(error instanceof Error ? error.message : String(error));
		return 1;
	} finally {
		for (const cleanup of signalCleanupHandlers) {
			cleanup();
		}
		await disposeRuntime();
		await flushRawStdout();
	}
}
