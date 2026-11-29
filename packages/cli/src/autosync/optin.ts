// The auto-sync opt-in (#62, map #60), narrowed to active harnesses by #101,
// and moved onto the stack by #103.
//
// WHERE THE PERMISSION LIVES: on the stack, in Convex (#100 decision 2, #102).
// The local flag and the SessionStart hooks are what this machine holds, and
// neither of them grants anything - `sync --auto` asks the stack before it
// publishes. So enable grants on the stack first, revoke revokes here first,
// and `reconcileAutoSync` brings a machine in line with an answer the owner
// gave somewhere else.
//
// This ask is the PRIMARY post-sync ask: it runs first, and the connect-claude
// upsell yields to a later sync (at most one ask per sync). "Maybe later" and
// ctrl-C leave no decision, so the question returns on the next manual sync.
// Only "Never ask again" persists a local refusal. A stack that has already
// decided is never asked at all: `settleAutoSync` reconciles it instead.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import * as p from "@clack/prompts";
import { setAutoSync } from "../api.js";
import {
	DEFAULT_FREQUENCY_HOURS,
	getSettings,
	getToken,
	normalizeFrequencyHours,
	saveSettings,
} from "../config.js";
import { ANTIGRAVITY_HARNESS_NAME } from "../harness/antigravity/adapter.js";
import { CLAUDE_HARNESS_NAME } from "../harness/claude/adapter.js";
import { CODEX_HARNESS_NAME } from "../harness/codex/adapter.js";
import { CURSOR_HARNESS_NAME } from "../harness/cursor/adapter.js";
import { GROK_HARNESS_NAME } from "../harness/grok/adapter.js";
import {
	type AutoSyncPermission,
	DEFAULT_WINDOW_DAYS,
	detectedAdapters,
	harnessLabel,
	harnessListLabel,
} from "../harness/index.js";
import type { HarnessAdapter } from "../harness/types.js";
import { dim, limeBold } from "../theme.js";
import {
	antigravityAutoSyncHookInstalled,
	antigravityHookFile,
	installAntigravityAutoSyncHook,
	removeAntigravityAutoSyncHook,
} from "./antigravityHook.js";
import {
	codexAutoSyncHookInstalled,
	codexHookTrusted,
	installCodexAutoSyncHook,
	removeCodexAutoSyncHook,
} from "./codexHook.js";
import {
	CURSOR_HOOK_FILE,
	cursorAutoSyncHookInstalled,
	installCursorAutoSyncHook,
	removeCursorAutoSyncHook,
} from "./cursorHook.js";
import {
	grokAutoSyncHookInstalled,
	installGrokAutoSyncHook,
	removeGrokAutoSyncHook,
} from "./grokHook.js";
import {
	discoverHookHomes,
	displayHome,
	HOOK_HARNESSES,
	type HookHarness,
	type HookHomes,
	hookFile,
} from "./homes.js";
import {
	autoSyncHookInstalled,
	type HookResult,
	installAutoSyncHook,
	removeAutoSyncHook,
} from "./hook.js";

/** "a Codex", "an Antigravity", "an opencode". */
function withArticle(label: string): string {
	return `${/^[aeiou]/i.test(label) ? "an" : "a"} ${label}`;
}

