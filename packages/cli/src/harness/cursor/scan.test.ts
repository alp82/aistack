import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { layeredPricer, setActivePricer } from "@aistack/pricing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { detectMcpServers } from "../../mcp.js";
import { scanLocal } from "../../scanner.js";
import { buildUsageDays } from "../../usage/days.js";
import { countsTotal, finalize } from "../shared/aggregate.js";
import { BUNDLED_SYNC_CONFIG } from "../shared/allowlist.js";
import { buildPayload } from "../shared/payload.js";
import { emptyScanStats } from "../shared/window.js";
import { CURSOR_BUILTIN_TOOLS } from "./adapter.js";
import { loadCache } from "./cache.js";
import { AT, session } from "./fixtures.js";
import type { LocalRead } from "./local.js";
import { type ScanOptions, scan } from "./scan.js";

let dir: string;
let options: ScanOptions;
let local: LocalRead;
beforeEach(async () => {
	dir = await mkdtemp(path.join(tmpdir(), "cursor-scan-"));
	local = {
		sessions: [
			{
				session: session(),
				tokens: new Map([
					[
						"reply",
						{
							input: 1000,
							inputSource: "context",
							output: 0,
							outputSource: "reported",
						},
					],
				]),
			},
		],
		complete: true,
		stats: emptyScanStats(),
	};
	options = {
		root: path.join(dir, "root"),
		cachePath: path.join(dir, "cache.json"),
		now: AT + 2000,
		sinceMs: AT - 86_400_000,
		readLocalImpl: async () => local,
		accountImpl: async () => null,
	};
});
afterEach(async () => {
	setActivePricer(null);
	await rm(dir, { recursive: true, force: true });
});
const event = (overrides: Record<string, unknown> = {}) => ({
	id: "event-1",
	conversationId: "local-session",
	timestamp: AT + 1000,
	model: "claude-sonnet-4-6",
	tokenUsage: { inputTokens: 800, outputTokens: 0 },
	...overrides,
});
const fetcher = (events: unknown[]) =>
	vi.fn<typeof fetch>().mockImplementation(async () =>
		Response.json({
			usageEventsDisplay: events,
			totalUsageEventsCount: events.length,
		}),
	);
const total = async () => finalize((await scan(options)).aggregate).totalTokens;

// This full-size regression takes over five seconds on the shared CI runner.
it("scans a 308140-message Cursor session after account refresh fails without overflowing", async () => {
	const count = 308_140;
	const source = local.sessions[0];
	source.session.messages = Array.from({ length: count }, (_, i) => ({
		...source.session.messages[1],
		id: `reply-${i}`,
	}));
	source.tokens = new Map();
	local.complete = false;
	options.accountImpl = async () => ({ scope: "account-a", cookie: "cookie" });
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockResolvedValue(Response.json({ error: "unavailable" }));
	options.fetchImpl = fetch;
	const reading = await scan(options);
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(reading.scanComplete).toBe(false);
	expect(reading.aggregate.sessions.size).toBe(1);
	expect(reading.aggregate.distinctResponses).toBe(count);
	expect(finalize(reading.aggregate).totalTokens).toBe(count * 2);
	expect(reading.workflow.days[0].sessions).toBe(1);
}, 30_000);

