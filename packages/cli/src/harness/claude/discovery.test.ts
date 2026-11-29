import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	accountDays,
	expectAccountsSumToHarness,
	sessionsByAccount,
	testAccountId,
	tokensByAccount,
} from "../../usage/accounts.testkit.js";
import { claudeAdapter } from "./adapter.js";
import { createAggregate, finalize } from "./analyzer.js";
import { assistant } from "./fixtures.js";
import { scan } from "./scan.js";

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return { ...actual, homedir: vi.fn(actual.homedir) };
});

let home: string;
const sinceMs = Date.parse("2026-07-01T00:00:00Z");
beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "aistack-claude-discovery-")));
	vi.mocked(homedir).mockReturnValue(home);
	vi.stubEnv("CLAUDE_CONFIG_DIR", "");
	vi.stubEnv("CCS_DIR", "");
	vi.stubEnv("CCS_HOME", "");
	vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
	vi.stubEnv("XDG_DATA_HOME", join(home, ".local", "share"));
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});
function transcript(config: string, output: number) {
	const dir = join(config, "projects", "project");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "session.jsonl"),
		`${JSON.stringify(assistant({ usage: { output_tokens: output } }))}\n`,
	);
}
function total(result: Awaited<ReturnType<typeof claudeAdapter.scan>>) {
	return finalize(result.aggregate).models.reduce(
		(sum, model) => sum + model.tokens.output,
		0,
	);
}

describe("Claude account discovery", () => {
	test("sync scans sibling account histories without custom environment variables", async () => {
		transcript(join(home, ".claude"), 100);
		transcript(join(home, ".claude-work"), 200);
		expect(total(await claudeAdapter.scan({ sinceMs }))).toBe(300);
	});
	test("detect finds an account even when the default profile has no history", async () => {
		transcript(join(home, ".claude-secondary"), 200);
		expect(await claudeAdapter.detect({ sinceMs })).toBe(true);
	});
	test.each([".claude-team", ".claude_team", ".claude2"])(
		"discovers the %s profile naming pattern",
		async (name) => {
			transcript(join(home, name), 100);
			expect(total(await claudeAdapter.scan({ sinceMs }))).toBe(100);
		},
	);

	test("keeps distinct streamed records while folding their cumulative usage", async () => {
		for (const [profile, uuid, output] of [
			[".claude", "first", 100],
			[".claude-work", "second", 200],
		] as const) {
			const dir = join(home, profile, "projects", "project");
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, "session.jsonl"),
				`${JSON.stringify({
					...assistant({
						id: "same-response",
						requestId: "same-request",
						usage: { output_tokens: output },
						content: [{ type: "text", text: uuid }],
					}),
					uuid,
				})}\n`,
			);
		}
		const result = await claudeAdapter.scan({ sinceMs });
		expect(total(result)).toBe(200);
		expect(result.aggregate.textBlocks).toBe(2);
	});

	test("an account-specific environment adds to the other discovered accounts", async () => {
		transcript(join(home, ".claude"), 100);
		transcript(join(home, ".claude-personal"), 200);
		transcript(join(home, ".config", "claude-company"), 300);
		transcript(join(home, "custom-profile"), 400);
		vi.stubEnv(
			"CLAUDE_CONFIG_DIR",
			` ${join(home, "custom-profile")}, ${join(home, ".claude-personal")} `,
		);
		expect(total(await claudeAdapter.scan({ sinceMs }))).toBe(1_000);
	});
	test("discovers nested profiles and both current and legacy switcher layouts", async () => {
		transcript(join(home, ".claude", "profiles", "personal"), 10);
		transcript(join(home, ".claude-team", "accounts", "work"), 20);
		transcript(join(home, ".claude-swap-backup", "1-saved-account"), 30);
		transcript(
			join(home, ".claude-swap-backup", "sessions", "3-saved-account"),
			40,
		);
		transcript(
			join(
				home,
				".local",
				"share",
				"claude-swap",
				"sessions",
				"2-saved-account",
			),
			50,
		);
		expect(total(await claudeAdapter.scan({ sinceMs }))).toBe(150);
	});
	test("resolves aliased transcript roots without counting the same files twice", async () => {
		transcript(join(home, ".claude"), 100);
		symlinkSync(join(home, ".claude"), join(home, ".claude-alias"), "dir");
		const result = await claudeAdapter.scan({ sinceMs });
		expect(total(result)).toBe(100);
		expect(result.stats.filesRead).toBe(1);
	});
	test("ignores unrelated directories even when they contain a projects folder", async () => {
		transcript(join(home, "unrelated"), 100);
		expect(await claudeAdapter.detect({ sinceMs })).toBe(false);
		expect(total(await claudeAdapter.scan({ sinceMs }))).toBe(0);
	});
	test("an unreadable profile produces a partial reading even without readable history", async () => {
		symlinkSync(join(home, ".claude-loop"), join(home, ".claude-loop"), "dir");
		expect(await claudeAdapter.detect({ sinceMs })).toBe(true);
		expect((await claudeAdapter.scan({ sinceMs })).scanComplete).toBe(false);
	});
	test("counts copied records once for tokens, content blocks and workflow", async () => {
		const record = {
			...assistant({
				usage: { output_tokens: 100 },
				content: [{ type: "thinking", thinking: "private" }],
			}),
			uuid: "record-1",
		};
		const compaction = {
			type: "system",
			subtype: "compact_boundary",
			uuid: "record-2",
			sessionId: "sess-1",
			timestamp: "2026-07-20T12:01:00Z",
		};
		const records = `${JSON.stringify(record)}\n${JSON.stringify(compaction)}\n`;
		for (const profile of [
			".claude",
			".claude-swap-backup/sessions/1-profile",
		]) {
			const dir = join(home, profile, "projects", "project");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "session.jsonl"), records);
		}
		const baseline = createAggregate();
		await scan(baseline, {
			roots: [join(home, ".claude", "projects")],
			sinceMs,
		});
		const result = await claudeAdapter.scan({ sinceMs });
		expect(result.stats.filesRead).toBe(2);
		expect(total(result)).toBe(100);
		expect(result.aggregate.thinkingBlocks).toBe(baseline.thinkingBlocks);
		expect(result.workflow).toEqual(baseline.workflow.finish());
	});
});