export interface EnableDeps {
	settingsFile?: string;
	/** Each per-folder hook operation takes the hook file of one account folder. */
	installHook?: (file: string) => HookResult;
	removeHook?: (file: string) => HookResult;
	installCodexHook?: (file: string) => HookResult;
	removeCodexHook?: (file: string) => HookResult;
	installCursorHook?: () => HookResult;
	removeCursorHook?: () => HookResult;
	cursorHookInstalledImpl?: () => boolean;
	/** Antigravity keeps one shared hooks file, like Cursor. */
	installAntigravityHook?: () => HookResult;
	removeAntigravityHook?: () => HookResult;
	antigravityHookInstalledImpl?: () => boolean;
	installGrokHook?: (file: string) => HookResult;
	removeGrokHook?: (file: string) => HookResult;
	/** Is the Claude Code trigger already in this profile? */
	hookInstalledImpl?: (file: string) => boolean;
	/** Is the Codex trigger already in this home? */
	codexHookInstalledImpl?: (file: string) => boolean;
	/** Is the installed Codex trigger's exact definition trusted in this home? */
	codexHookTrustedImpl?: (
		configFile: string,
		hooksFile: string,
	) => boolean | null;
	grokHookInstalledImpl?: (file: string) => boolean;
	/** Every account folder per harness. Defaults to the scans' discovery. */
	homesImpl?: () => Promise<HookHomes>;
	/** The folder printed as `~`. Tests only. */
	homeDir?: string;
	/** Override the detected harness set. Tests only. */
	detectedImpl?: () => Promise<HarnessAdapter[]>;
	getTokenImpl?: () => string | null;
	setAutoSyncImpl?: typeof setAutoSync;
}

const HARNESS_NAME: Record<HookHarness, string> = {
	claude: CLAUDE_HARNESS_NAME,
	codex: CODEX_HARNESS_NAME,
	grok: GROK_HARNESS_NAME,
};

interface HookOps {
	install: (file: string) => HookResult;
	remove: (file: string) => HookResult;
	installed: (file: string) => boolean;
}

function hookOps(deps: EnableDeps): Record<HookHarness, HookOps> {
	return {
		claude: {
			install: deps.installHook ?? ((file) => installAutoSyncHook(file)),
			remove: deps.removeHook ?? ((file) => removeAutoSyncHook(file)),
			installed:
				deps.hookInstalledImpl ?? ((file) => autoSyncHookInstalled(file)),
		},
		codex: {
			install:
				deps.installCodexHook ?? ((file) => installCodexAutoSyncHook(file)),
			remove: deps.removeCodexHook ?? ((file) => removeCodexAutoSyncHook(file)),
			installed:
				deps.codexHookInstalledImpl ??
				((file) => codexAutoSyncHookInstalled(file)),
		},
		grok: {
			install:
				deps.installGrokHook ?? ((file) => installGrokAutoSyncHook(file)),
			remove: deps.removeGrokHook ?? ((file) => removeGrokAutoSyncHook(file)),
			installed:
				deps.grokHookInstalledImpl ??
				((file) => grokAutoSyncHookInstalled(file)),
		},
	};
}

/** Discovered folders plus every folder this machine recorded a hook in. */
function hookTargets(
	harness: HookHarness,
	homes: HookHomes,
	settingsFile: string | undefined,
): string[] {
	const recorded = getSettings(settingsFile).autoSyncHookHomes?.[harness] ?? [];
	return [...new Set([...homes[harness], ...recorded])];
}

function recordHookHomes(
	settingsFile: string | undefined,
	harness: HookHarness,
	update: (recorded: string[]) => string[],
): void {
	const all = getSettings(settingsFile).autoSyncHookHomes ?? {};
	const next = update(all[harness] ?? []);
	saveSettings(
		{ autoSyncHookHomes: { ...all, [harness]: next } },
		settingsFile,
	);
}

/**
 * Write the hook into each folder of one harness (only where it is missing,
 * when `onlyMissing`). Every folder is tried even after a failure, and every
 * written folder is recorded so disable can find it again.
 */
function writeHooks(
	harness: HookHarness,
	homes: string[],
	deps: EnableDeps,
	onlyMissing: boolean,
): { written: string[]; failures: string[] } {
	const ops = hookOps(deps)[harness];
	const written: string[] = [];
	const failures: string[] = [];
	for (const home of homes) {
		const file = hookFile(harness, home);
		if (onlyMissing && ops.installed(file)) continue;
		const result = ops.install(file);
		if (result.ok) written.push(home);
		else
			failures.push(
				`${harnessLabel(HARNESS_NAME[harness])} (${displayHome(home, deps.homeDir)}): ${result.message}`,
			);
	}
	if (written.length > 0) {
		recordHookHomes(deps.settingsFile, harness, (recorded) => [
			...new Set([...recorded, ...written]),
		]);
	}
	return { written, failures };
}

