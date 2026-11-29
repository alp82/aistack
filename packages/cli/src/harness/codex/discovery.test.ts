// Codex account discovery: every CODEX_HOME a user keeps on this machine is
// scanned, whichever one the current shell points at, and a session copied
// between homes is counted once.

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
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
import { finalize } from "../shared/aggregate.js";
import { codexAdapter } from "./adapter.js";

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return { ...actual, homedir: vi.fn(actual.homedir) };
});

const sinceMs = Date.parse("2026-07-01T00:00:00Z");
const TS = "2026-07-20T12:00:00.000Z";
const META_TS = "2026-07-20T11:59:50.000Z";

let home: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "aistack-codex-discovery-"));
	vi.mocked(homedir).mockReturnValue(home);
	vi.stubEnv("CODEX_HOME", "");
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});

function rollout(codexHome: string, session: string, outputs: number[]): void {
	const dir = join(codexHome, "sessions", "2026", "07", "20");
	mkdirSync(dir, { recursive: true });
	const records = [
		{
			timestamp: META_TS,
			type: "session_meta",
			payload: { id: session, cli_version: "0.146.0", originator: "codex-tui" },
		},
		{
			timestamp: TS,
			type: "turn_context",
			payload: { model: "gpt-5.5-codex" },
		},
		...outputs.map((output) => ({
			timestamp: TS,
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
		})),
	];
	writeFileSync(
		join(dir, `rollout-2026-07-20T11-59-50-${session}.jsonl`),
		records.map((r) => JSON.stringify(r)).join("\n"),
	);
}

const A = "0198c5b0-aaaa-7bbb-8ccc-00000000000a";
const B = "0198c5b0-aaaa-7bbb-8ccc-00000000000b";

async function scanned() {
	const result = await codexAdapter.scan({ sinceMs });
	const usage = finalize(result.aggregate);
	return {
		output: usage.models.reduce((sum, m) => sum + m.tokens.output, 0),
		sessions: result.aggregate.sessions.size,
		mcp: [...result.aggregate.mcpServerCalls.keys()].sort(),
	};
}

describe("Codex account discovery", () => {
	test("a plain shell scans sibling Codex homes", async () => {
		rollout(join(home, ".codex"), A, [100]);
		rollout(join(home, ".codex-work"), B, [200]);
		expect(await scanned()).toMatchObject({ output: 300, sessions: 2 });
	});

	test("a shell pointed at one account still scans the default home", async () => {
		rollout(join(home, ".codex"), A, [100]);
		rollout(join(home, ".codex-work"), B, [200]);
		vi.stubEnv("CODEX_HOME", join(home, ".codex-work"));
		expect(await scanned()).toMatchObject({ output: 300, sessions: 2 });
	});

	test("an unconventional CODEX_HOME is scanned beside the default home", async () => {
		rollout(join(home, ".codex"), A, [100]);
		rollout(join(home, "work", "codex"), B, [200]);
		vi.stubEnv("CODEX_HOME", join(home, "work", "codex"));
		expect(await scanned()).toMatchObject({ output: 300, sessions: 2 });
	});

	test("an unconventional CODEX_HOME seen once is still read by a shell without it", async () => {
		rollout(join(home, ".codex"), A, [100]);
		rollout(join(home, "work", "codex"), B, [200]);
		vi.stubEnv("CODEX_HOME", join(home, "work", "codex"));
		await scanned();
		vi.stubEnv("CODEX_HOME", "");
		expect(await scanned()).toMatchObject({ output: 300, sessions: 2 });
	});

	test("a CODEX_HOME the default names already find is not remembered", async () => {
		rollout(join(home, ".codex-work"), B, [200]);
		vi.stubEnv("CODEX_HOME", join(home, ".codex-work"));
		await scanned();
		expect(
			existsSync(join(home, ".config", "aistack", "harness-homes.json")),
		).toBe(false);
	});

	test.each([".codex-team", ".codex_team", ".codex2"])(
		"discovers the %s home naming pattern",
		async (name) => {
			rollout(join(home, name), A, [100]);
			expect(await scanned()).toMatchObject({ output: 100, sessions: 1 });
		},
	);

	test("a session copied into a second home counts once, from its longest copy", async () => {
		// The copy in .codex-work kept appending after the home was cloned.
		rollout(join(home, ".codex"), A, [100]);
		rollout(join(home, ".codex-work"), A, [100, 50]);
		expect(await scanned()).toMatchObject({ output: 150, sessions: 1 });
	});

	test("detect finds an account even when the default home has no history", async () => {
		rollout(join(home, ".codex-work"), B, [200]);
		expect(await codexAdapter.detect({ sinceMs })).toBe(true);
	});

	test("configured MCP servers are read from every home", async () => {
		mkdirSync(join(home, ".codex"), { recursive: true });
		mkdirSync(join(home, ".codex-work"), { recursive: true });
		writeFileSync(
			join(home, ".codex", "config.toml"),
			'[mcp_servers.alpha]\ncommand = "a"\n',
		);
		writeFileSync(
			join(home, ".codex-work", "config.toml"),
			'[mcp_servers.beta]\ncommand = "b"\n',
		);
		rollout(join(home, ".codex"), A, [100]);
		expect((await scanned()).mcp).toEqual(["alpha", "beta"]);
	});

	test("splits usage by home, and the split sums to the merged day", async () => {
		const C = "0198c5b0-aaaa-7bbb-8ccc-00000000000c";
		rollout(join(home, ".codex"), A, [100]);
		rollout(join(home, ".codex-work"), B, [200, 7]);
		// Copied when the work home was set up, then kept appending there.
		rollout(join(home, ".codex"), C, [10]);
		rollout(join(home, ".codex-work"), C, [10, 5]);
		const result = await codexAdapter.scan({ sinceMs });
		const days = accountDays("codex", result.aggregate);
		expectAccountsSumToHarness(days);
		const personal = testAccountId(join(home, ".codex", "sessions"));
		const work = testAccountId(join(home, ".codex-work", "sessions"));
		// The copy counts once, under the home of its longest copy.
		expect(sessionsByAccount(days)).toEqual({ [personal]: 1, [work]: 2 });
		expect(tokensByAccount(days)).toEqual({ [personal]: 100, [work]: 222 });
		expect(finalize(result.aggregate).totalTokens).toBe(322);
	});
});
