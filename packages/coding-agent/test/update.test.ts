import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	CODEIFY_INSTALLER_URL,
	CODEIFY_VERSION_URL,
	checkForCodeifyUpdate,
	isCodeifyUpdateCommand,
	isNewerVersion,
	runCodeifyUpdate,
} from "../src/cli/update.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

interface HostedRoute {
	body: string;
	contentType: string;
	status: number;
}

async function serve(routes: Record<string, HostedRoute>): Promise<{
	baseUrl: string;
	close: () => Promise<void>;
	requests: string[];
}> {
	const requests: string[] = [];
	const server = createServer((request, response) => {
		const path = request.url ?? "/";
		requests.push(path);
		const route = routes[path];
		if (!route) {
			response.writeHead(404);
			response.end("not found");
			return;
		}
		response.writeHead(route.status, { "content-type": route.contentType });
		response.end(route.body);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") {
		server.close();
		throw new Error("Test server did not bind to a TCP port");
	}
	return {
		baseUrl: `http://127.0.0.1:${address.port}`,
		close: async () => {
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
			});
		},
		requests,
	};
}

describe("Codeify updater", () => {
	it("recognizes only the standalone update command", () => {
		expect(isCodeifyUpdateCommand(["update"])).toBe(true);
		expect(isCodeifyUpdateCommand(["update", "dependencies"])).toBe(false);
		expect(isCodeifyUpdateCommand(["--print", "update"])).toBe(false);
	});

	it("uses the hosted Codeify installer by default", () => {
		expect(CODEIFY_INSTALLER_URL).toBe("https://codeify.cc/install.cjs");
		expect(CODEIFY_VERSION_URL).toBe(
			"https://github.com/whale9820/codeify-cli/releases/latest/download/codeify-coding-agent-install-package.json",
		);
	});

	it("does not download the installer when the completed source build matches the cloud version", async () => {
		const directory = await mkdtemp(join(tmpdir(), "codeify-update-test-"));
		directories.push(directory);
		await mkdir(join(directory, "scripts"));
		await mkdir(join(directory, "packages", "coding-agent"), { recursive: true });
		await writeFile(join(directory, "scripts", "install.cjs"), "installer");
		await writeFile(join(directory, ".codeify-install-complete"), "0.81.1\n");
		const hosted = await serve({
			"/package.json": { body: JSON.stringify({ version: "0.81.1" }), contentType: "application/json", status: 200 },
			"/install.cjs": {
				body: "throw new Error('installer should not run')",
				contentType: "application/javascript",
				status: 200,
			},
		});
		try {
			await runCodeifyUpdate({
				currentVersion: "0.81.1",
				packageDir: join(directory, "packages", "coding-agent"),
				installerUrl: `${hosted.baseUrl}/install.cjs`,
				versionUrl: `${hosted.baseUrl}/package.json`,
			});
		} finally {
			await hosted.close();
		}
		expect(hosted.requests).toEqual(["/package.json"]);
	});

	it.each([undefined, "0.81.0\n", "", "invalid"])(
		"repairs a same-version source install with an incomplete build record: %s",
		async (completion) => {
			const directory = await mkdtemp(join(tmpdir(), "codeify-update-test-"));
			directories.push(directory);
			await mkdir(join(directory, "scripts"));
			await mkdir(join(directory, "packages", "coding-agent"), { recursive: true });
			await writeFile(join(directory, "scripts", "install.cjs"), "installer");
			if (completion !== undefined) await writeFile(join(directory, ".codeify-install-complete"), completion);
			const marker = join(directory, "repaired.txt");
			const hosted = await serve({
				"/package.json": {
					body: JSON.stringify({ version: "0.81.1" }),
					contentType: "application/json",
					status: 200,
				},
				"/install.cjs": {
					body: `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "repaired");`,
					contentType: "application/javascript",
					status: 200,
				},
			});
			try {
				await runCodeifyUpdate({
					currentVersion: "0.81.1",
					packageDir: join(directory, "packages", "coding-agent"),
					installerUrl: `${hosted.baseUrl}/install.cjs`,
					versionUrl: `${hosted.baseUrl}/package.json`,
				});
			} finally {
				await hosted.close();
			}
			expect(await readFile(marker, "utf8")).toBe("repaired");
			expect(hosted.requests).toEqual(["/package.json", "/install.cjs"]);
		},
	);

	it("does not downgrade when the latest release is older than the installed version", async () => {
		const directory = await mkdtemp(join(tmpdir(), "codeify-update-test-"));
		directories.push(directory);
		const hosted = await serve({
			"/package.json": { body: JSON.stringify({ version: "0.81.0" }), contentType: "application/json", status: 200 },
		});
		try {
			await runCodeifyUpdate({
				currentVersion: "0.81.1",
				packageDir: directory,
				installerUrl: `${hosted.baseUrl}/install.cjs`,
				versionUrl: `${hosted.baseUrl}/package.json`,
			});
		} finally {
			await hosted.close();
		}
		expect(hosted.requests).toEqual(["/package.json"]);
	});

	it("does not require a source-install marker for npm installations", async () => {
		const directory = await mkdtemp(join(tmpdir(), "codeify-update-test-"));
		directories.push(directory);
		const hosted = await serve({
			"/package.json": { body: JSON.stringify({ version: "0.81.1" }), contentType: "application/json", status: 200 },
		});
		try {
			await runCodeifyUpdate({
				currentVersion: "0.81.1",
				packageDir: join(directory, "node_modules", "codeify-coding-agent"),
				installerUrl: `${hosted.baseUrl}/install.cjs`,
				versionUrl: `${hosted.baseUrl}/package.json`,
			});
		} finally {
			await hosted.close();
		}
		expect(hosted.requests).toEqual(["/package.json"]);
	});

	it("downloads and executes the installer", async () => {
		const directory = await mkdtemp(join(tmpdir(), "codeify-update-test-"));
		directories.push(directory);
		const marker = join(directory, "updated.txt");
		const hosted = await serve({
			"/package.json": { body: JSON.stringify({ version: "0.81.2" }), contentType: "application/json", status: 200 },
			"/install.cjs": {
				body: `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "updated", "utf8");`,
				contentType: "application/javascript",
				status: 200,
			},
		});
		try {
			await runCodeifyUpdate({
				currentVersion: "0.81.1",
				installerUrl: `${hosted.baseUrl}/install.cjs`,
				versionUrl: `${hosted.baseUrl}/package.json`,
			});
		} finally {
			await hosted.close();
		}
		expect(await readFile(marker, "utf8")).toBe("updated");
		expect(hosted.requests).toEqual(["/package.json", "/install.cjs"]);
	});

	it("rejects failed installer downloads", async () => {
		const hosted = await serve({
			"/package.json": { body: JSON.stringify({ version: "0.81.2" }), contentType: "application/json", status: 200 },
			"/install.cjs": { body: "unavailable", contentType: "text/plain", status: 503 },
		});
		try {
			await expect(
				runCodeifyUpdate({
					currentVersion: "0.81.1",
					installerUrl: `${hosted.baseUrl}/install.cjs`,
					versionUrl: `${hosted.baseUrl}/package.json`,
				}),
			).rejects.toThrow("Installer download failed: HTTP 503");
		} finally {
			await hosted.close();
		}
	});

	it("rejects failed cloud version checks without requesting the installer", async () => {
		const hosted = await serve({
			"/package.json": { body: "unavailable", contentType: "text/plain", status: 503 },
			"/install.cjs": {
				body: "throw new Error('installer should not run')",
				contentType: "application/javascript",
				status: 200,
			},
		});
		try {
			await expect(
				runCodeifyUpdate({
					currentVersion: "0.81.1",
					installerUrl: `${hosted.baseUrl}/install.cjs`,
					versionUrl: `${hosted.baseUrl}/package.json`,
				}),
			).rejects.toThrow("Version check failed: HTTP 503");
		} finally {
			await hosted.close();
		}
		expect(hosted.requests).toEqual(["/package.json"]);
	});
});