it("publishes useful local-only counts then replaces them with matched API usage through shared days", async () => {
	expect(await total()).toBe(1000);
	options.accountImpl = async () => ({
		scope: "account-a",
		cookie: "not-persisted",
	});
	options.fetchImpl = fetcher([
		event(),
		event({ id: "other", conversationId: "unmatched" }),
		event({ id: "cloud", cloudAgentId: "cloud" }),
	]);
	const reading = await scan(options);
	expect(reading.scanComplete).toBe(true);
	expect(finalize(reading.aggregate).totalTokens).toBe(800);
	const days = buildUsageDays({
		aggregate: reading.aggregate,
		harness: "cursor",
		publishCost: false,
		projectWorkspaceId: () => "AAAAAAAAAAAAAAAAAAAAAA",
	});
	expect(days.size).toBe(1);
	const wire = JSON.stringify([...days.values()]);
	expect(wire).toContain('"harness":"cursor"');
	expect(wire).not.toContain("/synthetic");
	expect(wire).not.toContain('"usd"');
	const stored = await readFile(path.join(dir, "cache.json"), "utf8");
	expect(stored).not.toContain("not-persisted");
	expect(stored).not.toContain("abcdefgh");
});
it("preserves complete enrichment on a later-page failure and on missing login", async () => {
	options.accountImpl = async () => ({ scope: "account-a", cookie: "cookie" });
	options.fetchImpl = fetcher([event()]);
	expect(await total()).toBe(800);
	options.now = AT + 600_000;
	const page = Array.from({ length: 1000 }, (_, i) =>
		event({ id: String(i), tokenUsage: { inputTokens: 1 } }),
	);
	options.fetchImpl = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(
			Response.json({ usageEventsDisplay: page, totalUsageEventsCount: 1001 }),
		)
		.mockResolvedValueOnce(new Response(null, { status: 401 }));
	expect(await total()).toBe(800);
	options.accountImpl = async () => null;
	expect(await total()).toBe(800);
});
it("does not reuse another account's enrichment and keeps ID-less multiplicity across repeated refreshes", async () => {
	options.accountImpl = async () => ({ scope: "account-a", cookie: "cookie" });
	options.fetchImpl = fetcher([
		event({ id: undefined }),
		event({ id: undefined }),
	]);
	expect(await total()).toBe(1600);
	options.now = AT + 600_000;
	expect(await total()).toBe(1600);
	options.accountImpl = async () => ({
		scope: "account-b",
		cookie: "different",
	});
	options.fetchImpl = vi
		.fn<typeof fetch>()
		.mockRejectedValue(new Error("offline"));
	expect(await total()).toBe(1000);
});
it("keeps a temporarily missing source unsafe on repeated scans and never commits the partial cache", async () => {
	await scan(options);
	local.sessions = [];
	expect((await scan(options)).scanComplete).toBe(false);
	expect((await scan(options)).scanComplete).toBe(false);
	expect(
		(await loadCache(path.join(dir, "cache.json"))).value.sessions,
	).toEqual(["local-session"]);
});
it("withholds replacement when a retained source or cache is malformed", async () => {
	local.complete = false;
	expect((await scan(options)).scanComplete).toBe(false);
	local.complete = true;
	await writeFile(path.join(dir, "cache.json"), "broken cache");
	expect((await scan(options)).scanComplete).toBe(false);
});
it("returns both UTC dates when a refreshed native event moves to the next day", async () => {
	const old = Date.UTC(2026, 8, 9, 23, 59);
	options.sinceMs = Date.UTC(2026, 8, 9);
	options.accountImpl = async () => ({ scope: "account-a", cookie: "cookie" });
	options.fetchImpl = fetcher([event({ timestamp: old })]);
	await scan(options);
	options.now = AT + 600_000;
	options.fetchImpl = fetcher([event({ timestamp: AT })]);
	const reading = await scan(options);
	expect(
		[...(reading.sessionDates?.get("local-session") ?? [])].sort(),
	).toEqual(["2026-09-09", "2026-09-10"]);
	expect(reading.aggregate.usageDays.has("2026-09-09")).toBe(false);
});
it("attributes two equal-timestamp conversations separately", async () => {
	local.sessions.push({
		...local.sessions[0],
		session: session({ id: "second" }),
	});
	options.accountImpl = async () => ({ scope: "account-a", cookie: "cookie" });
	options.fetchImpl = fetcher([
		event(),
		event({ id: "event-2", conversationId: "second" }),
	]);
	const reading = await scan(options);
	expect(reading.aggregate.sessions.size).toBe(2);
	expect(countsTotal([...reading.aggregate.byModel.values()][0])).toBe(1600);
});

