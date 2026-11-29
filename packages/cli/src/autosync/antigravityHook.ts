// The Antigravity auto-sync trigger. Antigravity reads lifecycle hooks from
// one shared `hooks.json` in its config folder (`~/.gemini/config/`, moved by
// `ANTIGRAVITY_GEMINI_DIR`), where every top-level key is a NAMED hook. Other
// tools keep their own named hooks in the same file, so this module owns the
// `aistack` key and nothing else: it merges on install and deletes only its
// key on removal.
//
// `SessionStart` handlers are a flat list of `{type, command, timeout}`
// objects (the format the `agy` binary documents). The command detaches at
// once, so the session never waits on npx.

import {
	existsSync,
	mkdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, platform } from "node:os";
import path, { dirname } from "node:path";
import type { HookResult } from "./hook.js";

const HOOK_NAME = "aistack";

/** `<gemini dir>/config/hooks.json`, resolved at call time. */
export function antigravityHookFile(): string {
	const configured = process.env.ANTIGRAVITY_GEMINI_DIR?.trim();
	const gemini = configured
		? path.resolve(homedir(), configured)
		: path.join(homedir(), ".gemini");
	return path.join(gemini, "config", "hooks.json");
}

const SYNC_COMMAND =
	"npx -y @use-aistack/cli@latest sync --auto || npx -y --prefer-offline @use-aistack/cli sync --auto";

export function antigravityHookCommand(
	os: NodeJS.Platform = platform(),
): string {
	if (os === "win32") {
		return `Start-Process -WindowStyle Hidden -FilePath "cmd.exe" -ArgumentList '/d /s /c "set AISTACK_HOOK_SOURCE=antigravity&& (${SYNC_COMMAND}) <NUL >NUL 2>&1"'`;
	}
	const detach = os === "darwin" ? "nohup" : "setsid nohup";
	return `${detach} sh -c 'export AISTACK_HOOK_SOURCE=antigravity; ${SYNC_COMMAND}' </dev/null >/dev/null 2>&1 &`;
}

type HooksFile = Record<string, unknown>;

function readHooksFile(file: string): { value: HooksFile } | { error: string } {
	if (!existsSync(file)) return { value: {} };
	try {
		const value: unknown = JSON.parse(readFileSync(file, "utf-8"));
		if (value && typeof value === "object" && !Array.isArray(value))
			return { value: value as HooksFile };
	} catch {
		return { error: `${file} is not valid JSON. Fix it, then retry.` };
	}
	return { error: `${file} does not hold a JSON object. Fix it, then retry.` };
}

function isOurs(entry: unknown): boolean {
	const command = (entry as { command?: unknown } | null)?.command;
	return (
		typeof command === "string" &&
		command.includes("@use-aistack/cli") &&
		command.includes("sync --auto")
	);
}

export function installAntigravityAutoSyncHook(
	file: string = antigravityHookFile(),
	os: NodeJS.Platform = platform(),
): HookResult {
	const read = readHooksFile(file);
	if ("error" in read) return { ok: false, message: read.error };
	const value: HooksFile = {
		...read.value,
		[HOOK_NAME]: {
			SessionStart: [
				{ type: "command", command: antigravityHookCommand(os), timeout: 10 },
			],
		},
	};
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
	return {
		ok: true,
		message: `Antigravity SessionStart hook written to ${file}. It runs from the next Antigravity session.`,
	};
}

export function removeAntigravityAutoSyncHook(
	file: string = antigravityHookFile(),
): HookResult {
	if (!existsSync(file))
		return { ok: true, message: "no Antigravity hook to remove" };
	const read = readHooksFile(file);
	if ("error" in read) return { ok: false, message: read.error };
	if (!(HOOK_NAME in read.value))
		return { ok: true, message: "no Antigravity hook to remove" };
	const { [HOOK_NAME]: _ours, ...rest } = read.value;
	if (Object.keys(rest).length === 0) unlinkSync(file);
	else writeFileSync(file, `${JSON.stringify(rest, null, 2)}\n`);
	return { ok: true, message: `Antigravity hook removed from ${file}` };
}

export function antigravityAutoSyncHookInstalled(
	file: string = antigravityHookFile(),
): boolean {
	const read = readHooksFile(file);
	if ("error" in read) return false;
	const entry = read.value[HOOK_NAME] as { SessionStart?: unknown } | undefined;
	const handlers = entry?.SessionStart;
	return Array.isArray(handlers) && handlers.some(isOurs);
}
