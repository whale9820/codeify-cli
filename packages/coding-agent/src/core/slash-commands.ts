import { APP_TITLE } from "../config.ts";
import type { SourceInfo } from "./source-info.ts";

export type SlashCommandSource = "extension" | "prompt" | "skill";

export interface SlashCommandInfo {
	name: string;
	description?: string;
	source: SlashCommandSource;
	sourceInfo: SourceInfo;
}

export interface BuiltinSlashCommand {
	name: string;
	description: string;
	argumentHint?: string;
}

export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{ name: "settings", description: "Open settings menu" },
	{ name: "model", description: "Select model (opens selector UI)", argumentHint: "<model-slug>" },
	{
		name: "mot",
		description: "Show or set max output tokens for this model and session",
		argumentHint: "[tokens|reset]",
	},
	{ name: "thinking", description: "Set reasoning effort", argumentHint: "<level>" },
	{ name: "effort", description: "Set reasoning effort", argumentHint: "<level>" },
	{ name: "smart", description: "Enable or disable agentic smart model delegation", argumentHint: "<on|off>" },
	{
		name: "goal",
		description: "Set a goal the agent keeps working on until done (or pause, resume, clear)",
		argumentHint: "<objective|pause|resume|clear>",
	},
	{
		name: "tasks",
		description: "Manage background tasks: list, follow live output, view output, stop, clear",
		argumentHint: "<list|follow <id>|output <id>|stop <id|all>|clear>",
	},
	{ name: "scoped-models", description: "Enable/disable models for Ctrl+P cycling" },
	{ name: "export", description: "Export session (HTML default, or specify path: .html/.jsonl)" },
	{ name: "import", description: "Import and resume a session from a JSONL file" },
	{ name: "share", description: "Share session as a secret GitHub gist" },
	{ name: "copy", description: "Copy last agent message to clipboard" },
	{ name: "name", description: "Set session display name" },
	{ name: "session", description: "Show session info and stats" },
	{ name: "usage", description: "Show token usage: input, output, cache read, cache write" },
	{ name: "hotkeys", description: "Show all keyboard shortcuts" },
	{ name: "fork", description: "Create a new fork from a previous user message" },
	{ name: "clone", description: "Duplicate the current session at the current position" },
	{ name: "revert", description: "Undo the last turn. Repeat to walk further back" },
	{ name: "tree", description: "Navigate session tree (switch branches)" },
	{ name: "trust", description: "Save project trust decision for future sessions" },
	{ name: "override", description: "Manage custom backends", argumentHint: "<add|edit|delete|use>" },
	{ name: "login", description: "Configure Codeify authentication" },
	{ name: "logout", description: "Remove Codeify authentication" },
	{ name: "new", description: "Start a new session" },
	{ name: "compact", description: "Manually compact the session context" },
	{ name: "resume", description: "Resume a different session" },
	{ name: "reload", description: "Reload keybindings, extensions, skills, prompts, themes, and context files" },
	{ name: "quit", description: `Quit ${APP_TITLE}` },
];
