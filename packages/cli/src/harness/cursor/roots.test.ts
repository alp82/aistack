// Cursor keeps one account per `--user-data-dir`, a folder the user picks.
// Sync reads the default folder, CURSOR_DATA_PATH, every folder the user
// added, and the folder of every running Cursor instance, and remembers the
// ones it cannot find by name.

import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	cursorRootFor,
	discoverCursorRoots,
	runningUserDataDirs,
} from "./roots.js";

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return { ...actual, homedir: vi.fn(actual.homedir) };
});

let home: string;
let proc: string;
beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "aistack-cursor-roots-")));
	proc = join(home, "proc");
	mkdirSync(proc);
	vi.mocked(homedir).mockReturnValue(home);
});
afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

/** A Cursor user data folder: `User/workspaceStorage` plus a global database. */
function userDataDir(dir: string, cursor = true): string {
	mkdirSync(join(dir, "User", "workspaceStorage"), { recursive: true });
	mkdirSync(join(dir, "User", "globalStorage"), { recursive: true });
	const db = new DatabaseSync(
		join(dir, "User", "globalStorage", "state.vscdb"),
	);
	db.exec("CREATE TABLE ItemTable (key TEXT, value BLOB)");
	if (cursor) db.exec("CREATE TABLE cursorDiskKV (key TEXT, value BLOB)");
	db.close();
	return join(dir, "User", "workspaceStorage");
}

function processWith(pid: number, args: string[]): void {
	mkdirSync(join(proc, String(pid)));
	writeFileSync(join(proc, String(pid), "cmdline"), `${args.join("\0")}\0`);
}

const linuxDefault = () =>
	join(home, ".config", "Cursor", "User", "workspaceStorage");
const remembered = () =>
	JSON.parse(
		readFileSync(
			join(home, ".config", "aistack", "harness-homes.json"),
			"utf8",
		),
	);

describe("cursorRootFor", () => {
	test("maps a --user-data-dir folder to its workspaceStorage", async () => {
		const storage = userDataDir(join(home, "work-cursor"));
		expect(await cursorRootFor(join(home, "work-cursor"))).toBe(storage);
	});

	test("keeps a workspaceStorage path as it is", async () => {
		const storage = userDataDir(join(home, "work-cursor"));
		expect(await cursorRootFor(storage)).toBe(storage);
	});

	test("expands ~/ against the home folder", async () => {
		const storage = userDataDir(join(home, "work-cursor"));
		expect(await cursorRootFor("~/work-cursor")).toBe(storage);
	});
});

describe("runningUserDataDirs", () => {
	test("reads --user-data-dir from running Cursor processes, once per folder", async () => {
		const work = join(home, "work-cursor");
		userDataDir(work);
		processWith(100, [
			"/usr/lib/electron",
			"--type=gpu-process",
			`--user-data-dir=${work}`,
		]);
		processWith(101, [
			"/usr/lib/electron",
			"--type=utility",
			`--user-data-dir=${work}`,
		]);
		processWith(102, ["/opt/cursor/cursor", "--user-data-dir", work]);
		expect(await runningUserDataDirs(proc)).toEqual([work]);
	});

	test("reads the flag from a rewritten process title, spaces in the path included", async () => {
		// Chromium children rewrite their title: cmdline is one space-joined string.
		const work = join(home, "Cursor Work");
		userDataDir(work);
		mkdirSync(join(proc, "100"));
		writeFileSync(
			join(proc, "100", "cmdline"),
			`/usr/lib/electron --type=gpu-process --user-data-dir=${work} --gpu-preferences=WAAA\0`,
		);
		mkdirSync(join(proc, "101"));
		writeFileSync(
			join(proc, "101", "cmdline"),
			`/usr/lib/electron --type=utility --user-data-dir=${work}\0`,
		);
		expect(await runningUserDataDirs(proc)).toEqual([work]);
	});

	test("ignores a VS Code folder without Cursor's composer table", async () => {
		const code = join(home, "code-data");
		userDataDir(code, false);
		processWith(100, ["/usr/lib/electron", `--user-data-dir=${code}`]);
		expect(await runningUserDataDirs(proc)).toEqual([]);
	});

	test("ignores processes without the flag, relative paths and missing folders", async () => {
		processWith(100, ["/usr/bin/bash"]);
		processWith(101, ["/usr/lib/electron", "--user-data-dir=relative/dir"]);
		processWith(102, [
			"/usr/lib/electron",
			`--user-data-dir=${join(home, "gone")}`,
		]);
		mkdirSync(join(proc, "self"));
		expect(await runningUserDataDirs(proc)).toEqual([]);
	});

	test("finds nothing when the process table cannot be listed", async () => {
		expect(await runningUserDataDirs(join(home, "no-proc"))).toEqual([]);
	});
});

describe("discoverCursorRoots", () => {
	test("falls back to the default folder when no folder exists yet", async () => {
		const found = await discoverCursorRoots({
			env: {},
			platform: "linux",
			procDir: proc,
		});
		expect(found).toEqual({ homes: [linuxDefault()], complete: true });
	});

	test("reads the default folder, CURSOR_DATA_PATH and a running instance's folder", async () => {
		userDataDir(join(home, ".config", "Cursor"));
		const configured = userDataDir(join(home, "shell-cursor"));
		const running = join(home, "running-cursor");
		userDataDir(running);
		processWith(100, ["/usr/lib/electron", `--user-data-dir=${running}`]);
		processWith(101, [
			"/usr/lib/electron",
			`--user-data-dir=${join(home, ".config", "Cursor")}`,
		]);
		const found = await discoverCursorRoots({
			env: { CURSOR_DATA_PATH: configured },
			platform: "linux",
			procDir: proc,
		});
		expect(found.homes).toEqual([
			linuxDefault(),
			configured,
			join(running, "User", "workspaceStorage"),
		]);
		expect(found.complete).toBe(true);
		// Both folders the names cannot find are remembered; the default is not.
		expect(remembered().cursor).toEqual([
			configured,
			join(running, "User", "workspaceStorage"),
		]);
	});

	test("a later sync without the variable or the process still reads remembered folders", async () => {
		const configured = userDataDir(join(home, "shell-cursor"));
		await discoverCursorRoots({
			env: { CURSOR_DATA_PATH: configured },
			platform: "linux",
			procDir: proc,
		});
		const later = await discoverCursorRoots({
			env: {},
			platform: "linux",
			procDir: proc,
		});
		expect(later.homes).toEqual([configured]);
	});

	test("accepts CURSOR_DATA_PATH set to a user data folder", async () => {
		const storage = userDataDir(join(home, "shell-cursor"));
		const found = await discoverCursorRoots({
			env: { CURSOR_DATA_PATH: join(home, "shell-cursor") },
			platform: "linux",
			procDir: proc,
		});
		expect(found.homes).toEqual([storage]);
	});

	test("skips process detection off Linux", async () => {
		const running = join(home, "running-cursor");
		userDataDir(running);
		processWith(100, ["/usr/lib/electron", `--user-data-dir=${running}`]);
		const found = await discoverCursorRoots({
			env: {},
			platform: "darwin",
			procDir: proc,
		});
		expect(found.homes).toEqual([
			join(
				home,
				"Library",
				"Application Support",
				"Cursor",
				"User",
				"workspaceStorage",
			),
		]);
	});
});
