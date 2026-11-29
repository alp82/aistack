// opencode store discovery: `XDG_DATA_HOME` and `OPENCODE_DB` add a store and
// never hide the default one, and a message present in two stores counts once.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	accountDays,
	expectAccountsSumToHarness,
	sessionsByAccount,
	testAccountId,
	tokensByAccount,
} from "../../usage/accounts.testkit.js";
import { finalize } from "../shared/aggregate.js";
import { opencodeAdapter } from "./adapter.js";

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return { ...actual, homedir: vi.fn(actual.homedir) };
});

const NOW = Date.now();
const sinceMs = NOW - 29 * 86_400_000;

let home: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "aistack-opencode-discovery-"));
	vi.mocked(homedir).mockReturnValue(home);
	vi.stubEnv("XDG_DATA_HOME", "");
	vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
	vi.stubEnv("OPENCODE_DB", "");
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});

function store(file: string, messages: { id: string; output: number }[]) {
	mkdirSync(join(file, ".."), { recursive: true });
	const db = new DatabaseSync(file);
	db.exec(`
		create table migration (id text primary key, time_completed integer);
		create table session (id text primary key, parent_id text, version text,
			title text, summary_diffs text);
		create table message (id text primary key, session_id text,
			time_created integer, time_updated integer, data text);
		create table part (id text primary key, message_id text, session_id text,
			time_created integer, time_updated integer, data text);
		create table session_message (id text primary key, session_id text,
			type text, time_created integer, time_updated integer, data text, seq integer);
	`);
	db.prepare("insert into migration values (?, ?)").run(
		"20260622202450_simplify_session_input",
		NOW,
	);
	const ts = NOW - 86_400_000;
	for (const { id, output } of messages) {
		db.prepare("insert into message values (?, ?, ?, ?, ?)").run(
			id,
			"ses_1",
			ts,
			ts,
			JSON.stringify({
				role: "assistant",
				time: { created: ts, completed: ts + 1000 },
				modelID: "claude-opus-4-6",
				providerID: "anthropic",
				tokens: { input: 0, output, cache: { read: 0, write: 0 } },
			}),
		);
	}
	db.close();
}

async function output() {
	const result = await opencodeAdapter.scan({ sinceMs });
	return finalize(result.aggregate).models.reduce(
		(sum, m) => sum + m.tokens.output,
		0,
	);
}

const defaultStore = () =>
	join(home, ".local", "share", "opencode", "opencode.db");

describe("opencode store discovery", () => {
	test("XDG_DATA_HOME adds a store beside the default one", async () => {
		store(defaultStore(), [{ id: "msg_a", output: 100 }]);
		store(join(home, "work", "opencode", "opencode.db"), [
			{ id: "msg_b", output: 200 },
		]);
		vi.stubEnv("XDG_DATA_HOME", join(home, "work"));
		expect(await output()).toBe(300);
	});

	test("OPENCODE_DB adds a store beside the default one", async () => {
		store(defaultStore(), [{ id: "msg_a", output: 100 }]);
		store(join(home, "work.db"), [{ id: "msg_b", output: 200 }]);
		vi.stubEnv("OPENCODE_DB", join(home, "work.db"));
		expect(await output()).toBe(300);
	});

	test("a relative OPENCODE_DB resolves under the data home, as opencode does", async () => {
		store(join(home, ".local", "share", "opencode", "work.db"), [
			{ id: "msg_b", output: 200 },
		]);
		vi.stubEnv("OPENCODE_DB", "work.db");
		expect(await output()).toBe(200);
	});

	test("a store copied for a second account counts each message once", async () => {
		store(defaultStore(), [{ id: "msg_a", output: 100 }]);
		store(join(home, "work.db"), [
			{ id: "msg_a", output: 100 },
			{ id: "msg_b", output: 50 },
		]);
		vi.stubEnv("OPENCODE_DB", join(home, "work.db"));
		expect(await output()).toBe(150);
	});

	test("detect finds a relocated store when the default one is absent", async () => {
		store(join(home, "work.db"), [{ id: "msg_b", output: 200 }]);
		vi.stubEnv("OPENCODE_DB", join(home, "work.db"));
		expect(await opencodeAdapter.detect({ sinceMs })).toBe(true);
	});

	test("splits usage by store, and the split sums to the merged day", async () => {
		store(defaultStore(), [{ id: "msg_a", output: 100 }]);
		store(join(home, "work", "opencode", "opencode.db"), [
			{ id: "msg_a", output: 100 },
			{ id: "msg_b", output: 50 },
		]);
		vi.stubEnv("XDG_DATA_HOME", join(home, "work"));
		const result = await opencodeAdapter.scan({ sinceMs });
		const days = accountDays("opencode", result.aggregate);
		expectAccountsSumToHarness(days);
		const personal = testAccountId(join(home, ".local", "share", "opencode"));
		const work = testAccountId(join(home, "work", "opencode"));
		// The copied message and its session count once, under the store read first.
		expect(sessionsByAccount(days)).toEqual({ [personal]: 1 });
		expect(tokensByAccount(days)).toEqual({ [personal]: 100, [work]: 50 });
		expect(finalize(result.aggregate).totalTokens).toBe(150);
	});
});
