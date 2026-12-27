/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.{js,ts}");
const { markStacks, rejectTools, undo } = internal.moderation;
async function fixture() {
	const t = convexTest(schema, modules);
	const ids = await t.run(async ({ db }) => {
		const creatorId = await db.insert("creators", {
			name: "User",
			slug: "user",
			verified: false,
			personalPages: [],
			projectPages: [],
			createdAt: 1,
		});
		const base = { name: "test", shortId: "test", createdAt: 1, updatedAt: 2 };
		const stack = (slug: string, isLowQuality?: boolean) =>
			db.insert("stacks", {
				...base,
				slug,
				creatorId,
				oneLiner: "test",
				hasUsageComponent: false,
				isLowQuality,
				toolSubscriptions: [
					{
						toolSlug: slug,
						kind: "main",
						primaryUsageLabel: "x",
						price: { pricingType: "fixed" },
						priceKind: "regular",
					},
				],
				bundleSubscriptions: [{ bundleSlug: "bundle", tierId: "tier" }],
			});
		const tool = (
			slug: string,
			reviewStatus: "approved" | "pending" | "rejected" = "pending",
		) =>
			db.insert("tools", {
				...base,
				slug,
				reviewStatus,
				categories: [],
				tiers: [],
			});
		const absent = await stack("used");
		const clear = await stack("clear", false);
		const marked = await stack("marked", true);
		const days = await stack("days");
		const inventory = await stack("inventory");
		const flag = await db.insert("stackFlags", {
			userId: "reporter",
			stackId: absent,
			createdAt: 1,
		});
		const times = { capturedAt: 1, receivedAt: 1 };
		await db.insert("measuredDays", {
			stackId: days,
			...times,
			date: "2020-01-01",
			aggregateVersion: "v1",
			fingerprint: "a",
		});
		await db.insert("measuredInventory", {
			stackId: inventory,
			...times,
			harness: "h",
			harnessVersion: null,
			modelsSeen: [],
			pricingTable: null,
			inventory: {
				builtinTools: [],
				mcpServers: [],
				skills: [],
				subagents: [],
				slashCommands: [],
				withheld: {
					builtinTools: 0,
					mcpServers: 0,
					skills: 0,
					subagents: 0,
					slashCommands: 0,
				},
			},
		});
		await db.insert("bundles", {
			...base,
			slug: "bundle",
			toolSlugs: ["bundled"],
			tiers: [],
			reviewStatus: "approved",
		});
		return {
			absent,
			clear,
			marked,
			days,
			inventory,
			flag,
			used: await tool("used"),
			usedFalse: await tool("clear"),
			markedOnly: await tool("marked"),
			bundled: await tool("bundled"),
			free: await tool("free"),
			approved: await tool("approved", "approved"),
			rejected: await tool("rejected", "rejected"),
		};
	});
	const read = () =>
		t.run(async ({ db }) =>
			Promise.all(
				[
					ids.absent,
					ids.clear,
					...Object.values(ids).filter(
						(id) => id !== ids.absent && id !== ids.clear,
					),
				].map((id) => db.get(id)),
			),
		);
	return { t, ...ids, read };
}
test("stack guards, preview, exact undo including absent vs false and retained reports", async () => {
	const { t, absent, clear, marked, days, inventory, read } = await fixture();
	const ids = ["missing", marked, days, inventory, absent, clear, clear];
	const before = await read();
	const preview = await t.mutation(markStacks, { ids });
	expect(preview.map((r) => r.reason ?? r.status)).toEqual([
		"missing",
		"already-marked",
		"measured-days",
		"measured-inventory",
		"would-change",
		"would-change",
	]);
	expect(await read()).toEqual(before);
	const results = await t.mutation(markStacks, { ids, apply: true });
	expect(results.map((r) => r.previous?.value)).toEqual([
		undefined,
		true,
		null,
		null,
		null,
		false,
	]);
	expect(results.map((r) => r.reason ?? r.status)).toEqual([
		"missing",
		"already-marked",
		"measured-days",
		"measured-inventory",
		"changed",
		"changed",
	]);
	const applied = await read();
	expect(applied.slice(0, 2)).toMatchObject([
		{ isLowQuality: true },
		{ isLowQuality: true },
	]);
	expect(applied.slice(2)).toEqual(before.slice(2));
	const args = { table: "stacks", results } as const;
	expect(
		(await t.mutation(undo, args)).map((r) => r.reason ?? r.status),
	).toEqual([
		"missing",
		"not-applied",
		"not-applied",
		"not-applied",
		"would-change",
		"would-change",
	]);
	expect(await read()).toEqual(applied);
	await t.mutation(undo, { ...args, apply: true });
	expect(await read()).toEqual(before);
});
test("tool usage includes false and absent flags and bundles. Expected status is mandatory", async () => {
	const {
		t,
		used,
		usedFalse,
		bundled,
		markedOnly,
		free,
		approved,
		rejected,
		read,
	} = await fixture();
	const args = {
		ids: [
			"missing",
			used,
			usedFalse,
			bundled,
			rejected,
			approved,
			free,
			markedOnly,
		],
		expectedStatus: "pending" as const,
	};
	const before = await read();
	const guards = [
		"missing",
		"in-use",
		"in-use",
		"in-use",
		"already-rejected",
		"status-mismatch",
	];
	const preview = await t.mutation(rejectTools, args);
	expect(preview.map((r) => r.reason ?? r.status)).toEqual([
		...guards,
		"would-change",
		"would-change",
	]);
	expect(await read()).toEqual(before);
	const results = await t.mutation(rejectTools, { ...args, apply: true });
	expect(results.map((r) => r.reason ?? r.status)).toEqual([
		...guards,
		"changed",
		"changed",
	]);
	expect(await t.run(({ db }) => db.get(free))).toMatchObject({
		reviewStatus: "rejected",
	});
	const applied = await read();
	await t.mutation(undo, { table: "tools", results });
	expect(await read()).toEqual(applied);
	await t.mutation(undo, { table: "tools", results, apply: true });
	expect(await read()).toEqual(before);
	const approvedRun = await t.mutation(rejectTools, {
		ids: [approved, free],
		expectedStatus: "approved",
		apply: true,
	});
	expect(approvedRun.map((r) => r.reason ?? r.status)).toEqual([
		"changed",
		"status-mismatch",
	]);
	await t.mutation(undo, { table: "tools", results: approvedRun, apply: true });
	expect(await read()).toEqual(before);
});
test("combined preview cannot bypass the live usage check", async () => {
	const { t, absent, used } = await fixture();
	const args = {
		ids: [used],
		expectedStatus: "pending" as const,
		previewMarks: [absent],
	};
	expect((await t.mutation(rejectTools, args))[0].status).toBe("would-change");
	await expect(
		t.mutation(rejectTools, { ...args, apply: true }),
	).rejects.toThrow("Preview");
	expect(
		(
			await t.mutation(rejectTools, {
				ids: [used],
				expectedStatus: "pending",
				apply: true,
			})
		)[0].reason,
	).toBe("in-use");
});
test("undo refuses later changes even without an updatedAt bump", async () => {
	const { t, absent, clear, free, approved, read } = await fixture();
	const stacks = await t.mutation(markStacks, {
		ids: [absent, clear],
		apply: true,
	});
	const tools = await t.mutation(rejectTools, {
		ids: [free],
		expectedStatus: "pending",
		apply: true,
	});
	const other = await t.mutation(rejectTools, {
		ids: [approved],
		expectedStatus: "approved",
		apply: true,
	});
	await t.run(async ({ db }) => {
		await db.patch(absent, { isLowQuality: false });
		await db.patch(clear, { name: "edited" });
		await db.patch(free, { reviewStatus: "approved" });
		await db.patch(approved, { updatedAt: 123 });
	});
	const later = await read();
	for (const table of ["stacks", "tools"] as const) {
		const results = table === "stacks" ? stacks : [...tools, ...other];
		expect(
			(await t.mutation(undo, { table, results, apply: true })).map(
				(r) => r.reason,
			),
		).toEqual(["changed-since", "changed-since"]);
	}
	expect(await read()).toEqual(later);
});
test("rejects oversized transactions", async () => {
	const { t } = await fixture();
	await expect(
		t.mutation(markStacks, { ids: Array(26).fill("missing") }),
	).rejects.toThrow("25");
});
test("a bounded incomplete scan never permits a rejection", async () => {
	const { t, free, absent } = await fixture();
	const largeIds = await t.run(async ({ db }) => {
		const ids = [];
		const stack = await db.get(absent);
		if (!stack) throw new Error("Missing fixture");
		for (let i = 0; i < 8; i++) {
			ids.push(
				await db.insert("stacks", {
					creatorId: stack.creatorId,
					slug: String(i),
					shortId: String(i),
					name: "large",
					oneLiner: "test",
					description: "x".repeat(800_000),
					toolSubscriptions: [],
					hasUsageComponent: false,
					createdAt: 1,
					updatedAt: 2,
				}),
			);
		}
		return ids;
	});
	const prefix = await t.mutation(markStacks, { ids: largeIds });
	expect(prefix.map((r) => r.id)).toEqual(largeIds.slice(0, 5));
	const results = await t.mutation(rejectTools, {
		ids: [free],
		expectedStatus: "pending",
		apply: true,
	});
	expect(results[0].reason).toBe("usage-scan-limit");
	expect(await t.run(({ db }) => db.get(free))).toMatchObject({
		reviewStatus: "pending",
	});
});
test("undo rejects modified previous values, dry runs and duplicate undo", async () => {
	const { t, free, read } = await fixture();
	const args = { ids: [free], expectedStatus: "pending" as const };
	const preview = await t.mutation(rejectTools, args);
	const results = await t.mutation(rejectTools, { ...args, apply: true });
	const applied = await read();
	const changed = {
		...results[0],
		previous: { value: "approved" as const, updatedAt: 2 },
	};
	const undoArgs = { table: "tools" as const, apply: true, results };
	expect(
		(
			await t.mutation(undo, { ...undoArgs, results: [...preview, changed] })
		).map((r) => r.reason),
	).toEqual(["not-applied", "changed-since"]);
	expect(await read()).toEqual(applied);
	await t.mutation(undo, undoArgs);
	expect((await t.mutation(undo, undoArgs))[0].reason).toBe("changed-since");
});

