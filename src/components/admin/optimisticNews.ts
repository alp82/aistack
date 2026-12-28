import type { OptimisticLocalStore } from "convex/browser";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";

const news = api.news;

export function editSource(
	store: OptimisticLocalStore,
	args:
		| FunctionArgs<typeof news.setSourceEnabled>
		| FunctionArgs<typeof news.setSourceMinPoints>,
) {
	const rows = store.getQuery(news.listSources, {});
	if (rows)
		store.setQuery(
			news.listSources,
			{},
			rows.map((row) =>
				row._id === args.sourceId
					? {
							...row,
							...("enabled" in args
								? { enabled: args.enabled }
								: { minPoints: args.minPoints }),
						}
					: row,
			),
		);
}
export function deleteSource(
	store: OptimisticLocalStore,
	{ sourceId }: FunctionArgs<typeof news.deleteSource>,
) {
	const rows = store.getQuery(news.listSources, {});
	if (rows)
		store.setQuery(
			news.listSources,
			{},
			rows.filter((row) => row._id !== sourceId),
		);
}
export function editTopic(
	store: OptimisticLocalStore,
	args:
		| FunctionArgs<typeof news.renameTopic>
		| FunctionArgs<typeof news.deleteTopic>,
) {
	const rows = store.getQuery(news.listTopicsWithCounts, {});
	if (!rows) return;
	const { topicId } = args;
	if ("name" in args)
		store.setQuery(
			news.listTopicsWithCounts,
			{},
			rows.map((row) =>
				row._id === topicId ? { ...row, name: args.name.trim() } : row,
			),
		);
	else
		store.setQuery(
			news.listTopicsWithCounts,
			{},
			rows.filter((row) => row._id !== topicId),
		);
}

type Item = NonNullable<FunctionReturnType<typeof news.listItems>>[number];

export function editItem(
	store: OptimisticLocalStore,
	args: FunctionArgs<typeof news.updateItem>,
) {
	const edit = (row: Item): Item =>
		row._id !== args.itemId
			? row
			: {
					...row,
					...(args.headline !== undefined
						? { headline: args.headline.trim() }
						: {}),
					...(args.summary !== undefined
						? { summary: args.summary.trim() || undefined }
						: {}),
					...(args.topicId !== undefined
						? {
								topicId: args.topicId ?? undefined,
								topicName:
									store
										.getQuery(news.listTopics, {})
										?.find((t) => t._id === args.topicId)?.name ?? null,
							}
						: {}),
				};
	for (const { args, value } of store.getAllQueries(news.listItems))
		if (value) store.setQuery(news.listItems, args, value.map(edit));
	for (const { args, value } of store.getAllQueries(news.listGroupItems))
		if (value) store.setQuery(news.listGroupItems, args, value.map(edit));
}

export function moveItem(
	store: OptimisticLocalStore,
	{ itemId, state }: FunctionArgs<typeof news.setItemState>,
) {
	const lists = store.getAllQueries(news.listItems);
	const groups = store.getAllQueries(news.listGroupItems);
	const item = [...lists, ...groups]
		.flatMap((q) => q.value ?? [])
		.find((row) => row._id === itemId);
	if (!item || item.state === state) return;
	const counts = store.getQuery(news.countItems, {});
	if (counts) {
		const next = {
			...counts,
			[item.state]: counts[item.state] - 1,
			[state]: counts[state] + 1,
		};
		store.setQuery(news.countItems, {}, next);
		store.setQuery(
			news.getInboxBadgeCount,
			{},
			{ count: Math.min(99, next.inbox), hasMore: next.inbox > 99 },
		);
	}
	for (const { args, value } of lists) {
		if (!value) continue;
		const rows = value.filter((row) => row._id !== itemId);
		if (args.state === state) rows.push({ ...item, state });
		store.setQuery(
			news.listItems,
			args,
			rows.sort((a, b) => b.collectedAt - a.collectedAt).slice(0, 100),
		);
	}
	if (item.state !== "inbox" && state !== "inbox") return;
	const key = item.sourceId
		? `source:${item.sourceId}`
		: item.intake === "quick-add"
			? "quick-add"
			: "unsourced";
	const date = (row: Item) => row.publishedAt ?? row.collectedAt;
	for (const { args, value } of groups) {
		if (!value || args.key !== key) continue;
		const rows = value.filter((row) => row._id !== itemId);
		if (state === "inbox") rows.push({ ...item, state });
		store.setQuery(
			news.listGroupItems,
			args,
			rows.sort((a, b) => date(b) - date(a)).slice(0, args.limit ?? 100),
		);
	}
	const digest = store.getQuery(news.inboxGroups, {});
	if (!digest) return;
	const delta = state === "inbox" ? 1 : -1;
	const next = digest
		.map((group) =>
			group.key === key
				? {
						...group,
						count: group.count + delta,
						newestAt:
							delta > 0 ? Math.max(group.newestAt, date(item)) : group.newestAt,
					}
				: group,
		)
		.filter((g) => g.count > 0);
	if (delta > 0 && !next.some((g) => g.key === key))
		next.push({
			key,
			sourceId: item.sourceId ?? null,
			name:
				item.sourceName ??
				(key === "quick-add" ? "Pasted by you" : "Source removed"),
			licenseClass: item.licenseClass,
			count: 1,
			newestAt: date(item),
		});
	store.setQuery(
		news.inboxGroups,
		{},
		next.sort((a, b) => b.count - a.count || b.newestAt - a.newestAt),
	);
}
