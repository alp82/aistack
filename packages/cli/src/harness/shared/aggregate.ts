// Harness-agnostic aggregate machinery: the fold target every adapter fills,
// and the finalize step that turns it into display-ready rows.
//
// Extracted from the Claude analyzer by ticket #67 (map #60) so the Codex
// adapter can reuse the same totals, name hygiene, and model rows without
// inheriting Claude's record-dedup logic. Everything here is pure - no I/O,
// no console.

import { isPricedModel, type TokenCounts } from "@aistack/pricing";

// ---------------------------------------------------------------------------
// Narrowing helpers - records are untrusted external JSON
// ---------------------------------------------------------------------------

export type Obj = Record<string, unknown>;

export const asObj = (v: unknown): Obj | null =>
	typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : null;
export const asStr = (v: unknown): string | null =>
	typeof v === "string" && v.length > 0 ? v : null;
export const asNum = (v: unknown): number =>
	typeof v === "number" && Number.isFinite(v) ? v : 0;
export const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * Every name that becomes a Map key or leaves this module goes through here.
 *
 * These are user-chosen strings (skill names, MCP servers, subagent types,
 * slash commands, model ids) and a hostile one is a real vector: control
 * characters move a terminal cursor, and an unterminated bidi override (U+202E)
 * reorders the rest of the rendered line - including the count and percentage
 * printed beside the name. Both survive `JSON.stringify`, which escapes C0 but
 * not bidi. See CVE-2021-42574 ("Trojan Source").
 *
 * Sanitizing at ingest rather than at print means the guarantee travels with
 * the module: `finalize()`'s output is safe for any consumer, not just the
 * renderer that happens to sit in front of it today.
 */
const NAME_UNSAFE_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
	/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const NAME_MAX = 64;

export function cleanName(s: string): string {
	const stripped = s.replace(NAME_UNSAFE_RE, "�").trim();
	if (stripped.length === 0) return "(unnamed)";
	return stripped.length > NAME_MAX
		? `${stripped.slice(0, NAME_MAX - 1)}…`
		: stripped;
}

/**
 * The same bar as `cleanName`, asked as a question.
 *
 * Used on names arriving from the NETWORK - the per-stack opt-ins the sync
 * config carries (#44). Those are the user's own strings, so the curated list's
 * conventional charset is the wrong bar: parentheses, accents and CJK are all
 * legitimate names someone runs. What is refused is what cannot be rendered
 * safely, which is exactly what `cleanName` strips on the way in.
 */
export function isDisplaySafeName(s: string): boolean {
	if (s.length === 0 || s.trim().length === 0) return false;
	if (s.length > NAME_MAX) return false;
	// A `g`-flagged regex carries `lastIndex` across `.test` calls, so this uses
	// a fresh non-global copy rather than the shared literal.
	return !new RegExp(NAME_UNSAFE_RE.source).test(s);
}

/** `asStr` for anything that will be used as a name. */
export const asName = (v: unknown): string | null => {
	const s = asStr(v);
	return s === null ? null : cleanName(s);
};

// ---------------------------------------------------------------------------
// Aggregate
// ---------------------------------------------------------------------------

export type ModelUsage = TokenCounts & {
	messages: number;
	/**
	 * API-equivalent cost accumulated per response at that response's own rate
	 * (#33 decision 8). Not derivable from the token totals above once a window
	 * straddles a repricing.
	 */
	costUSD: number;
	/** Tokens whose own timestamp had no citable rate. Surfaced, never zeroed. */
	unpricedTokens: number;
};

/**
 * The fold target. `Seen` is the adapter's own dedup bookkeeping type -
 * Claude keys responses by `message.id`, Codex needs none - kept generic so
 * the shared shape does not import any one harness's record semantics.
 */
