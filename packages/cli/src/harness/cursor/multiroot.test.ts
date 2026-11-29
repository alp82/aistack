// One Cursor reading across every user data folder: each composer counts once
// even when a folder was copied, each folder keeps its own account and cache,
// and a folder that cannot be read marks the reading partial.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	accountDays,
	expectAccountsSumToHarness,
	sessionsByAccount,
	testAccountId,
	tokensByAccount,
} from "../../usage/accounts.testkit.js";
import { finalize } from "../shared/aggregate.js";
import { emptyScanStats } from "../shared/window.js";
import { loadCache } from "./cache.js";
import type { LocalSession } from "./evidence.js";
import { AT, session } from "./fixtures.js";
import type { LocalRead } from "./local.js";
import { type ScanOptions, scan } from "./scan.js";

let dir: string;
let reads: Record<string, LocalRead>;
let options: ScanOptions;
const personal = "/data/personal/User/workspaceStorage";
const work = "/data/work/User/workspaceStorage";

const local = (id: string, input: number): LocalSession => ({
	session: session({ id }),
	tokens: new Map([
		[
			"reply",
			{ input, inputSource: "context", output: 0, outputSource: "reported" },
		],
	]),
});
const read = (sessions: LocalSession[], complete = true): LocalRead => {
	const stats = emptyScanStats();
	stats.filesFound = sessions.length;
	stats.filesRead = sessions.length;
	return { sessions, complete, stats };
};

beforeEach(async () => {
	dir = await mkdtemp(path.join(tmpdir(), "cursor-multiroot-"));
	reads = {
		[personal]: read([local("personal-chat", 1000)]),
		[work]: read([local("work-chat", 300)]),
	};
	options = {
		roots: [personal, work],
		cachePath: (root) =>
			path.join(dir, `${root === personal ? "personal" : "work"}.json`),
		now: AT + 2000,
		sinceMs: AT - 86_400_000,
		readLocalImpl: async (root) => reads[root],
		accountImpl: async () => null,
	};
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

it("adds the usage of every Cursor folder into one reading", async () => {
	const reading = await scan(options);
	expect(reading.scanComplete).toBe(true);
	expect([...reading.aggregate.sessions].sort()).toEqual([
		"personal-chat",
		"work-chat",
	]);
	expect(finalize(reading.aggregate).totalTokens).toBe(1300);
	expect(reading.stats.filesRead).toBe(2);
	expect(reading.workflow.days[0].sessions).toBe(2);
});

it("counts a composer present in two folders once, from its fuller copy", async () => {
	const copy = local("personal-chat", 1000);
	copy.session.messages.push({
		...copy.session.messages[1],
		id: "reply-2",
		timestamp: new Date(AT + 1500).toISOString(),
	});
	copy.tokens.set("reply-2", {
		input: 50,
		inputSource: "context",
		output: 0,
		outputSource: "reported",
	});
	reads[work] = read([copy, local("work-chat", 300)]);
	const reading = await scan(options);
	expect(reading.aggregate.sessions.size).toBe(2);
	expect(reading.aggregate.distinctResponses).toBe(3);
	expect(finalize(reading.aggregate).totalTokens).toBe(1350);
});

it("marks the reading partial when one folder cannot be read, and keeps the other's usage", async () => {
	reads[work] = read([], false);
	const reading = await scan(options);
	expect(reading.scanComplete).toBe(false);
	expect(finalize(reading.aggregate).totalTokens).toBe(1000);
});

it("keeps one cache per folder, each holding its own sessions", async () => {
	await scan(options);
	expect(
		(await loadCache(path.join(dir, "personal.json"))).value.sessions,
	).toEqual(["personal-chat"]);
	expect((await loadCache(path.join(dir, "work.json"))).value.sessions).toEqual(
		["work-chat"],
	);
});

it("looks up each folder's own account", async () => {
	const accountImpl = vi.fn(async (_root: string) => null);
	options.accountImpl = accountImpl;
	await scan(options);
	expect(accountImpl.mock.calls.map(([root]) => root)).toEqual([
		personal,
		work,
	]);
});

it("splits usage by data folder, and the split sums to the merged day", async () => {
	// The personal chat was copied into the work folder, which kept the
	// fuller copy: the whole composer counts under the work folder.
	const copy = local("personal-chat", 1000);
	copy.session.messages.push({
		...copy.session.messages[1],
		id: "reply-2",
		timestamp: new Date(AT + 1500).toISOString(),
	});
	copy.tokens.set("reply-2", {
		input: 50,
		inputSource: "context",
		output: 0,
		outputSource: "reported",
	});
	reads[personal] = read([
		local("personal-chat", 1000),
		local("solo-chat", 70),
	]);
	reads[work] = read([copy, local("work-chat", 300)]);
	const reading = await scan(options);
	const days = accountDays("cursor", reading.aggregate);
	expectAccountsSumToHarness(days);
	expect(sessionsByAccount(days)).toEqual({
		[testAccountId(personal)]: 1,
		[testAccountId(work)]: 2,
	});
	expect(tokensByAccount(days)).toEqual({
		[testAccountId(personal)]: 70,
		[testAccountId(work)]: 1350,
	});
	expect(finalize(reading.aggregate).totalTokens).toBe(1420);
});
