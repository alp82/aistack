import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cursorFoldersCommand } from "./cursorFolders.js";

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return { ...actual, homedir: vi.fn(actual.homedir) };
});

let home: string;
let out: string[];
beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "aistack-cursor-folders-")));
	vi.mocked(homedir).mockReturnValue(home);
	out = [];
	process.exitCode = undefined;
});
afterEach(() => {
	process.exitCode = undefined;
	rmSync(home, { recursive: true, force: true });
});

const run = (action?: string, dir?: string) =>
	cursorFoldersCommand(action, dir, { print: (line) => out.push(line) });
const stored = () =>
	JSON.parse(
		readFileSync(
			join(home, ".config", "aistack", "harness-homes.json"),
			"utf8",
		),
	).cursor;

test("adds a --user-data-dir folder, lists it and removes it", async () => {
	const storage = join(home, "work-cursor", "User", "workspaceStorage");
	mkdirSync(storage, { recursive: true });

	await run("add", join(home, "work-cursor"));
	expect(stored()).toEqual([storage]);
	expect(out.at(-1)).toContain(storage);

	out = [];
	await run("list");
	expect(out.join("\n")).toContain(storage);

	await run("remove", join(home, "work-cursor"));
	expect(stored()).toEqual([]);
	expect(process.exitCode).toBeUndefined();
});

test("adding the same folder twice stores it once", async () => {
	mkdirSync(join(home, "work-cursor", "User", "workspaceStorage"), {
		recursive: true,
	});
	await run("add", join(home, "work-cursor"));
	await run("add", join(home, "work-cursor", "User", "workspaceStorage"));
	expect(stored()).toHaveLength(1);
});

test("refuses a folder that holds no Cursor data", async () => {
	mkdirSync(join(home, "empty"));
	await run("add", join(home, "empty"));
	expect(process.exitCode).toBe(1);
	expect(out.join("\n")).toMatch(/no Cursor data/);
});

test("lists an empty store and rejects an unknown action", async () => {
	await run("list");
	expect(out.join("\n")).toMatch(/No extra Cursor folders/);
	await run("frobnicate");
	expect(process.exitCode).toBe(1);
});
