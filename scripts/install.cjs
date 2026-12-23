const { execFileSync, spawn } = require("node:child_process");
const {
	accessSync,
	chmodSync,
	constants,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} = require("node:fs");
const { homedir, tmpdir, totalmem } = require("node:os");
const { delimiter, dirname, isAbsolute, join } = require("node:path");

const isWindows = process.platform === "win32";
const [major, minor] = process.versions.node.split(".").map(Number);

if (major < 22 || (major === 22 && minor < 19)) {
	throw new Error(`Node.js 22.19 or newer is required. Found ${process.versions.node}.`);
}

const repository = process.env.CODEIFY_INSTALL_REPOSITORY || "https://github.com/whale9820/codeify-cli.git";
const sourceArchive =
	process.env.CODEIFY_INSTALL_ARCHIVE || `${repository.replace(/\.git$/u, "")}/archive/refs/heads/main.zip`;
const installHome =
	process.env.CODEIFY_INSTALL_HOME ||
	(isWindows
		? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "CodeifyCLI")
		: join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "codeify-cli"));
const releasesUrl = process.env.CODEIFY_INSTALL_RELEASES_URL || `${repository.replace(/\.git$/u, "")}/releases`;
const releasesHome = `${installHome}-releases`;
const releaseAsset = {
	"darwin-arm64": "codeify-darwin-arm64.tar.gz",
	"darwin-x64": "codeify-darwin-x64.tar.gz",
	"linux-arm64": "codeify-linux-arm64.tar.gz",
	"linux-x64": "codeify-linux-x64.tar.gz",
	"win32-arm64": "codeify-windows-arm64.zip",
	"win32-x64": "codeify-windows-x64.zip",
}[`${process.platform}-${process.arch}`];
const buildFromSource =
	!releaseAsset ||
	process.env.CODEIFY_INSTALL_SOURCE === "1" ||
	(!process.env.CODEIFY_INSTALL_RELEASES_URL &&
		Boolean(process.env.CODEIFY_INSTALL_REPOSITORY || process.env.CODEIFY_INSTALL_ARCHIVE));
const pathEntries = (process.env.PATH || "").split(delimiter).filter(Boolean);

