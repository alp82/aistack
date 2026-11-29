// Deleting local harness history must not erase or shrink published days.
//
// A synthetic history on disk, read by the real Claude Code and Codex scanners:
// publish it, delete half the transcripts, sync again. The second sync must say
// which days lost published sessions (`partialHarnesses`), so the server keeps
// what it holds there, and must say nothing on a day whose sessions are all
// still on disk, so a real correction still replaces.

import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	dayFingerprint,
	MEASURED_DAYS_V1,
	type MeasuredWireDay,
} from "@aistack/workflow-rules";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createAggregate as createClaudeAggregate } from "../harness/claude/analyzer.js";
import { assistant } from "../harness/claude/fixtures.js";
import { scan as scanClaude } from "../harness/claude/scan.js";
import { createAggregate as createCodexAggregate } from "../harness/codex/analyzer.js";
import { scan as scanCodex } from "../harness/codex/scan.js";
import type { SyncConfig } from "../harness/shared/allowlist.js";
import { BUILTIN_TOOLS, EMPTY_OPT_INS } from "../harness/shared/allowlist.js";
import type { HarnessAdapter } from "../harness/types.js";
import type { DayManifest } from "../usage/diff.js";
import { type StageDeps, stageSync } from "./stage.js";

const NOW = Date.parse("2026-07-30T12:00:00.000Z");
const D1 = "2026-07-20";
const D2 = "2026-07-21";

const CONFIG: SyncConfig = {
	allowlist: { mcpServers: [], skills: [], subagents: [], slashCommands: [] },
	publishCost: true,
	publishWorkflow: false,
	optIns: EMPTY_OPT_INS,
	reviewKeptPrivate: true,
	stack: { name: "Stack", slug: "stack" },
	autoSync: null,
};

let home: string;
let claudeRoot: string;
let codexRoot: string;
let ledgerFile: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "aistack-deleted-history-"));
	claudeRoot = join(home, "claude", "projects");
	codexRoot = join(home, "codex", "sessions");
	ledgerFile = join(home, "ledger.json");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function write(path: string, records: unknown[]): string {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
	utimesSync(path, NOW / 1000, NOW / 1000);
	return path;
}

/** One Claude Code session: one response of `input` tokens per timestamp. */
function claudeSession(id: string, stamps: string[], input = 1_000): string {
	return write(
		join(claudeRoot, "-home-u-project", `${id}.jsonl`),
		stamps.map((timestamp) =>
			assistant({
				sessionId: id,
				timestamp,
				usage: { input_tokens: input, output_tokens: 10 },
			}),
		),
	);
}

/** One Codex rollout: a turn of `output` tokens a minute after its start. */
function codexSession(id: string, start: string, output = 500): string {
	const turn = new Date(Date.parse(start) + 60_000).toISOString();
	return write(join(codexRoot, "2026", "07", `rollout-${id}.jsonl`), [
		{
			timestamp: start,
			type: "session_meta",
			payload: {
				id,
				cwd: "/home/u/project",
				cli_version: "0.146.0",
				originator: "codex-tui",
			},
		},
		{
			timestamp: turn,
			type: "turn_context",
			payload: { model: "gpt-5.5-codex" },
		},
		{
			timestamp: turn,
			type: "event_msg",
			payload: {
				type: "token_count",
				info: {
					last_token_usage: {
						input_tokens: 0,
						cached_input_tokens: 0,
						output_tokens: output,
					},
				},
			},
		},
	]);
}

const claudeOnDisk = (): HarnessAdapter => ({
	name: "claude-code",
	builtinTools: BUILTIN_TOOLS,
	detect: async () => true,
	async scan(options) {
		const aggregate = createClaudeAggregate();
		const stats = await scanClaude(aggregate, {
			roots: [claudeRoot],
			sinceMs: options.sinceMs,
		});
		return {
			aggregate,
			stats,
			workflow: aggregate.workflow.finish(),
			workflowLocal: aggregate.workflowLocal,
		};
	},
});

const codexOnDisk = (): HarnessAdapter => ({
	name: "codex",
	builtinTools: BUILTIN_TOOLS,
	detect: async () => true,
	async scan(options) {
		const aggregate = createCodexAggregate();
		const stats = await scanCodex(aggregate, {
			roots: [codexRoot],
			sinceMs: options.sinceMs,
			configFile: join(home, "missing.toml"),
		});
		return {
			aggregate,
			stats,
			workflow: aggregate.workflow.finish(),
			workflowLocal: aggregate.workflowLocal,
		};
	},
});

/** What the server would answer after storing `days` as sent. */
const manifestOf = (days: readonly MeasuredWireDay[]): DayManifest => ({
	retentionDays: 400,
	aggregateVersion: MEASURED_DAYS_V1,
	days: days.map((day) => ({
		date: day.date,
		fingerprint: dayFingerprint(day),
	})),
});

function deps(manifest: DayManifest | null): StageDeps {
	return {
		baseUrl: "https://aistack.test",
		now: () => NOW,
		getTokenImpl: () => "tok",
		getProjectWorkspaceIdImpl: () => "AAAAAAAAAAAAAAAAAAAAAA",
		loadConfigImpl: async () => ({ config: CONFIG, source: "fetched" }),
		adaptersImpl: () => [claudeOnDisk(), codexOnDisk()],
		gitRunnerImpl: () => null,
		fetchManifestImpl: async () => manifest,
		fetchPricesImpl: async () => null,
		sessionLedgerFile: ledgerFile,
	};
}

