import { fileURLToPath } from "node:url";
import type { ContentBlock, SessionUpdate, ToolCallContent } from "@agentclientprotocol/sdk";
import type { AgentMessage } from "codeify-agent-core";
import { formatErrorMessageForDisplay, type ImageContent, type TextContent } from "codeify-ai";
import { toolKind, toolLocations, toolTitle } from "./acp-tools.ts";

export interface PromptInput {
	text: string;
	images: ImageContent[];
}

function displayUri(uri: string): string {
	if (!uri.startsWith("file://")) return uri;
	try {
		return fileURLToPath(uri);
	} catch {
		return uri;
	}
}

export function promptToInput(blocks: readonly ContentBlock[]): PromptInput {
	const parts: string[] = [];
	const context: string[] = [];
	const images: ImageContent[] = [];
	for (const block of blocks) {
		switch (block.type) {
			case "text":
				parts.push(block.text);
				break;
			case "image":
				images.push({ type: "image", data: block.data, mimeType: block.mimeType });
				break;
			case "resource_link":
				parts.push(`@${displayUri(block.uri)}`);
				break;
			case "resource": {
				const resource = block.resource;
				if ("text" in resource) {
					context.push(`<context ref="${displayUri(resource.uri)}">\n${resource.text}\n</context>`);
				} else if (resource.mimeType?.startsWith("image/")) {
					images.push({ type: "image", data: resource.blob, mimeType: resource.mimeType });
				} else {
					parts.push(`@${displayUri(resource.uri)}`);
				}
				break;
			}
			case "audio":
				break;
		}
	}
	const text = parts.join(" ").trim();
	return { text: context.length > 0 ? `${text}\n\n${context.join("\n\n")}`.trim() : text, images };
}

export function textBlock(text: string): ContentBlock {
	return { type: "text", text };
}

export function toolResultContent(content: readonly (TextContent | ImageContent)[] | undefined): ToolCallContent[] {
	if (!content) return [];
	const result: ToolCallContent[] = [];
	for (const part of content) {
		if (part.type === "text") {
			if (part.text.length > 0) result.push({ type: "content", content: textBlock(part.text) });
		} else {
			result.push({ type: "content", content: { type: "image", data: part.data, mimeType: part.mimeType } });
		}
	}
	return result;
}

function userContentBlocks(content: string | readonly (TextContent | ImageContent)[]): ContentBlock[] {
	if (typeof content === "string") return content.length > 0 ? [textBlock(content)] : [];
	return content.flatMap((part): ContentBlock[] => {
		if (part.type === "text") return part.text.length > 0 ? [textBlock(part.text)] : [];
		return [{ type: "image", data: part.data, mimeType: part.mimeType }];
	});
}

export function historyUpdates(messages: readonly AgentMessage[], cwd: string): SessionUpdate[] {
	const updates: SessionUpdate[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			for (const content of userContentBlocks(message.content)) {
				updates.push({ sessionUpdate: "user_message_chunk", content });
			}
		} else if (message.role === "assistant") {
			for (const part of message.content) {
				if (part.type === "text" && part.text.length > 0) {
					updates.push({ sessionUpdate: "agent_message_chunk", content: textBlock(part.text) });
				} else if (part.type === "thinking" && part.thinking.length > 0 && !part.redacted) {
					updates.push({ sessionUpdate: "agent_thought_chunk", content: textBlock(part.thinking) });
				} else if (part.type === "toolCall") {
					updates.push({
						sessionUpdate: "tool_call",
						toolCallId: part.id,
						title: toolTitle(part.name, part.arguments),
						kind: toolKind(part.name),
						status: "completed",
						locations: toolLocations(part.name, part.arguments, cwd),
						rawInput: part.arguments,
					});
				}
			}
			if (message.stopReason === "error" && message.errorMessage) {
				updates.push({
					sessionUpdate: "agent_message_chunk",
					content: textBlock(`\n\nError: ${formatErrorMessageForDisplay(message.errorMessage)}`),
				});
			}
		} else if (message.role === "toolResult") {
			updates.push({
				sessionUpdate: "tool_call_update",
				toolCallId: message.toolCallId,
				status: message.isError ? "failed" : "completed",
				content: toolResultContent(message.content),
			});
		}
	}
	return updates;
}