function remembered(): Record<string, string[]> {
	const file = join(home, ".config", "aistack", "harness-homes.json");
	return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

describe("Claude folders set by a shell alias", () => {
	test("a CLAUDE_CONFIG_DIR folder is remembered and read by later syncs from any shell", async () => {
		transcript(join(home, ".claude"), 100);
		transcript(join(home, "work", "claude"), 200);
		transcript(join(home, "clients", "acme"), 400);
		vi.stubEnv(
			"CLAUDE_CONFIG_DIR",
			`${join(home, "work", "claude")}, ~/clients/acme`,
		);
		expect(total(await claudeAdapter.scan({ sinceMs }))).toBe(700);
		expect(remembered().claude).toEqual([
			join(home, "work", "claude"),
			join(home, "clients", "acme"),
		]);

		vi.stubEnv("CLAUDE_CONFIG_DIR", "");
		expect(total(await claudeAdapter.scan({ sinceMs }))).toBe(700);
		expect(await claudeAdapter.detect({ sinceMs })).toBe(true);
	});
	test("a folder the names already find is not remembered", async () => {
		transcript(join(home, ".claude-work"), 100);
		vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, ".claude-work"));
		expect(total(await claudeAdapter.scan({ sinceMs }))).toBe(100);
		expect(remembered().claude).toBeUndefined();
	});
	test("a remembered folder that was deleted is skipped without failing the reading", async () => {
		transcript(join(home, "gone"), 100);
		vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, "gone"));
		await claudeAdapter.scan({ sinceMs });
		vi.stubEnv("CLAUDE_CONFIG_DIR", "");
		rmSync(join(home, "gone"), { recursive: true });
		const result = await claudeAdapter.scan({ sinceMs });
		expect(total(result)).toBe(0);
		expect(result.scanComplete).toBe(true);
	});
	test("a session copied into a remembered folder and a named one counts once", async () => {
		const record = `${JSON.stringify({
			...assistant({ usage: { output_tokens: 100 } }),
			uuid: "record-1",
		})}\n`;
		for (const profile of [".claude", "work/claude"]) {
			const dir = join(home, profile, "projects", "project");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "session.jsonl"), record);
		}
		vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, "work", "claude"));
		await claudeAdapter.scan({ sinceMs });
		vi.stubEnv("CLAUDE_CONFIG_DIR", "");
		const result = await claudeAdapter.scan({ sinceMs });
		expect(result.stats.filesRead).toBe(2);
		expect(total(result)).toBe(100);
	});
});