export type Aggregate<Seen = unknown> = {
	// provenance / scan health
	files: number;
	lines: number;
	parseErrors: number;
	records: number;
	assistantRecords: number;
	/** Distinct API responses actually counted. */
	distinctResponses: number;
	/** Extra records of a response already counted (same message.id AND requestId). */
	continuationsFolded: number;
	/** Same message.id under a NEW requestId - a genuine replay (e.g. /btw sidechain). */
	realReplaysFolded: number;
	/** Times a later record superseded an earlier one because it carried a larger total. */
	supersededByLarger: number;
	/** Assistant records with no message.id - counted without dedup protection. */
	unkeyedResponses: number;
	syntheticRecords: number;
	syntheticTokens: number;
	toolBlocksWithoutId: number;
	/** Responses whose first attempt ran on a different model (#33 decision 9). */
	fallbackAttempts: number;
	untypedMirrors: number;
	/** Records with no parseable timestamp - cannot be priced time-awarely. */
	untimestampedResponses: number;
	projectDirs: Set<string>; // held only to count - names never leave this module
	ccVersions: Set<string>;
	mirroredIterationTypes: Map<string, number>;

	// tokens
	byModel: Map<string, ModelUsage>;
	sidechainTokens: number;
	mainTokens: number;

	// activity
	sessions: Set<string>;
	activeDays: Set<string>; // UTC YYYY-MM-DD
	firstTs: number | null;
	lastTs: number | null;

	// tools / skills / mcp / agents
	toolCalls: Map<string, number>;
	skillCalls: Map<string, number>;
	/** Of `skillCalls`, the ones the user typed as a command (`/name`, `$name`). */
	skillTypedCalls: Map<string, number>;
	mcpServerCalls: Map<string, number>;
	mcpToolCalls: Map<string, number>;
	subagentCalls: Map<string, number>;
	slashCommands: Map<string, number>;
	toolCallDedup: Set<string>;

	// content-block shape
	thinkingBlocks: number;
	textBlocks: number;
	webSearchRequests: number;
	webFetchRequests: number;

	// adapter-owned dedup bookkeeping
	seen: Map<string, Seen>;

	// THE PER-DAY SEAM (#307, ADR-0010). The same response stream that fills
	// the window totals above also lands in one bucket per UTC date here, so a
	// fold over the days equals the window up to rounding. Nothing in these
	// maps is a share or a mean: `usage/days.ts` turns them into the wire.
	usageDays: Map<string, UsageDayAcc>;
	/** Session id -> earliest in-window timestamp. A session belongs to the day it STARTED. */
	sessionStarts: Map<string, number>;
	/**
	 * Session id -> every UTC date a record of it was read on. Local only, never
	 * sent: the sync remembers which sessions it published for each date, so a
	 * session that later vanishes from disk marks those dates as partly deleted.
	 */
	sessionDays: Map<string, Set<string>>;

	// THE ACCOUNT SEAM. An adapter that reads several account folders sets
	// `account` to the folder it is reading (a local path, never sent) before
	// it ingests that folder's records. Every response and session start lands
	// on the account current at the time; `usage/days.ts` swaps the key for an
	// opaque id. An adapter that never sets it records one account, `""`.
	account?: string;
	/** Session id -> the account its earliest record was read from. */
	sessionAccounts: Map<string, string>;
};

/** One model's response sums inside one UTC day. */
export type UsageDayModel = {
	counts: TokenCounts;
	/** Sum of the responses that had a citable rate at their own timestamp. */
	costUSD: number;
	/** Tokens of the responses that had none. Surfaced, never zeroed. */
	unpricedTokens: number;
};

export type UsageDayAcc = {
	models: Map<string, UsageDayModel>;
	/** Tokens of sidechain (subagent) responses, all models. */
	subagentTokens: number;
	syntheticTokens: number;
	/** Local project directories touched this day. Hashed before they leave. */
	projectDirs: Set<string>;
	/** The same responses split by account key, then model key. */
	accounts: Map<string, Map<string, TokenCounts>>;
};

/** The account a record read now belongs to. */
export const currentAccount = (agg: { account?: string }): string =>
	agg.account ?? "";

export const utcDateOf = (ms: number): string =>
	new Date(ms).toISOString().slice(0, 10);

function usageDayAcc(agg: Aggregate<never> | Aggregate<unknown>, tsMs: number) {
	const date = utcDateOf(tsMs);
	let day = agg.usageDays.get(date);
	if (!day) {
		day = {
			models: new Map(),
			subagentTokens: 0,
			syntheticTokens: 0,
			projectDirs: new Set(),
			accounts: new Map(),
		};
		agg.usageDays.set(date, day);
	}
	return day;
}

const emptyCounts = (): TokenCounts => ({
	input: 0,
	output: 0,
	cacheWrite5m: 0,
	cacheWrite1h: 0,
	cacheWriteUnsplit: 0,
	cacheRead: 0,
});