test("tool reads spend the remaining stack scan budget and resume at the next id", async () => {
	const { t, absent } = await fixture();
	const ids = await t.run(async ({ db }) => {
		const stack = await db.get(absent);
		if (!stack) throw new Error("Missing fixture");
		const large = "x".repeat(900_000);
		for (let i = 0; i < 5; i++) {
			await db.insert("stacks", {
				creatorId: stack.creatorId,
				slug: String(i),
				shortId: String(i),
				name: "large",
				oneLiner: "test",
				description: large,
				toolSubscriptions: [],
				hasUsageComponent: false,
				createdAt: 1,
				updatedAt: 2,
			});
		}
		const ids = [];
		for (let i = 0; i < 4; i++) {
			ids.push(
				await db.insert("tools", {
					name: large,
					slug: String(i),
					shortId: String(i),
					categories: [],
					tiers: [],
					reviewStatus: "pending",
					createdAt: 1,
					updatedAt: 2,
				}),
			);
		}
		return ids;
	});
	const first = await t.mutation(rejectTools, {
		ids,
		expectedStatus: "pending",
	});
	expect(first.map((r) => r.id)).toEqual(ids.slice(0, 2));
	expect(first.map((r) => r.status)).toEqual(["would-change", "would-change"]);
	const next = await t.mutation(rejectTools, {
		ids: ids.slice(first.length),
		expectedStatus: "pending",
	});
	expect(next.map((r) => r.id)).toEqual(ids.slice(2));
});
