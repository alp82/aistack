import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	antigravityAutoSyncHookInstalled,
	antigravityHookCommand,
	installAntigravityAutoSyncHook,
	removeAntigravityAutoSyncHook,
} from "./antigravityHook.js";

let dir: string;
let file: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "aistack-antigravity-hook-"));
	file = join(dir, "home with spaces", ".gemini", "config", "hooks.json");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const read = () => JSON.parse(readFileSync(file, "utf-8"));

const otherTool = {
	"orca-status": {
		Stop: [{ type: "command", command: "/bin/true", timeout: 10 }],
	},
};

describe("the Antigravity hooks.json entry", () => {
	test("writes one named SessionStart handler and is idempotent", () => {
		expect(installAntigravityAutoSyncHook(file, "linux").ok).toBe(true);
		expect(installAntigravityAutoSyncHook(file, "linux").ok).toBe(true);
		const value = read();
		expect(Object.keys(value)).toEqual(["aistack"]);
		expect(value.aistack.SessionStart).toEqual([
			{
				type: "command",
				command: antigravityHookCommand("linux"),
				timeout: 10,
			},
		]);
		expect(antigravityAutoSyncHookInstalled(file)).toBe(true);
	});

	test("keeps every other tool's named hook in the shared file", () => {
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, JSON.stringify(otherTool));
		expect(installAntigravityAutoSyncHook(file, "linux").ok).toBe(true);
		const value = read();
		expect(value["orca-status"]).toEqual(otherTool["orca-status"]);
		expect(value.aistack.SessionStart).toHaveLength(1);
	});

	test("refuses a file it cannot parse and leaves it alone", () => {
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, "{ broken");
		expect(installAntigravityAutoSyncHook(file).ok).toBe(false);
		expect(readFileSync(file, "utf-8")).toBe("{ broken");
		writeFileSync(file, "[]");
		expect(installAntigravityAutoSyncHook(file).ok).toBe(false);
	});

	test("removes only its own entry", () => {
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, JSON.stringify(otherTool));
		installAntigravityAutoSyncHook(file);
		expect(removeAntigravityAutoSyncHook(file).ok).toBe(true);
		expect(read()).toEqual(otherTool);
		expect(antigravityAutoSyncHookInstalled(file)).toBe(false);
	});

	test("deletes the file when its own entry was the only one", () => {
		installAntigravityAutoSyncHook(file);
		expect(removeAntigravityAutoSyncHook(file).ok).toBe(true);
		expect(existsSync(file)).toBe(false);
	});

	test("reports nothing to remove when no file exists", () => {
		const result = removeAntigravityAutoSyncHook(file);
		expect(result.ok).toBe(true);
		expect(result.message.toLowerCase().startsWith("no ")).toBe(true);
	});

	test("does not count another tool's entry as installed", () => {
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, JSON.stringify(otherTool));
		expect(antigravityAutoSyncHookInstalled(file)).toBe(false);
	});
});

describe("platform command construction", () => {
	test("Linux detaches with setsid and closes stdin", () => {
		const command = antigravityHookCommand("linux");
		expect(command).toContain("setsid nohup");
		expect(command).toContain("AISTACK_HOOK_SOURCE=antigravity");
		expect(command).toContain("</dev/null >/dev/null 2>&1 &");
		expect(command).toContain("sync --auto");
	});

	test("macOS detaches without setsid", () => {
		const command = antigravityHookCommand("darwin");
		expect(command).toContain("nohup sh");
		expect(command).not.toContain("setsid");
	});

	test("Windows starts a hidden process", () => {
		const command = antigravityHookCommand("win32");
		expect(command).toContain("Start-Process -WindowStyle Hidden");
		expect(command).toContain("AISTACK_HOOK_SOURCE=antigravity");
	});
});