function addCounts(into: TokenCounts, c: TokenCounts, sign: 1 | -1): void {
	into.input += sign * c.input;
	into.output += sign * c.output;
	into.cacheWrite5m += sign * c.cacheWrite5m;
	into.cacheWrite1h += sign * c.cacheWrite1h;
	into.cacheWriteUnsplit += sign * c.cacheWriteUnsplit;
	into.cacheRead += sign * c.cacheRead;
}

/**
 * Land one response's tokens on the day of its own timestamp. `sign` is -1
 * when an adapter retracts a response it counted before (Claude's dedup). An
 * untimestamped response has no day and stays in the window totals only.
 *
 * `account` defaults to the folder being read now. A retraction passes the
 * account the response was counted under, so a copy that wins the dedupe moves
 * its tokens to its own folder and the split still sums to the day.
 */
export function noteUsageResponse(
	agg: Aggregate<never> | Aggregate<unknown>,
	response: {
		tsMs: number | null;
		modelKey: string;
		counts: TokenCounts;
		costUSD: number | null;
		sidechain?: boolean;
		account?: string;
	},
	sign: 1 | -1 = 1,
): void {
	if (response.tsMs === null) return;
	const day = usageDayAcc(agg, response.tsMs);
	let m = day.models.get(response.modelKey);
	if (!m) {
		m = { counts: emptyCounts(), costUSD: 0, unpricedTokens: 0 };
		day.models.set(response.modelKey, m);
	}
	const c = response.counts;
	addCounts(m.counts, c, sign);
	const accountKey = response.account ?? currentAccount(agg);
	let account = day.accounts.get(accountKey);
	if (!account) {
		account = new Map();
		day.accounts.set(accountKey, account);
	}
	let accountModel = account.get(response.modelKey);
	if (!accountModel) {
		accountModel = emptyCounts();
		account.set(response.modelKey, accountModel);
	}
	addCounts(accountModel, c, sign);
	if (response.costUSD === null) m.unpricedTokens += sign * countsTotal(c);
	else m.costUSD += sign * response.costUSD;
	if (response.sidechain) day.subagentTokens += sign * countsTotal(c);
}

export function noteSyntheticTokens(
	agg: Aggregate<never> | Aggregate<unknown>,
	tsMs: number | null,
	tokens: number,
): void {
	if (tsMs === null) return;
	usageDayAcc(agg, tsMs).syntheticTokens += tokens;
}

/**
 * Remember the earliest timestamp seen for a session: that is the day it
 * started.
 *
 * THE SESSION ACCOUNT RULE. A session copied into several account folders
 * counts once, under the account its earliest record was read from. On a tie
 * (an identical copy) the account read first keeps it, and every adapter reads
 * its folders in a fixed discovery order, so the choice is deterministic.
 */
export function noteSessionStart(
	agg: Aggregate<never> | Aggregate<unknown>,
	sessionId: string,
	tsMs: number | null,
): void {
	if (tsMs === null) return;
	const date = utcDateOf(tsMs);
	const days = agg.sessionDays.get(sessionId);
	if (days) days.add(date);
	else agg.sessionDays.set(sessionId, new Set([date]));
	const held = agg.sessionStarts.get(sessionId);
	if (held === undefined || tsMs < held) {
		agg.sessionStarts.set(sessionId, tsMs);
		agg.sessionAccounts.set(sessionId, currentAccount(agg));
	}
}

/** A project belongs to every day it was touched. */
export function noteProjectDay(
	agg: Aggregate<never> | Aggregate<unknown>,
	directory: string | undefined,
	tsMs: number | null,
): void {
	if (tsMs === null) return;
	const day = usageDayAcc(agg, tsMs);
	if (directory !== undefined) day.projectDirs.add(directory);
}

export function createAggregate<Seen = unknown>(): Aggregate<Seen> {
	return {
		files: 0,
		lines: 0,
		parseErrors: 0,
		records: 0,
		assistantRecords: 0,
		distinctResponses: 0,
		continuationsFolded: 0,
		realReplaysFolded: 0,
		supersededByLarger: 0,
		unkeyedResponses: 0,
		syntheticRecords: 0,
		syntheticTokens: 0,
		toolBlocksWithoutId: 0,
		fallbackAttempts: 0,
		untypedMirrors: 0,
		untimestampedResponses: 0,
		projectDirs: new Set(),
		ccVersions: new Set(),
		mirroredIterationTypes: new Map(),
		byModel: new Map(),
		sidechainTokens: 0,
		mainTokens: 0,
		sessions: new Set(),
		activeDays: new Set(),
		firstTs: null,
		lastTs: null,
		toolCalls: new Map(),
		skillCalls: new Map(),
		skillTypedCalls: new Map(),
		mcpServerCalls: new Map(),
		mcpToolCalls: new Map(),
		subagentCalls: new Map(),
		slashCommands: new Map(),
		toolCallDedup: new Set(),
		thinkingBlocks: 0,
		textBlocks: 0,
		webSearchRequests: 0,
		webFetchRequests: 0,
		seen: new Map(),
		usageDays: new Map(),
		sessionStarts: new Map(),
		sessionDays: new Map(),
		sessionAccounts: new Map(),
	};
}

