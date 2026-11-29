import {
	mkdir,
	readdir,
	readFile,
	realpath,
	stat,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { traceError } from "../../trace.js";

export type HomeDiscovery = {
	/** Real paths of every existing home, defaults first, without repeats. */
	homes: string[];
	/** False when a directory could not be listed for a reason other than absence. */
	complete: boolean;
};

/**
 * Every data home a harness may keep on this machine, one per account.
 *
 * A harness that relocates its data with an environment variable (`CODEX_HOME`,
 * `GROK_HOME`, ...) points ONE shell at ONE account. Auto-sync runs inside such
 * a shell, so the variable never narrows the scan: the default home, the
 * configured one and every sibling named like the default (`~/.codex-work`,
 * `~/.codex2`) are all read. Otherwise a sync from the work shell publishes a
 * complete day without the personal account and replaces what that account
 * published before.
 *
 * A configured home outside those names (`CODEX_HOME=~/work/codex`) is
 * remembered under `remember` in a local file, so a later sync from a shell
 * without the variable still reads it. Without that memory the published day
 * would swing between syncs started from different shells.
 *
 * Paths never leave this machine: the file is local and the scans report
 * counts only.
 */
export async function discoverHomes(options: {
	defaults: string[];
	configured?: (string | undefined)[];
	/** `{ parent: ~, prefix: ".codex" }` adds every `~/.codex*` directory. */
	siblings?: { parent: string; prefix: string }[];
	/** The harness key configured homes are remembered under. */
	remember?: string;
}): Promise<HomeDiscovery> {
	let complete = true;
	const resolve = async (dir: string): Promise<string | null> => {
		try {
			const real = await realpath(dir);
			return (await stat(real)).isDirectory() ? real : null;
		} catch (error) {
			if (!absent(error)) {
				complete = false;
				traceError("harness home resolution", error, "warn");
			}
			return null;
		}
	};
	const named = [...options.defaults];
	for (const { parent, prefix } of options.siblings ?? []) {
		try {
			named.push(
				...(await readdir(parent, { withFileTypes: true }))
					.filter(
						(entry) =>
							entry.name.startsWith(prefix) &&
							(entry.isDirectory() || entry.isSymbolicLink()),
					)
					.map((entry) => path.join(parent, entry.name))
					.sort(),
			);
		} catch (error) {
			if (!absent(error)) {
				complete = false;
				traceError("harness home discovery", error, "warn");
			}
		}
	}
	const homes: string[] = [];
	const add = (real: string | null) => {
		if (real && !homes.includes(real)) homes.push(real);
	};
	for (const dir of named) add(await resolve(dir));
	const found = new Set(homes);
	const remembered = options.remember
		? await readRemembered(options.remember)
		: [];
	const fresh: string[] = [];
	for (const dir of (options.configured ?? [])
		.filter((dir): dir is string => Boolean(dir?.trim()))
		.map(expandHome)) {
		const real = await resolve(dir);
		add(real);
		// Only a home the names above cannot find needs remembering.
		if (real && !found.has(real) && !remembered.includes(real))
			fresh.push(real);
	}
	for (const dir of remembered) add(await resolve(dir));
	if (options.remember && fresh.length)
		await writeRemembered(options.remember, [...remembered, ...fresh]);
	return { homes, complete };
}

const rememberedFile = () =>
	path.join(homedir(), ".config", "aistack", "harness-homes.json");

/** The folders remembered for `harness`, as stored. */
export async function rememberedHomes(harness: string): Promise<string[]> {
	return readRemembered(harness);
}

/** Remembers `dir` (already resolved) for `harness`. False when it was already there. */
export async function rememberHome(
	harness: string,
	dir: string,
): Promise<boolean> {
	const list = await readRemembered(harness);
	if (list.includes(dir)) return false;
	if (!(await writeRemembered(harness, [...list, dir])))
		throw new Error("Could not save the folder list");
	return true;
}

/** Forgets `dir` for `harness`. False when it was not remembered. */
export async function forgetHome(
	harness: string,
	dir: string,
): Promise<boolean> {
	const list = await readRemembered(harness);
	if (!list.includes(dir)) return false;
	if (
		!(await writeRemembered(
			harness,
			list.filter((entry) => entry !== dir),
		))
	)
		throw new Error("Could not save the folder list");
	return true;
}

async function readRemembered(harness: string): Promise<string[]> {
	try {
		const parsed = JSON.parse(await readFile(rememberedFile(), "utf8"));
		const list = parsed?.[harness];
		return Array.isArray(list)
			? list.filter((dir): dir is string => typeof dir === "string")
			: [];
	} catch (error) {
		if (!absent(error)) traceError("remembered harness homes", error, "warn");
		return [];
	}
}

async function writeRemembered(
	harness: string,
	dirs: string[],
): Promise<boolean> {
	const file = rememberedFile();
	try {
		let all: Record<string, unknown> = {};
		try {
			const parsed = JSON.parse(await readFile(file, "utf8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
				all = parsed;
		} catch (error) {
			if (!absent(error)) throw error;
		}
		all[harness] = dirs;
		await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
		await writeFile(file, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
		return true;
	} catch (error) {
		traceError("remembered harness homes", error, "warn");
		return false;
	}
}

export function expandHome(dir: string): string {
	const trimmed = dir.trim();
	return path.resolve(
		trimmed.startsWith("~/") ? path.join(homedir(), trimmed.slice(2)) : trimmed,
	);
}

function absent(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}