function canInstallTo(directory) {
	try {
		accessSync(existsSync(directory) ? directory : dirname(directory), constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

function defaultBinDirectory() {
	if (isWindows) {
		return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Codeify", "bin");
	}
	const homeBin = join(homedir(), ".local", "bin");
	const candidates = [process.env.XDG_BIN_HOME, homeBin, join(homedir(), "bin"), "/usr/local/bin", ...pathEntries].filter(Boolean);
	return candidates.find((directory) => isAbsolute(directory) && pathEntries.includes(directory) && canInstallTo(directory)) || homeBin;
}

const binDirectory = process.env.CODEIFY_INSTALL_BIN || defaultBinDirectory();
const npmCommand = isWindows ? "npm.cmd" : "npm";
const LOW_MEMORY_THRESHOLD_BYTES = 2.5 * 1024 * 1024 * 1024;
const forcedLowMemory = process.env.CODEIFY_INSTALL_LOW_MEMORY;
const minimalInstall = forcedLowMemory !== "0";
const detectedMemoryBytes = typeof totalmem === "function" ? totalmem() : 0;
const lowMemory =
	forcedLowMemory === "1"
		? true
		: forcedLowMemory === "0"
			? false
			: detectedMemoryBytes > 0 && detectedMemoryBytes < LOW_MEMORY_THRESHOLD_BYTES;
const childEnv = {
	...process.env,
	GIT_TERMINAL_PROMPT: "0",
	GIT_ASKPASS: "",
	SSH_ASKPASS: "",
	npm_config_audit: "false",
	npm_config_fund: "false",
	npm_config_progress: "false",
};

function execute(command, args, options) {
	if (isWindows && command.endsWith(".cmd")) {
		return execFileSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", [command, ...args].join(" ")], options);
	}
	return execFileSync(command, args, options);
}

function commandAvailable(command, args) {
	try {
		execute(command, args, { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

function verifyCommand(command, args, message) {
	if (!commandAvailable(command, args)) {
		throw new Error(message);
	}
}

const verbose = process.env.CODEIFY_INSTALL_VERBOSE === "1";
const quietStdio = verbose ? "inherit" : ["ignore", "ignore", "inherit"];

function run(command, args, cwd, forceSilent = false, extraEnv) {
	const silent = forceSilent || !verbose;
	const options = {
		cwd,
		encoding: "utf8",
		env: extraEnv ? { ...childEnv, ...extraEnv } : childEnv,
		stdio: silent ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"],
	};
	if (silent) {
		options.maxBuffer = 50 * 1024 * 1024;
	}
	try {
		return execute(command, args, options);
	} catch (error) {
		if (silent && error && typeof error === "object") {
			if (error.stdout) process.stderr.write(String(error.stdout));
			if (error.stderr) process.stderr.write(String(error.stderr));
		}
		if (error && typeof error === "object" && (error.signal === "SIGKILL" || error.signal === "SIGTERM")) {
			throw new Error(
				`${command} was killed by the operating system (${error.signal}), which almost always means it ran out of memory.\n` +
					"Add swap space and retry, for example:\n" +
					"  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile",
			);
		}
		if (
			error &&
			typeof error === "object" &&
			[error.message, error.stdout, error.stderr].some((value) => /ENOSPC|no space left on device/i.test(String(value ?? "")))
		) {
			throw new Error(`${command} ran out of disk space. Free disk space and retry.`);
		}
		throw error;
	}
}

const interactive = Boolean(process.stdout && process.stdout.isTTY) && !verbose;
const useColor = interactive && !process.env.NO_COLOR;
const paint = (code, text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = (text) => paint("1", text);
const dim = (text) => paint("2", text);
const green = (text) => paint("32", text);
const red = (text) => paint("31", text);
const cyan = (text) => paint("36", text);
let totalSteps = 4;
let stepNumber = 0;
const installStarted = Date.now();

const spinnerScript = [
	'const frames=["\\u25dc","\\u25e0","\\u25dd","\\u25de","\\u25e1","\\u25df"];',
	"const started=Date.now();let frame=0;",
	"const draw=()=>{",
	"try{process.kill(Number(process.env.CODEIFY_SPINNER_PARENT),0)}catch{process.exit(0)}",
	"const elapsed=((Date.now()-started)/1000).toFixed(1);",
	'process.stdout.write("\\r\\x1b[2K  "+process.env.CODEIFY_SPINNER_COLOR_ON+frames[frame++%frames.length]+process.env.CODEIFY_SPINNER_COLOR_OFF+" "+process.env.CODEIFY_SPINNER_STEP+" "+process.env.CODEIFY_SPINNER_LABEL+process.env.CODEIFY_SPINNER_DIM_ON+"  "+elapsed+"s"+process.env.CODEIFY_SPINNER_DIM_OFF);',
	"};",
	"draw();setInterval(draw,80);",
].join("");

function startSpinner(step, label) {
	if (!interactive) return undefined;
	try {
		return spawn(process.execPath, ["-e", spinnerScript], {
			env: {
				...process.env,
				CODEIFY_SPINNER_PARENT: String(process.pid),
				CODEIFY_SPINNER_STEP: step,
				CODEIFY_SPINNER_LABEL: label,
				CODEIFY_SPINNER_COLOR_ON: useColor ? "\x1b[36m" : "",
				CODEIFY_SPINNER_COLOR_OFF: useColor ? "\x1b[0m" : "",
				CODEIFY_SPINNER_DIM_ON: useColor ? "\x1b[2m" : "",
				CODEIFY_SPINNER_DIM_OFF: useColor ? "\x1b[0m" : "",
			},
			stdio: ["ignore", "inherit", "ignore"],
		});
	} catch {
		return undefined;
	}
}

function formatDuration(milliseconds) {
	return `${(milliseconds / 1000).toFixed(1)}s`;
}

function task(runningLabel, doneLabel, action) {
	const started = Date.now();
	const step = `[${++stepNumber}/${totalSteps}]`;
	let spinner;
	if (verbose) console.log(`${step} ${runningLabel}...`);
	else if (interactive) {
		process.stdout.write("\x1b[?25l");
		spinner = startSpinner(dim(step), runningLabel);
		if (!spinner) process.stdout.write(`  ${dim(step)} ${runningLabel}...`);
	}
	const stopSpinner = () => {
		if (spinner) spinner.kill("SIGKILL");
		if (interactive) process.stdout.write("\r\x1b[2K");
	};
	try {
		const result = action();
		stopSpinner();
		const line = `  ${green("\u2713")} ${dim(step)} ${doneLabel.padEnd(28)} ${dim(formatDuration(Date.now() - started))}`;
		if (interactive) process.stdout.write(`${line}\n\x1b[?25h`);
		else console.log(line);
		return result;
	} catch (error) {
		stopSpinner();
		if (interactive) process.stdout.write(`  ${red("\u2717")} ${dim(step)} ${runningLabel}\n\x1b[?25h`);
		throw error;
	}
}

function installBuildCompiler() {
	const compilerDirectory = mkdtempSync(join(tmpdir(), "codeify-compiler-"));
	try {
		const packageJson = JSON.parse(readFileSync(join(installHome, "package.json"), "utf8"));
		const compilerVersion = packageJson.devDependencies?.["@typescript/native-preview"];
		if (typeof compilerVersion !== "string" || compilerVersion.length === 0) {
			throw new Error("The source checkout does not declare the TypeScript compiler version.");
		}
		writeFileSync(
			join(compilerDirectory, "package.json"),
			`${JSON.stringify(
				{ private: true, dependencies: { "@typescript/native-preview": compilerVersion } },
				null,
			"\t",
			)}\n`,
			"utf8",
		);
		run(
			npmCommand,
			[
				"install",
				"--omit=dev",
				"--ignore-scripts",
				"--no-save",
				"--package-lock=false",
				`@typescript/native-preview@${compilerVersion}`,
			],
			compilerDirectory,
		);
		return compilerDirectory;
	} catch (error) {
		rmSync(compilerDirectory, { force: true, recursive: true });
		throw error;
	}
}

function updateSourceCheckout() {
	const args = ["-C", installHome];
	const status = run("git", [...args, "status", "--porcelain", "-z", "--untracked-files=normal"], undefined, true);
	if (status === " M package-lock.json\0") {
		const backupRoot = run("git", [...args, "rev-parse", "--path-format=absolute", "--git-path", "codeify-install-backups"], undefined, true).trim();
		mkdirSync(backupRoot, { recursive: true });
		const backupPath = join(mkdtempSync(join(backupRoot, "lockfile-")), "package-lock.json");
		cpSync(join(installHome, "package-lock.json"), backupPath, { errorOnExist: true, force: false });
		console.log(`Preserved the locally modified npm lockfile at ${backupPath}`);
		run("git", [...args, "restore", "--worktree", "--", "package-lock.json"]);
	} else if (status.trim()) {
		throw new Error(`The installation at ${installHome} contains local changes. Preserve them before updating.\n${status.split("\0").filter(Boolean).join("\n")}`);
	}
	run("git", [...args, "fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
	let canFastForward = true;
	try {
		execute("git", [...args, "merge-base", "--is-ancestor", "HEAD", "refs/remotes/origin/main"], {
			env: childEnv,
			stdio: "pipe",
		});
	} catch (error) {
		if (!error || error.status !== 1) throw error;
		canFastForward = false;
	}
	if (canFastForward) {
		run("git", [...args, "merge", "--quiet", "--ff-only", "refs/remotes/origin/main"]);
		return;
	}
	const branch = run("git", [...args, "symbolic-ref", "--quiet", "--short", "HEAD"], undefined, true).trim();
	const tree = run("git", [...args, "rev-parse", "HEAD^{tree}"], undefined, true).trim();
	const history = run("git", [...args, "log", "--format=%T", "refs/remotes/origin/main"], undefined, true).trim().split(/\r?\n/u);
	if (branch !== "main" || !tree || !history.includes(tree)) {
		throw new Error(`The installation at ${installHome} has diverged from upstream. Its local history was preserved.`);
	}
	const head = run("git", [...args, "rev-parse", "HEAD"], undefined, true).trim();
	run("git", [...args, "branch", `codeify-before-history-repair-${head.slice(0, 12)}`, "HEAD"]);
	run("git", [...args, "checkout", "--quiet", "-B", "main", "refs/remotes/origin/main"]);
}

function download(url, destination) {
	const script =
		'const{writeFile}=require("node:fs/promises");fetch(process.env.CODEIFY_DOWNLOAD_URL).then(r=>r.ok?r.arrayBuffer():Promise.reject(Error("Download failed: "+r.status))).then(b=>writeFile(process.env.CODEIFY_DOWNLOAD_PATH,Buffer.from(b))).catch(e=>{console.error(e.message);process.exit(1)})';
	try {
		run(process.execPath, ["-e", script], undefined, true, {
			CODEIFY_DOWNLOAD_URL: url,
			CODEIFY_DOWNLOAD_PATH: destination,
		});
	} catch {
		throw new Error(`Could not download ${url}`);
	}
}

function expandArchive(archivePath, destination) {
	const powershell = [
		"$ErrorActionPreference='Stop'",
		"$ProgressPreference='SilentlyContinue'",
		"Expand-Archive -LiteralPath $env:CODEIFY_SOURCE_PATH -DestinationPath $env:CODEIFY_SOURCE_DESTINATION -Force",
	].join("; ");
	execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", powershell], {
		env: { ...process.env, CODEIFY_SOURCE_DESTINATION: destination, CODEIFY_SOURCE_PATH: archivePath },
		stdio: quietStdio,
	});
}

function createLauncher(target, windowsCommand) {
	mkdirSync(binDirectory, { recursive: true });

	if (isWindows) {
		const launcherPath = join(binDirectory, "codeify.cmd");
		writeFileSync(launcherPath, `@echo off\r\n${windowsCommand} %*\r\n`, "ascii");
		const powershell = [
			"$bin=$env:CODEIFY_INSTALL_BIN",
			"$current=[Environment]::GetEnvironmentVariable('Path','User')",
			"$entries=@($current -split ';' | Where-Object { $_ })",
			"if ($entries -notcontains $bin) { [Environment]::SetEnvironmentVariable('Path', ((@($entries) + $bin) -join ';'), 'User') }",
		].join("; ");
		execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", powershell], {
			env: { ...process.env, CODEIFY_INSTALL_BIN: binDirectory },
			stdio: quietStdio,
		});
	} else {
		const launcherPath = join(binDirectory, "codeify");
		if (existsSync(launcherPath)) {
			if (lstatSync(launcherPath).isDirectory()) {
				throw new Error(`${launcherPath} is a directory and cannot be replaced.`);
			}
		}
		rmSync(launcherPath, { force: true });
		chmodSync(target, 0o755);
		symlinkSync(target, launcherPath);
	}
}

function printCompletion(version, action) {
	console.log("");
	console.log(
		`${green("\u2713")} ${bold(`Codeify CLI ${version}`)} ${action} ${dim(`in ${formatDuration(Date.now() - installStarted)}`)}`,
	);
	if (!pathEntries.includes(binDirectory)) {
		console.log(isWindows ? "Restart your terminal to pick up the new PATH." : `Add ${binDirectory} to PATH first.`);
	}
	console.log(`Run: ${bold(cyan("codeify"))}`);
}

function isOlder(version, other) {
	const left = version.split(".").map(Number);
	const right = other.split(".").map(Number);
	const index = left.findIndex((part, position) => part !== right[position]);
	return index !== -1 && left[index] < right[index];
}

function installedVersions() {
	const versions = existsSync(releasesHome) ? readdirSync(releasesHome) : [];
	const sourceManifest = join(installHome, "packages", "coding-agent", "package.json");
	if (existsSync(sourceManifest)) versions.push(JSON.parse(readFileSync(sourceManifest, "utf8")).version);
	return versions.filter((version) => /^\d+\.\d+\.\d+$/u.test(version));
}

function releaseWorks(executable, version) {
	try {
		return run(executable, ["--version"], undefined, true).trim() === version;
	} catch {
		return false;
	}
}

function installRelease() {
	mkdirSync(releasesHome, { recursive: true });
	const temporaryDirectory = mkdtempSync(join(releasesHome, ".download-"));
	try {
		const checksumsPath = join(temporaryDirectory, "SHA256SUMS");
		download(`${releasesUrl}/latest/download/SHA256SUMS`, checksumsPath);
		const checksums = readFileSync(checksumsPath, "utf8");
		const version = /\scodeify-(\d+\.\d+\.\d+)-source\.tar\.gz$/mu.exec(checksums)?.[1];
		const checksum = checksums
			.split(/\r?\n/u)
			.map((line) => line.split(/\s+/u))
			.find((entry) => entry[1] === releaseAsset)?.[0];
		if (!version || !checksum) throw new Error("The latest release has no build for this computer.");
		const previousVersions = installedVersions();
		if (previousVersions.some((previous) => isOlder(version, previous))) {
			throw new Error(`The latest release (${version}) is older than the installed version.`);
		}

		console.log(`${bold(cyan("Codeify CLI"))} ${dim(previousVersions.length > 0 ? "update" : "install")}`);
		const releaseDirectory = join(releasesHome, version);
		console.log(dim(`  ${releaseDirectory}`));
		console.log("");
		totalSteps = 3;
		const executableName = isWindows ? "codeify.exe" : "codeify";
		const executable = join(releaseDirectory, executableName);
		const archivePath = join(temporaryDirectory, releaseAsset);
		const extractDirectory = join(temporaryDirectory, "release");
		const reuse = existsSync(executable) && releaseWorks(executable, version);

		task("Downloading Codeify CLI", "Downloaded Codeify CLI", () => {
			if (reuse) return;
			download(`${releasesUrl}/download/v${version}/${releaseAsset}`, archivePath);
			const actual = require("node:crypto").createHash("sha256").update(readFileSync(archivePath)).digest("hex");
			if (actual !== checksum) throw new Error(`Checksum mismatch for ${releaseAsset}.`);
		});
		task("Unpacking Codeify CLI", "Unpacked Codeify CLI", () => {
			if (reuse) return;
			mkdirSync(extractDirectory);
			if (isWindows) expandArchive(archivePath, extractDirectory);
			else run("tar", ["-xzf", archivePath, "-C", extractDirectory]);
			const unpacked = isWindows ? extractDirectory : join(extractDirectory, "codeify");
			if (!releaseWorks(join(unpacked, executableName), version)) {
				throw new Error("The downloaded build does not run on this computer.");
			}
			rmSync(releaseDirectory, { force: true, recursive: true });
			renameSync(unpacked, releaseDirectory);
		});
		task("Creating the codeify command", "Created the codeify command", () =>
			createLauncher(executable, `"${executable}"`),
		);

		const releases = readdirSync(releasesHome)
			.filter((entry) => /^\d+\.\d+\.\d+$/u.test(entry))
			.sort((left, right) => (isOlder(left, right) ? 1 : -1));
		for (const entry of releases.slice(2)) {
			try {
				rmSync(join(releasesHome, entry), { force: true, recursive: true });
			} catch {}
		}
		printCompletion(version, previousVersions.length > 0 ? "updated" : "installed");
	} finally {
		rmSync(temporaryDirectory, { force: true, recursive: true });
	}
}

function installWindowsArchive() {
	mkdirSync(dirname(installHome), { recursive: true });
	const temporaryDirectory = mkdtempSync(join(dirname(installHome), "codeify-download-"));
	const archivePath = join(temporaryDirectory, "source.zip");
	const extractDirectory = join(temporaryDirectory, "source");
	mkdirSync(extractDirectory, { recursive: true });
	try {
		download(sourceArchive, archivePath);
		expandArchive(archivePath, extractDirectory);
		const sourceDirectories = readdirSync(extractDirectory)
			.map((entry) => join(extractDirectory, entry))
			.filter((entry) => statSync(entry).isDirectory());
		if (sourceDirectories.length !== 1) {
			throw new Error("Downloaded source archive has an unexpected structure.");
		}
		mkdirSync(installHome, { recursive: true });
		cpSync(sourceDirectories[0], installHome, { force: true, recursive: true });
		writeFileSync(join(installHome, ".codeify-archive-install"), "", "ascii");
	} finally {
		rmSync(temporaryDirectory, { force: true, recursive: true });
	}
}

function installFromSource() {
const gitAvailable = commandAvailable("git", ["--version"]);
verifyCommand(npmCommand, ["--version"], "npm is required.");

const existingCheckout = existsSync(join(installHome, ".git"));
const existingArchiveInstall = existsSync(join(installHome, ".codeify-archive-install"));
const updatingExisting = existingCheckout || existingArchiveInstall;
const freshInstall = !updatingExisting && !existsSync(installHome);
const completionPath = join(installHome, ".codeify-install-complete");
let installSucceeded = false;

try {
console.log(`${bold(cyan("Codeify CLI"))} ${dim(updatingExisting ? "update" : "install")}`);
console.log(dim(`  ${installHome}`));
console.log("");
if (updatingExisting) rmSync(completionPath, { force: true });

task(updatingExisting ? "Updating source" : "Downloading source", updatingExisting ? "Updated source" : "Downloaded source", () => {
	if (existingCheckout) {
		if (!gitAvailable) {
			throw new Error("Git is required to update this existing Git-based installation.");
		}
		updateSourceCheckout();
		if (!isWindows) {
			rmSync(join(installHome, "node_modules"), { force: true, recursive: true });
		}
	} else if (existingArchiveInstall) {
		if (!isWindows) {
			throw new Error("Git is required to update this installation.");
		}
		installWindowsArchive();
	} else if (existsSync(installHome)) {
		throw new Error(`${installHome} already exists and is not a Codeify CLI installation.`);
	} else if (gitAvailable) {
		mkdirSync(dirname(installHome), { recursive: true });
		run("git", ["clone", "--quiet", "--depth", "1", repository, installHome]);
	} else if (isWindows) {
		installWindowsArchive();
	} else {
		throw new Error("Git is required.");
	}
});

task("Installing dependencies", "Installed dependencies", () =>
	run(
		npmCommand,
		[
			updatingExisting && isWindows ? "install" : "ci",
			...(updatingExisting && isWindows ? ["--no-save"] : []),
			...(minimalInstall ? ["--omit=dev"] : []),
			"--ignore-scripts",
			"--loglevel=error",
		],
		installHome,
		false,
		lowMemory ? { NODE_OPTIONS: "--max-old-space-size=256", npm_config_maxsockets: "3" } : undefined,
	),
);

task("Building Codeify CLI", "Built Codeify CLI", () => {
	let compilerDirectory;
	try {
		if (minimalInstall) {
			compilerDirectory = installBuildCompiler();
			const nodePath = [join(compilerDirectory, "node_modules"), process.env.NODE_PATH].filter(Boolean).join(delimiter);
			run(process.execPath, [join(installHome, "scripts", "build-lowmem.mjs")], installHome, false, {
				NODE_PATH: nodePath,
			});
		} else {
			run(npmCommand, ["run", "build:runtime", "--silent"], installHome);
		}
	} finally {
		if (compilerDirectory) {
			rmSync(compilerDirectory, { force: true, recursive: true });
		}
	}
});

const cliPath = join(installHome, "packages", "coding-agent", "dist", "cli.js");
task("Creating the codeify command", "Created the codeify command", () => createLauncher(cliPath, `node.exe "${cliPath}"`));

const version = run(process.execPath, [cliPath, "--version"], installHome, true).trim();
writeFileSync(completionPath, `${version}\n`, "utf8");

printCompletion(version, updatingExisting ? "updated" : "installed");

installSucceeded = true;
} catch (error) {
	if (freshInstall && !installSucceeded) {
		rmSync(installHome, { force: true, recursive: true });
	}
	throw error;
}
}

let releaseInstalled = false;
if (!buildFromSource) {
	try {
		installRelease();
		releaseInstalled = true;
	} catch (error) {
		console.log(`${error instanceof Error ? error.message : String(error)}`);
		console.log("Building Codeify CLI from source instead.");
		console.log("");
		stepNumber = 0;
		totalSteps = 4;
	}
}
if (!releaseInstalled) installFromSource();