export const bump = (m: Map<string, number>, k: string, n = 1) =>
	m.set(k, (m.get(k) ?? 0) + n);

/** A skill the user typed as a command: a skill call, and a typed one. */
export function bumpTypedSkill(
	agg: Pick<Aggregate, "skillCalls" | "skillTypedCalls">,
	name: string,
): void {
	bump(agg.skillCalls, name);
	bump(agg.skillTypedCalls, name);
}

export function emptyUsage(): ModelUsage {
	return {
		input: 0,
		output: 0,
		cacheWrite5m: 0,
		cacheWrite1h: 0,
		cacheWriteUnsplit: 0,
		cacheRead: 0,
		messages: 0,
		costUSD: 0,
		unpricedTokens: 0,
	};
}

export const countsTotal = (t: TokenCounts): number =>
	t.input +
	t.output +
	t.cacheWrite5m +
	t.cacheWrite1h +
	t.cacheWriteUnsplit +
	t.cacheRead;

/**
 * Fold one priced usage delta into the per-model totals. The Claude adapter
 * has its own apply/retract pair (dedup can un-count a response); an adapter
 * whose records are already deltas - Codex - adds through here.
 */
export function addModelUsage(
	agg: Aggregate<never> | Aggregate<unknown>,
	modelKey: string,
	counts: TokenCounts,
	costUSD: number | null,
	messages = 1,
	/**
	 * Where the response sits in time, for the per-day seam (#307). An adapter
	 * that passes nothing keeps the window totals right and lands no day.
	 */
	at?: { tsMs: number | null; sidechain?: boolean },
): void {
	if (at) {
		noteUsageResponse(agg, {
			tsMs: at.tsMs,
			modelKey,
			counts,
			costUSD,
			...(at.sidechain ? { sidechain: true } : {}),
		});
	}
	let m = agg.byModel.get(modelKey);
	if (!m) {
		m = emptyUsage();
		agg.byModel.set(modelKey, m);
	}
	m.messages += messages;
	m.input += counts.input;
	m.output += counts.output;
	m.cacheWrite5m += counts.cacheWrite5m;
	m.cacheWrite1h += counts.cacheWrite1h;
	m.cacheWriteUnsplit += counts.cacheWriteUnsplit;
	m.cacheRead += counts.cacheRead;
	if (costUSD === null) m.unpricedTokens += countsTotal(counts);
	else m.costUSD += costUSD;
}

// ---------------------------------------------------------------------------
// Finalize - the shape the wire payload is derived from
// ---------------------------------------------------------------------------

export type ModelRow = {
	/** Pricing key: normalized vendor id, plus `#fast` when speed was fast. */
	modelKey: string;
	tokens: TokenCounts;
	totalTokens: number;
	messages: number;
	share: number;
	/** Accumulated at each response's own rate. `null` when nothing was priced. */
	costUSD: number | null;
	/** Tokens inside this row that no rate covered. */
	unpricedTokens: number;
};

export type Finalized = {
	models: ModelRow[];
	totalTokens: number;
	totalCostUSD: number;
	unpricedModels: string[];
	unpricedTokens: number;
	cacheHitShare: number;
	sidechainShare: number;
	activeDays: number;
	firstTs: number | null;
	lastTs: number | null;
	sessions: number;
	projects: number;
	tools: Array<[string, number]>;
	skills: Array<[string, number]>;
	/** Typed calls per skill name; a name the user never typed is absent. */
	skillsTyped: Map<string, number>;
	mcpServers: Array<[string, number]>;
	subagents: Array<[string, number]>;
	slashCommands: Array<[string, number]>;
	totalToolCalls: number;
	/** Newest harness version observed, or null when none was recorded. */
	harnessVersion: string | null;
};

