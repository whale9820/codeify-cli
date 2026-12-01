#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repository = "https://github.com/whale9820/codeify-cli";
const platforms = {
	"darwin-aarch64": { asset: "codeify-darwin-arm64.tar.gz", cmd: "./codeify/codeify" },
	"darwin-x86_64": { asset: "codeify-darwin-x64.tar.gz", cmd: "./codeify/codeify" },
	"linux-aarch64": { asset: "codeify-linux-arm64.tar.gz", cmd: "./codeify/codeify" },
	"linux-x86_64": { asset: "codeify-linux-x64.tar.gz", cmd: "./codeify/codeify" },
	"windows-aarch64": { asset: "codeify-windows-arm64.zip", cmd: "./codeify.exe" },
	"windows-x86_64": { asset: "codeify-windows-x64.zip", cmd: "./codeify.exe" },
};

const version = process.argv[2]?.replace(/^v/, "");
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
	console.error("Usage: node registry/update-agent.mjs <version>");
	process.exit(1);
}

const agentPath = join(dirname(fileURLToPath(import.meta.url)), "codeify", "agent.json");
const agent = JSON.parse(readFileSync(agentPath, "utf8"));
const binary = {};
for (const [platform, { asset, cmd }] of Object.entries(platforms)) {
	const archive = `${repository}/releases/download/v${version}/${asset}`;
	const response = await fetch(archive);
	if (!response.ok) {
		console.error(`Failed to download ${archive}: HTTP ${response.status}`);
		process.exit(1);
	}
	const sha256 = createHash("sha256")
		.update(Buffer.from(await response.arrayBuffer()))
		.digest("hex");
	binary[platform] = { archive, sha256, cmd, args: ["--acp"] };
	console.log(`${platform}: ${sha256}`);
}

agent.version = version;
agent.distribution = { binary };
writeFileSync(agentPath, `${JSON.stringify(agent, null, 2)}\n`);
console.log(`Updated ${agentPath}`);
