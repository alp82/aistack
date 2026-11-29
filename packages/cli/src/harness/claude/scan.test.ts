import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	accountDays,
	expectAccountsSumToHarness,
	sessionsByAccount,
	testAccountId,
	tokensByAccount,
} from "../../usage/accounts.testkit.js";
import { createAggregate, finalize } from "./analyzer.js";
import { assistant } from "./fixtures.js";
import { scan, windowStartMs } from "./scan.js";

const NOW = Date.UTC(2026, 6, 25, 12, 0, 0); // 2026-07-25T12:00:00Z
const DAY = 86_400_000;

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "aistack-scan-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

/** Write a JSONL transcript and set its mtime, which the window filter reads. */
function writeTranscript(
	relPath: string,
	records: unknown[],
	mtimeMs = NOW,
): string {
	const full = join(root, relPath);
	mkdirSync(join(full, ".."), { recursive: true });
	writeFileSync(full, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
	const secs = mtimeMs / 1000;
	utimesSync(full, secs, secs);
	return full;
}

describe("windowStartMs", () => {
	it("opens the window at UTC midnight, `days-1` days back", () => {
		expect(new Date(windowStartMs(NOW, 30)).toISOString()).toBe(
			"2026-06-26T00:00:00.000Z",
		);
	});

	it("a 1-day window is today only", () => {
		expect(new Date(windowStartMs(NOW, 1)).toISOString()).toBe(
			"2026-07-25T00:00:00.000Z",
		);
	});
});

describe("scan", () => {
	it("walks nested subagent directories, not just the top level", () => {
		writeTranscript("proj-a/sess-1.jsonl", [assistant({})]);
		writeTranscript("proj-a/sess-1/subagents/sub-1.jsonl", [assistant({})]);
		const agg = createAggregate();
		return scan(agg, { roots: [root] }).then((stats) => {
			expect(stats.filesFound).toBe(2);
			expect(stats.filesRead).toBe(2);
			expect(agg.records).toBe(2);
		});
	});

	it("attributes records to the first path segment as the project", async () => {
		writeTranscript("proj-a/s.jsonl", [assistant({})]);
		writeTranscript("proj-b/s.jsonl", [assistant({})]);
		const agg = createAggregate();
		await scan(agg, { roots: [root] });
		expect(finalize(agg).projects).toBe(2);
	});

	it("keeps usage from flat history without counting transcript filenames as workspaces", async () => {
		writeTranscript("sess-a.jsonl", [assistant({})]);
		writeTranscript("sess-b.jsonl", [assistant({})]);
		const agg = createAggregate();
		await scan(agg, { roots: [root] });
		expect(agg.assistantRecords).toBe(2);
		expect(agg.projectDirs.size).toBe(0);
		expect(agg.usageDays.get("2026-07-20")?.projectDirs.size).toBe(0);
	});

	it("replaces the munged fallback when a transcript provides raw cwd", async () => {
		writeTranscript("-work-acme/s.jsonl", [
			assistant({ timestamp: "2026-07-19T12:00:00.000Z" }),
			assistant({ cwd: "/work/acme" }),
		]);
		const agg = createAggregate();
		await scan(agg, { roots: [root] });
		expect([...agg.projectDirs]).toEqual(["/work/acme"]);
		expect(agg.usageDays.get("2026-07-19")?.projectDirs).toEqual(
			new Set(["/work/acme"]),
		);
	});

	it("keeps each raw project workspace when cwd changes", async () => {
		writeTranscript("-work-acme/s.jsonl", [
			assistant({ cwd: "/work/acme-one" }),
			assistant({ cwd: "/work/acme-two" }),
		]);
		const agg = createAggregate();
		await scan(agg, { roots: [root] });
		expect([...agg.projectDirs].sort()).toEqual([
			"/work/acme-one",
			"/work/acme-two",
		]);
	});

	it("keeps fallback workspaces scoped to each source root across scan windows", async () => {
		const alpha = join(root, "alpha");
		const beta = join(root, "beta");
		writeTranscript("alpha/project/s.jsonl", [assistant({})]);
		writeTranscript(
			"beta/project/s.jsonl",
			[assistant({ cwd: "/work/other", timestamp: "2026-06-01T12:00:00Z" })],
			Date.parse("2026-06-01T12:00:00Z"),
		);
		const recent = createAggregate();
		const historical = createAggregate();
		await scan(recent, {
			roots: [alpha, beta],
			sinceMs: Date.parse("2026-07-01"),
		});
		await scan(historical, {
			roots: [alpha, beta],
			sinceMs: Date.parse("2026-05-01"),
		});
		expect(historical.usageDays.get("2026-07-20")?.projectDirs).toEqual(
			recent.usageDays.get("2026-07-20")?.projectDirs,
		);
	});

	it("splits usage by account folder, and the split sums to the merged day", async () => {
		const alpha = join(root, "alpha");
		const beta = join(root, "beta");
		const shared = [
			{
				...assistant({
					id: "m-shared",
					requestId: "r-shared",
					sessionId: "shared",
					usage: { input_tokens: 40, output_tokens: 4 },
				}),
				uuid: "u-shared",
			},
		];
		writeTranscript("alpha/project/personal.jsonl", [
			assistant({
				id: "m1",
				requestId: "r1",
				sessionId: "personal",
				usage: { input_tokens: 100, output_tokens: 10 },
			}),
			assistant({
				id: "m2",
				requestId: "r2",
				sessionId: "personal",
				model: "claude-sonnet-5",
				usage: {
					input_tokens: 5,
					output_tokens: 1,
					cache_read_input_tokens: 50,
				},
			}),
		]);
		writeTranscript("alpha/project/shared.jsonl", shared);
		// The same session copied into the second account folder.
		writeTranscript("beta/project/shared.jsonl", shared);
		writeTranscript("beta/project/work.jsonl", [
			assistant({
				id: "m3",
				requestId: "r3",
				sessionId: "work",
				usage: {
					input_tokens: 300,
					output_tokens: 30,
					cache_creation_input_tokens: 9,
				},
			}),
		]);
		const agg = createAggregate();
		await scan(agg, { roots: [alpha, beta] });
		const days = accountDays("claude-code", agg);
		expectAccountsSumToHarness(days);
		expect(sessionsByAccount(days)).toEqual({
			[testAccountId(alpha)]: 2,
			[testAccountId(beta)]: 1,
		});
		expect(tokensByAccount(days)).toEqual({
			[testAccountId(alpha)]: 210,
			[testAccountId(beta)]: 339,
		});
		// The merged harness totals are unchanged by the split.
		expect(finalize(agg).totalTokens).toBe(549);
		expect(finalize(agg).sessions).toBe(3);
	});

	it("skips a file whose mtime predates the window, without reading it", async () => {
		// This is what makes a narrow window cheaper rather than merely narrower.
		writeTranscript(
			"old/s.jsonl",
			[assistant({ timestamp: "2026-01-01T00:00:00.000Z" })],
			NOW - 90 * DAY,
		);
		writeTranscript("new/s.jsonl", [
			assistant({ timestamp: "2026-07-25T00:00:00.000Z" }),
		]);
		const agg = createAggregate();
		const stats = await scan(agg, {
			roots: [root],
			sinceMs: windowStartMs(NOW, 30),
		});
		expect(stats.filesFound).toBe(2);
		expect(stats.filesSkippedByMtime).toBe(1);
		expect(stats.filesRead).toBe(1);
		expect(agg.records).toBe(1);
	});

	it("still filters out-of-window records inside an in-window file", async () => {
		// A live file holds both old and new records; mtime only tells us the file
		// MIGHT contain in-window data.
		writeTranscript("live/s.jsonl", [
			assistant({
				timestamp: "2026-01-01T00:00:00.000Z",
				usage: { output_tokens: 500 },
			}),
			assistant({
				timestamp: "2026-07-25T00:00:00.000Z",
				usage: { output_tokens: 7 },
			}),
		]);
		const agg = createAggregate();
		await scan(agg, { roots: [root], sinceMs: windowStartMs(NOW, 30) });
		expect(agg.records).toBe(1);
		expect(finalize(agg).models[0].tokens.output).toBe(7);
	});

	it("drops a record with an unparseable timestamp when a window is set", async () => {
		writeTranscript("live/s.jsonl", [assistant({ timestamp: "garbage" })]);
		const agg = createAggregate();
		await scan(agg, { roots: [root], sinceMs: windowStartMs(NOW, 30) });
		expect(agg.records).toBe(0);
	});

	it("does not double-count a file reachable through two overlapping roots", async () => {
		// ~/.claude and ~/.config/claude can be symlinked together, and
		// CLAUDE_CONFIG_DIR can repeat a directory.
		writeTranscript("proj/s.jsonl", [
			assistant({ usage: { output_tokens: 100 } }),
		]);
		const agg = createAggregate();
		const stats = await scan(agg, { roots: [root, root] });
		expect(stats.filesFound).toBe(2);
		expect(stats.filesSkippedAsDuplicate).toBe(1);
		expect(agg.records).toBe(1);
		expect(finalize(agg).models[0].tokens.output).toBe(100);
	});

	it("counts a malformed line as a parse error and keeps going", async () => {
		const full = join(root, "proj/s.jsonl");
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(
			full,
			`${JSON.stringify(assistant({}))}\n{not json\n${JSON.stringify(assistant({}))}\n`,
		);
		const agg = createAggregate();
		await scan(agg, { roots: [root] });
		expect(agg.lines).toBe(3);
		expect(agg.parseErrors).toBe(1);
		expect(agg.records).toBe(2);
	});

	it("ignores non-jsonl files and a missing root", async () => {
		writeFileSync(join(root, "stats-cache.json"), "{}");
		const agg = createAggregate();
		const stats = await scan(agg, {
			roots: [root, join(root, "does-not-exist")],
		});
		expect(stats.filesFound).toBe(0);
		expect(agg.records).toBe(0);
	});

	it("reports progress on the caller's cadence without leaking paths", async () => {
		for (let i = 0; i < 41; i++) {
			writeTranscript(`proj/s-${i}.jsonl`, [assistant({})]);
		}
		const agg = createAggregate();
		const seen: number[] = [];
		await scan(agg, { roots: [root], onProgress: (n) => seen.push(n) });
		expect(seen).toEqual([20, 40]);
	});
});
