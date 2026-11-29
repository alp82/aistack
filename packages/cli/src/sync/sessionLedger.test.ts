import { expect, test } from "vitest";
import { readSessionLedger } from "./sessionLedger.js";

const FLOOR = "2026-08-01";
const days = (entries: Record<string, string[]>) =>
	new Map(Object.entries(entries).map(([id, dates]) => [id, new Set(dates)]));

test("a first reading remembers what it saw and marks nothing", () => {
	const reading = readSessionLedger(
		{},
		days({ a: ["2026-08-10", "2026-08-11"] }),
		FLOOR,
	);
	expect([...reading.partialDates]).toEqual([]);
	expect([...reading.clearDates]).toEqual([]);
	expect(reading.next).toEqual({ a: ["2026-08-10", "2026-08-11"] });
});

test("a published session that is gone from disk marks its dates partly deleted, and stays remembered", () => {
	const reading = readSessionLedger(
		{ a: ["2026-08-10"], b: ["2026-08-10", "2026-08-12"] },
		days({ a: ["2026-08-10"] }),
		FLOOR,
	);
	expect([...reading.partialDates].sort()).toEqual([
		"2026-08-10",
		"2026-08-12",
	]);
	expect([...reading.clearDates]).toEqual([]);
	// The vanished session keeps protecting its dates on every later sync.
	expect(reading.next).toEqual({
		a: ["2026-08-10"],
		b: ["2026-08-10", "2026-08-12"],
	});
	const later = readSessionLedger(
		reading.next,
		days({ a: ["2026-08-10"] }),
		FLOOR,
	);
	expect([...later.partialDates].sort()).toEqual(["2026-08-10", "2026-08-12"]);
});

test("dates remembered only for sessions still on disk are offered for clearing", () => {
	const reading = readSessionLedger(
		{ a: ["2026-08-10", "2026-08-11"] },
		days({ a: ["2026-08-11"] }),
		FLOOR,
	);
	// The caller clears a date only when the day carries nothing of the harness.
	expect([...reading.clearDates].sort()).toEqual(["2026-08-10", "2026-08-11"]);
	expect(reading.next).toEqual({ a: ["2026-08-11"] });
});

test("a date a vanished session touched is never offered for clearing", () => {
	const reading = readSessionLedger(
		{ a: ["2026-08-10"], b: ["2026-08-10"] },
		days({ a: ["2026-08-11"] }),
		FLOOR,
	);
	expect([...reading.partialDates]).toEqual(["2026-08-10"]);
	expect([...reading.clearDates]).toEqual([]);
});

test("dates before the retention floor are forgotten", () => {
	const reading = readSessionLedger(
		{ old: ["2026-07-01"], gone: ["2026-07-02", "2026-08-03"] },
		days({ fresh: ["2026-07-30", "2026-08-02"] }),
		FLOOR,
	);
	expect([...reading.partialDates]).toEqual(["2026-08-03"]);
	expect(reading.next).toEqual({
		gone: ["2026-08-03"],
		fresh: ["2026-08-02"],
	});
});
