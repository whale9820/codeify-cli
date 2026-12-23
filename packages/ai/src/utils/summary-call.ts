import type { Api, AssistantMessage, Model, SimpleStreamOptions, Usage } from "../types.ts";
import { isMalformedJsonError, type RetryCallbacks, type RetryPolicy, retryAssistantCall } from "./retry.ts";
import { contentText } from "./text.ts";

export function combineUsage(first: Usage, second: Usage): Usage {
	return {
		input: first.input + second.input,
		output: first.output + second.output,
		cacheRead: first.cacheRead + second.cacheRead,
		cacheWrite: first.cacheWrite + second.cacheWrite,
		...(first.cacheWrite1h !== undefined || second.cacheWrite1h !== undefined
			? { cacheWrite1h: (first.cacheWrite1h ?? 0) + (second.cacheWrite1h ?? 0) }
			: {}),
		...(first.reasoning !== undefined || second.reasoning !== undefined
			? { reasoning: (first.reasoning ?? 0) + (second.reasoning ?? 0) }
			: {}),
		totalTokens: first.totalTokens + second.totalTokens,
		cost: {
			input: first.cost.input + second.cost.input,
			output: first.cost.output + second.cost.output,
			cacheRead: first.cost.cacheRead + second.cost.cacheRead,
			cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
			total: first.cost.total + second.cost.total,
		},
	};
}

function isIncompleteSummary(response: AssistantMessage): boolean {
	if (response.stopReason === "error" || response.stopReason === "aborted") return false;
	return response.stopReason === "length" || !contentText(response.content).trim();
}

export async function completeSummaryCall(
	produce: (options: SimpleStreamOptions) => Promise<AssistantMessage>,
	model: Model<Api>,
	options: SimpleStreamOptions,
	policy: RetryPolicy | undefined,
	callbacks?: RetryCallbacks,
): Promise<AssistantMessage> {
	let response = await retryAssistantCall(() => produce(options), policy, options.signal, callbacks);
	const rawError = response.diagnostics?.find((entry) => entry.type === "malformed_json")?.error?.message;
	if (response.stopReason === "error" && rawError) {
		response = { ...response, errorMessage: rawError };
	}

	const isMalformed = response.stopReason === "error" && isMalformedJsonError(response.errorMessage ?? "");
	if (!options.signal?.aborted && (isIncompleteSummary(response) || (policy?.enabled && isMalformed))) {
		const { reasoning: _reasoning, ...fallbackOptions } = options;
		const fallback = await produce({
			...fallbackOptions,
			maxTokens: Math.max(options.maxTokens ?? 0, model.maxTokens),
		});
		response = { ...fallback, usage: combineUsage(response.usage, fallback.usage) };
	}

	if (isIncompleteSummary(response)) {
		return {
			...response,
			stopReason: "error",
			errorMessage:
				response.stopReason === "length"
					? "The summary was cut off by the output token limit. Your history was kept."
					: "The model returned an empty summary. Your history was kept.",
		};
	}
	return response;
}