/**
 * Remove the hook from every discovered and every recorded folder of every
 * harness. A folder whose removal succeeded leaves the record; a failed one
 * stays, so the next interactive sync retries it.
 */
function removeHooks(
	homes: HookHomes,
	deps: EnableDeps,
): { results: HookResult[]; failures: string[] } {
	const results: HookResult[] = [];
	const failures: string[] = [];
	const ops = hookOps(deps);
	for (const harness of HOOK_HARNESSES) {
		const removed: string[] = [];
		for (const home of hookTargets(harness, homes, deps.settingsFile)) {
			const result = ops[harness].remove(hookFile(harness, home));
			results.push(result);
			if (result.ok) removed.push(home);
			else failures.push(result.message);
		}
		if (
			(getSettings(deps.settingsFile).autoSyncHookHomes?.[harness] ?? []).length
		)
			recordHookHomes(deps.settingsFile, harness, (recorded) =>
				recorded.filter((home) => !removed.includes(home)),
			);
	}
	const cursor = (deps.removeCursorHook ?? removeCursorAutoSyncHook)();
	results.push(cursor);
	if (!cursor.ok) failures.push(cursor.message);
	const antigravity = (
		deps.removeAntigravityHook ?? removeAntigravityAutoSyncHook
	)();
	results.push(antigravity);
	if (!antigravity.ok) failures.push(antigravity.message);
	return { results, failures };
}

/**
 * The one-time Codex approval. Codex pins each hook by its file, so every
 * newly hooked home needs `/hooks` once, run inside Codex with that account.
 */
function codexTrustLine(written: string[], deps: EnableDeps): string | null {
	const trusted = deps.codexHookTrustedImpl ?? codexHookTrusted;
	const untrusted = written.filter(
		(home) =>
			trusted(join(home, "config.toml"), hookFile("codex", home)) !== true,
	);
	if (untrusted.length === 0) return null;
	const names = untrusted.map((home) => displayHome(home, deps.homeDir));
	return untrusted.length === 1
		? `Codex hook written to ${names[0]}. Open Codex with that account and run /hooks once to trust it, or it will not run.`
		: `Codex hook written to ${names.join(", ")}. Open Codex with each of these accounts and run /hooks once to trust it, or it will not run there.`;
}

/** What an unlinked machine is told when it tries to grant the permission. */
export const NOT_LINKED =
	"This machine is not linked to an aistack account, and the auto-sync permission lives on your stack. Run `npx @use-aistack/cli@latest sync` first.";

/** The message when the machine has no active harness to trigger anything. */
export const NOTHING_TO_TRIGGER = `No supported session on this machine in the last ${DEFAULT_WINDOW_DAYS} days, so nothing would trigger an auto-sync. Nothing was changed.`;

/**
 * Turn auto-sync on: grant the permission on the STACK, then write the
 * SessionStart hooks - one per DETECTED harness (#101). A hook for a harness
 * whose last session predates the window is a trigger that will never fire, and
 * its install is the step that made a dead Claude Code install look alive.
 *
 * THE STACK IS ASKED FIRST (#103). The permission is the thing that lets a
 * publish happen, and the hooks are dumb local triggers for it - so a refusal
 * from aistack.to leaves the machine exactly as it was, with no hook running an
 * npx at every session start for a permission nobody granted.
 *
 * When a hook write then fails, the local flag is NOT persisted. The stack
 * shows on-but-never-fired, which is true, and the next interactive sync
 * reconciles the missing trigger.
 */
