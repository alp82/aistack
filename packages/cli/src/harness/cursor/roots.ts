import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { trace } from "../../trace.js";
import {
	discoverHomes,
	expandHome,
	type HomeDiscovery,
} from "../shared/homes.js";
import { dataPath } from "./local.js";

/** The `harness-homes.json` key Cursor folders are remembered under. */
export const CURSOR_HOMES_KEY = "cursor";

/**
 * The workspaceStorage folder the adapter reads for a folder the user names.
 * `cursor --user-data-dir <dir>` keeps its data in `<dir>/User`, so a user
 * data folder maps to `<dir>/User/workspaceStorage`. A path that already ends
 * in `workspaceStorage` (the `CURSOR_DATA_PATH` form) is kept as it is.
 */
export async function cursorRootFor(dir: string): Promise<string> {
	const expanded = expandHome(dir);
	if (path.basename(expanded) === "workspaceStorage") return expanded;
	const user = path.join(expanded, "User");
	try {
		if ((await stat(user)).isDirectory())
			return path.join(user, "workspaceStorage");
	} catch {
		// Not a user data folder: keep the path, discovery drops it if absent.
	}
	return expanded;
}

const FLAG = "--user-data-dir";

/**
 * The user data folder of every running Cursor instance, read from the Linux
 * process table.
 *
 * Chromium hands `--user-data-dir=<absolute path>` to every child process it
 * starts (GPU, network, renderer), so a Cursor instance started with
 * `--user-data-dir` shows its folder there, already resolved. The executable
 * name cannot identify Cursor: a distribution build runs under a shared
 * `electron` binary, like VS Code. A folder only counts when its global
 * database holds Cursor's composer table (`cursorDiskKV`), which VS Code's
 * does not.
 *
 * Best effort: a process that ends mid-read or a folder that cannot be opened
 * is skipped without marking the reading partial, because the folder is
 * remembered on the first sync that sees it and read from then on.
 */
export async function runningUserDataDirs(
	procDir = "/proc",
): Promise<string[]> {
	let pids: string[];
	try {
		pids = (await readdir(procDir)).filter((name) => /^\d+$/.test(name));
	} catch {
		return [];
	}
	const candidates = new Set<string>();
	for (const pid of pids) {
		let args: string[];
		try {
			args = (await readFile(path.join(procDir, pid, "cmdline"), "utf8"))
				.split("\0")
				.filter(Boolean);
		} catch {
			continue;
		}
		for (const value of userDataDirArgs(args))
			if (path.isAbsolute(value)) candidates.add(path.normalize(value));
	}
	const found: string[] = [];
	for (const dir of [...candidates].sort())
		if (await holdsCursorData(dir)) found.push(dir);
	if (found.length)
		trace(`cursor · ${found.length} running instance folder(s)`);
	return found;
}

/**
 * The `--user-data-dir` values in one process's arguments. A process that
 * kept its argument vector separates arguments with NUL. A Chromium child
 * rewrites its title, so its whole command line is one string joined by
 * spaces: there the value runs to the next ` --` flag.
 */
function userDataDirArgs(args: string[]): string[] {
	const values: string[] = [];
	for (const [index, arg] of args.entries()) {
		if (arg === FLAG && args[index + 1]) values.push(args[index + 1]);
		if (arg.startsWith(`${FLAG}=`) && !arg.includes(" --")) {
			values.push(arg.slice(FLAG.length + 1));
			continue;
		}
		for (const match of arg.matchAll(/(?:^| )--user-data-dir=(.+?)(?= --|$)/g))
			values.push(match[1]);
	}
	return values;
}

async function holdsCursorData(dir: string): Promise<boolean> {
	const file = path.join(dir, "User", "globalStorage", "state.vscdb");
	let db: import("node:sqlite").DatabaseSync | undefined;
	try {
		if (!(await stat(file)).isFile()) return false;
		const { DatabaseSync } = await import("node:sqlite");
		db = new DatabaseSync(file, { readOnly: true });
		return Boolean(
			db
				.prepare(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cursorDiskKV'",
				)
				.get(),
		);
	} catch {
		return false;
	} finally {
		db?.close();
	}
}

/**
 * Every Cursor data folder on this machine, one per account.
 *
 * Cursor has no account switcher: a second account is a second instance
 * started with `--user-data-dir <any folder>`, so no name pattern finds it.
 * Sync reads the default folder, `CURSOR_DATA_PATH`, the folders the user
 * added (`aistack cursor-folders add`), and on Linux the folder of every
 * running instance. A folder found through the variable or a process is
 * remembered in `harness-homes.json`, so a later sync from another shell, or
 * with that instance closed, still reads it (see `discoverHomes`).
 *
 * When no folder exists yet the default is still returned: the adapter also
 * reads the Cursor CLI store under `~/.cursor` through it.
 */
export async function discoverCursorRoots(
	options: {
		env?: NodeJS.ProcessEnv;
		platform?: NodeJS.Platform;
		procDir?: string;
	} = {},
): Promise<HomeDiscovery> {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const fallback = dataPath(
		{ ...env, CURSOR_DATA_PATH: undefined },
		homedir(),
		platform,
	);
	// AISTACK_CURSOR_PROC_DIR="" turns process detection off (the CLI test
	// project sets it, so a Cursor running on the developer's machine never
	// joins a fixture).
	const procDir =
		options.procDir ?? process.env.AISTACK_CURSOR_PROC_DIR ?? "/proc";
	const running =
		platform === "linux" && procDir ? await runningUserDataDirs(procDir) : [];
	const configured = await Promise.all(
		[env.CURSOR_DATA_PATH, ...running]
			.filter((dir): dir is string => Boolean(dir?.trim()))
			.map(cursorRootFor),
	);
	const discovery = await discoverHomes({
		defaults: [fallback],
		configured,
		remember: CURSOR_HOMES_KEY,
	});
	return discovery.homes.length
		? discovery
		: { homes: [fallback], complete: discovery.complete };
}
