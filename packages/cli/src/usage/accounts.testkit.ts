// Test helpers for the per-account usage split. Not a test file itself: the
// harness tests import it to check that a multi-account scan splits exactly.

import { createHash } from "node:crypto";
import type { UsageHarnessDay, UsageTokens } from "@aistack/workflow-rules";
import { expect } from "vitest";
import type { Aggregate } from "../harness/shared/aggregate.js";
import { buildUsageDays } from "./days.js";

/** A stable stand-in for the persisted account id, so tests never write ~/.config. */
export const testAccountId = (key: string): string =>
	createHash("sha256").update(key).digest("base64url").slice(0, 22);

export function accountDays(
	harness: string,
	aggregate: Aggregate,
): Map<string, UsageHarnessDay> {
	return buildUsageDays({
		harness,
		aggregate,
		publishCost: false,
		projectWorkspaceId: () => "WWWWWWWWWWWWWWWWWWWWWW",
		accountId: testAccountId,
	});
}

const BUCKETS = ["input", "output", "cacheRead", "cacheWrite"] as const;

function addInto(into: Record<string, number>, tokens: UsageTokens): void {
	for (const key of BUCKETS) into[key] = (into[key] ?? 0) + tokens[key];
	into.fiveMinute =
		(into.fiveMinute ?? 0) + (tokens.cacheWriteTtl?.fiveMinute ?? 0);
	into.oneHour = (into.oneHour ?? 0) + (tokens.cacheWriteTtl?.oneHour ?? 0);
}

/**
 * Every day carries a split, and the split sums exactly to the merged day:
 * sessions, each token bucket, and each model's tokens.
 */
export function expectAccountsSumToHarness(
	days: Map<string, UsageHarnessDay>,
): void {
	expect(days.size).toBeGreaterThan(0);
	for (const [date, day] of days) {
		const accounts = day.accounts;
		expect(accounts, `${date} carries an account split`).toBeDefined();
		if (!accounts) continue;
		expect(
			accounts.reduce((sum, a) => sum + a.sessions, 0),
			`${date} sessions`,
		).toBe(day.sessions);
		const harnessTotal: Record<string, number> = {};
		const harnessByModel = new Map<string, Record<string, number>>();
		for (const m of day.models) {
			addInto(harnessTotal, m.tokens);
			const held = harnessByModel.get(m.model) ?? {};
			addInto(held, m.tokens);
			harnessByModel.set(m.model, held);
		}
		const accountTotal: Record<string, number> = {};
		const accountByModel = new Map<string, Record<string, number>>();
		for (const a of accounts) {
			addInto(accountTotal, a.tokens);
			const modelSum: Record<string, number> = {};
			addInto(modelSum, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
			for (const m of a.models) {
				addInto(modelSum, m.tokens);
				const held = accountByModel.get(m.model) ?? {};
				addInto(held, m.tokens);
				accountByModel.set(m.model, held);
			}
			expect(modelSum, `${date} ${a.account} models`).toEqual(
				(() => {
					const own: Record<string, number> = {};
					addInto(own, a.tokens);
					return own;
				})(),
			);
		}
		expect(accountTotal, `${date} tokens`).toEqual(harnessTotal);
		expect(
			Object.fromEntries(accountByModel),
			`${date} tokens by model`,
		).toEqual(Object.fromEntries(harnessByModel));
	}
}

const withoutZeros = (out: Record<string, number>): Record<string, number> =>
	Object.fromEntries(Object.entries(out).filter(([, n]) => n !== 0));

/** Sessions per account id over every day; accounts with none are left out. */
export function sessionsByAccount(
	days: Map<string, UsageHarnessDay>,
): Record<string, number> {
	const out: Record<string, number> = {};
	for (const day of days.values())
		for (const a of day.accounts ?? [])
			out[a.account] = (out[a.account] ?? 0) + a.sessions;
	return withoutZeros(out);
}

/** Total tokens per account id over every day; accounts with none are left out. */
export function tokensByAccount(
	days: Map<string, UsageHarnessDay>,
): Record<string, number> {
	const out: Record<string, number> = {};
	for (const day of days.values())
		for (const a of day.accounts ?? [])
			out[a.account] =
				(out[a.account] ?? 0) +
				a.tokens.input +
				a.tokens.output +
				a.tokens.cacheRead +
				a.tokens.cacheWrite;
	return withoutZeros(out);
}