export async function enableAutoSync(
	frequencyHours: number = DEFAULT_FREQUENCY_HOURS,
	deps: EnableDeps = {},
): Promise<HookResult> {
	frequencyHours = normalizeFrequencyHours(frequencyHours);
	const detected = await (deps.detectedImpl ?? detectedAdapters)();
	if (detected.length === 0) {
		return { ok: false, message: NOTHING_TO_TRIGGER };
	}
	const names = new Set(detected.map((a) => a.name));

	const token = (deps.getTokenImpl ?? getToken)();
	if (token === null) return { ok: false, message: NOT_LINKED };
	try {
		await (deps.setAutoSyncImpl ?? setAutoSync)(token, {
			enabled: true,
			frequencyHours,
		});
	} catch (e) {
		return {
			ok: false,
			message: `Auto-sync was not turned on: ${e instanceof Error ? e.message : String(e)}`,
		};
	}

	// A hook in every account folder of every active harness, so a session in
	// any account triggers the sync.
	const homes = await (deps.homesImpl ?? discoverHookHomes)();
	const failures: string[] = [];
	let trustLine: string | null = null;
	for (const harness of HOOK_HARNESSES) {
		if (!names.has(HARNESS_NAME[harness])) continue;
		const result = writeHooks(harness, homes[harness], deps, false);
		failures.push(...result.failures);
		// The one-time /hooks trust step (#65 §6), per newly hooked home. The
		// next interactive sync repeats it while a hook stays untrusted.
		if (harness === "codex") trustLine = codexTrustLine(result.written, deps);
	}
	if (failures.length > 0) {
		return {
			ok: false,
			message: `Auto-sync is on for this stack, but a hook could not be written: ${failures.join("; ")}`,
		};
	}

	if (names.has(CURSOR_HARNESS_NAME)) {
		const result = (deps.installCursorHook ?? installCursorAutoSyncHook)();
		if (!result.ok) return result;
	}

	if (names.has(ANTIGRAVITY_HARNESS_NAME)) {
		const result = (
			deps.installAntigravityHook ?? installAntigravityAutoSyncHook
		)();
		if (!result.ok) return result;
	}

	saveSettings(
		{
			autoSyncAnswered: true,
			autoSync: { enabled: true, frequencyHours },
		},
		deps.settingsFile,
	);
	return {
		ok: true,
		message: [
			`Auto-sync is on. It runs about every ${frequencyHours}h when ${withArticle(harnessListLabel(detected))} ${names.has(CURSOR_HARNESS_NAME) ? "session is active" : "session starts"}. Turn it off any time: npx @use-aistack/cli@latest sync --auto off`,
			...(trustLine ? [trustLine] : []),
		].join("\n"),
	};
}

/**
 * Revoke: flip the local flag, remove the hooks, then take the permission off
 * the stack. The flag flips even when a hook file cannot be edited, because
 * `sync --auto` gates on it - a stale hook without the flag publishes nothing.
 *
 * THE LOCAL HALF RUNS FIRST, the mirror image of enable (#103). A revoke must
 * never be blocked by an unreachable network: this machine stops publishing the
 * moment the flag flips, whatever aistack.to says next. The server half is
 * still reported when it fails, because it is the half that reaches every OTHER
 * machine, and the owner can also use the switch on their stack page.
 *
 * Removal is unconditional, unlike install: a revoke must reach the hook of a
 * harness that has since gone quiet, and removing an absent hook is success.
 */
export async function disableAutoSync(
	deps: EnableDeps = {},
): Promise<HookResult> {
	const settings = getSettings(deps.settingsFile);
	saveSettings(
		{
			autoSyncAnswered: true,
			autoSync: {
				enabled: false,
				frequencyHours: normalizeFrequencyHours(
					settings.autoSync?.frequencyHours,
				),
			},
		},
		deps.settingsFile,
	);
	const homes = await (deps.homesImpl ?? discoverHookHomes)();
	const { failures } = removeHooks(homes, deps);

	const token = (deps.getTokenImpl ?? getToken)();
	if (token !== null) {
		try {
			await (deps.setAutoSyncImpl ?? setAutoSync)(token, { enabled: false });
		} catch (e) {
			failures.push(
				`aistack.to was not told (${e instanceof Error ? e.message : String(e)}); your other machines keep the permission`,
			);
		}
	}

	if (failures.length > 0) {
		return {
			ok: false,
			message: `Auto-sync is off on this machine (nothing will publish), but: ${failures.join("; ")}`,
		};
	}
	return {
		ok: true,
		message: "Auto-sync is off. The hooks were removed.",
	};
}

