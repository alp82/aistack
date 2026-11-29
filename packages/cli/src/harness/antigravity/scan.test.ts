// The Antigravity I/O shell against REAL temp SQLite files. Each conversation
// is its own store, `<home>/conversations/<cascade id>.db`; every value in
// these stores is synthetic.

import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountDays } from "../../usage/accounts.testkit.js";
import { createAggregate } from "./analyzer.js";
import { MODEL, PROVIDER, writeConversation } from "./fixtures.js";
import { antigravityHomes, detectAntigravity, scan } from "./scan.js";

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return { ...actual, homedir: vi.fn(actual.homedir) };
});

const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);
const DAY = 86_400_000;
const SINCE = NOW - 29 * DAY;
const T0 = NOW - 2 * DAY;

let dir: string;
let home: string;
const savedGeminiDir = process.env.ANTIGRAVITY_GEMINI_DIR;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "aistack-antigravity-"));
	home = join(dir, "home", ".gemini", "antigravity-cli");
	mkdirSync(home, { recursive: true });
	vi.mocked(homedir).mockReturnValue(join(dir, "home"));
	delete process.env.ANTIGRAVITY_GEMINI_DIR;
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	if (savedGeminiDir === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
	else process.env.ANTIGRAVITY_GEMINI_DIR = savedGeminiDir;
});

const neonResponse = (
	idx: number,
	at: number,
	over: Partial<{
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		thinking: number;
		genIdx: number;
	}> = {},
) => ({
	idx,
	type: 15,
	createdMs: at,
	finishedMs: at + 4000,
	genIdx: over.genIdx ?? idx,
	usage: {
		model: MODEL.neon,
		input: over.input ?? 1000,
		output: over.output ?? 300,
		cacheRead: over.cacheRead ?? 5000,
		...(over.cacheWrite !== undefined ? { cacheWrite: over.cacheWrite } : {}),
		thinking: over.thinking ?? 100,
		response: (over.output ?? 300) - (over.thinking ?? 100),
		apiProvider: PROVIDER.googleGemini,
		messageId: `bot-${idx}`,
	},
});

const neonGen = (idx: number) => ({
	idx,
	model: MODEL.neon,
	responseModel: "gemini-3.6-flash",
});

async function run(roots = [home], sinceMs = SINCE) {
	const agg = createAggregate();
	const stats = await scan(agg, { sinceMs, roots });
	return { agg, stats, workflow: agg.workflow.finish() };
}

