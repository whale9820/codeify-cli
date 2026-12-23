import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const installer = fileURLToPath(new URL("../../../scripts/install.cjs", import.meta.url));
const platform = process.platform === "darwin" ? "darwin" : "linux";
const asset = `codeify-${platform}-${process.arch}.tar.gz`;

describe.skipIf(process.platform === "win32")("prebuilt release install", () => {
	let directory: string;
	let server: Server;
	let baseUrl: string;
	const files = new Map<string, Buffer>();

	beforeEach(async () => {
		directory = realpathSync(mkdtempSync(join(tmpdir(), "codeify-release-test-")));
		server = createServer((request, response) => {
			const body = files.get(request.url ?? "");
			response.writeHead(body ? 200 : 404).end(body);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
		baseUrl = `http://127.0.0.1:${address.port}`;
	});

	afterEach(async () => {
		files.clear();
		await new Promise((resolve) => server.close(resolve));
		rmSync(directory, { force: true, recursive: true });
	});

	function publish(version: string, options: { reportedVersion?: string; checksum?: string } = {}): void {
		const build = join(directory, `build-${version}`);
		mkdirSync(join(build, "codeify"), { recursive: true });
		writeFileSync(join(build, "codeify", "codeify"), `#!/bin/sh\necho ${options.reportedVersion ?? version}\n`);
		chmodSync(join(build, "codeify", "codeify"), 0o755);
		execFileSync("tar", ["-czf", join(build, asset), "-C", build, "codeify"]);
		const archive = readFileSync(join(build, asset));
		const checksum = options.checksum ?? createHash("sha256").update(archive).digest("hex");
		files.set(`/download/v${version}/${asset}`, archive);
		files.set(
			"/latest/download/SHA256SUMS",
			Buffer.from(`${"0".repeat(64)}  codeify-${version}-source.tar.gz\n${checksum}  ${asset}\n`),
		);
	}

	function install(): Promise<{ output: string; failed: boolean }> {
		return new Promise((resolve) => {
			execFile(
				process.execPath,
				[installer],
				{
					env: {
						...process.env,
						CODEIFY_INSTALL_BIN: join(directory, "bin"),
						CODEIFY_INSTALL_HOME: join(directory, "home"),
						CODEIFY_INSTALL_RELEASES_URL: baseUrl,
						CODEIFY_INSTALL_REPOSITORY: join(directory, "missing-repository"),
						NO_PROXY: "127.0.0.1",
					},
				},
				(error, stdout, stderr) => resolve({ output: stdout + stderr, failed: error !== null }),
			);
		});
	}

	const launcher = () => realpathSync(join(directory, "bin", "codeify"));

	it("installs, updates, and keeps only the two newest releases", async () => {
		for (const version of ["0.9.9", "0.9.10", "0.10.0"]) {
			publish(version);
			const result = await install();
			expect(result.output).toContain(`Codeify CLI ${version}`);
			expect(result.failed).toBe(false);
			expect(launcher()).toBe(join(directory, "home-releases", version, "codeify"));
		}
		expect(readdirSync(join(directory, "home-releases")).sort()).toEqual(["0.10.0", "0.9.10"]);
		expect(existsSync(join(directory, "home"))).toBe(false);
	});

	it.each([
		["a corrupted download", { checksum: "f".repeat(64) }, "Checksum mismatch"],
		["a build that does not run", { reportedVersion: "broken" }, "does not run on this computer"],
	])("keeps the installed release after %s", async (_name, options, message) => {
		publish("1.0.0");
		await install();
		publish("1.0.1", options);
		const result = await install();
		expect(result.output).toContain(message);
		expect(result.output).toContain("Building Codeify CLI from source instead.");
		expect(launcher()).toBe(join(directory, "home-releases", "1.0.0", "codeify"));
		expect(readdirSync(join(directory, "home-releases"))).toEqual(["1.0.0"]);
	});

	it("does not replace a newer installed version with an older release", async () => {
		publish("1.0.1");
		await install();
		publish("1.0.0");
		const result = await install();
		expect(result.output).toContain("older than the installed version");
		expect(launcher()).toBe(join(directory, "home-releases", "1.0.1", "codeify"));
	});
});