describe("CCS and cc-switch accounts", () => {
	test("reads every CCS instance and shared context group", async () => {
		transcript(join(home, ".ccs", "instances", "work"), 10);
		transcript(join(home, ".ccs", "instances", "personal"), 20);
		transcript(join(home, ".ccs", "shared", "context-groups", "team"), 40);
		expect(total(await claudeAdapter.scan({ sinceMs }))).toBe(70);
		expect(await claudeAdapter.detect({ sinceMs })).toBe(true);
	});
	test("an instance linked to its shared context group counts once", async () => {
		const ccs = join(home, ".ccs");
		transcript(join(ccs, "shared", "context-groups", "default"), 100);
		mkdirSync(join(ccs, "instances", "a"), { recursive: true });
		mkdirSync(join(ccs, "instances", "b"), { recursive: true });
		const shared = join(ccs, "shared", "context-groups", "default", "projects");
		symlinkSync(shared, join(ccs, "instances", "a", "projects"), "dir");
		symlinkSync(shared, join(ccs, "instances", "b", "projects"), "dir");
		const result = await claudeAdapter.scan({ sinceMs });
		expect(total(result)).toBe(100);
		expect(result.stats.filesRead).toBe(1);
	});
	test("honors CCS_DIR and remembers it for syncs from other shells", async () => {
		transcript(join(home, "tools", "ccs", "instances", "work"), 100);
		vi.stubEnv("CCS_DIR", join(home, "tools", "ccs"));
		expect(total(await claudeAdapter.scan({ sinceMs }))).toBe(100);
		vi.stubEnv("CCS_DIR", "");
		expect(total(await claudeAdapter.scan({ sinceMs }))).toBe(100);
		expect(remembered().ccs).toEqual([join(home, "tools", "ccs")]);
	});
	test("honors CCS_HOME, which holds a .ccs folder", async () => {
		transcript(join(home, "alt", ".ccs", "instances", "work"), 100);
		vi.stubEnv("CCS_HOME", join(home, "alt"));
		expect(total(await claudeAdapter.scan({ sinceMs }))).toBe(100);
		vi.stubEnv("CCS_HOME", "");
		expect(total(await claudeAdapter.scan({ sinceMs }))).toBe(100);
	});
	test("reads cc-switch account folders", async () => {
		const accounts = join(home, ".cc-switch", "claude-accounts");
		transcript(
			join(accounts, "0123456789abcdef0123456789abcdef", "config"),
			30,
		);
		transcript(
			join(accounts, "fedcba9876543210fedcba9876543210", "config"),
			70,
		);
		expect(total(await claudeAdapter.scan({ sinceMs }))).toBe(100);
	});
});

describe("one opaque account per Claude folder", () => {
	function session(config: string, sessionId: string, output: number) {
		const dir = join(config, "projects", "project");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, `${sessionId}.jsonl`),
			`${JSON.stringify(assistant({ sessionId, usage: { output_tokens: output } }))}\n`,
		);
	}

	test("remembered, CCS and cc-switch folders each get their own id, and a shared context group is no account of its own", async () => {
		const ccs = join(home, ".ccs");
		const group = join(ccs, "shared", "context-groups", "default");
		session(group, "shared-session", 100);
		for (const instance of ["a", "b"]) {
			mkdirSync(join(ccs, "instances", instance), { recursive: true });
			symlinkSync(
				join(group, "projects"),
				join(ccs, "instances", instance, "projects"),
				"dir",
			);
		}
		session(join(ccs, "instances", "c"), "c-session", 30);
		const ccSwitch = join(
			home,
			".cc-switch",
			"claude-accounts",
			"0123456789abcdef0123456789abcdef",
			"config",
		);
		session(ccSwitch, "switch-session", 5);
		const remembered = join(home, "work", "claude");
		session(remembered, "work-session", 7);
		session(join(home, ".claude"), "default-session", 1);

		vi.stubEnv("CLAUDE_CONFIG_DIR", remembered);
		const first = accountDays(
			"claude-code",
			(await claudeAdapter.scan({ sinceMs })).aggregate,
		);
		// A later shell without the variable reads the remembered folder under the same id.
		vi.stubEnv("CLAUDE_CONFIG_DIR", "");
		const result = await claudeAdapter.scan({ sinceMs });
		const days = accountDays("claude-code", result.aggregate);
		expect(tokensByAccount(days)).toEqual(tokensByAccount(first));
		expectAccountsSumToHarness(days);
		const expected = {
			// The shared group's transcripts count once, under the first instance linked to it.
			[testAccountId(join(ccs, "instances", "a"))]: 100,
			[testAccountId(join(ccs, "instances", "c"))]: 30,
			[testAccountId(ccSwitch)]: 5,
			[testAccountId(remembered)]: 7,
			[testAccountId(join(home, ".claude"))]: 1,
		};
		expect(tokensByAccount(days)).toEqual(expected);
		expect(Object.keys(sessionsByAccount(days)).sort()).toEqual(
			Object.keys(expected).sort(),
		);
		expect(finalize(result.aggregate).totalTokens).toBe(143);
	});

	test("a context group no instance links to keeps its own id", async () => {
		const group = join(home, ".ccs", "shared", "context-groups", "team");
		session(group, "team-session", 40);
		session(join(home, ".ccs", "instances", "work"), "work-session", 10);
		const days = accountDays(
			"claude-code",
			(await claudeAdapter.scan({ sinceMs })).aggregate,
		);
		expectAccountsSumToHarness(days);
		expect(tokensByAccount(days)).toEqual({
			[testAccountId(group)]: 40,
			[testAccountId(join(home, ".ccs", "instances", "work"))]: 10,
		});
	});
});
