// The per-day usage wire, built from the adapters' per-day seam (#307, map
// #302, ADR-0010). One `UsageHarnessDay` per (harness, UTC date), holding only
// combinable atoms: session counts, hashed project keys, per-model token sums,
// exact dollars priced at each response's own timestamp. No share and no mean
// leaves here; the server folds a window with `foldUsageDays`.
//
// The seam is `Aggregate.usageDays` and `Aggregate.sessionStarts` in
// ../harness/shared/aggregate.ts, filled by the SAME response stream that
// fills the window totals, so a fold over these days equals the snapshot's
// figures up to rounding. Everything here is pure.

import {
	baseModelId,
	pricingTableFor,
	type TokenCounts,
} from "@aistack/pricing";
import {
	type MeasuredDay,
	type MeasuredWireDay,
	packProjectWorkspaceIds,
	type UsageAccountDay,
	type UsageDay,
	type UsageHarnessDay,
	type UsageModelDay,
	type UsageTokens,
	type WorkflowDay,
} from "@aistack/workflow-rules";
import {
	type Aggregate,
	countsTotal,
	type UsageDayAcc,
	utcDateOf,
} from "../harness/shared/aggregate.js";
import { sanitizeModelId } from "../harness/shared/payload.js";

/** Dollars keep six places: exact enough for a per-day sum, stable across runs. */
const round6 = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;

export type BuildUsageDaysInput = {
	/** The payload discriminator, e.g. `"claude-code"`. */
	harness: string;
	aggregate: Aggregate;
	/** THE CONSENT GATE for dollars: off leaves `usd` and `pricingTable` out of the bytes. */
	publishCost: boolean;
	/** Resolve one local project directory to its persistent opaque id. */
	projectWorkspaceId: (directory: string) => string;
	/** Leave a workspace out of one date's ids, marking that date's evidence incomplete. */
	deferWorkspace?: (directory: string, date: string) => boolean;
	/**
	 * Resolve one local account folder to its persistent opaque id. Without it,
	 * or when the scan saw a single account, the days carry no `accounts`.
	 */
	accountId?: (accountKey: string) => string;
};

type ModelAcc = {
	tokens: UsageTokens & {
		cacheWriteTtl: { fiveMinute: number; oneHour: number; unsplit: number };
	};
	costUSD: number;
	unpricedTokens: number;
	table: string | null;
};

/**
 * One harness's usage, one row per UTC date it touched. A date with sessions
 * but no response, or a response but no session start, still gets a row: the
 * fold counts a day active when a session started on it.
 */
