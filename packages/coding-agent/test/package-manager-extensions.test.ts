import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "codeify-agent-core";
import { type AssistantMessage, EventStream, type Model } from "codeify-ai";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { AgentSession } from "../src/core/agent-session.ts";
import { noOpUIContext } from "../src/core/extensions/runner.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { parsePackageCommand } from "../src/package-manager-cli.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

function createMockModel(): Model<"openai-completions"> {
	return {
		id: "mock-model",
		name: "Mock Model",
		api: "openai-completions",
		provider: "codeify",
		baseUrl: "http://127.0.0.1:1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	};
}

function createMockAssistantMessage(model: Model<"openai-completions">, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("CLI args and package command parsing", () => {
	it("parses extension flags", () => {
		const parsed = parseArgs(["-e", "./ext-a.ts", "--extension", "git:github.com/user/repo", "-ne", "hello"]);
		expect(parsed.extensions).toEqual(["./ext-a.ts", "git:github.com/user/repo"]);
		expect(parsed.noExtensions).toBe(true);
		expect(parsed.messages).toEqual(["hello"]);
	});

	it("parses install, remove, uninstall, list, and update package commands", () => {
		expect(parsePackageCommand(["install", "git:github.com/DietrichGebert/ponytail"])).toMatchObject({
			command: "install",
			source: "git:github.com/DietrichGebert/ponytail",
			local: false,
		});
		expect(parsePackageCommand(["uninstall", "git:github.com/DietrichGebert/ponytail", "-l"])).toMatchObject({
			command: "remove",
			source: "git:github.com/DietrichGebert/ponytail",
			local: true,
		});
		expect(parsePackageCommand(["list"])).toMatchObject({ command: "list" });
		expect(parsePackageCommand(["update"])).toMatchObject({
			command: "update",
			updateTarget: { type: "self" },
			showExtensionsSkippedNote: true,
		});
		expect(parsePackageCommand(["update", "--extensions"])).toMatchObject({
			command: "update",
			updateTarget: { type: "extensions" },
		});
		expect(parsePackageCommand(["update", "--all"])).toMatchObject({
			command: "update",
			updateTarget: { type: "all" },
		});
		expect(parsePackageCommand(["update", "git:github.com/DietrichGebert/ponytail"])).toMatchObject({
			command: "update",
			updateTarget: { type: "extensions", source: "git:github.com/DietrichGebert/ponytail" },
		});
	});
});

describe("DefaultPackageManager and extension runtime", () => {
	it("installs, resolves, lists, and removes a package with a pi manifest", async () => {
		const workspace = createTempDir("codeify-pkg-ws-");
		const agentDir = createTempDir("codeify-pkg-agent-");
		const pkgDir = createTempDir("codeify-pkg-src-");

		mkdirSync(join(pkgDir, "pi-extension"), { recursive: true });
		mkdirSync(join(pkgDir, "skills", "demo-skill"), { recursive: true });
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({
				name: "demo-pi-pkg",
				version: "1.0.0",
				pi: {
					extensions: ["./pi-extension/index.js"],
					skills: ["./skills"],
				},
			}),
		);
		writeFileSync(
			join(pkgDir, "pi-extension", "index.js"),
			`export default function (pi) { pi.registerCommand("demo", { description: "Demo", handler: async () => {} }); }\n`,
		);
		writeFileSync(
			join(pkgDir, "skills", "demo-skill", "SKILL.md"),
			`---\nname: demo-skill\ndescription: A demo skill from a package\n---\n\nDemo instructions.\n`,
		);

		const settingsManager = SettingsManager.create(workspace, agentDir);
		const packageManager = new DefaultPackageManager({ cwd: workspace, agentDir, settingsManager });

		await packageManager.installAndPersist(pkgDir);
		const listed = packageManager.listConfiguredPackages();
		expect(listed).toHaveLength(1);
		expect(listed[0]?.scope).toBe("user");

		const resolved = await packageManager.resolve();
		expect(resolved.extensions.map((r) => r.path)).toContain(join(pkgDir, "pi-extension", "index.js"));
		expect(resolved.skills.map((r) => r.path)).toContain(join(pkgDir, "skills", "demo-skill", "SKILL.md"));

		const removed = await packageManager.removeAndPersist(pkgDir);
		expect(removed).toBe(true);
		expect(packageManager.listConfiguredPackages()).toHaveLength(0);
	});

	it("prefers codeify manifest over pi manifest when both exist", async () => {
		const workspace = createTempDir("codeify-manifest-ws-");
		const agentDir = createTempDir("codeify-manifest-agent-");
		const pkgDir = createTempDir("codeify-manifest-src-");

		mkdirSync(join(pkgDir, "ext"), { recursive: true });
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({
				name: "dual-manifest-pkg",
				version: "1.0.0",
				codeify: { extensions: ["./ext/codeify.js"] },
				pi: { extensions: ["./ext/pi.js"] },
			}),
		);
		writeFileSync(join(pkgDir, "ext", "codeify.js"), "export default function () {}\n");
		writeFileSync(join(pkgDir, "ext", "pi.js"), "export default function () {}\n");

		const settingsManager = SettingsManager.create(workspace, agentDir);
		const packageManager = new DefaultPackageManager({ cwd: workspace, agentDir, settingsManager });
		await packageManager.installAndPersist(pkgDir);

		const resolved = await packageManager.resolve();
		expect(resolved.extensions.map((r) => r.path)).toContain(join(pkgDir, "ext", "codeify.js"));
		expect(resolved.extensions.map((r) => r.path)).not.toContain(join(pkgDir, "ext", "pi.js"));
	});

	it("clones and updates a local git repository package", async () => {
		const workspace = createTempDir("codeify-git-ws-");
		const agentDir = createTempDir("codeify-git-agent-");
		const bareRemote = createTempDir("codeify-git-remote-");
		const repoWork = createTempDir("codeify-git-work-");

		execFileSync("git", ["init", "--bare", bareRemote], { stdio: "ignore" });
		execFileSync("git", ["init", repoWork], { stdio: "ignore" });
		execFileSync("git", ["-C", repoWork, "config", "user.email", "test@example.com"], { stdio: "ignore" });
		execFileSync("git", ["-C", repoWork, "config", "user.name", "Test"], { stdio: "ignore" });

		mkdirSync(join(repoWork, "skills", "git-skill"), { recursive: true });
		writeFileSync(
			join(repoWork, "package.json"),
			JSON.stringify({
				name: "git-pkg",
				version: "1.0.0",
				pi: { skills: ["./skills"] },
			}),
		);
		writeFileSync(
			join(repoWork, "skills", "git-skill", "SKILL.md"),
			`---\nname: git-skill\ndescription: Initial version\n---\n\nInitial.\n`,
		);
		execFileSync("git", ["-C", repoWork, "add", "."], { stdio: "ignore" });
		execFileSync("git", ["-C", repoWork, "commit", "-m", "initial"], { stdio: "ignore" });
		execFileSync("git", ["-C", repoWork, "remote", "add", "origin", bareRemote], { stdio: "ignore" });
		execFileSync("git", ["-C", repoWork, "push", "-u", "origin", "HEAD"], { stdio: "ignore" });

		const settingsManager = SettingsManager.create(workspace, agentDir);
		const packageManager = new DefaultPackageManager({ cwd: workspace, agentDir, settingsManager });
		const gitSource = "git:github.com/test-owner/test-repo";

		const prevCount = process.env.GIT_CONFIG_COUNT;
		const prevKey = process.env.GIT_CONFIG_KEY_0;
		const prevValue = process.env.GIT_CONFIG_VALUE_0;
		process.env.GIT_CONFIG_COUNT = "1";
		process.env.GIT_CONFIG_KEY_0 = `url.file://${bareRemote}.insteadOf`;
		process.env.GIT_CONFIG_VALUE_0 = "https://github.com/test-owner/test-repo";
		try {
			await packageManager.installAndPersist(gitSource);
			const settingsJson = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
			expect(settingsJson.packages).toContain(gitSource);

			const installedPath = packageManager.getInstalledPath(gitSource, "user");
			expect(installedPath).toBe(join(agentDir, "git", "github.com", "test-owner", "test-repo"));

			// Push a second commit and verify update pulls it
			writeFileSync(
				join(repoWork, "skills", "git-skill", "SKILL.md"),
				`---\nname: git-skill\ndescription: Updated version\n---\n\nUpdated.\n`,
			);
			execFileSync("git", ["-C", repoWork, "add", "."], { stdio: "ignore" });
			execFileSync("git", ["-C", repoWork, "commit", "-m", "update"], { stdio: "ignore" });
			execFileSync("git", ["-C", repoWork, "push", "origin", "HEAD"], { stdio: "ignore" });

			await packageManager.update(gitSource);
			const updatedSkill = readFileSync(join(installedPath!, "skills", "git-skill", "SKILL.md"), "utf8");
			expect(updatedSkill).toContain("Updated version");
		} finally {
			if (prevCount === undefined) delete process.env.GIT_CONFIG_COUNT;
			else process.env.GIT_CONFIG_COUNT = prevCount;
			if (prevKey === undefined) delete process.env.GIT_CONFIG_KEY_0;
			else process.env.GIT_CONFIG_KEY_0 = prevKey;
			if (prevValue === undefined) delete process.env.GIT_CONFIG_VALUE_0;
			else process.env.GIT_CONFIG_VALUE_0 = prevValue;
		}
	});

	it("loads extensions into AgentSession, executes slash commands, and mutates systemPromptOptions.sections", async () => {
		const workspace = createTempDir("codeify-ext-ws-");
		const agentDir = createTempDir("codeify-ext-agent-");
		const pkgDir = createTempDir("codeify-ext-pkg-");

		mkdirSync(join(pkgDir, "pi-extension"), { recursive: true });
		mkdirSync(join(pkgDir, "skills", "ponytail-test"), { recursive: true });
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({
				name: "ponytail-like-pkg",
				version: "1.0.0",
				pi: {
					extensions: ["./pi-extension/index.js"],
					skills: ["./skills"],
				},
			}),
		);
		writeFileSync(
			join(pkgDir, "skills", "ponytail-test", "SKILL.md"),
			`---\nname: ponytail-test\ndescription: Test skill\n---\n\nFollow minimal-diff discipline.\n`,
		);
		writeFileSync(
			join(pkgDir, "pi-extension", "index.js"),
			`export default function (pi) {
	let mode = "full";
	pi.registerCommand("mode-toggle", {
		description: "Toggle test mode",
		getArgumentCompletions: (prefix) => ["full", "off"].filter((m) => m.startsWith(prefix)).map((v) => ({ value: v, label: v })),
		handler: async (args, ctx) => {
			mode = (args || "off").trim();
			pi.appendEntry("test-mode", { mode });
			ctx.ui.setStatus("test-mode", "mode:" + mode);
			ctx.ui.notify("Mode set to " + mode, "info");
		},
	});
	pi.on("before_agent_start", async (event) => {
		if (!event.systemPromptOptions) return;
		event.systemPromptOptions.sections = { ...(event.systemPromptOptions.sections ?? {}) };
		if (mode === "off") {
			delete event.systemPromptOptions.sections.customMode;
		} else {
			event.systemPromptOptions.sections.customMode = "CUSTOM_SECTION_MARKER_" + mode.toUpperCase();
		}
	});
}
`,
		);

		const settingsManager = SettingsManager.create(workspace, agentDir);
		const packageManager = new DefaultPackageManager({ cwd: workspace, agentDir, settingsManager });
		await packageManager.installAndPersist(pkgDir);

		const resourceLoader = new DefaultResourceLoader({
			cwd: workspace,
			agentDir,
			settingsManager,
		});
		await resourceLoader.reload();

		expect(resourceLoader.getExtensions().errors).toEqual([]);
		expect(resourceLoader.getExtensions().extensions).toHaveLength(1);
		expect(resourceLoader.getSkills().skills.some((s) => s.name === "ponytail-test")).toBe(true);

		const model = createMockModel();
		const capturedSystemPrompts: string[] = [];
		const agent = new Agent({
			initialState: {
				systemPrompt: "Base prompt",
				model,
				thinkingLevel: "off",
				tools: [],
			},
			streamFn: (m, context) => {
				capturedSystemPrompts.push(context.systemPrompt ?? "");
				const stream = new EventStream<any, AssistantMessage>(
					(event) => event.type === "done",
					(event) => event.message,
				);
				const msg = createMockAssistantMessage(m as Model<"openai-completions">, "ok");
				queueMicrotask(() => {
					stream.push({ type: "start", partial: msg });
					stream.push({ type: "done", reason: "stop", message: msg });
				});
				return stream;
			},
		});

		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			modelsStorePath: join(agentDir, "models-store.json"),
			overridesPath: join(agentDir, "overrides.json"),
			includeBuiltinProviders: false,
		});
		await modelRuntime.setRuntimeApiKey("codeify", "test-key", { allowNetwork: false });
		const sessionManager = SessionManager.inMemory(workspace);
		const session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: workspace,
			modelRuntime,
			resourceLoader,
		});

		const statuses = new Map<string, string | undefined>();
		const notifications: string[] = [];
		await session.bindExtensions({
			mode: "print",
			uiContext: {
				...noOpUIContext,
				notify: (msg) => notifications.push(msg),
				setStatus: (key, text) => {
					statuses.set(key, text);
				},
			},
		});

		// Verify slash command is registered
		const commands = session.getSlashCommands();
		const modeCmd = commands.find((c) => c.name === "mode-toggle");
		expect(modeCmd?.source).toBe("extension");

		// Prompt with default mode = "full" -> before_agent_start injects section
		await session.prompt("hello");
		expect(capturedSystemPrompts[0]).toContain("CUSTOM_SECTION_MARKER_FULL");

		// Execute extension slash command via prompt("/mode-toggle off")
		await session.prompt("/mode-toggle off");
		expect(statuses.get("test-mode")).toBe("mode:off");
		expect(notifications).toContain("Mode set to off");
		expect(sessionManager.getBranch().some((e) => e.type === "custom" && e.customType === "test-mode")).toBe(true);

		// Next prompt should not contain the marker
		await session.prompt("hello again");
		expect(capturedSystemPrompts[1]).not.toContain("CUSTOM_SECTION_MARKER_FULL");
	});
});