it("preserves copied native response prefixes once while counting newly performed child activity", async () => {
	const parent = session();
	parent.messages[1].identityOrigin = "composer-native";
	const child = session({
		id: "child",
		messages: [
			...parent.messages,
			{
				...parent.messages[1],
				id: "child-new",
				isSidechain: true,
				contentLength: 8,
			},
		],
	});
	local.sessions = [
		{ session: parent, tokens: new Map() },
		{ session: child, tokens: new Map() },
	];
	const reading = await scan(options);
	expect(reading.aggregate.distinctResponses).toBe(2);
	expect(finalize(reading.aggregate).totalTokens).toBe(6);
	expect(reading.aggregate.sidechainTokens).toBe(2);
});
it("does not replace usable local counts with a billing-only account event", async () => {
	options.accountImpl = async () => ({ scope: "account", cookie: "cookie" });
	options.fetchImpl = fetcher([event({ tokenUsage: { totalCents: 5 } })]);
	expect(await total()).toBe(1000);
});
it("retains untimed model inventory without inventing a dated usage row", async () => {
	local.sessions[0].session.createdAtSource = "epoch-unknown";
	local.sessions[0].session.messages = local.sessions[0].session.messages.map(
		(m) => ({ ...m, timestampSource: "unknown" }),
	);
	const reading = await scan(options);
	expect(reading.aggregate.usageDays.size).toBe(0);
	expect(reading.aggregate.byModel.has("claude-sonnet-4-6")).toBe(true);
	expect(finalize(reading.aggregate).totalTokens).toBe(0);
});

it("projects tools, questions and API routing through shared workflow while keeping accumulated Context absent", async () => {
	const reply = local.sessions[0].session.messages[1];
	reply.toolCalls = [
		{ id: "read", name: "read_file_v2" },
		{ id: "edit", name: "search_replace" },
		{
			id: "test",
			name: "run_terminal_cmd",
			params: { command: "pnpm test" },
		},
		{ id: "search", name: "web_search" },
		{ id: "ask", name: "ask_question" },
		{
			id: "skill",
			name: "skill",
			params: { skill: "code-review" },
		},
		{ id: "mcp", name: "mcp__context7__query_docs" },
	];
	options.accountImpl = async () => ({ scope: "account", cookie: "cookie" });
	options.fetchImpl = fetcher([event()]);
	const reading = await scan(options);
	const day = reading.workflow.days[0];
	expect(day.sessions).toBe(1);
	expect(day.startHours).toEqual([{ hourUtc: 12, sessions: 1 }]);
	expect(day.questions).toEqual({ asked: 1, turns: 1 });
	expect(day.webSearches).toBe(1);
	expect(day.routing).toEqual({
		main: [{ model: "claude-sonnet-4-6", tokens: 800 }],
		subagents: [],
	});
	expect(day.phase?.phaseEvents).toEqual({
		scout: 2,
		build: 1,
		verify: 2,
		handoff: 1,
		unknown: 1,
	});
	expect(day.activity.reduce((sum, cell) => sum + cell.events, 0)).toBe(7);
	for (const field of ["context", "turnDurations", "thinking", "effort"])
		expect(day).not.toHaveProperty(field);
	expect(reading.workflowLocal.projectWorkspaces).toEqual(
		new Set(["/synthetic/project"]),
	);
	expect(reading.workflowLocal.activeProjectDays.get("2026-09-10")).toEqual(
		new Set(["/synthetic/project"]),
	);
	expect(reading.aggregate.skillCalls.get("code-review")).toBe(1);
	expect(reading.aggregate.mcpServerCalls.get("context7")).toBe(1);
	expect(reading.aggregate.toolCalls.get("search_replace")).toBe(1);
	expect(JSON.stringify(reading.workflow)).not.toMatch(
		/synthetic|pnpm test|local-session|abcdefgh|query_docs/,
	);
});

it("deduplicates inherited native messages and tools and uses demonstrated sidechain parent references", async () => {
	const parent = session();
	for (const message of parent.messages)
		message.identityOrigin = "composer-native";
	parent.messages[1].toolCalls = [
		{
			id: "native-tool",
			identityOrigin: "source-native",
			name: "read_file",
		},
	];
	const child = session({
		id: "child",
		messages: [
			...parent.messages,
			{
				...parent.messages[1],
				id: "new-child",
				parentMessageId: "reply",
				isSidechain: true,
				toolCalls: [
					...parent.messages[1].toolCalls,
					{
						id: "new-tool",
						identityOrigin: "source-native",
						name: "edit_file",
					},
				],
			},
		],
	});
	local.sessions = [
		{ session: parent, tokens: new Map() },
		{ session: child, tokens: new Map() },
	];
	const reading = await scan(options);
	const day = reading.workflow.days[0];
	expect(day.delegation).toEqual({
		mainToolCalls: 1,
		subagentToolCalls: 1,
		widestFanOut: 1,
		mostSubagents: 1,
	});
	expect(day.routing?.main[0].tokens).toBe(4);
	expect(day.routing?.subagents[0].tokens).toBe(2);
	expect(day.questions?.turns).toBe(2);
	expect(reading.aggregate.toolCalls.get("read_file")).toBe(1);
});

