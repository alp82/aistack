import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { convexToJson, getConvexSize, type Infer, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";

const expected = v.union(v.literal("pending"), v.literal("approved"));
const previous = v.object({
	value: v.union(v.null(), v.boolean(), expected, v.literal("rejected")),
	updatedAt: v.number(),
});
const result = v.object({
	id: v.string(),
	status: v.union(
		v.literal("changed"),
		v.literal("would-change"),
		v.literal("skipped"),
	),
	previous: v.union(previous, v.null()),
	reason: v.optional(v.string()),
	receipt: v.optional(v.string()),
});
type Result = Infer<typeof result>;
type Previous = Infer<typeof previous>;
type Row = Doc<"stacks"> | Doc<"tools">;

// Include even edits that don't bump updatedAt. Bind the before image too so
// a copied or edited receipt cannot accidentally restore another value.
function receipt(row: Row, before: Previous) {
	const json = JSON.stringify(convexToJson({ row, before }));
	return bytesToHex(sha256(new TextEncoder().encode(json)));
}

function snapshot(row: Row): Previous {
	return {
		value:
			"reviewStatus" in row ? row.reviewStatus : (row.isLowQuality ?? null),
		updatedAt: row.updatedAt,
	};
}
function skip(id: string, reason: string, row?: Row | null): Result {
	return {
		id,
		status: "skipped",
		reason,
		previous: row ? snapshot(row) : null,
	};
}

async function change(
	ctx: MutationCtx,
	row: Row,
	apply = false,
): Promise<Result> {
	const id = row._id;
	const previous = snapshot(row);
	if (!apply) return { id, previous, status: "would-change" };
	const updatedAt = Date.now();
	let after: Row;
	if ("reviewStatus" in row) {
		const patch = { reviewStatus: "rejected", updatedAt } as const;
		await ctx.db.patch(row._id, patch);
		after = { ...row, ...patch };
	} else {
		const patch = { isLowQuality: true, updatedAt };
		await ctx.db.patch(row._id, patch);
		after = { ...row, ...patch };
	}
	return { id, previous, status: "changed", receipt: receipt(after, previous) };
}

// Large documents can exhaust the read budget before 25 ids. Process a
// prefix in that case. The caller advances by the returned length. Leave
// room for the final point reads of up to 1 MiB each.
const TARGET_BYTES = 4_000_000;

function checkBatch(items: unknown[]) {
	if (items.length > 25)
		throw new Error("Send at most 25 rows per transaction");
}

export const markStacks = internalMutation({
	args: { ids: v.array(v.string()), apply: v.optional(v.boolean()) },
	returns: v.array(result),
	handler: async (ctx, { ids, apply }) => {
		checkBatch(ids);
		const rows: Result[] = [];
		let bytes = 0;
		for (const id of new Set(ids)) {
			if (bytes >= TARGET_BYTES) break;
			const key = ctx.db.normalizeId("stacks", id);
			const stack = key && (await ctx.db.get(key));
			if (stack) bytes += getConvexSize(stack);
			if (!stack) rows.push(skip(id, "missing"));
			else if (stack.isLowQuality) rows.push(skip(id, "already-marked", stack));
			else {
				const inventory = await ctx.db
					.query("measuredInventory")
					.withIndex("by_stack", (q) => q.eq("stackId", stack._id))
					.first();
				const evidence =
					inventory ??
					(await ctx.db
						.query("measuredDays")
						.withIndex("by_stack", (q) => q.eq("stackId", stack._id))
						.first());
				if (evidence) {
					bytes += getConvexSize(evidence);
					rows.push(
						skip(id, inventory ? "measured-inventory" : "measured-days", stack),
					);
				} else rows.push(await change(ctx, stack, apply));
			}
		}
		return rows;
	},
});

// There is no reverse index on the embedded subscriptions. Read the unmarked
// range once per transaction, including absent flags. Fail closed at either
// budget, even if none of the rows seen so far mentions a candidate.
// One shared threshold leaves room for the last scan row and at least one
// tool read, even when an incomplete scan must report a refusal.
const TOOL_READ_BYTES = 5_500_000;
async function usedTools(
	ctx: MutationCtx,
	previewMarks: Set<string>,
	budget: { bytes: number },
) {
	const used = new Set<string>();
	const bundles = new Set<string>();
	let count = 0;

	for await (const stack of ctx.db
		.query("stacks")
		.withIndex("by_isLowQuality", (q) => q.lt("isLowQuality", true))) {
		budget.bytes += getConvexSize(stack);
		if (++count > 4000 || budget.bytes >= TOOL_READ_BYTES) return null;
		if (previewMarks.has(stack._id)) continue;
		for (const sub of stack.toolSubscriptions) used.add(sub.toolSlug);
		for (const sub of stack.bundleSubscriptions ?? [])
			bundles.add(sub.bundleSlug);
	}
	for (const slug of bundles) {
		if (++count > 4000) return null;
		const bundle = await ctx.db
			.query("bundles")
			.withIndex("by_slug", (q) => q.eq("slug", slug))
			.first();
		if (!bundle) continue;
		budget.bytes += getConvexSize(bundle);
		if (budget.bytes >= TOOL_READ_BYTES) return null;
		for (const tool of bundle.toolSlugs) used.add(tool);
	}
	return used;
}

export const rejectTools = internalMutation({
	args: {
		ids: v.array(v.string()),
		expectedStatus: expected,
		apply: v.optional(v.boolean()),
		previewMarks: v.optional(v.array(v.string())),
	},
	returns: v.array(result),
	handler: async (ctx, { ids, expectedStatus, apply, previewMarks }) => {
		checkBatch(ids);
		if (apply && previewMarks)
			throw new Error("Preview exclusions cannot be applied");
		const budget = { bytes: 0 };
		const used = await usedTools(ctx, new Set(previewMarks), budget);
		const rows: Result[] = [];

		for (const id of new Set(ids)) {
			if (rows.length && budget.bytes >= TOOL_READ_BYTES) break;
			const key = ctx.db.normalizeId("tools", id);
			const tool = key && (await ctx.db.get(key));
			if (tool) budget.bytes += getConvexSize(tool);
			if (!tool) rows.push(skip(id, "missing"));
			else if (tool.reviewStatus === "rejected")
				rows.push(skip(id, "already-rejected", tool));
			else if (tool.reviewStatus !== expectedStatus)
				rows.push(skip(id, "status-mismatch", tool));
			else if (!used) rows.push(skip(id, "usage-scan-limit", tool));
			else if (used.has(tool.slug)) rows.push(skip(id, "in-use", tool));
			else rows.push(await change(ctx, tool, apply));
		}
		return rows;
	},
});

export const undo = internalMutation({
	args: {
		table: v.union(v.literal("stacks"), v.literal("tools")),
		results: v.array(result),
		apply: v.optional(v.boolean()),
	},
	returns: v.array(result),
	handler: async (ctx, { table, results, apply }) => {
		checkBatch(results);
		const rows: Result[] = [];
		let bytes = 0;
		for (const entry of results) {
			if (bytes >= TARGET_BYTES) break;
			const { id, previous } = entry;
			const key = ctx.db.normalizeId(table, id);
			const row = key && (await ctx.db.get(key));
			if (row) bytes += getConvexSize(row);
			if (!row) rows.push(skip(id, "missing"));
			else if (entry.status !== "changed" || !previous || !entry.receipt)
				rows.push(skip(id, "not-applied", row));
			else if (receipt(row, previous) !== entry.receipt)
				rows.push(skip(id, "changed-since", row));
			else {
				const { value, updatedAt } = previous;
				if (
					"reviewStatus" in row &&
					row.reviewStatus === "rejected" &&
					(value === "pending" || value === "approved")
				) {
					if (apply)
						await ctx.db.patch(row._id, { reviewStatus: value, updatedAt });
				} else if (
					"toolSubscriptions" in row &&
					row.isLowQuality &&
					(value === null || value === false)
				) {
					if (apply)
						await ctx.db.patch(row._id, {
							isLowQuality: value ?? undefined,
							updatedAt,
						});
				} else {
					rows.push(skip(id, "invalid-restore", row));
					continue;
				}
				rows.push({
					id,
					status: apply ? "changed" : "would-change",
					previous: snapshot(row),
				});
			}
		}
		return rows;
	},
});
