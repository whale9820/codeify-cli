import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type ClientContext,
	type ContentBlock,
	client as createClientApp,
	methods,
	type PermissionOptionKind,
	type RequestPermissionRequest,
	type SessionNotification,
	type SessionUpdate,
} from "@agentclientprotocol/sdk";
import { fauxAssistantMessage, fauxToolCall } from "codeify-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createReadTool, createWriteTool } from "../../src/core/tools/index.ts";
import { CodeifyAcpAgent } from "../../src/modes/acp/acp-agent.ts";
import { createHarness, type Harness } from "./harness.ts";

interface TestClient {
	updates: SessionUpdate[];
	permissionRequests: RequestPermissionRequest[];
	run<T>(op: (ctx: ClientContext) => Promise<T>): Promise<T>;
}

function setup(
	harness: Harness,
	options: { credential?: boolean; permission?: PermissionOptionKind | "cancelled" } = {},
): TestClient {
	let credential = options.credential ?? true;
	const agent = new CodeifyAcpAgent({
		version: "0.0.0-test",
		hasCredential: () => credential,
		login: async () => {
			credential = true;
		},
		createSession: async () => harness.session,
		loadSession: async (_cwd, sessionId) => (sessionId === harness.session.sessionId ? harness.session : undefined),
		listSessions: async () => [],
	});
	const updates: SessionUpdate[] = [];
	const permissionRequests: RequestPermissionRequest[] = [];
	const clientApp = createClientApp({ name: "test-client" })
		.onNotification(methods.client.session.update, ({ params }: { params: SessionNotification }) => {
			updates.push(params.update);
		})
		.onRequest(methods.client.session.requestPermission, ({ params }) => {
			permissionRequests.push(params);
			const choice = options.permission ?? "allow_once";
			if (choice === "cancelled") return { outcome: { outcome: "cancelled" } };
			return { outcome: { outcome: "selected", optionId: choice } };
		});
	return {
		updates,
		permissionRequests,
		run: (op) =>
			clientApp.connectWith(agent.createApp(), async (ctx) => {
				await ctx.request(methods.agent.initialize, { protocolVersion: 1 });
				return op(ctx);
			}),
	};
}

async function newSession(ctx: ClientContext, cwd: string): Promise<string> {
	const response = await ctx.request(methods.agent.session.new, { cwd, mcpServers: [] });
	return response.sessionId;
}

function promptText(text: string): ContentBlock[] {
	return [{ type: "text", text }];
}

function updatesOfType<T extends SessionUpdate["sessionUpdate"]>(
	updates: SessionUpdate[],
	type: T,
): Extract<SessionUpdate, { sessionUpdate: T }>[] {
	return updates.filter(
		(update): update is Extract<SessionUpdate, { sessionUpdate: T }> => update.sessionUpdate === type,
	);
}

function messageText(updates: SessionUpdate[]): string {
	return updatesOfType(updates, "agent_message_chunk")
		.map((update) => (update.content.type === "text" ? update.content.text : ""))
		.join("");
}