it("skips Cursor workflow extraction with consent off while retaining observed inventory and usage", async () => {
	options.publishWorkflow = false;
	local.sessions[0].session.messages[1].toolCalls = [{ name: "read_file" }];
	const reading = await scan(options);
	expect(reading.workflow.days).toEqual([]);
	expect(reading.workflowLocal.projectWorkspaces.size).toBe(0);
	expect(reading.workflowLocal.activeProjectDays.size).toBe(0);
	expect(reading.aggregate.toolCalls.get("read_file")).toBe(1);
	expect(finalize(reading.aggregate).totalTokens).toBe(1000);
});

it("keeps undated tools in inventory without inventing workflow or a Git day", async () => {
	const localSession = local.sessions[0].session;
	localSession.createdAtSource = "epoch-unknown";
	localSession.messages = localSession.messages.map((m) => ({
		...m,
		timestampSource: "unknown",
	}));
	localSession.messages[1].toolCalls = [{ name: "read_file" }];
	const reading = await scan(options);
	expect(reading.aggregate.toolCalls.get("read_file")).toBe(1);
	expect(reading.workflow.days).toEqual([]);
	expect(reading.workflowLocal.activeProjectDays.size).toBe(0);
});

it("reuses configured Cursor resources without claiming use and publishes only consented observed names", async () => {
	const project = path.join(dir, "project");
	await mkdir(path.join(project, ".cursor", "skills", "private-skill"), {
		recursive: true,
	});
	await mkdir(path.join(project, ".cursor", "rules"), { recursive: true });
	await writeFile(
		path.join(project, ".cursor", "skills", "private-skill", "SKILL.md"),
		"skill body",
	);
	await writeFile(
		path.join(project, ".cursor", "rules", "project.mdc"),
		"rule body",
	);
	await writeFile(
		path.join(project, ".cursor", "mcp.json"),
		JSON.stringify({
			mcpServers: {
				private_docs: {
					command: "npx",
					args: ["-y", "example-mcp"],
					env: { TOKEN: "never-send" },
				},
				unused: { command: "npx", args: ["-y", "unused-mcp"] },
			},
		}),
	);
	const configured = detectMcpServers(project, dir);
	expect(
		configured.filter((r) => r.group === "cursor").map((r) => r.name),
	).toEqual(["private_docs", "unused"]);
	expect(JSON.stringify(configured)).not.toContain("never-send");
	expect(scanLocal(project).map((r) => [r.type, r.group])).toEqual([
		["rule", "cursor"],
		["skill", "cursor"],
	]);
	local.sessions[0].session.canonicalWorkspacePath = project;
	local.sessions[0].session.messages[1].toolCalls = [
		{ name: "read_file" },
		{ name: "private-tool" },
		{ name: "skill", params: { skill: "private-skill" } },
		{ name: "mcp_private_docs_search" },
	];
	const reading = await scan(options);
	expect(reading.aggregate.mcpServerCalls).toEqual(
		new Map([["private_docs", 1]]),
	);
	const projectId = vi.fn(() => "AAAAAAAAAAAAAAAAAAAAAA");
	const built = buildPayload({
		aggregate: reading.aggregate,
		stats: reading.stats,
		syncConfig: { ...BUNDLED_SYNC_CONFIG, publishCost: false },
		now: AT + 2000,
		windowDays: 30,
		harnessName: "cursor",
		builtinTools: CURSOR_BUILTIN_TOOLS,
		projectWorkspaceId: projectId,
	});
	expect(projectId).toHaveBeenCalledWith(project);
	expect(built.payload).toMatchObject({
		schemaVersion: 2,
		activity: { projectKeys: ["AAAAAAAAAAAAAAAAAAAAAA"] },
	});
	expect(
		built.payload.inventory.builtinTools.map((tool) => tool.name),
	).toContain("read_file");
	expect(built.payload.inventory.mcpServers).toEqual([]);
	// Every skill name publishes; the skill body never does.
	expect(built.payload.inventory.skills.map((skill) => skill.name)).toEqual([
		"private-skill",
	]);
	const wire = JSON.stringify(built.payload);
	expect(wire).not.toMatch(
		/private-tool|private_docs|never-send|skill body|rule body/,
	);
	expect(wire).not.toContain(project);
});