export function buildUsageDays(
	input: BuildUsageDaysInput,
): Map<string, UsageHarnessDay> {
	const { aggregate: agg, harness, publishCost, projectWorkspaceId } = input;

	const sessionsByDay = new Map<string, number>();
	for (const startMs of agg.sessionStarts.values()) {
		const date = utcDateOf(startMs);
		sessionsByDay.set(date, (sessionsByDay.get(date) ?? 0) + 1);
	}

	const dates = [
		...new Set([...agg.usageDays.keys(), ...sessionsByDay.keys()]),
	].sort();

	const sessionsByAccountDay = new Map<string, Map<string, number>>();
	for (const [session, startMs] of agg.sessionStarts) {
		const date = utcDateOf(startMs);
		const account = agg.sessionAccounts.get(session) ?? "";
		const byAccount = sessionsByAccountDay.get(date) ?? new Map();
		byAccount.set(account, (byAccount.get(account) ?? 0) + 1);
		sessionsByAccountDay.set(date, byAccount);
	}
	// Split only when the scan saw two or more accounts. One account keeps the
	// day's bytes, and so its fingerprint, exactly as they were.
	const accountKeys = new Set<string>();
	for (const byAccount of sessionsByAccountDay.values())
		for (const key of byAccount.keys()) accountKeys.add(key);
	for (const day of agg.usageDays.values())
		for (const [key, models] of day.accounts)
			if ([...models.values()].some((c) => countsTotal(c) !== 0))
				accountKeys.add(key);
	const accountId =
		input.accountId && accountKeys.size > 1 ? input.accountId : undefined;

	const out = new Map<string, UsageHarnessDay>();
	for (const date of dates) {
		const acc = agg.usageDays.get(date);
		// The fast-mode key (`#fast`) is ours, not the vendor's: merge rows onto
		// the base id the way the snapshot's `groupModels` does. Dollars stay
		// exact because they were priced per response at the fast rate.
		const groups = new Map<string, ModelAcc>();
		let unpriced = 0;
		for (const [modelKey, m] of acc?.models ?? []) {
			const id = sanitizeModelId(baseModelId(modelKey));
			let g = groups.get(id);
			if (!g) {
				g = {
					tokens: {
						input: 0,
						output: 0,
						cacheWrite: 0,
						cacheRead: 0,
						cacheWriteTtl: { fiveMinute: 0, oneHour: 0, unsplit: 0 },
					},
					costUSD: 0,
					unpricedTokens: 0,
					table: null,
				};
				groups.set(id, g);
			}
			g.table ??= pricingTableFor(modelKey);
			g.tokens.input += m.counts.input;
			g.tokens.output += m.counts.output;
			g.tokens.cacheRead += m.counts.cacheRead;
			g.tokens.cacheWrite +=
				m.counts.cacheWrite5m +
				m.counts.cacheWrite1h +
				m.counts.cacheWriteUnsplit;
			g.tokens.cacheWriteTtl.fiveMinute += m.counts.cacheWrite5m;
			g.tokens.cacheWriteTtl.oneHour += m.counts.cacheWrite1h;
			g.tokens.cacheWriteTtl.unsplit += m.counts.cacheWriteUnsplit;
			g.costUSD += m.costUSD;
			g.unpricedTokens += m.unpricedTokens;
			unpriced += m.unpricedTokens;
		}

		const models: UsageModelDay[] = [...groups.entries()]
			.map(([model, g]) => {
				const { cacheWriteTtl, ...plain } = g.tokens;
				const tokens: UsageTokens =
					g.tokens.cacheWrite > 0 ? { ...plain, cacheWriteTtl } : plain;
				const row: UsageModelDay = { model, tokens };
				// Absent, not zero (#33 decision 11): a model with an unpriced
				// response that day carries no dollars, and its tokens sit in
				// `excludedTokens.unpriced`. Dollars and their citation travel
				// together (#136).
				if (
					publishCost &&
					g.unpricedTokens === 0 &&
					g.table !== null &&
					countsTotalOf(tokens) > 0
				) {
					row.usd = round6(g.costUSD);
					row.pricingTable = g.table;
				}
				return row;
			})
			.filter((row) => countsTotalOf(row.tokens) > 0)
			.sort(
				(a, b) =>
					countsTotalOf(b.tokens) - countsTotalOf(a.tokens) ||
					a.model.localeCompare(b.model),
			);

		const directories = [...(acc?.projectDirs ?? [])];
		const included = input.deferWorkspace
			? directories.filter(
					(directory) => !input.deferWorkspace?.(directory, date),
				)
			: directories;
		out.set(date, {
			harness,
			sessions: sessionsByDay.get(date) ?? 0,
			...packProjectWorkspaceIds(included.map(projectWorkspaceId)),
			...(included.length < directories.length
				? { workspaceEvidenceIncomplete: true as const }
				: {}),
			models,
			subagentTokens: acc?.subagentTokens ?? 0,
			excludedTokens: { unpriced, synthetic: acc?.syntheticTokens ?? 0 },
			...(accountId
				? {
						accounts: accountsOfDay(
							acc,
							sessionsByAccountDay.get(date),
							accountId,
						),
					}
				: {}),
		});
	}
	return out;
}

/** The plain wire tokens of summed counts, with the split only when there were writes. */
function wireTokens(c: TokenCounts): UsageTokens {
	const plain = {
		input: c.input,
		output: c.output,
		cacheWrite: c.cacheWrite5m + c.cacheWrite1h + c.cacheWriteUnsplit,
		cacheRead: c.cacheRead,
	};
	return plain.cacheWrite > 0
		? {
				...plain,
				cacheWriteTtl: {
					fiveMinute: c.cacheWrite5m,
					oneHour: c.cacheWrite1h,
					unsplit: c.cacheWriteUnsplit,
				},
			}
		: plain;
}

/**
 * One day's split by account, models merged onto the same ids as the day's
 * own `models` (base id, sanitized), so the two sum to each other bucket by
 * bucket. An account with neither sessions nor tokens that day is left out.
 */
function accountsOfDay(
	acc: UsageDayAcc | undefined,
	sessions: Map<string, number> | undefined,
	accountId: (accountKey: string) => string,
): UsageAccountDay[] {
	const keys = new Set([
		...(acc?.accounts.keys() ?? []),
		...(sessions?.keys() ?? []),
	]);
	const out: UsageAccountDay[] = [];
	for (const key of keys) {
		const groups = new Map<string, TokenCounts>();
		const total = emptyCounts();
		for (const [modelKey, counts] of acc?.accounts.get(key) ?? []) {
			const id = sanitizeModelId(baseModelId(modelKey));
			const g = groups.get(id) ?? emptyCounts();
			addCounts(g, counts);
			groups.set(id, g);
			addCounts(total, counts);
		}
		const models = [...groups.entries()]
			.map(([model, counts]) => ({ model, tokens: wireTokens(counts) }))
			.filter((row) => countsTotalOf(row.tokens) > 0)
			.sort(
				(a, b) =>
					countsTotalOf(b.tokens) - countsTotalOf(a.tokens) ||
					a.model.localeCompare(b.model),
			);
		const count = sessions?.get(key) ?? 0;
		if (count === 0 && models.length === 0) continue;
		out.push({
			account: accountId(key),
			sessions: count,
			tokens: wireTokens(total),
			models,
		});
	}
	return out.sort((a, b) =>
		a.account < b.account ? -1 : a.account > b.account ? 1 : 0,
	);
}

