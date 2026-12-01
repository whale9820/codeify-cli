import { existsSync } from "node:fs";
import { Readable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { hasCodeifyCredential, runCodeifyOAuthLogin } from "../../cli/codeify-auth.ts";
import { ENV_SESSION_DIR, expandTildePath, getAgentDir, VERSION } from "../../config.ts";
import type { AgentSession } from "../../core/agent-session.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../../core/agent-session-services.ts";
import { applyHttpProxySettings, configureHttpDispatcher } from "../../core/http-dispatcher.ts";
import { setupMcp } from "../../core/mcp/index.ts";
import { takeOverStdout, waitForRawStdoutBackpressure, writeRawStdout } from "../../core/output-guard.ts";
import { SessionManager } from "../../core/session-manager.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "../../core/trust-manager.ts";
import { runMigrations } from "../../migrations.ts";
import { resolvePath } from "../../utils/paths.ts";
import { killTrackedDetachedChildren } from "../../utils/shell.ts";
import { type AcpSessionSummary, CodeifyAcpAgent } from "./acp-agent.ts";

export function isAcpCommand(args: readonly string[]): boolean {
	return args.length === 1 && args[0] === "--acp";
}

function isOffline(): boolean {
	const value = process.env.CODEIFY_OFFLINE?.toLowerCase();
	return value === "1" || value === "true" || value === "yes";
}

function stdoutStream(): WritableStream<Uint8Array> {
	const decoder = new TextDecoder();
	return new WritableStream<Uint8Array>({
		async write(chunk) {
			writeRawStdout(decoder.decode(chunk, { stream: true }));
			await waitForRawStdoutBackpressure();
		},
	});
}

export async function runAcpMode(): Promise<void> {
	takeOverStdout();
	runMigrations();
	const agentDir = getAgentDir();
	const globalSettings = SettingsManager.create(process.cwd(), agentDir, { projectTrusted: false });
	applyHttpProxySettings(globalSettings.getGlobalSettings().httpProxy);
	configureHttpDispatcher(globalSettings.getHttpIdleTimeoutMs());
	const trustStore = new ProjectTrustStore(agentDir);
	const envSessionDir = process.env[ENV_SESSION_DIR];
	const sessionDir = envSessionDir ? expandTildePath(envSessionDir) : globalSettings.getSessionDir();

	const isProjectTrusted = (cwd: string): boolean => {
		if (!hasTrustRequiringProjectResources(cwd)) return true;
		const decision = trustStore.get(cwd);
		if (decision !== null) return decision;
		return globalSettings.getDefaultProjectTrust() === "always";
	};

	const buildSession = async (cwd: string, sessionManager: SessionManager): Promise<AgentSession> => {
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: isProjectTrusted(cwd) });
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager,
			includeBuiltinProviders: false,
			allowNetwork: !isOffline(),
		});
		for (const diagnostic of services.diagnostics) console.error(`${diagnostic.type}: ${diagnostic.message}`);
		const mcp = setupMcp(agentDir, { autoResizeImages: () => settingsManager.getImageAutoResize() });
		for (const message of mcp.diagnostics) console.error(`warning: ${message}`);
		const { session, modelFallbackMessage } = await createAgentSessionFromServices({
			services,
			sessionManager,
			customTools: mcp.tools.length > 0 ? mcp.tools : undefined,
		});
		if (modelFallbackMessage) console.error(modelFallbackMessage);
		return session;
	};

	const findSession = async (cwd: string, sessionId: string) => {
		const local = await SessionManager.list(cwd, sessionDir);
		return (
			local.find((session) => session.id === sessionId) ??
			(await SessionManager.listAll(sessionDir)).find((session) => session.id === sessionId)
		);
	};

	const acpAgent = new CodeifyAcpAgent({
		version: VERSION,
		hasCredential: hasCodeifyCredential,
		login: (signal) =>
			runCodeifyOAuthLogin({
				signal,
				onUrl: (url) => console.error(`Complete Codeify sign-in in your browser: ${url}`),
			}),
		createSession: async (cwd) => {
			const resolved = resolvePath(cwd);
			return buildSession(resolved, SessionManager.create(resolved, sessionDir));
		},
		loadSession: async (cwd, sessionId) => {
			const info = await findSession(resolvePath(cwd), sessionId);
			if (!info) return undefined;
			const cwdOverride = info.cwd && existsSync(info.cwd) ? undefined : resolvePath(cwd);
			const sessionManager = SessionManager.open(info.path, sessionDir, cwdOverride);
			return buildSession(sessionManager.getCwd(), sessionManager);
		},
		listSessions: async (cwd): Promise<AcpSessionSummary[]> => {
			const sessions = cwd
				? await SessionManager.list(resolvePath(cwd), sessionDir)
				: await SessionManager.listAll(sessionDir);
			return sessions
				.filter((session) => session.messageCount > 0)
				.sort((a, b) => b.modified.getTime() - a.modified.getTime())
				.map((session) => ({
					id: session.id,
					cwd: session.cwd,
					title: session.name ?? (session.firstMessage.trim().slice(0, 80) || undefined),
					updatedAt: session.modified,
				}));
		},
	});

	const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
	const connection = acpAgent.createApp().connect(ndJsonStream(stdoutStream(), input));

	let exiting = false;
	const shutdown = (code: number): void => {
		if (exiting) return;
		exiting = true;
		acpAgent.dispose();
		killTrackedDetachedChildren();
		process.exit(code);
	};
	process.on("SIGTERM", () => shutdown(143));
	if (process.platform !== "win32") process.on("SIGHUP", () => shutdown(129));

	await connection.closed.catch((error: unknown) => {
		console.error(`ACP connection closed: ${error instanceof Error ? error.message : String(error)}`);
	});
	shutdown(0);
}
