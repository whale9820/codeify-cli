import chalk from "chalk";
import { getAgentDir } from "../config.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import { promptCodeifyLogin } from "./codeify-auth.ts";

export function isLoginCommand(args: readonly string[]): boolean {
	return args.length === 1 && args[0] === "--login";
}

export async function runLoginCommand(): Promise<number> {
	const settingsManager = SettingsManager.create(process.cwd(), getAgentDir(), { projectTrusted: false });
	try {
		if (!(await promptCodeifyLogin(settingsManager))) {
			console.log("Codeify sign-in cancelled.");
			return 1;
		}
		console.log(chalk.green("Signed in to Codeify. You can close this terminal."));
		return 0;
	} catch (error) {
		console.error(chalk.red(`Codeify sign-in failed: ${error instanceof Error ? error.message : String(error)}`));
		return 1;
	}
}
