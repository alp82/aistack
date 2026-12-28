import type { OptimisticLocalStore } from "convex/browser";
import type { FunctionArgs } from "convex/server";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";

type CountQuery = typeof api.admin.getReviewTabCount;
function decrement(
	store: OptimisticLocalStore,
	queries: CountQuery[],
	amount: number,
) {
	for (const query of queries) {
		const count = store.getQuery(query, {});
		if (count != null) store.setQuery(query, {}, Math.max(0, count - amount));
	}
}

export function removePendingTool(
	store: OptimisticLocalStore,
	{ toolId }: { toolId: Id<"tools"> },
) {
	const rows = store.getQuery(api.admin.getPendingTools, {});
	if (!rows) return;
	const remaining = rows.filter((row) => row._id !== toolId);
	store.setQuery(api.admin.getPendingTools, {}, remaining);
	decrement(
		store,
		[api.admin.getReviewTabCount, api.admin.getPendingReviewCount],
		rows.length - remaining.length,
	);
}

export function removePendingBundle(
	store: OptimisticLocalStore,
	{ bundleId }: { bundleId: Id<"bundles"> },
) {
	const rows = store.getQuery(api.admin.getPendingBundles, {});
	if (!rows) return;
	const remaining = rows.filter((row) => row._id !== bundleId);
	store.setQuery(api.admin.getPendingBundles, {}, remaining);
	decrement(
		store,
		[api.admin.getReviewTabCount, api.admin.getPendingReviewCount],
		rows.length - remaining.length,
	);
}

export function removePendingModel(
	store: OptimisticLocalStore,
	{ modelId }: { modelId: Id<"models"> },
) {
	const rows = store.getQuery(api.admin.getPendingModels, {});
	if (!rows) return;
	const remaining = rows.filter((row) => row._id !== modelId);
	store.setQuery(api.admin.getPendingModels, {}, remaining);
	decrement(
		store,
		[
			api.admin.getReviewTabCount,
			api.admin.getPendingReviewCount,
			api.admin.getImportTabCount,
		],
		rows.length - remaining.length,
	);
}

export function removePendingSuggestion(
	store: OptimisticLocalStore,
	{ suggestionId }: { suggestionId: Id<"toolEditSuggestions"> },
) {
	const rows = store.getQuery(api.admin.getPendingToolEditSuggestions, {});
	if (!rows) return;
	const remaining = rows.filter((row) => row._id !== suggestionId);
	store.setQuery(api.admin.getPendingToolEditSuggestions, {}, remaining);
	decrement(
		store,
		[api.admin.getReviewTabCount, api.admin.getPendingReviewCount],
		rows.length - remaining.length,
	);
}

export function removeAllPendingModels(store: OptimisticLocalStore) {
	const rows = store.getQuery(api.admin.getPendingModels, {});
	if (!rows) return;
	store.setQuery(api.admin.getPendingModels, {}, []);
	decrement(
		store,
		[
			api.admin.getReviewTabCount,
			api.admin.getPendingReviewCount,
			api.admin.getImportTabCount,
		],
		rows.length,
	);
}

export function dismissFlags(
	store: OptimisticLocalStore,
	{ stackId }: { stackId: Id<"stacks"> },
) {
	const rows = store.getQuery(api.admin.getFlaggedStacks, {});
	if (!rows) return;
	const remaining = rows.filter((row) => row._id !== stackId);
	store.setQuery(api.admin.getFlaggedStacks, {}, remaining);
	decrement(
		store,
		[api.admin.getQualityTabCount, api.admin.getPendingReviewCount],
		rows.length - remaining.length,
	);
}

const qualityCounts = [
	api.admin.getQualityTabCount,
	api.admin.getPendingReviewCount,
];
type StackArgs = { stackId: Id<"stacks"> };

export function approveStack(
	store: OptimisticLocalStore,
	{ stackId }: StackArgs,
) {
	const rows = store.getQuery(api.admin.getHiddenStacks, {});
	if (!rows) return;
	const remaining = rows.filter((row) => row._id !== stackId);
	if (remaining.length === rows.length) return;
	store.setQuery(api.admin.getHiddenStacks, {}, remaining);
	decrement(store, qualityCounts, 1);
}

