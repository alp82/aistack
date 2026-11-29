// pi account discovery: an environment variable that relocates pi's data adds
// a home and never hides the default one, and a session copied between homes
// counts once.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { piAdapter } from "./adapter.js";

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return { ...actual, homedir: vi.fn(actual.homedir) };
});

const sinceMs = Date.parse("2026-07-01T00:00:00Z");
const TS = "2026-07-20T12:00:00.000Z";
const A = "019f8fe5-f4d5-744d-9b02-4a9bad77279d";
const B = "019f8fe6-a076-7626-b43c-68bb3b08976a";

let home: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "aistack-pi-discovery-"));
	vi.mocked(homedir).mockReturnValue(home);
	vi.stubEnv("PI_CODING_AGENT_DIR", "");
	vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", "");
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});

function session(sessions: string, id: string, inputs: number[]): void {
	const dir = join(sessions, "--home-u-project--");
	mkdirSync(dir, { recursive: true });
	const records = [
		{ type: "session", version: 3, id, timestamp: TS, cwd: "/home/u/project" },
		...inputs.map((input, index) => ({
			type: "message",
			id: `${id.slice(0, 8)}-${index}`,
			parentId: null,
			timestamp: TS,
			message: {
				role: "assistant",
				content: [],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-fable-5",
				usage: {
					input,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: input,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.parse(TS),
			},
		})),
	];
	writeFileSync(
		join(dir, `2026-07-20T12-00-00-000Z_${id}.jsonl`),
		`${records.map((r) => JSON.stringify(r)).join("\n")}\n`,
	);
}

async function input() {
	const result = await piAdapter.scan({ sinceMs });
	return finalize(result.aggregate).models.reduce(
		(sum, m) => sum + m.tokens.input,
		0,
	);
}

const defaultSessions = () => join(home, ".pi", "agent", "sessions");

describe("pi account discovery", () => {
	test("PI_CODING_AGENT_DIR adds a home beside the default one", async () => {
		session(defaultSessions(), A, [100]);
		session(join(home, "work-pi", "sessions"), B, [200]);
		vi.stubEnv("PI_CODING_AGENT_DIR", join(home, "work-pi"));
		expect(await input()).toBe(300);
	});

	test("PI_CODING_AGENT_SESSION_DIR adds a session folder beside the default one", async () => {
		session(defaultSessions(), A, [100]);
		session(join(home, "work-sessions"), B, [200]);
		vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(home, "work-sessions"));
		expect(await input()).toBe(300);
	});

	test("a session copied into a second home counts once", async () => {
		session(defaultSessions(), A, [100]);
		session(join(home, "work-pi", "sessions"), A, [100, 50]);
		vi.stubEnv("PI_CODING_AGENT_DIR", join(home, "work-pi"));
		expect(await input()).toBe(150);
	});

	test("detect finds a relocated home when the default one is empty", async () => {
		session(join(home, "work-pi", "sessions"), B, [200]);
		vi.stubEnv("PI_CODING_AGENT_DIR", join(home, "work-pi"));
		expect(await piAdapter.detect({ sinceMs })).toBe(true);
	});

	test("splits usage by home, and the split sums to the merged day", async () => {
		const C = "019f8fe7-0000-7000-8000-00000000000c";
		session(defaultSessions(), A, [100]);
		session(join(home, "work-pi", "sessions"), B, [200, 3]);
		// Copied into the work home, which kept appending: the copied entry
		// counts under the home read first, the new one under the work home.
		session(defaultSessions(), C, [10]);
		session(join(home, "work-pi", "sessions"), C, [10, 5]);
		vi.stubEnv("PI_CODING_AGENT_DIR", join(home, "work-pi"));
		const result = await piAdapter.scan({ sinceMs });
		const days = accountDays("pi", result.aggregate);
		expectAccountsSumToHarness(days);
		const personal = testAccountId(defaultSessions());
		const work = testAccountId(join(home, "work-pi", "sessions"));
		expect(sessionsByAccount(days)).toEqual({ [personal]: 2, [work]: 1 });
		expect(tokensByAccount(days)).toEqual({ [personal]: 110, [work]: 208 });
		expect(finalize(result.aggregate).totalTokens).toBe(318);
	});
});
