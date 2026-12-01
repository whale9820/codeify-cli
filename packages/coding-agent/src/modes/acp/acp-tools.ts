import type { ToolCallLocation, ToolKind } from "@agentclientprotocol/sdk";
import { resolveToCwd } from "../../core/tools/path-utils.ts";

const TOOL_ALIASES: Record<string, string> = {
	view_file: "read",
	view: "read",
	replace_file_content: "edit",
	write_to_file: "write",
	run_command: "bash",
	execute_command: "bash",
	grep_search: "grep",
	find_by_name: "find",
	list_dir: "ls",
	read_url_content: "web_fetch",
	fetch_web_page: "web_fetch",
	search_web: "web_search",
	websearch: "web_search",
};

const READ_ONLY_TOOLS = new Set([
	"read",
	"ls",
	"grep",
	"find",
	"glob",
	"web_search",
	"web_fetch",
	"context_usage",
	"update_goal",
	"request_user_input",
]);

const TOOL_KINDS: Record<string, ToolKind> = {
	read: "read",
	ls: "search",
	grep: "search",
	find: "search",
	glob: "search",
	edit: "edit",
	write: "edit",
	bash: "execute",
	background_task: "execute",
	ssh: "execute",
	ssh_manage: "other",
	web_search: "fetch",
	web_fetch: "fetch",
	browser: "fetch",
	context_usage: "think",
	update_goal: "think",
	codeify_model: "other",
};

const TOOL_LABELS: Record<string, string> = {
	read: "Read",
	ls: "List",
	grep: "Search",
	find: "Find",
	glob: "Find",
	edit: "Edit",
	write: "Write",
	bash: "Run",
	background_task: "Background task",
	ssh: "SSH",
	ssh_manage: "Manage SSH profiles",
	web_search: "Web search",
	web_fetch: "Fetch",
	browser: "Browser",
	context_usage: "Context usage",
	update_goal: "Update goal",
	codeify_model: "Delegate to model",
};

export function canonicalToolName(name: string): string {
	const lower = name.toLowerCase();
	return TOOL_ALIASES[lower] ?? lower;
}

function stringArg(args: unknown, key: string): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const value = (args as Record<string, unknown>)[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function toolPathArg(args: unknown): string | undefined {
	return stringArg(args, "path") ?? stringArg(args, "file_path") ?? stringArg(args, "filePath");
}

export function toolKind(name: string): ToolKind {
	return TOOL_KINDS[canonicalToolName(name)] ?? "other";
}

function truncate(text: string, max: number): string {
	const singleLine = text.replace(/\s+/g, " ").trim();
	return singleLine.length > max ? `${singleLine.slice(0, max - 1)}…` : singleLine;
}

export function toolTitle(name: string, args: unknown): string {
	const canonical = canonicalToolName(name);
	const label = TOOL_LABELS[canonical] ?? name;
	const detail =
		stringArg(args, "command") ??
		toolPathArg(args) ??
		stringArg(args, "pattern") ??
		stringArg(args, "query") ??
		stringArg(args, "url") ??
		stringArg(args, "model") ??
		stringArg(args, "action");
	if (canonical === "bash" && detail) return truncate(detail, 120);
	return detail ? `${label} ${truncate(detail, 100)}` : label;
}

export function toolLocations(name: string, args: unknown, cwd: string): ToolCallLocation[] {
	const path = toolPathArg(args);
	if (!path) return [];
	const canonical = canonicalToolName(name);
	if (!["read", "edit", "write", "ls", "grep", "find", "glob"].includes(canonical)) return [];
	const offset = args && typeof args === "object" ? (args as Record<string, unknown>).offset : undefined;
	const location: ToolCallLocation = { path: resolveToCwd(path, cwd) };
	if (canonical === "read" && typeof offset === "number" && Number.isFinite(offset) && offset > 0) {
		location.line = Math.floor(offset);
	}
	return [location];
}

export function isFileMutationTool(name: string): boolean {
	const canonical = canonicalToolName(name);
	return canonical === "edit" || canonical === "write";
}

export function requiresPermission(name: string, args: unknown): boolean {
	const canonical = canonicalToolName(name);
	if (READ_ONLY_TOOLS.has(canonical)) return false;
	if (canonical === "codeify_model") {
		if (stringArg(args, "action") !== "run") return false;
		const allowed = args && typeof args === "object" ? (args as Record<string, unknown>).allowedTools : undefined;
		if (!Array.isArray(allowed)) return false;
		return allowed.some(
			(tool) => typeof tool !== "string" || tool === "*" || !READ_ONLY_TOOLS.has(canonicalToolName(tool)),
		);
	}
	return true;
}

export function permissionScopeKey(name: string): string {
	return canonicalToolName(name);
}

type EditArgs = { edits?: Array<{ oldText?: unknown; newText?: unknown }> };

export function previewFileMutation(name: string, args: unknown, oldText: string | undefined): string | undefined {
	const canonical = canonicalToolName(name);
	if (canonical === "write") {
		const content = args && typeof args === "object" ? (args as Record<string, unknown>).content : undefined;
		return typeof content === "string" ? content : undefined;
	}
	if (canonical !== "edit" || oldText === undefined) return undefined;
	const edits = (args as EditArgs | undefined)?.edits;
	if (!Array.isArray(edits)) return undefined;
	let next = oldText;
	for (const edit of edits) {
		if (typeof edit?.oldText !== "string" || typeof edit.newText !== "string") return undefined;
		const index = next.indexOf(edit.oldText);
		if (index === -1) return undefined;
		next = next.slice(0, index) + edit.newText + next.slice(index + edit.oldText.length);
	}
	return next;
}