describe("ACP agent", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function harnessWithFileTools(): Promise<Harness> {
		const harness = await createHarness({
			tools: [createReadTool(process.cwd()), createWriteTool(process.cwd())],
			initialActiveToolNames: ["read", "write"],
		});
		harnesses.push(harness);
		return harness;
	}

	it("advertises agent and terminal sign-in methods", async () => {
		const harness = await harnessWithFileTools();
		const client = setup(harness);
		const result = await client.run((ctx) => ctx.request(methods.agent.initialize, { protocolVersion: 1 }));
		expect(result.agentInfo?.name).toBe("codeify");
		expect(result.agentCapabilities?.loadSession).toBe(true);
		const methodsById = Object.fromEntries((result.authMethods ?? []).map((method) => [method.id, method]));
		expect(methodsById["codeify-oauth"]).toBeDefined();
		expect(methodsById["codeify-login"]).toMatchObject({ type: "terminal", args: ["--login"] });
	});

	it("requires sign-in before creating a session", async () => {
		const harness = await harnessWithFileTools();
		const client = setup(harness, { credential: false });
		await client.run(async (ctx) => {
			await expect(newSession(ctx, harness.tempDir)).rejects.toMatchObject({ code: -32000 });
			await ctx.request(methods.agent.authenticate, { methodId: "codeify-oauth" });
			expect(await newSession(ctx, harness.tempDir)).toBe(harness.session.sessionId);
		});
	});

	it("streams the reply and exposes mode, model, and reasoning options", async () => {
		const harness = await harnessWithFileTools();
		const client = setup(harness);
		harness.setResponses([fauxAssistantMessage("Hello from Codeify")]);
		await client.run(async (ctx) => {
			const created = await ctx.request(methods.agent.session.new, { cwd: harness.tempDir, mcpServers: [] });
			expect(created.modes?.currentModeId).toBe("ask");
			const ids = (created.configOptions ?? []).map((option) => option.id);
			expect(ids).toContain("mode");
			expect(ids).toContain("model");
			const response = await ctx.request(methods.agent.session.prompt, {
				sessionId: created.sessionId,
				prompt: promptText("hi"),
			});
			expect(response.stopReason).toBe("end_turn");
		});
		expect(messageText(client.updates)).toBe("Hello from Codeify");
	});

	it("asks before writing and blocks the write when rejected", async () => {
		const harness = await harnessWithFileTools();
		const target = join(harness.tempDir, "rejected.txt");
		const client = setup(harness, { permission: "reject_once" });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: target, content: "nope" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("ok"),
		]);
		await client.run(async (ctx) => {
			const sessionId = await newSession(ctx, harness.tempDir);
			await ctx.request(methods.agent.session.prompt, { sessionId, prompt: promptText("write it") });
		});
		expect(client.permissionRequests).toHaveLength(1);
		const request = client.permissionRequests[0];
		expect(request.toolCall.kind).toBe("edit");
		expect(request.toolCall.content?.[0]).toMatchObject({ type: "diff", path: target, newText: "nope" });
		expect(existsSync(target)).toBe(false);
		const finals = updatesOfType(client.updates, "tool_call_update").filter((update) => update.status);
		expect(finals.at(-1)?.status).toBe("failed");
	});

	it("remembers always-allow for the rest of the session", async () => {
		const harness = await harnessWithFileTools();
		const first = join(harness.tempDir, "first.txt");
		const second = join(harness.tempDir, "second.txt");
		const client = setup(harness, { permission: "allow_always" });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: first, content: "1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("write", { path: second, content: "2" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await client.run(async (ctx) => {
			const sessionId = await newSession(ctx, harness.tempDir);
			await ctx.request(methods.agent.session.prompt, { sessionId, prompt: promptText("write both") });
		});
		expect(client.permissionRequests).toHaveLength(1);
		expect(readFileSync(first, "utf8")).toBe("1");
		expect(readFileSync(second, "utf8")).toBe("2");
	});

	it("does not ask before reading", async () => {
		const harness = await harnessWithFileTools();
		const target = join(harness.tempDir, "notes.txt");
		writeFileSync(target, "hello");
		const client = setup(harness, { permission: "reject_once" });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: target })], { stopReason: "toolUse" }),
			fauxAssistantMessage("read it"),
		]);
		await client.run(async (ctx) => {
			const sessionId = await newSession(ctx, harness.tempDir);
			await ctx.request(methods.agent.session.prompt, { sessionId, prompt: promptText("read") });
		});
		expect(client.permissionRequests).toHaveLength(0);
		const toolCall = updatesOfType(client.updates, "tool_call")[0];
		expect(toolCall).toMatchObject({ kind: "read", locations: [{ path: target }] });
		const finals = updatesOfType(client.updates, "tool_call_update").filter((update) => update.status);
		expect(finals.at(-1)?.status).toBe("completed");
	});

	it("runs tools without asking in bypass mode and reports the diff", async () => {
		const harness = await harnessWithFileTools();
		const target = join(harness.tempDir, "bypass.txt");
		writeFileSync(target, "old");
		const client = setup(harness, { permission: "reject_once" });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: target, content: "new" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("written"),
		]);
		await client.run(async (ctx) => {
			const sessionId = await newSession(ctx, harness.tempDir);
			const changed = await ctx.request(methods.agent.session.setConfigOption, {
				sessionId,
				configId: "mode",
				value: "bypass",
			});
			expect(changed.configOptions.find((option) => option.id === "mode")).toMatchObject({ currentValue: "bypass" });
			await ctx.request(methods.agent.session.prompt, { sessionId, prompt: promptText("overwrite") });
		});
		expect(client.permissionRequests).toHaveLength(0);
		expect(readFileSync(target, "utf8")).toBe("new");
		const diff = updatesOfType(client.updates, "tool_call_update")
			.flatMap((update) => update.content ?? [])
			.find((content) => content.type === "diff");
		expect(diff).toMatchObject({ type: "diff", path: target, oldText: "old", newText: "new" });
		expect(updatesOfType(client.updates, "current_mode_update")[0]?.currentModeId).toBe("bypass");
	});

	it("replays history when a session is loaded", async () => {
		const harness = await harnessWithFileTools();
		harness.setResponses([fauxAssistantMessage("earlier answer")]);
		await harness.session.prompt("earlier question");
		const client = setup(harness);
		await client.run(async (ctx) => {
			await ctx.request(methods.agent.session.load, {
				sessionId: harness.session.sessionId,
				cwd: harness.tempDir,
				mcpServers: [],
			});
		});
		const userText = updatesOfType(client.updates, "user_message_chunk")
			.map((update) => (update.content.type === "text" ? update.content.text : ""))
			.join("");
		expect(userText).toBe("earlier question");
		expect(messageText(client.updates)).toBe("earlier answer");
	});
});