/** Stage, "publish", and acknowledge, the way `sync` does after a 200. */
async function publish(manifest: DayManifest | null) {
	const staged = await stageSync(deps(manifest));
	const days = staged.body.measuredDays?.days ?? [];
	staged.acknowledgePublish?.();
	return { staged, days, byDate: new Map(days.map((day) => [day.date, day])) };
}

const harnessOf = (day: MeasuredWireDay | undefined, harness: string) =>
	day?.usage?.harnesses.find((h) => h.harness === harness);
const tokensOf = (day: MeasuredWireDay | undefined, harness: string) =>
	harnessOf(day, harness)?.models.reduce(
		(sum, m) =>
			sum +
			m.tokens.input +
			m.tokens.output +
			m.tokens.cacheRead +
			m.tokens.cacheWrite,
		0,
	) ?? 0;

test("deleting half the transcripts marks the days that lost published sessions, per harness", async () => {
	claudeSession("s1", [`${D1}T09:00:00.000Z`]);
	const s2 = claudeSession("s2", [`${D1}T10:00:00.000Z`]);
	const s3 = claudeSession("s3", [
		`${D1}T23:00:00.000Z`,
		`${D2}T01:00:00.000Z`,
	]);
	claudeSession("s4", [`${D2}T09:00:00.000Z`]);
	const c1 = codexSession(
		"019a0000-0000-7000-8000-000000000001",
		`${D1}T08:00:00.000Z`,
	);
	codexSession("019a0000-0000-7000-8000-000000000002", `${D2}T08:00:00.000Z`);

	const first = await publish(null);
	expect(first.days.map((d) => d.date)).toEqual([D1, D2]);
	expect(
		first.days.every((d) => !d.partialHarnesses && !d.clearedHarnesses),
	).toBe(true);
	expect(tokensOf(first.byDate.get(D1), "claude-code")).toBe(3 * 1_010);
	expect(tokensOf(first.byDate.get(D2), "claude-code")).toBe(2 * 1_010);

	// The cleanup: two of four Claude Code sessions and one of two Codex rollouts.
	rmSync(s2);
	rmSync(s3);
	rmSync(c1);

	const second = await publish(manifestOf(first.days));
	const d1 = second.byDate.get(D1);
	const d2 = second.byDate.get(D2);

	// What the local reading now holds: smaller days, and no Codex on D1 at all.
	expect(tokensOf(d1, "claude-code")).toBe(1_010);
	expect(tokensOf(d2, "claude-code")).toBe(1_010);
	expect(harnessOf(d1, "codex")).toBeUndefined();
	expect(harnessOf(d2, "codex")).toBeDefined();

	// What the wire says about it. Claude Code lost sessions on both days, so
	// the server keeps its stored reading there. Codex is absent from D1, which
	// the server already reads as not observed; on D2 every Codex session is
	// still on disk, so its reading is complete and replaces.
	expect(d1?.partialHarnesses).toEqual(["claude-code"]);
	expect(d2?.partialHarnesses).toEqual(["claude-code"]);
	expect(d1?.clearedHarnesses).toBeUndefined();
	expect(d2?.clearedHarnesses).toBeUndefined();
	expect(second.staged.body.measuredDays?.partial).toBeUndefined();

	// The markers persist: a later sync with the same files still protects both days.
	const third = await publish(manifestOf(second.days));
	for (const day of third.days)
		expect(day.partialHarnesses).toEqual(["claude-code"]);
});

test("a day whose transcripts are all gone is not sent, and its marker survives a later sync", async () => {
	const s1 = claudeSession("s1", [`${D1}T09:00:00.000Z`]);
	claudeSession("s2", [`${D2}T09:00:00.000Z`]);
	const first = await publish(null);
	rmSync(s1);
	const second = await publish(manifestOf(first.days));
	expect(second.days.map((d) => d.date)).toEqual([]);
	// A new session on the deleted day reaches the wire with Claude Code partial.
	claudeSession("s5", [`${D1}T15:00:00.000Z`]);
	const third = await publish(manifestOf(first.days));
	expect(third.byDate.get(D1)?.partialHarnesses).toEqual(["claude-code"]);
});

test("a correction over the same sessions carries no marker, so it replaces", async () => {
	claudeSession("s1", [`${D1}T09:00:00.000Z`], 7_000);
	claudeSession("s2", [`${D1}T10:00:00.000Z`], 7_000);
	const first = await publish(null);
	expect(tokensOf(first.byDate.get(D1), "claude-code")).toBe(2 * 7_010);

	// Same sessions, one seventh of the tokens: a dedupe or pricing fix.
	claudeSession("s1", [`${D1}T09:00:00.000Z`], 1_000);
	claudeSession("s2", [`${D1}T10:00:00.000Z`], 1_000);
	const second = await publish(manifestOf(first.days));
	const day = second.byDate.get(D1);
	expect(tokensOf(day, "claude-code")).toBe(2 * 1_010);
	expect(day?.partialHarnesses).toBeUndefined();
	expect(day?.clearedHarnesses).toBeUndefined();
});

test("an unchanged local day after a delete is not re-sent once the server names the reading", async () => {
	claudeSession("s1", [`${D1}T09:00:00.000Z`]);
	const s2 = claudeSession("s2", [`${D1}T10:00:00.000Z`]);
	const first = await publish(null);
	rmSync(s2);
	const second = await publish(manifestOf(first.days));
	expect(second.days.map((d) => d.date)).toEqual([D1]);
	// The server stores the merged day but its manifest names this reading.
	const third = await publish(manifestOf(second.days));
	expect(third.days).toEqual([]);
});