export function markLowQuality(
	store: OptimisticLocalStore,
	args: FunctionArgs<typeof api.admin.markStackLowQuality>,
) {
	const hidden = store
		.getQuery(api.admin.getHiddenStacks, {})
		?.find((row) => row._id === args.stackId);
	const flagged = store
		.getQuery(api.admin.getFlaggedStacks, {})
		?.find((row) => row._id === args.stackId);
	const stack = hidden ?? flagged;
	const low = store.getQuery(api.admin.getLowQualityStacks, {});
	if (stack && low && !low.some((row) => row._id === args.stackId)) {
		const details = store.getQuery(api.admin.getQualityDetails, {
			stackId: args.stackId,
		});
		const moved = {
			_id: stack._id,
			_creationTime: stack._creationTime,
			name: stack.name,
			slug: stack.slug,
			oneLiner: stack.oneLiner,
			creatorName: flagged?.creatorName ?? details?.creatorName ?? "Unknown",
			flagCount: flagged?.flagCount ?? 0,
			publicationHold: hidden ? (true as const) : undefined,
			updatedAt: Date.now(),
		};
		store.setQuery(
			api.admin.getLowQualityStacks,
			{},
			[...low, moved].sort((a, b) => b._creationTime - a._creationTime),
		);
	}
	if (args.reject?.length) {
		const ids = new Set(args.reject.map((t) => t.toolId));
		for (const { args: params, value } of store.getAllQueries(
			api.admin.getQualityDetails,
		)) {
			if (!value?.tools.some((t) => t.toolId && ids.has(t.toolId))) continue;
			store.setQuery(api.admin.getQualityDetails, params, {
				...value,
				tools: value.tools.map((t) =>
					t.toolId && ids.has(t.toolId)
						? { ...t, reviewStatus: "rejected" as const }
						: t,
				),
			});
		}
		const pending = store.getQuery(api.admin.getPendingTools, {});
		if (pending)
			store.setQuery(
				api.admin.getPendingTools,
				{},
				pending.filter((row) => !ids.has(row._id)),
			);
		decrement(
			store,
			[api.admin.getReviewTabCount, api.admin.getPendingReviewCount],
			args.reject.filter(
				(t) =>
					t.pending &&
					(!pending || pending.some((row) => row._id === t.toolId)),
			).length,
		);
	}
	// A reported hidden stack counts in both queues.
	approveStack(store, args);
	dismissFlags(store, args);
}

export function unmarkLowQuality(store: OptimisticLocalStore, args: StackArgs) {
	const rows = store.getQuery(api.admin.getLowQualityStacks, {});
	const stack = rows?.find((row) => row._id === args.stackId);
	if (!rows || !stack) return;
	store.setQuery(
		api.admin.getLowQualityStacks,
		{},
		rows.filter((row) => row._id !== args.stackId),
	);
	const hidden = store.getQuery(api.admin.getHiddenStacks, {});
	if (
		stack.publicationHold &&
		hidden &&
		!hidden.some((row) => row._id === args.stackId)
	) {
		const { _id, _creationTime, name, slug, oneLiner } = stack;
		store.setQuery(
			api.admin.getHiddenStacks,
			{},
			[...hidden, { _id, _creationTime, name, slug, oneLiner }].sort(
				(a, b) => b._creationTime - a._creationTime,
			),
		);
		decrement(store, qualityCounts, -1);
	}
	dismissFlags(store, args);
}

export function approveTool(
	store: OptimisticLocalStore,
	args: { toolId: Id<"tools"> },
) {
	const tool = store
		.getQuery(api.admin.getPendingTools, {})
		?.find((row) => row._id === args.toolId);
	if (!tool) return;
	const released = new Set(
		tool.stacks.filter((stack) => stack.held).map((stack) => stack.slug),
	);
	removePendingTool(store, args);
	if (!released.size) return;
	decrement(store, qualityCounts, released.size);
	const hidden = store.getQuery(api.admin.getHiddenStacks, {});
	if (hidden)
		store.setQuery(
			api.admin.getHiddenStacks,
			{},
			hidden.filter((row) => !released.has(row.slug)),
		);
	// A second fast approval may share the same held stacks.
	const pending = store.getQuery(api.admin.getPendingTools, {});
	if (pending)
		store.setQuery(
			api.admin.getPendingTools,
			{},
			pending.map((row) => ({
				...row,
				stacks: row.stacks.map((stack) =>
					released.has(stack.slug) ? { ...stack, held: false } : stack,
				),
			})),
		);
}