it("values Cursor tokens at dated shared rates, never dashboard charges, and leaves Auto unpriced", async () => {
	setActivePricer(
		layeredPricer({
			id: "cursor-test-table",
			rows: [
				{
					modelSlug: "claude-sonnet-4-6",
					from: 0,
					input: 2,
					output: 4,
					cacheRead: 0.5,
					cacheWrite5m: 3,
					source: "old-period",
				},
				{
					modelSlug: "claude-sonnet-4-6",
					from: AT + 500,
					input: 5,
					output: 10,
					cacheRead: 1,
					cacheWrite5m: 6,
					source: "new-period",
				},
			],
		}),
	);
	options.accountImpl = async () => ({ scope: "account-a", cookie: "cookie" });
	options.fetchImpl = fetcher([
		event({ id: "old", timestamp: AT, tokenUsage: { inputTokens: 1000 } }),
		event({
			id: "new",
			model: "claude-sonnet-4-6-20260910",
			tokenUsage: {
				inputTokens: 1000,
				outputTokens: 100,
				cacheReadTokens: 200,
				cacheWriteTokens: 300,
			},
			chargedCents: 999999,
		}),
		event({
			id: "auto",
			model: "auto",
			tokenUsage: { inputTokens: 500 },
			chargedCents: 999999,
		}),
		event({
			id: "vendor",
			model: "anthropic:claude-sonnet-4-6",
			tokenUsage: { inputTokens: 1000 },
		}),
		event({
			id: "gateway",
			model: "openrouter:claude-sonnet-4-6",
			tokenUsage: { inputTokens: 300 },
		}),
		event({
			id: "free",
			model: "local:llama",
			tokenUsage: { inputTokens: 200 },
		}),
	]);
	const reading = await scan(options);
	const build = (publishCost: boolean) =>
		[
			...buildUsageDays({
				aggregate: reading.aggregate,
				harness: "cursor",
				publishCost,
				projectWorkspaceId: () => "AAAAAAAAAAAAAAAAAAAAAA",
			}).values(),
		][0];
	const day = build(true);
	expect(
		day.models.find((m) => m.model === "claude-sonnet-4-6")?.usd,
	).toBeCloseTo(0.01, 6);
	expect(day.models.find((m) => m.model === "auto")?.usd).toBeUndefined();
	expect(day.models.find((m) => m.model === "local:llama")).toMatchObject({
		usd: 0,
		pricingTable: "local-no-charge",
	});
	expect(
		day.models.find((m) => m.model === "anthropic:claude-sonnet-4-6")?.usd,
	).toBeCloseTo(0.005, 6);
	expect(
		day.models.find((m) => m.model === "openrouter:claude-sonnet-4-6")?.usd,
	).toBeUndefined();
	expect(day.excludedTokens.unpriced).toBe(800);
	expect(JSON.stringify(build(false))).not.toContain('"usd"');
	expect(JSON.stringify(build(false))).not.toContain('"pricingTable"');
});

it("skips account lookup and network enrichment without eligible local sessions", async () => {
	local.sessions = [];
	local.complete = false;
	const accountLookup = vi
		.fn()
		.mockResolvedValue({ scope: "account-a", cookie: "cookie" });
	options.accountImpl = accountLookup;
	const fetch = fetcher([event()]);
	options.fetchImpl = fetch;
	expect((await scan(options)).scanComplete).toBe(false);
	expect(accountLookup).not.toHaveBeenCalled();
	expect(fetch).not.toHaveBeenCalled();
});
it("reuses account windows between recent and historical scans with partial local history", async () => {
	local.complete = false;
	options.accountImpl = async () => ({ scope: "account-a", cookie: "cookie" });
	const fetch = fetcher([event()]);
	options.fetchImpl = fetch;
	expect(await total()).toBe(800);
	expect(await total()).toBe(800);
	expect(fetch).toHaveBeenCalledTimes(1);
	expect((await loadCache(path.join(dir, "cache.json"))).value.windows).toEqual(
		{},
	);
});
it("does not repeat failed account requests during the historical pass", async () => {
	local.complete = false;
	options.accountImpl = async () => ({ scope: "account-a", cookie: "cookie" });
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockResolvedValue(new Response(null, { status: 401 }));
	options.fetchImpl = fetch;
	await scan(options);
	options.sinceMs -= 300 * 86_400_000;
	await scan(options);
	expect(fetch).toHaveBeenCalledTimes(1);
});