describe("Codeify update detection", () => {
	it("compares semantic versions", () => {
		expect(isNewerVersion("0.0.4", "0.0.3")).toBe(true);
		expect(isNewerVersion("0.1.0", "0.0.9")).toBe(true);
		expect(isNewerVersion("1.0.0", "0.99.99")).toBe(true);
		expect(isNewerVersion("v0.0.4", "0.0.3")).toBe(true);
		expect(isNewerVersion("0.0.4-beta", "0.0.3")).toBe(true);
		expect(isNewerVersion("0.0.3", "0.0.3")).toBe(false);
		expect(isNewerVersion("0.0.2", "0.0.3")).toBe(false);
		expect(isNewerVersion("0.0.3", "0.0.4-beta")).toBe(false);
	});

	it("reports an available update when the cloud version is newer", async () => {
		const hosted = await serve({
			"/package.json": { body: JSON.stringify({ version: "0.0.4" }), contentType: "application/json", status: 200 },
		});
		try {
			const update = await checkForCodeifyUpdate({
				currentVersion: "0.0.3",
				versionUrl: `${hosted.baseUrl}/package.json`,
			});
			expect(update).toEqual({ current: "0.0.3", latest: "0.0.4" });
		} finally {
			await hosted.close();
		}
	});

	it("returns nothing when already up to date", async () => {
		const hosted = await serve({
			"/package.json": { body: JSON.stringify({ version: "0.0.3" }), contentType: "application/json", status: 200 },
		});
		try {
			const update = await checkForCodeifyUpdate({
				currentVersion: "0.0.3",
				versionUrl: `${hosted.baseUrl}/package.json`,
			});
			expect(update).toBeUndefined();
		} finally {
			await hosted.close();
		}
	});

	it("returns nothing when the version check fails", async () => {
		const hosted = await serve({
			"/package.json": { body: "unavailable", contentType: "text/plain", status: 503 },
		});
		try {
			const update = await checkForCodeifyUpdate({
				currentVersion: "0.0.3",
				versionUrl: `${hosted.baseUrl}/package.json`,
			});
			expect(update).toBeUndefined();
		} finally {
			await hosted.close();
		}
	});
});
