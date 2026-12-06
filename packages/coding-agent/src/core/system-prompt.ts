/**
 * System prompt construction and project context loading
 */

import { formatSkillsForPrompt, type Skill } from "./skills.ts";

export interface BuildSystemPromptOptions {
	/** Custom system prompt (replaces default). */
	customPrompt?: string;
	/** Tools to include in prompt. Default: [read, bash, edit, write] */
	selectedTools?: string[];
	/** Optional one-line tool snippets keyed by tool name. */
	toolSnippets?: Record<string, string>;
	/** Additional guideline bullets appended to the default system prompt guidelines. */
	promptGuidelines?: string[];
	/** Text to append to system prompt. */
	appendSystemPrompt?: string;
	/** Working directory. */
	cwd: string;
	/** Pre-loaded context files. */
	contextFiles?: Array<{ path: string; content: string }>;
	/** Pre-loaded skills. */
	skills?: Skill[];
	/** Named sections appended by extensions without mutating the base prompt prefix. */
	sections?: Record<string, string>;
}

/** Build the system prompt with tools, guidelines, and context */
export function buildSystemPrompt(options: BuildSystemPromptOptions): string {
	const {
		customPrompt,
		selectedTools,
		toolSnippets,
		promptGuidelines,
		appendSystemPrompt,
		cwd,
		contextFiles: providedContextFiles,
		skills: providedSkills,
		sections,
	} = options;
	const promptCwd = cwd.replace(/\\/g, "/");

	const appendSection = appendSystemPrompt ? `\n\n${appendSystemPrompt}` : "";
	const extensionSections = sections
		? Object.values(sections)
				.map((value) => value.trim())
				.filter((value) => value.length > 0)
				.join("\n\n")
		: "";

	const contextFiles = providedContextFiles ?? [];
	const skills = providedSkills ?? [];

	if (customPrompt) {
		let prompt = customPrompt;

		if (appendSection) {
			prompt += appendSection;
		}

		// Append project context files
		if (contextFiles.length > 0) {
			prompt += "\n\n<project_context>\n\n";
			prompt += "Project-specific instructions and guidelines:\n\n";
			for (const { path: filePath, content } of contextFiles) {
				prompt += `<project_instructions path="${filePath}">\n${content}\n</project_instructions>\n\n`;
			}
			prompt += "</project_context>\n";
		}

		// Append skills section (only if read tool is available)
		const customPromptHasRead = !selectedTools || selectedTools.includes("read");
		if (customPromptHasRead && skills.length > 0) {
			prompt += formatSkillsForPrompt(skills);
		}

		if (extensionSections) {
			prompt += `\n\n${extensionSections}`;
		}

		prompt += `\nCurrent working directory: ${promptCwd}`;

		return prompt;
	}

	// Build tools list based on selected tools.
	// A tool appears in Available tools only when the caller provides a one-line snippet.
	const tools = selectedTools || ["read", "bash", "edit", "write"];
	const visibleTools = tools.filter((name) => !!toolSnippets?.[name]);
	const toolsList =
		visibleTools.length > 0 ? visibleTools.map((name) => `- ${name}: ${toolSnippets![name]}`).join("\n") : "(none)";

	// Build guidelines based on which tools are actually available
	const guidelinesList: string[] = [];
	const guidelinesSet = new Set<string>();
	const addGuideline = (guideline: string): void => {
		if (guidelinesSet.has(guideline)) {
			return;
		}
		guidelinesSet.add(guideline);
		guidelinesList.push(guideline);
	};

	const hasBash = tools.includes("bash");
	const hasGrep = tools.includes("grep");
	const hasFind = tools.includes("find") || tools.includes("glob");
	const hasLs = tools.includes("ls");
	const hasRead = tools.includes("read");

	// File exploration guidelines
	if (hasBash && !hasGrep && !hasFind && !hasLs) {
		addGuideline("Use bash for file operations like ls, rg, find");
	}

	for (const guideline of promptGuidelines ?? []) {
		const normalized = guideline.trim();
		if (normalized.length > 0) {
			addGuideline(normalized);
		}
	}

	addGuideline(
		"Make progress or yield: every tool call must answer a concrete unresolved question, make a necessary change, or verify a result. Rereading unchanged files, rotating through already-inspected snippets, and repeating unchanged status are not progress. Do not invent investigations to keep the turn active.",
	);
	addGuideline(
		"When the next step depends on a running operation or external event and no useful independent work remains, state what is pending once and end your response without further tool calls. Saying you will wait must be followed by ending the response. Resume when new evidence or user input provides an actionable next step; do not keep narrating that nothing has changed.",
	);
	addGuideline(
		"If a check confirms an operation is still pending, do not immediately check again or substitute unrelated file reads. Use an available completion notification or blocking wait instead of polling. If neither is available, end your response with the pending state and what is needed to continue; do not promise an automatic update you cannot deliver. Follow an explicit user request for ongoing monitoring within its requested interval and stopping condition.",
	);

	if (tools.includes("background_task")) {
		addGuideline(
			"Never use Bash or other tools just to pass time while background tasks run. Avoid filler commands such as true, :, echo, date, and repeated status checks. When no useful independent work remains, end your response; the session waits and resumes you automatically without any tool calls.",
		);
		addGuideline(
			"Background completion notifications are delivered after your current response and tool calls finish. Continuing to call tools while saying you are waiting delays delivery. End your response to let the pending result arrive.",
		);
		addGuideline(
			"Background tasks: the user manages them with /tasks (list, follow live output, view output, stop, clear) and can press Ctrl+B while a bash command is running to move it to the background. When a bash result says the user moved the command to the background as task <id>, it is still running: do not rerun it or poll for completion. Continue only with useful independent work. If its result is needed or no useful work remains, briefly tell the user what you are waiting for and end your response without tool calls; the session waits and resumes you automatically when the result arrives. Do not invent extra work or claim completion before required results arrive. To inspect a task, use background_task output (sinceLast for only new output, filter for a regex) and stop to cancel it. Stop tasks you started that are no longer needed.",
		);
	}

	// Always include these
	addGuideline("Be concise in your responses");
	addGuideline("Show file paths clearly when working with files");

	const guidelines = guidelinesList.map((g) => `- ${g}`).join("\n");

	let prompt = `You are an expert coding assistant operating inside Codeify CLI, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.

Available tools:
${toolsList}

In addition to the tools above, you may have access to other custom tools depending on the project.

Guidelines:
${guidelines}`;

	if (appendSection) {
		prompt += appendSection;
	}

	// Append project context files
	if (contextFiles.length > 0) {
		prompt += "\n\n<project_context>\n\n";
		prompt += "Project-specific instructions and guidelines:\n\n";
		for (const { path: filePath, content } of contextFiles) {
			prompt += `<project_instructions path="${filePath}">\n${content}\n</project_instructions>\n\n`;
		}
		prompt += "</project_context>\n";
	}

	// Append skills section (only if read tool is available)
	if (hasRead && skills.length > 0) {
		prompt += formatSkillsForPrompt(skills);
	}

	if (extensionSections) {
		prompt += `\n\n${extensionSections}`;
	}

	prompt += `\nCurrent working directory: ${promptCwd}`;

	return prompt;
}