it("marks the reading partial and says so when Cursor keeps its sign-in encrypted", async () => {
	options.accountImpl = async () => ({ problem: "encrypted" });
	const fetch = fetcher([event()]);
	options.fetchImpl = fetch;
	const reading = await scan(options);
	expect(fetch).not.toHaveBeenCalled();
	expect(reading.scanComplete).toBe(false);
	expect(reading.stats.accountUsageMissing).toEqual({
		reason: "Cursor keeps its sign-in encrypted in the system keychain",
		retained: true,
	});
	expect(finalize(reading.aggregate).totalTokens).toBe(1000);
});
it("marks both passes partial and names the status when the usage request fails", async () => {
	options.accountImpl = async () => ({ scope: "account-a", cookie: "cookie" });
	options.fetchImpl = vi
		.fn<typeof globalThis.fetch>()
		.mockResolvedValue(new Response(null, { status: 401 }));
	const missing = {
		reason: "the usage request failed (HTTP 401)",
		retained: true,
	};
	const recent = await scan(options);
	expect(recent.scanComplete).toBe(false);
	expect(recent.stats.accountUsageMissing).toEqual(missing);
	const history = await scan(options);
	expect(history.scanComplete).toBe(false);
	expect(history.stats.accountUsageMissing).toEqual(missing);
});
it("names a missing Cursor sign-in and keeps the local reading complete", async () => {
	const reading = await scan(options);
	expect(reading.scanComplete).toBe(true);
	expect(reading.stats.accountUsageMissing).toEqual({
		reason: "Cursor is not signed in on this machine",
		retained: false,
	});
	options.accountImpl = async () => ({ scope: "account-a", cookie: "cookie" });
	options.fetchImpl = fetcher([event()]);
	expect((await scan(options)).stats.accountUsageMissing).toBeUndefined();
});

it("hands the Keychain reader to the account lookup only when the sync allows a prompt", async () => {
	const lookup = vi.fn(async () => null);
	options.accountImpl = lookup;
	const keychainImpl = vi.fn(async () => ({ password: "pw" }));
	options.keychainImpl = keychainImpl;
	await scan(options);
	expect(lookup).toHaveBeenLastCalledWith(options.root, {});
	options.keychain = true;
	await scan(options);
	expect(lookup).toHaveBeenLastCalledWith(options.root, {
		keychain: keychainImpl,
	});
	expect(keychainImpl).not.toHaveBeenCalled();
});
it.each([
	["keychain-denied", "Keychain access to Cursor Safe Storage was denied"],
	[
		"keychain-missing",
		"the Cursor Safe Storage item is missing from the Keychain",
	],
	["undecryptable", "the encrypted Cursor sign-in could not be decrypted"],
] as const)(
	"marks a %s reading partial with its reason",
	async (problem, reason) => {
		options.accountImpl = async () => ({ problem });
		const reading = await scan(options);
		expect(reading.scanComplete).toBe(false);
		expect(reading.stats.accountUsageMissing).toEqual({
			reason,
			retained: true,
		});
	},
);

it("scopes partial-history in-memory enrichment to the current account", async () => {
	local.complete = false;
	options.accountImpl = async () => ({ scope: "account-a", cookie: "cookie" });
	options.fetchImpl = fetcher([event()]);
	expect(await total()).toBe(800);
	options.accountImpl = async () => ({
		scope: "account-b",
		cookie: "cookie-b",
	});
	const fail = vi
		.fn<typeof fetch>()
		.mockResolvedValue(new Response(null, { status: 401 }));
	options.fetchImpl = fail;
	expect(await total()).toBe(1000);
	expect(fail).toHaveBeenCalledTimes(1);
});

it.each(["root", "cachePath"] as const)(
	"isolates partial-history refresh state when %s changes",
	async (key) => {
		local.complete = false;
		options.accountImpl = async () => ({
			scope: "account-a",
			cookie: "cookie",
		});
		const fetch = fetcher([event()]);
		options.fetchImpl = fetch;
		await scan(options);
		options[key] = path.join(dir, "other");
		await scan(options);
		expect(fetch).toHaveBeenCalledTimes(2);
	},
);