/**
 * Bring the machine in line with the permission the stack holds (#103).
 *
 * This is not an ask and never prompts. The owner already answered, on the web
 * switch or on another machine, and this is the machine catching up with them:
 *
 *   - flag ON  - install a trigger for every DETECTED harness that lacks one,
 *                and mirror the flag locally so `sync --auto` passes its own
 *                gate. That is what makes "flip the web switch, run one sync"
 *                the whole enable story, and it is also what gives a harness
 *                adopted months later its trigger.
 *   - flag OFF - disable locally first and remove every owned trigger. A
 *                failed removal is retried on the next interactive sync, and
 *                the local gate keeps a leftover trigger from publishing.
 *   - ABSENT   - touch nothing. Nobody has decided, and the post-sync ask still
 *                owns that case.
 *
 * Returns the one line to print, or `null` when there was nothing to do.
 */
export async function reconcileAutoSync(
	permission: AutoSyncPermission | null,
	deps: EnableDeps = {},
): Promise<HookResult | null> {
	if (permission === null) return null;
	if (permission.enabled !== true) {
		const settings = getSettings(deps.settingsFile);
		saveSettings(
			{
				autoSyncAnswered: true,
				autoSync: {
					enabled: false,
					frequencyHours: normalizeFrequencyHours(
						permission.frequencyHours ?? settings.autoSync?.frequencyHours,
					),
				},
			},
			deps.settingsFile,
		);
		const homes = await (deps.homesImpl ?? discoverHookHomes)();
		const { results, failures } = removeHooks(homes, deps);
		if (failures.length > 0) {
			return {
				ok: false,
				message: `Auto-sync is off on this machine, but a trigger could not be removed: ${failures.join("; ")}. The next interactive sync will retry.`,
			};
		}
		const changed =
			settings.autoSync?.enabled !== false ||
			results.some((result) => !result.message.toLowerCase().startsWith("no "));
		if (!changed) return null;
		return {
			ok: true,
			message: "Auto-sync is off on this machine. Removed its local triggers.",
		};
	}

	const detected = await (deps.detectedImpl ?? detectedAdapters)();
	if (detected.length === 0) return null;
	const names = new Set(detected.map((a) => a.name));

	const homes = await (deps.homesImpl ?? discoverHookHomes)();
	const installed: string[] = [];
	const failures: string[] = [];
	let trustLine: string | null = null;
	for (const harness of HOOK_HARNESSES) {
		if (!names.has(HARNESS_NAME[harness])) continue;
		const result = writeHooks(harness, homes[harness], deps, true);
		failures.push(...result.failures);
		if (result.written.length > 0) {
			const label = harnessLabel(HARNESS_NAME[harness]);
			installed.push(
				homes[harness].length > 1
					? `${label} (${result.written.map((home) => displayHome(home, deps.homeDir)).join(", ")})`
					: label,
			);
		}
		if (harness === "codex") trustLine = codexTrustLine(result.written, deps);
	}
	if (
		names.has(CURSOR_HARNESS_NAME) &&
		!(deps.cursorHookInstalledImpl ?? cursorAutoSyncHookInstalled)()
	) {
		const result = (deps.installCursorHook ?? installCursorAutoSyncHook)();
		if (result.ok) installed.push(harnessLabel(CURSOR_HARNESS_NAME));
		else failures.push(result.message);
	}
	if (
		names.has(ANTIGRAVITY_HARNESS_NAME) &&
		!(deps.antigravityHookInstalledImpl ?? antigravityAutoSyncHookInstalled)()
	) {
		const result = (
			deps.installAntigravityHook ?? installAntigravityAutoSyncHook
		)();
		if (result.ok) installed.push(harnessLabel(ANTIGRAVITY_HARNESS_NAME));
		else failures.push(result.message);
	}

	if (failures.length > 0) {
		return {
			ok: false,
			message: `Auto-sync is on for this stack, but a trigger could not be written: ${failures.join("; ")}`,
		};
	}

	const frequencyHours = permission.frequencyHours ?? DEFAULT_FREQUENCY_HOURS;
	const local = getSettings(deps.settingsFile).autoSync;
	const mirrored =
		local?.enabled === true && local.frequencyHours === frequencyHours;
	if (!mirrored) {
		saveSettings(
			{ autoSyncAnswered: true, autoSync: { enabled: true, frequencyHours } },
			deps.settingsFile,
		);
	}

	// Quiet when nothing changed. The steady state is already reported by the
	// `auto-sync: <last result>` line the interactive sync prints.
	if (installed.length === 0 && mirrored) return null;
	return {
		ok: true,
		message: [
			installed.length > 0
				? `Auto-sync is on for this stack. Installed the ${installed.join(" and ")} trigger on this machine; it runs about every ${frequencyHours}h during session activity.`
				: `Auto-sync is on for this stack. It runs about every ${frequencyHours}h when ${withArticle(harnessListLabel(detected))} ${names.has(CURSOR_HARNESS_NAME) ? "session is active" : "session starts"}.`,
			...(trustLine ? [trustLine] : []),
		].join("\n"),
	};
}

