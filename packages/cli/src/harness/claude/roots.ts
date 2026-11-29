import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { traceError } from "../../trace.js";
import { discoverHomes } from "../shared/homes.js";

/** The `harness-homes.json` key Claude Code folders are remembered under. */
export const CLAUDE_HOMES_KEY = "claude";
/** The `harness-homes.json` key CCS data folders are remembered under. */
export const CCS_HOMES_KEY = "ccs";

export type ClaudeDiscovery = {
	/** Real paths of every transcript folder (`<profile>/projects`), without repeats. */
	roots: string[];
	/**
	 * Real paths of every account folder Claude Code runs in (a
	 * `CLAUDE_CONFIG_DIR`) that holds a transcript folder. A CCS context group
	 * only stores transcripts for the instances linked to it, so it is a root
	 * without being a profile.
	 */
	profiles: string[];
	/**
	 * The account folder each transcript folder belongs to, for the per-account
	 * split. A folder several accounts share (CCS instances linked to one
	 * context group) belongs to the first of them in discovery order, so its
	 * transcripts count once and the group is no account of its own. A context
	 * group no instance links to keeps its own folder.
	 */
	rootAccounts: Map<string, string>;
	/** False when a folder could not be listed for a reason other than absence. */
	complete: boolean;
};

/**
 * Discover transcript folders without opening account settings or credentials.
 *
 * `CLAUDE_CONFIG_DIR` (and CCS's `CCS_DIR` / `CCS_HOME`) points one shell at
 * one account. A folder those names reach that the folder names below cannot
 * find is remembered in `harness-homes.json`, so a later sync from a shell
 * without the variable still reads it. Otherwise that sync publishes a
 * complete day without the account and replaces what it published before.
 */
export async function discoverClaudeRoots(): Promise<ClaudeDiscovery> {
	const home = homedir();
	const configHome = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
	const dataHome =
		process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
	let complete = true;
	const failed = (error: unknown) => {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") return;
		complete = false;
		traceError("claude profile discovery", error, "warn");
	};
	const children = async (dir: string, prefix = ""): Promise<string[]> => {
		try {
			return (await readdir(dir, { withFileTypes: true }))
				.filter(
					(entry) =>
						entry.name.startsWith(prefix) &&
						(entry.isDirectory() || entry.isSymbolicLink()),
				)
				.map((entry) => path.join(dir, entry.name))
				.sort();
		} catch (error) {
			failed(error);
			return [];
		}
	};

	// CCS (github.com/kaitranntt/ccs) keeps one CLAUDE_CONFIG_DIR per account
	// in `<ccs>/instances/<name>`. An instance can link its `projects` folder to
	// a shared `<ccs>/shared/context-groups/<group>/projects`. The CCS folder
	// is `CCS_DIR`, else `CCS_HOME/.ccs`, else `~/.ccs`.
	const ccsHome = process.env.CCS_HOME?.trim();
	const ccs = await discoverHomes({
		defaults: [path.join(home, ".ccs")],
		configured: [process.env.CCS_DIR, ccsHome && path.join(ccsHome, ".ccs")],
		remember: CCS_HOMES_KEY,
	});
	if (!ccs.complete) complete = false;
	const contextGroups = new Set<string>();
	const managed: string[] = [];
	for (const dir of ccs.homes) {
		managed.push(...(await children(path.join(dir, "instances"))));
		for (const group of await children(
			path.join(dir, "shared", "context-groups"),
		)) {
			contextGroups.add(group);
			managed.push(group);
		}
	}
	// cc-switch (github.com/farion1231/cc-switch) keeps each account's
	// CLAUDE_CONFIG_DIR in `~/.cc-switch/claude-accounts/<id>/config`.
	for (const account of await children(
		path.join(home, ".cc-switch", "claude-accounts"),
	))
		managed.push(path.join(account, "config"));
	// Claude Swap stores persistent session profiles beneath these roots. Legacy
	// layouts also keep numbered profile folders directly inside the backup root.
	for (const manager of [
		path.join(home, ".claude-swap-backup"),
		path.join(dataHome, "claude-swap"),
	]) {
		for (const collection of [manager, path.join(manager, "sessions")])
			managed.push(...(await children(collection)));
	}

	// An account-specific shell must still scan the other profiles. Otherwise a
	// later complete sync from that shell would replace their published days.
	const named = [
		path.join(home, ".claude"),
		path.join(configHome, "claude"),
		...(await children(home, ".claude")),
		...(await children(configHome, "claude")),
		...managed,
	];
	const found = await discoverHomes({
		defaults: named,
		configured: (process.env.CLAUDE_CONFIG_DIR ?? "").split(","),
		remember: CLAUDE_HOMES_KEY,
	});
	if (!found.complete) complete = false;
	const groups = new Set<string>();
	for (const group of contextGroups) {
		try {
			groups.add(await realpath(group));
		} catch (error) {
			failed(error);
		}
	}
	const profiles = new Set(found.homes);
	for (const profile of [...profiles]) {
		for (const collection of ["profiles", "accounts"]) {
			for (const child of await children(path.join(profile, collection)))
				profiles.add(child);
		}
	}
	const roots = new Set<string>();
	const accounts = new Set<string>();
	const rootAccounts = new Map<string, string>();
	const groupRoots = new Map<string, string>();
	for (const profile of profiles) {
		try {
			const projects = await realpath(path.join(profile, "projects"));
			if (!(await stat(projects)).isDirectory()) continue;
			roots.add(projects);
			if (groups.has(profile)) {
				if (!groupRoots.has(projects)) groupRoots.set(projects, profile);
				continue;
			}
			const account = await realpath(profile);
			accounts.add(account);
			if (!rootAccounts.has(projects)) rootAccounts.set(projects, account);
		} catch (error) {
			failed(error);
		}
	}
	for (const [projects, group] of groupRoots)
		if (!rootAccounts.has(projects)) rootAccounts.set(projects, group);
	return { roots: [...roots], profiles: [...accounts], rootAccounts, complete };
}

export async function transcriptRoots(): Promise<string[]> {
	return (await discoverClaudeRoots()).roots;
}