describe("scan", () => {
	it("counts every response step's tokens under the google: key", async () => {
		writeConversation(home, {
			cascadeId: "c1",
			workspace: "/work/project-one",
			steps: [
				{ idx: 0, type: 14, createdMs: T0 },
				neonResponse(1, T0 + 1000),
				neonResponse(2, T0 + 9000, { input: 50, cacheRead: 6300 }),
			],
			gens: [neonGen(1), neonGen(2)],
		});
		const { agg, stats } = await run();
		expect(stats.filesRead).toBe(1);
		expect(stats.filesUnreadable).toBe(0);
		const row = agg.byModel.get("google:gemini-3.6-flash");
		expect(row).toMatchObject({
			messages: 2,
			input: 1050,
			output: 600,
			cacheRead: 11300,
			cacheWriteUnsplit: 0,
			unpricedTokens: 0,
		});
		// 0.75 in, 3.75 out per million; cache reads at the table's read rate.
		expect(row?.costUSD).toBeGreaterThan(0);
		expect(agg.sessions).toEqual(new Set(["c1"]));
		expect(agg.mainTokens).toBe(1050 + 600 + 11300);
		expect(agg.sidechainTokens).toBe(0);
		expect(agg.projectDirs.size).toBe(1);
	});

	it("leaves a Claude model Antigravity serves through Vertex unpriced", async () => {
		writeConversation(home, {
			cascadeId: "c1",
			steps: [
				{
					idx: 1,
					type: 15,
					createdMs: T0,
					genIdx: 1,
					usage: {
						model: MODEL.opusHigh,
						input: 10,
						output: 20,
						apiProvider: PROVIDER.anthropicVertex,
					},
				},
			],
			gens: [
				{
					idx: 1,
					model: MODEL.opusHigh,
					responseModel: "claude-opus-4-8-high",
				},
			],
		});
		const { agg } = await run();
		expect(agg.byModel.get("google:claude-opus-4-8-high")).toMatchObject({
			input: 10,
			output: 20,
			costUSD: 0,
			unpricedTokens: 30,
		});
	});

	it("keys a model from a non-Google endpoint under antigravity:", async () => {
		writeConversation(home, {
			cascadeId: "c1",
			steps: [
				{
					idx: 1,
					type: 15,
					createdMs: T0,
					genIdx: 1,
					usage: { model: 9, input: 10, output: 20, apiProvider: 1 },
				},
			],
			gens: [{ idx: 1, model: 9, responseModel: "my-custom-model" }],
		});
		const { agg } = await run();
		expect([...agg.byModel.keys()]).toEqual(["antigravity:my-custom-model"]);
	});

	it("counts a checkpoint's own usage and names its model from the enum", async () => {
		writeConversation(home, {
			cascadeId: "c1",
			steps: [
				neonResponse(1, T0),
				// The checkpoint points at the NEXT response's gen row, whose
				// usage is not its own. Only the model enum ties it to a name.
				{
					idx: 2,
					type: 23,
					createdMs: T0 + 2000,
					genIdx: 2,
					usage: {
						model: MODEL.neon,
						input: 500_000,
						output: 4000,
						cacheRead: 10_000,
						apiProvider: PROVIDER.googleGemini,
					},
				},
				neonResponse(3, T0 + 5000, { genIdx: 2 }),
			],
			gens: [neonGen(1), neonGen(2)],
		});
		const { agg, workflow } = await run();
		expect(agg.byModel.get("google:gemini-3.6-flash")).toMatchObject({
			messages: 3,
			input: 502_000,
			output: 4600,
		});
		const day = workflow.days[0];
		expect(day?.context?.compactions).toBe(1);
	});

	it("names a model no gen row explains (unknown)", async () => {
		writeConversation(home, {
			cascadeId: "c1",
			steps: [
				{
					idx: 1,
					type: 15,
					createdMs: T0,
					usage: { model: 4242, input: 1, output: 1, apiProvider: 24 },
				},
			],
		});
		const { agg } = await run();
		expect([...agg.byModel.keys()]).toEqual(["(unknown)"]);
	});

	it("skips responses before the window", async () => {
		writeConversation(home, {
			cascadeId: "c1",
			steps: [neonResponse(1, SINCE - 1000), neonResponse(2, T0)],
			gens: [neonGen(1), neonGen(2)],
		});
		const { agg } = await run();
		expect(agg.byModel.get("google:gemini-3.6-flash")?.messages).toBe(1);
	});

	it("counts a subagent conversation as subagent tokens", async () => {
		writeConversation(home, {
			cascadeId: "parent",
			steps: [neonResponse(1, T0)],
			gens: [neonGen(1)],
		});
		writeConversation(home, {
			cascadeId: "child",
			parentId: "parent",
			steps: [neonResponse(1, T0 + 1000)],
			gens: [neonGen(1)],
		});
		const { agg } = await run();
		expect(agg.sessions).toEqual(new Set(["parent", "child"]));
		expect(agg.mainTokens).toBe(6300);
		expect(agg.sidechainTokens).toBe(6300);
	});

	it("counts a conversation copied into a second home once", async () => {
		const conversation = {
			cascadeId: "c1",
			steps: [neonResponse(1, T0)],
			gens: [neonGen(1)],
		};
		writeConversation(home, conversation);
		const backup = join(dir, "home", ".gemini", "antigravity-backup");
		writeConversation(backup, conversation);
		const { agg, stats } = await run([home, backup]);
		expect(stats.filesRead).toBe(2);
		expect(agg.byModel.get("google:gemini-3.6-flash")?.messages).toBe(1);
	});

	it("records one account: every signed-in account shares one folder", async () => {
		writeConversation(home, {
			cascadeId: "c1",
			steps: [neonResponse(1, T0)],
			gens: [neonGen(1)],
		});
		const backup = join(dir, "home", ".gemini", "antigravity-backup");
		writeConversation(backup, {
			cascadeId: "c2",
			steps: [neonResponse(1, T0 + 60_000)],
			gens: [neonGen(1)],
		});
		const { agg } = await run([home, backup]);
		const days = accountDays("antigravity", agg);
		expect(days.size).toBeGreaterThan(0);
		for (const day of days.values()) expect(day).not.toHaveProperty("accounts");
	});

	it("counts built-in tool steps and keeps their arguments local", async () => {
		writeConversation(home, {
			cascadeId: "c1",
			workspace: "/work/secret-project",
			steps: [
				{ idx: 0, type: 14, createdMs: T0 },
				neonResponse(1, T0 + 100),
				{
					idx: 2,
					type: 132,
					createdMs: T0 + 200,
					tool: {
						name: "read_file",
						args: { Path: "/work/secret-project/a.ts" },
					},
				},
				{
					idx: 3,
					type: 132,
					createdMs: T0 + 300,
					tool: {
						name: "run_command",
						args: { CommandLine: "pnpm test --secret-flag" },
					},
				},
				{
					idx: 4,
					type: 132,
					createdMs: T0 + 400,
					tool: { name: "ask_question" },
				},
			],
			gens: [neonGen(1)],
		});
		const { agg, workflow } = await run();
		expect(agg.toolCalls.get("read_file")).toBe(1);
		expect(agg.toolCalls.get("run_command")).toBe(1);
		expect(agg.toolCalls.get("ask_question")).toBe(1);
		const wire = JSON.stringify(workflow.days);
		expect(wire).not.toContain("secret");
		expect(wire).not.toContain("PRIVATE");
		expect(workflow.days[0]?.questions).toEqual({ turns: 2, asked: 1 });
	});

	it("counts a corrupt store as unreadable instead of throwing", async () => {
		const conversations = join(home, "conversations");
		mkdirSync(conversations, { recursive: true });
		writeFileSync(join(conversations, "broken.db"), "not a sqlite file");
		writeConversation(home, {
			cascadeId: "c1",
			steps: [neonResponse(1, T0)],
			gens: [neonGen(1)],
		});
		const { agg, stats } = await run();
		expect(stats.filesUnreadable).toBe(1);
		expect(stats.unreadableFiles[0]?.path).toBe("broken.db");
		expect(agg.byModel.get("google:gemini-3.6-flash")?.messages).toBe(1);
	});

	it("counts a malformed step blob as a parse error and keeps the rest", async () => {
		writeConversation(home, {
			cascadeId: "c1",
			steps: [
				{ idx: 1, type: 15, rawMetadata: Uint8Array.from([0x0a, 0x50, 1]) },
				neonResponse(2, T0),
			],
			gens: [neonGen(2)],
		});
		const { agg } = await run();
		expect(agg.parseErrors).toBe(1);
		expect(agg.byModel.get("google:gemini-3.6-flash")?.messages).toBe(1);
	});

	it("reports an encrypted conversation in the window as unreadable", async () => {
		const conversations = join(home, "conversations");
		mkdirSync(conversations, { recursive: true });
		const fresh = join(conversations, "fresh.pb");
		const stale = join(conversations, "stale.pb");
		writeFileSync(fresh, Uint8Array.from([0x37, 0x4c, 0x96, 0xb7]));
		writeFileSync(stale, Uint8Array.from([0x37, 0x4c, 0x96, 0xb7]));
		const old = new Date(SINCE - DAY);
		utimesSync(stale, old, old);
		const { stats } = await run();
		expect(stats.filesUnreadable).toBe(1);
		expect(stats.unreadableFiles).toEqual([
			{ path: "fresh.pb", reason: "encrypted" },
		]);
		expect(stats.filesSkippedByMtime).toBe(1);
	});

	it("dates an encrypted conversation by the conversation index, not its mtime", async () => {
		// An installer copied an old conversation into a new folder, so the
		// copy's mtime is fresh while the index says when it last changed.
		const ide = join(dir, "home", ".gemini", "antigravity-ide");
		mkdirSync(join(ide, "conversations"), { recursive: true });
		writeFileSync(
			join(ide, "conversations", "old-1.pb"),
			Uint8Array.from([0x37, 0x4c]),
		);
		writeFileSync(
			join(ide, "conversations", "new-2.pb"),
			Uint8Array.from([0x37, 0x4c]),
		);
		const index = new DatabaseSync(join(home, "conversation_summaries.db"));
		index.exec(
			"CREATE TABLE conversation_summaries (conversation_id text, title text, last_modified_time datetime NOT NULL, PRIMARY KEY (conversation_id))",
		);
		const row = index.prepare(
			"insert into conversation_summaries values (?, 'PRIVATE TITLE', ?)",
		);
		row.run("old-1", "2026-01-13 12:29:25.898367441+00:00");
		row.run("new-2", "2026-11-24 08:00:00.5+00:00");
		index.close();
		const { stats } = await run([home, ide]);
		expect(stats.filesSkippedByMtime).toBe(1);
		expect(stats.unreadableFiles).toEqual([
			{ path: "new-2.pb", reason: "encrypted" },
		]);
	});

	it("skips a store whose file predates the window", async () => {
		const file = writeConversation(home, {
			cascadeId: "c1",
			steps: [neonResponse(1, SINCE - 2 * DAY)],
			gens: [neonGen(1)],
		});
		const old = new Date(SINCE - DAY);
		utimesSync(file, old, old);
		const { agg, stats } = await run();
		expect(stats.filesSkippedByMtime).toBe(1);
		expect(agg.byModel.size).toBe(0);
	});
});