/**
 * The reminder an interactive sync prints while a Codex hook is installed but
 * verifiably untrusted, naming each such home. An unreadable config stays
 * silent (`codexHookTrusted` returns null).
 */
export async function codexTrustReminder(
	deps: EnableDeps = {},
): Promise<string | null> {
	const homes = await (deps.homesImpl ?? discoverHookHomes)();
	const installed = hookOps(deps).codex.installed;
	const trusted = deps.codexHookTrustedImpl ?? codexHookTrusted;
	const untrusted = hookTargets("codex", homes, deps.settingsFile).filter(
		(home) =>
			installed(hookFile("codex", home)) &&
			trusted(join(home, "config.toml"), hookFile("codex", home)) === false,
	);
	if (untrusted.length === 0) return null;
	return `The auto-sync hook in ${untrusted.map((home) => displayHome(home, deps.homeDir)).join(", ")} is not trusted yet. Open Codex with ${untrusted.length === 1 ? "that account" : "each of these accounts"} and run /hooks once, or it will not run.`;
}

/**
 * `sync --auto status`: the local flag, then one line per account folder with
 * the state of its hook. Folders print relative to `~` (see `displayHome`), and
 * nothing here leaves the machine. A folder that does not exist and holds no
 * hook is left out, so a harness this machine never ran prints nothing.
 */
export async function autoSyncStatus(deps: EnableDeps = {}): Promise<string[]> {
	const config = getSettings(deps.settingsFile).autoSync;
	const lines = [
		config === undefined
			? "Auto-sync is not set up on this machine."
			: config.enabled
				? `Auto-sync is on, about every ${normalizeFrequencyHours(config.frequencyHours)}h.`
				: "Auto-sync is off on this machine.",
	];
	const homes = await (deps.homesImpl ?? discoverHookHomes)();
	const ops = hookOps(deps);
	const trusted = deps.codexHookTrustedImpl ?? codexHookTrusted;
	const rows: [string, string, string][] = [];
	for (const harness of HOOK_HARNESSES) {
		for (const home of hookTargets(harness, homes, deps.settingsFile)) {
			const file = hookFile(harness, home);
			const installed = ops[harness].installed(file);
			if (!installed && !existsSync(home)) continue;
			let state = installed ? "hook installed" : "no hook";
			if (installed && harness === "codex") {
				const trust = trusted(join(home, "config.toml"), file);
				if (trust === true) state = "hook installed, trusted";
				else if (trust === false)
					state = "hook installed, not trusted yet: run /hooks in Codex";
			}
			rows.push([
				harnessLabel(HARNESS_NAME[harness]),
				displayHome(home, deps.homeDir),
				state,
			]);
		}
	}
	const cursorHome = dirname(CURSOR_HOOK_FILE);
	const cursorInstalled = (
		deps.cursorHookInstalledImpl ?? cursorAutoSyncHookInstalled
	)();
	if (cursorInstalled || existsSync(cursorHome)) {
		rows.push([
			harnessLabel(CURSOR_HARNESS_NAME),
			displayHome(cursorHome, deps.homeDir ?? homedir()),
			cursorInstalled ? "hook installed" : "no hook",
		]);
	}
	const antigravityConfig = dirname(antigravityHookFile());
	const antigravityInstalled = (
		deps.antigravityHookInstalledImpl ?? antigravityAutoSyncHookInstalled
	)();
	if (antigravityInstalled || existsSync(antigravityConfig)) {
		rows.push([
			harnessLabel(ANTIGRAVITY_HARNESS_NAME),
			displayHome(antigravityConfig, deps.homeDir ?? homedir()),
			antigravityInstalled ? "hook installed" : "no hook",
		]);
	}
	if (rows.length === 0) {
		lines.push("No harness folders found on this machine.");
		return lines;
	}
	const width = (i: number) => Math.max(...rows.map((row) => row[i].length));
	for (const [label, folder, state] of rows) {
		lines.push(
			`${label.padEnd(width(0))}  ${folder.padEnd(width(1))}  ${state}`,
		);
	}
	return lines;
}

