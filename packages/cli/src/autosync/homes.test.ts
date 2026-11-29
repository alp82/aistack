import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { discoverHookHomes, displayHome } from "./homes.js";

/**
 * Auto-sync hooks go to every account folder a harness keeps, found by the
 * same discovery the scans use. HOME points at a temporary folder, so nothing
 * here reads or writes the real account folders.
 */

let home: string;
const saved = {
	HOME: process.env.HOME,
	CODEX_HOME: process.env.CODEX_HOME,
	GROK_HOME: process.env.GROK_HOME,
	CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
	XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
	XDG_DATA_HOME: process.env.XDG_DATA_HOME,
	CCS_DIR: process.env.CCS_DIR,
	CCS_HOME: process.env.CCS_HOME,
};

beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "aistack-hook-homes-")));
	process.env.HOME = home;
	delete process.env.CODEX_HOME;
	delete process.env.GROK_HOME;
	delete process.env.CLAUDE_CONFIG_DIR;
	delete process.env.XDG_CONFIG_HOME;
	delete process.env.XDG_DATA_HOME;
	delete process.env.CCS_DIR;
	delete process.env.CCS_HOME;
});

afterEach(() => {
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(home, { recursive: true, force: true });
});

describe("discoverHookHomes", () => {
	test("finds every Claude Code profile, Codex home and Grok Build home", async () => {
		mkdirSync(join(home, ".claude", "projects"), { recursive: true });
		mkdirSync(join(home, ".claude-work", "projects"), { recursive: true });
		mkdirSync(join(home, ".codex"), { recursive: true });
		mkdirSync(join(home, ".codex-work"), { recursive: true });
		mkdirSync(join(home, ".grok"), { recursive: true });
		mkdirSync(join(home, ".grok2"), { recursive: true });

		const homes = await discoverHookHomes();

		expect(homes.claude).toEqual([
			join(home, ".claude"),
			join(home, ".claude-work"),
		]);
		expect(homes.codex).toEqual([
			join(home, ".codex"),
			join(home, ".codex-work"),
		]);
		expect(homes.grok).toEqual([join(home, ".grok"), join(home, ".grok2")]);
	});

	test("keeps the default folder first even before the harness created it", async () => {
		const homes = await discoverHookHomes();
		expect(homes.claude).toEqual([join(home, ".claude")]);
		expect(homes.codex).toEqual([join(home, ".codex")]);
		expect(homes.grok).toEqual([join(home, ".grok")]);
	});

	test("a configured folder outside the sibling names is included", async () => {
		const work = join(home, "work", "claude");
		mkdirSync(join(work, "projects"), { recursive: true });
		process.env.CLAUDE_CONFIG_DIR = work;
		const homes = await discoverHookHomes();
		expect(homes.claude).toContain(work);
	});

	test("a remembered Claude Code folder keeps its hook after the variable is gone", async () => {
		const work = join(home, "work", "claude");
		mkdirSync(join(work, "projects"), { recursive: true });
		process.env.CLAUDE_CONFIG_DIR = work;
		await discoverHookHomes();
		delete process.env.CLAUDE_CONFIG_DIR;
		expect((await discoverHookHomes()).claude).toContain(work);
	});

	test("a CCS instance gets a hook, the context group it links to does not", async () => {
		const shared = join(home, ".ccs", "shared", "context-groups", "default");
		const instance = join(home, ".ccs", "instances", "work");
		mkdirSync(join(shared, "projects"), { recursive: true });
		mkdirSync(instance, { recursive: true });
		symlinkSync(join(shared, "projects"), join(instance, "projects"), "dir");
		const accounts = join(home, ".cc-switch", "claude-accounts");
		const account = join(
			accounts,
			"0123456789abcdef0123456789abcdef",
			"config",
		);
		mkdirSync(join(account, "projects"), { recursive: true });

		const homes = await discoverHookHomes();

		expect(homes.claude).toContain(instance);
		expect(homes.claude).toContain(account);
		expect(homes.claude).not.toContain(shared);
	});
});

describe("displayHome", () => {
	test("abbreviates the home folder to ~", () => {
		expect(displayHome("/home/me/.codex-work", "/home/me")).toBe(
			"~/.codex-work",
		);
	});

	test("prints only the last folder name outside the home folder", () => {
		expect(displayHome("/mnt/data/someone/codex", "/home/me")).toBe("…/codex");
	});
});