function buildModelRows(agg: Aggregate): {
	rows: ModelRow[];
	totalTokens: number;
	totalCostUSD: number;
	unpricedModels: string[];
	unpricedTokens: number;
} {
	const rows: ModelRow[] = [];
	let totalTokens = 0;
	let totalCostUSD = 0;
	const unpricedModels: string[] = [];
	let unpricedTokens = 0;

	for (const [modelKey, u] of agg.byModel) {
		const tokens: TokenCounts = {
			input: u.input,
			output: u.output,
			cacheWrite5m: u.cacheWrite5m,
			cacheWrite1h: u.cacheWrite1h,
			cacheWriteUnsplit: u.cacheWriteUnsplit,
			cacheRead: u.cacheRead,
		};
		const sum = countsTotal(tokens);
		totalTokens += sum;
		if (u.unpricedTokens > 0) {
			unpricedModels.push(modelKey);
			unpricedTokens += u.unpricedTokens;
		}
		totalCostUSD += u.costUSD;
		rows.push({
			modelKey,
			tokens,
			totalTokens: sum,
			messages: u.messages,
			share: 0,
			// A model we hold no rate for at all reports null rather than $0.00,
			// so "we can't price this" never reads as "this was free".
			costUSD: isPricedModel(modelKey) ? u.costUSD : null,
			unpricedTokens: u.unpricedTokens,
		});
	}
	for (const r of rows) r.share = totalTokens ? r.totalTokens / totalTokens : 0;
	rows.sort(
		(a, b) =>
			b.totalTokens - a.totalTokens || a.modelKey.localeCompare(b.modelKey),
	);
	return { rows, totalTokens, totalCostUSD, unpricedModels, unpricedTokens };
}

function computeCacheHitShare(rows: ModelRow[]): number {
	let cacheRead = 0;
	let inputClass = 0;
	for (const r of rows) {
		cacheRead += r.tokens.cacheRead;
		inputClass +=
			r.tokens.input +
			r.tokens.cacheRead +
			r.tokens.cacheWrite5m +
			r.tokens.cacheWrite1h +
			r.tokens.cacheWriteUnsplit;
	}
	return inputClass ? cacheRead / inputClass : 0;
}

/**
 * Newest observed harness version, compared numerically per dotted segment
 * so `2.1.9` doesn't sort above `2.1.220`.
 */
export function newestVersion(versions: Iterable<string>): string | null {
	let best: string | null = null;
	let bestParts: number[] = [];
	for (const v of versions) {
		const parts = v.split(".").map((p) => Number.parseInt(p, 10));
		if (parts.some((n) => !Number.isFinite(n))) continue;
		if (best === null || compareParts(parts, bestParts) > 0) {
			best = v;
			bestParts = parts;
		}
	}
	return best;
}

function compareParts(a: number[], b: number[]): number {
	const len = Math.max(a.length, b.length);
	for (let i = 0; i < len; i++) {
		const d = (a[i] ?? 0) - (b[i] ?? 0);
		if (d !== 0) return d;
	}
	return 0;
}

export function finalize(agg: Aggregate): Finalized {
	const { rows, totalTokens, totalCostUSD, unpricedModels, unpricedTokens } =
		buildModelRows(agg);

	const byCount = (m: Map<string, number>): Array<[string, number]> =>
		[...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

	let totalToolCalls = 0;
	for (const v of agg.toolCalls.values()) totalToolCalls += v;
	for (const v of agg.mcpToolCalls.values()) totalToolCalls += v;

	const sideTotal = agg.sidechainTokens + agg.mainTokens;

	return {
		models: rows,
		totalTokens,
		totalCostUSD,
		unpricedModels,
		unpricedTokens,
		cacheHitShare: computeCacheHitShare(rows),
		sidechainShare: sideTotal ? agg.sidechainTokens / sideTotal : 0,
		activeDays: agg.activeDays.size,
		firstTs: agg.firstTs,
		lastTs: agg.lastTs,
		sessions: agg.sessions.size,
		projects: agg.projectDirs.size,
		tools: byCount(agg.toolCalls),
		skills: byCount(agg.skillCalls),
		skillsTyped: new Map(agg.skillTypedCalls),
		mcpServers: byCount(agg.mcpServerCalls),
		subagents: byCount(agg.subagentCalls),
		slashCommands: byCount(agg.slashCommands),
		totalToolCalls,
		harnessVersion: newestVersion(agg.ccVersions),
	};
}
