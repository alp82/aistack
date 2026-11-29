// Which published days lost local evidence, and which can be cleared.
//
// The CLI reads only what is still on disk. A user who deletes transcripts (by
// hand, by a cleanup agent, or through Claude Code's own `cleanupPeriodDays`)
// would otherwise publish a smaller reading of a day it already published.
// The ledger remembers, per harness, every session it published and the UTC
// dates that session touched. Comparing it with this scan tells the two cases
// apart without trusting any figure:
//
// - A remembered session that is no longer on disk was deleted. Every date it
//   touched is PARTIAL for this harness: the server keeps what it holds and
//   only adds. The session stays in the ledger, so those dates stay protected
//   on every later sync until they age out of retention.
// - A date only sessions still on disk were remembered on may be CLEARED for
//   this harness when the day carries nothing of it now: every session that
//   published there was read again and none lands there any more (Cursor and
//   Grok re-date sessions). The caller checks the day; a harness that still
//   has a block on the date is never cleared.
//
// A correction (a dedupe or pricing fix) reads the same sessions, so it marks
// nothing and replaces the day as before. Pure: storage is ./grokDateCache.ts.

import type { GrokDateHints } from "./grokDateCache.js";

/** Session id -> sorted UTC dates, the shape the date cache already stores. */
export type SessionLedger = GrokDateHints;

export type SessionLedgerReading = {
	/** Dates a published session that is gone from disk touched. */
	partialDates: Set<string>;
	/** Dates remembered only for sessions still on disk: clear the harness there if the day lacks it. */
	clearDates: Set<string>;
	/** What to remember once the server accepts this publish. */
	next: SessionLedger;
};

export function readSessionLedger(
	previous: SessionLedger,
	current: ReadonlyMap<string, ReadonlySet<string>>,
	floor: string,
): SessionLedgerReading {
	const partialDates = new Set<string>();
	const remembered = new Set<string>();
	const next: SessionLedger = {};
	for (const [id, dates] of Object.entries(previous)) {
		const kept = dates.filter((date) => date >= floor);
		if (current.has(id)) {
			for (const date of kept) remembered.add(date);
			continue;
		}
		for (const date of kept) partialDates.add(date);
		if (kept.length) next[id] = kept;
	}
	for (const [id, dates] of current) {
		const kept = [...dates].filter((date) => date >= floor).sort();
		if (kept.length) next[id] = kept;
	}
	const clearDates = new Set(
		[...remembered].filter((date) => !partialDates.has(date)),
	);
	return { partialDates, clearDates, next };
}