/**
 * Everything an interactive sync does about auto-sync, after it publishes.
 *
 * One step with three inputs, because the stack's answer is what decides which
 * of them applies (#103): a stack that has decided is reconciled and never
 * asked again, and only a stack nobody has decided for reaches the ask. The ask
 * asked once and persisted is #62's rule, and the switch now outranks it -
 * re-asking an owner who already answered on the web is asking them twice.
 *
 * Returns true when it ASKED, so the caller knows to hold the connect upsell
 * back to a later sync (at most one ask per sync, #62).
 */
export async function settleAutoSync(
	permission: AutoSyncPermission | null,
	deps: EnableDeps = {},
): Promise<boolean> {
	if (permission !== null) {
		const result = await reconcileAutoSync(permission, deps);
		if (result === null) return false;
		if (result.ok) p.log.success(result.message);
		else p.log.warn(result.message);
		return false;
	}
	return offerAutoSyncOptIn(deps);
}

/**
 * The post-sync ask. Returns true when it asked (so the caller skips the
 * connect upsell this sync), false when it had nothing to ask.
 *
 * The hint names the harnesses this machine actually runs (#101): a Codex-only
 * user is told "when a Codex session starts", not a Claude Code sentence that
 * describes nothing they do.
 */
export async function offerAutoSyncOptIn(
	deps: EnableDeps = {},
): Promise<boolean> {
	if (getSettings(deps.settingsFile).autoSyncNeverAskAgain === true)
		return false;

	const detected = await (deps.detectedImpl ?? detectedAdapters)();
	if (detected.length === 0) return false;

	const names = new Set(detected.map((adapter) => adapter.name));
	const answer = await p.select({
		message: "Keep this stack fresh automatically every 6 hours?",
		options: [
			{
				value: "enable",
				label: "Enable",
				hint: `a silent sync at most every 6 hours when ${withArticle(harnessListLabel(detected))} ${names.has(CURSOR_HARNESS_NAME) ? "session is active" : "session starts"}`,
			},
			{
				value: "later",
				label: "Maybe later",
				hint: "ask again after your next manual sync",
			},
			{
				value: "never",
				label: "Never ask again",
				hint: "you can still enable it with sync --auto on",
			},
		],
		initialValue: "enable",
	});

	if (p.isCancel(answer)) return true;

	if (answer === "enable") {
		// The set is reused, not re-detected: the user answered the hint they saw.
		const result = await enableAutoSync(DEFAULT_FREQUENCY_HOURS, {
			...deps,
			detectedImpl: async () => detected,
		});
		if (result.ok) {
			p.log.success(result.message);
		} else {
			p.log.error(result.message);
		}
		return true;
	}

	if (answer === "never") {
		saveSettings({ autoSyncNeverAskAgain: true }, deps.settingsFile);
	}
	p.log.message(
		`If you change your mind: ${limeBold("npx @use-aistack/cli@latest sync --auto on")} ${dim(
			"(and --auto off to revoke)",
		)}`,
	);
	return true;
}