describe("antigravityHomes", () => {
	it("finds every antigravity folder under ~/.gemini and the configured one", async () => {
		const gemini = join(dir, "home", ".gemini");
		mkdirSync(join(gemini, "antigravity"), { recursive: true });
		mkdirSync(join(gemini, "antigravity-ide"), { recursive: true });
		mkdirSync(join(gemini, "config"), { recursive: true });
		const elsewhere = join(dir, "elsewhere");
		mkdirSync(join(elsewhere, "antigravity-cli"), { recursive: true });
		process.env.ANTIGRAVITY_GEMINI_DIR = elsewhere;
		const { homes, complete } = await antigravityHomes();
		expect(complete).toBe(true);
		expect(homes).toContain(join(gemini, "antigravity-cli"));
		expect(homes).toContain(join(gemini, "antigravity"));
		expect(homes).toContain(join(gemini, "antigravity-ide"));
		expect(homes).toContain(join(elsewhere, "antigravity-cli"));
		expect(homes).not.toContain(join(gemini, "config"));
	});
});

describe("detectAntigravity", () => {
	it("detects a store with steps written inside the window", async () => {
		writeConversation(home, {
			cascadeId: "c1",
			steps: [neonResponse(1, T0)],
			gens: [neonGen(1)],
		});
		expect(await detectAntigravity({ sinceMs: SINCE, roots: [home] })).toBe(
			true,
		);
	});

	it("ignores an empty store a bare start leaves behind", async () => {
		writeConversation(home, { cascadeId: "c1", steps: [] });
		expect(await detectAntigravity({ sinceMs: SINCE, roots: [home] })).toBe(
			false,
		);
	});

	it("ignores a store last written before the window", async () => {
		const file = writeConversation(home, {
			cascadeId: "c1",
			steps: [neonResponse(1, T0)],
			gens: [neonGen(1)],
		});
		const old = new Date(SINCE - DAY);
		utimesSync(file, old, old);
		expect(await detectAntigravity({ sinceMs: SINCE, roots: [home] })).toBe(
			false,
		);
	});

	it("finds the default home without roots", async () => {
		writeConversation(home, {
			cascadeId: "c1",
			steps: [neonResponse(1, T0)],
			gens: [neonGen(1)],
		});
		expect(await detectAntigravity({ sinceMs: SINCE })).toBe(true);
	});
});
