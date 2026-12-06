/**
 * Tool wrappers for extension-registered tools.
 */

import type { AgentTool } from "codeify-agent-core";
import { wrapToolDefinition } from "../tools/tool-definition-wrapper.ts";
import type { ToolDefinition as CoreToolDefinition } from "../tools/types.ts";
import type { ExtensionRunner } from "./runner.ts";
import type { RegisteredTool } from "./types.ts";

export function wrapRegisteredTool(registeredTool: RegisteredTool, runner: ExtensionRunner): AgentTool<any, any> {
	const tool = wrapToolDefinition(registeredTool.definition as unknown as CoreToolDefinition<any, any>, () =>
		runner.createContext(),
	);
	const execute = tool.execute;
	return {
		...tool,
		execute: async (toolCallId, params, signal, onUpdate) => {
			const activeBefore = runner.getActiveTools();
			const result = await execute(toolCallId, params, signal, onUpdate);
			const activeAfter = runner.getActiveTools();
			if (!activeBefore.every((name) => activeAfter.includes(name))) return result;
			const beforeNames = new Set(activeBefore);
			const addedToolNames = activeAfter.filter((name) => !beforeNames.has(name));
			if (addedToolNames.length === 0) return result;
			return {
				...result,
				addedToolNames: [
					...new Set([...((result as { addedToolNames?: string[] }).addedToolNames ?? []), ...addedToolNames]),
				],
			};
		},
	};
}

export function wrapRegisteredTools(registeredTools: RegisteredTool[], runner: ExtensionRunner): AgentTool<any, any>[] {
	return registeredTools.map((tool) => wrapRegisteredTool(tool, runner));
}
