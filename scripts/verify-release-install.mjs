#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { cpSync, createReadStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, normalize, resolve } from "node:path";

const [releasesDirectory, version] = process.argv.slice(2);
if (!releasesDirectory || !version) {
	console.error("Usage: node scripts/verify-release-install.mjs <releases-directory> <version>");
	process.exit(1);
}

const root = resolve(releasesDirectory);
cpSync(join(root, "latest", "download"), join(root, "download", `v${version}`), { recursive: true });
const server = createServer((request, response) => {
	const path = join(root, normalize(request.url ?? "/"));
	if (!path.startsWith(root) || !existsSync(path)) {
		response.writeHead(404).end();
		return;
	}
	createReadStream(path).pipe(response);
});
await new Promise((ready) => server.listen(0, "127.0.0.1", ready));

const directory = mkdtempSync(join(tmpdir(), "codeify-verify-"));
const bin = join(directory, "bin");
const env = {
	...process.env,
	CODEIFY_INSTALL_BIN: bin,
	CODEIFY_INSTALL_HOME: join(directory, "codeify-cli"),
	CODEIFY_INSTALL_RELEASES_URL: `http://127.0.0.1:${server.address().port}`,
	NO_PROXY: "127.0.0.1",
};
try {
	for (const label of ["install", "reinstall"]) {
		const status = await new Promise((done) => {
			spawn(process.execPath, [resolve("scripts", "install.cjs")], { env, stdio: "inherit" }).on("close", done);
		});
		if (status !== 0) throw new Error(`${label} exited with status ${status}`);
		if (existsSync(env.CODEIFY_INSTALL_HOME)) throw new Error(`${label} fell back to a source build`);
	}
	const windows = process.platform === "win32";
	const launcher = join(bin, windows ? "codeify.cmd" : "codeify");
	for (const args of [["--version"], ["--help"]]) {
		const result = spawnSync(windows ? `"${launcher}"` : launcher, args, { encoding: "utf8", shell: windows });
		if (result.status !== 0) throw new Error(`codeify ${args[0]} failed: ${result.stderr}`);
		if (args[0] === "--version" && result.stdout.trim() !== version) {
			throw new Error(`Expected version ${version}, received ${result.stdout.trim()}`);
		}
	}
	console.log(`Verified Codeify CLI ${version}`);
} finally {
	server.close();
	rmSync(directory, { force: true, recursive: true, maxRetries: 5, retryDelay: 500 });
}