const emptyCounts = (): TokenCounts => ({
	input: 0,
	output: 0,
	cacheWrite5m: 0,
	cacheWrite1h: 0,
	cacheWriteUnsplit: 0,
	cacheRead: 0,
});

function addCounts(into: TokenCounts, c: TokenCounts): void {
	into.input += c.input;
	into.output += c.output;
	into.cacheWrite5m += c.cacheWrite5m;
	into.cacheWrite1h += c.cacheWrite1h;
	into.cacheWriteUnsplit += c.cacheWriteUnsplit;
	into.cacheRead += c.cacheRead;
}

const countsTotalOf = (t: UsageTokens): number =>
	t.input + t.output + t.cacheWrite + t.cacheRead;

/** Join several harnesses' day maps into one `UsageDay` per date. */
export function mergeUsageDays(
	perHarness: readonly Map<string, UsageHarnessDay>[],
): Map<string, UsageDay> {
	const out = new Map<string, UsageDay>();
	const dates = [
		...new Set(perHarness.flatMap((days) => [...days.keys()])),
	].sort();
	for (const date of dates) {
		const harnesses: UsageHarnessDay[] = [];
		for (const days of perHarness) {
			const day = days.get(date);
			if (day) harnesses.push(day);
		}
		out.set(date, { harnesses });
	}
	return out;
}

/**
 * Join usage days and workflow days by date into the rows the wire carries,
 * limited to `[from, to]` inclusive (`YYYY-MM-DD`). A date outside the window
 * is a clock-skewed or restored transcript and never becomes a row.
 */
export function buildMeasuredDays(input: {
	usage: Map<string, UsageDay>;
	workflow?: readonly WorkflowDay[];
	from: string;
	to: string;
	includeDates?: ReadonlySet<string>;
}): MeasuredDay[] {
	const workflowByDate = new Map<string, WorkflowDay>();
	for (const day of input.workflow ?? []) workflowByDate.set(day.date, day);
	const dates = [
		...new Set([
			...input.usage.keys(),
			...workflowByDate.keys(),
			...(input.includeDates ?? []),
		]),
	]
		.filter(
			(d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= input.from && d <= input.to,
		)
		.sort();
	return dates.map((date) => {
		const usage = input.usage.get(date);
		const workflow = workflowByDate.get(date);
		return {
			date,
			...(usage ? { usage } : {}),
			...(workflow ? { workflow } : {}),
		};
	});
}

/** What the session ledger says about one harness's dates (see ../sync/sessionLedger.ts). */
export type LedgerDates = {
	partialDates: ReadonlySet<string>;
	clearDates: ReadonlySet<string>;
};

/**
 * Put the session ledger's findings on the days that go on the wire.
 *
 * - A harness the day carries whose published sessions for that date are gone
 *   from disk is named in `partialHarnesses`: the server keeps what it holds
 *   and only adds. A harness whose whole scan was partial is already named on
 *   the wire, so it is left out here.
 * - A clearable harness the day does NOT carry, on a date only sessions still
 *   on disk were published for, is named in `clearedHarnesses`.
 *
 * A day kept only to clear a harness and left with nothing to clear is
 * dropped: a day that names nothing changes nothing on the server.
 */
export function markDeletedEvidence(
	days: readonly MeasuredDay[],
	input: {
		ledgers: ReadonlyMap<string, LedgerDates>;
		clearable: ReadonlyMap<string, LedgerDates>;
		partialHarnesses: ReadonlySet<string>;
	},
): MeasuredWireDay[] {
	const out: MeasuredWireDay[] = [];
	for (const day of days) {
		const carried = new Set([
			...(day.usage?.harnesses ?? []).map((h) => h.harness),
			...(day.workflow?.harnesses ?? []).map((h) => h.harness),
		]);
		const partial = [...input.ledgers]
			.filter(
				([harness, ledger]) =>
					carried.has(harness) &&
					!input.partialHarnesses.has(harness) &&
					ledger.partialDates.has(day.date),
			)
			.map(([harness]) => harness)
			.sort();
		const cleared = [...input.clearable]
			.filter(
				([harness, ledger]) =>
					!carried.has(harness) && ledger.clearDates.has(day.date),
			)
			.map(([harness]) => harness)
			.sort();
		if (!day.usage && !day.workflow && cleared.length === 0) continue;
		out.push({
			...day,
			...(partial.length ? { partialHarnesses: partial } : {}),
			...(cleared.length ? { clearedHarnesses: cleared } : {}),
		});
	}
	return out;
}

/** `input + output + cacheWrite + cacheRead` over a `TokenCounts`, for tests. */
export { countsTotal };
