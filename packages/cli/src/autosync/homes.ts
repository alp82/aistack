// Every account folder an auto-sync hook goes into.
//
// One person can run several accounts of one harness on one machine: a Claude
// Code profile per account (`~/.claude-work`, `CLAUDE_CONFIG_DIR`), a Codex
// home per account (`~/.codex-work`, `CODEX_HOME`), a Grok Build home per
// account. A session in any of them should trigger a sync, so each folder gets
// its own hook. The folders come from the same discovery the scans use, so the
// hooks reach exactly the accounts a sync reads.
//
// Paths stay on this machine. They are written to local hook files and to the
// local settings file, and the terminal prints them through `displayHome`.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { discoverClaudeRoots } from "../harness/claude/roots.js";
import { discoverCodexHomes } from "../harness/codex/scan.js";
import { discoverGrokHomes } from "../harness/grok/scan.js";

/** The harnesses whose hooks live in an account folder. Cursor's are user-wide. */
export type HookHarness = "claude" | "codex" | "grok";
export type HookHomes = Record<HookHarness, string[]>;

export const HOOK_HARNESSES: readonly HookHarness[] = [
	"claude",
	"codex",
	"grok",
];

/** The file each harness reads its hooks from, inside one account folder. */
export function hookFile(harness: HookHarness, home: string): string {
	if (harness === "claude") return join(home, "settings.json");
	if (harness === "codex") return join(home, "hooks.json");
	return join(home, "hooks", "aistack.json");
}

function realOrSelf(dir: string): string {
	try {
		return realpathSync(dir);
	} catch {
		return dir;
	}
}

/** The default folder first (even before the harness created it), then the rest. */
function withDefault(fallback: string, found: string[]): string[] {
	const homes = [realOrSelf(fallback)];
	for (const dir of found) if (!homes.includes(dir)) homes.push(dir);
	return homes;
}

export async function discoverHookHomes(): Promise<HookHomes> {
	const home = homedir();
	const [claude, codex, grok] = await Promise.all([
		discoverClaudeRoots(),
		discoverCodexHomes(),
		discoverGrokHomes(),
	]);
	return {
		// A Claude Code profile is the folder that holds its `projects` folder.
		claude: withDefault(join(home, ".claude"), claude.roots.map(dirname)),
		codex: withDefault(
			process.env.CODEX_HOME || join(home, ".codex"),
			codex.homes,
		),
		grok: withDefault(process.env.GROK_HOME || join(home, ".grok"), grok.homes),
	};
}

/**
 * How the terminal names a folder: relative to `~`, so the user's home path
 * (and the login name inside it) is never printed. A folder outside the home
 * folder prints only its last name.
 */
export function displayHome(dir: string, home: string = homedir()): string {
	const rel = relative(home, dir);
	if (rel === "") return "~";
	if (!rel.startsWith("..") && !rel.startsWith(sep) && rel !== dir)
		return `~/${rel.split(sep).join("/")}`;
	return `…/${basename(dir)}`;
}
