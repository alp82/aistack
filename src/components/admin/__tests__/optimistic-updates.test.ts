import type { OptimisticLocalStore } from "convex/browser";
import { getFunctionName } from "convex/server";
import { describe, expect, it } from "vitest";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { editItem, moveItem } from "../optimisticNews";
import {
	dismissFlags,
	markLowQuality,
	removeAllPendingModels,
	removePendingModel,
	unmarkLowQuality,
} from "../optimisticUpdates";

function localStore(): OptimisticLocalStore {
	const values = new Map();
	const params = new Map();
	return {
		getQuery: (query, ..._args) => values.get(getFunctionName(query)),
		setQuery: (query, _args, value) => {
			values.set(getFunctionName(query), value);
			params.set(getFunctionName(query), _args);
		},
		getAllQueries: (query) => {
			const key = getFunctionName(query);
			return values.has(key)
				? [{ args: params.get(key), value: values.get(key) }]
				: [];
		},
	};
}

const stack = (id: string, created: number) => ({
	_id: id as Id<"stacks">,
	_creationTime: created,
	name: id,
	slug: id,
	oneLiner: "Test stack",
	creatorName: "Owner",
	flagCount: 2,
	publicationHold: undefined,
	firstFlaggedAt: 100,
});
const model = (id: string) => ({
	_id: id as Id<"models">,
	_creationTime: 1,
	name: id,
	slug: id,
	shortId: id,
	aliases: undefined,
	provider: "OpenAI",
	category: "coding" as const,
	iconStorageId: undefined,
	iconUrl: undefined,
	websiteUrl: undefined,
	contextWindow: undefined,
	description: undefined,
	reviewStatus: "pending" as const,
	createdBy: undefined,
	createdAt: 1,
	updatedAt: 1,
	submitterInfo: null,
});

describe("admin optimistic moderation", () => {
	it("moves a flagged stack into descending creation order without mutating the rollback snapshot", () => {
		const store = localStore();
		const flagged = [stack("middle", 2)];
		const low = [stack("new", 3), stack("old", 1)].map(
			({ firstFlaggedAt: _, ...row }) => ({ ...row, updatedAt: 100 }),
		);
		store.setQuery(api.admin.getFlaggedStacks, {}, flagged);
		store.setQuery(api.admin.getLowQualityStacks, {}, low);
		store.setQuery(api.admin.getQualityTabCount, {}, 1);
		store.setQuery(api.admin.getPendingReviewCount, {}, 5);
		markLowQuality(store, { stackId: flagged[0]._id });
		expect(
			store.getQuery(api.admin.getLowQualityStacks, {})?.map((row) => row.name),
		).toEqual(["new", "middle", "old"]);
		expect(store.getQuery(api.admin.getFlaggedStacks, {})).toEqual([]);
		expect(store.getQuery(api.admin.getQualityTabCount, {})).toBe(0);
		expect(store.getQuery(api.admin.getPendingReviewCount, {})).toBe(4);
		expect(flagged).toHaveLength(1);
		expect(low).toHaveLength(2);
		unmarkLowQuality(store, { stackId: flagged[0]._id });
		expect(store.getQuery(api.admin.getLowQualityStacks, {})).toEqual(low);
		expect(store.getQuery(api.admin.getFlaggedStacks, {})).toEqual([]);
		expect(store.getQuery(api.admin.getPendingReviewCount, {})).toBe(4);
	});

	it("keeps Review and Import counts consistent across individual and bulk approvals", () => {
		const store = localStore();
		const rows = [model("a"), model("b")];
		store.setQuery(api.admin.getPendingModels, {}, rows);
		store.setQuery(api.admin.getReviewTabCount, {}, 4);
		store.setQuery(api.admin.getImportTabCount, {}, 2);
		store.setQuery(api.admin.getPendingReviewCount, {}, 5);
		removePendingModel(store, { modelId: rows[0]._id });
		removePendingModel(store, { modelId: rows[0]._id });
		expect(store.getQuery(api.admin.getImportTabCount, {})).toBe(1);
		removeAllPendingModels(store);
		expect(store.getQuery(api.admin.getPendingModels, {})).toEqual([]);
		expect(store.getQuery(api.admin.getImportTabCount, {})).toBe(0);
		expect(store.getQuery(api.admin.getReviewTabCount, {})).toBe(2);
		expect(store.getQuery(api.admin.getPendingReviewCount, {})).toBe(3);
		expect(rows).toHaveLength(2);
	});

	it("leaves unloaded and unauthorized query results untouched", () => {
		const store = localStore();
		store.setQuery(api.admin.getFlaggedStacks, {}, null);
		dismissFlags(store, { stackId: stack("a", 1)._id });
		removeAllPendingModels(store);
		expect(store.getQuery(api.admin.getFlaggedStacks, {})).toBeNull();
		expect(store.getQuery(api.admin.getPendingModels, {})).toBeUndefined();
		expect(store.getQuery(api.admin.getQualityTabCount, {})).toBeUndefined();
	});
});

it("updates the open news row, digest, state counts and badge together", () => {
	const store = localStore();
	const itemId = "row" as Id<"newsItems">;
	const args = { key: "quick-add", limit: 20 };
	store.setQuery(api.news.listGroupItems, args, [
		{
			_id: itemId,
			_creationTime: 1,
			headline: "First",
			url: "https://example.org",
			urlKey: "example",
			intake: "quick-add",
			state: "inbox",
			collectedAt: 1,
			updatedAt: 1,
			licenseClass: "article",
			topicName: null,
			sourceName: null,
		},
	]);
	store.setQuery(api.news.inboxGroups, {}, [
		{
			key: args.key,
			sourceId: null,
			name: "Pasted by you",
			licenseClass: "article",
			count: 1,
			newestAt: 1,
		},
	]);
	store.setQuery(
		api.news.countItems,
		{},
		{ inbox: 1, approved: 3, discarded: 2 },
	);
	editItem(store, { itemId, headline: "Edited " });
	expect(store.getQuery(api.news.listGroupItems, args)?.[0].headline).toBe(
		"Edited",
	);
	moveItem(store, { itemId, state: "approved" });
	expect(store.getQuery(api.news.listGroupItems, args)).toEqual([]);
	expect(store.getQuery(api.news.inboxGroups, {})).toEqual([]);
	expect(store.getQuery(api.news.countItems, {})).toEqual({
		inbox: 0,
		approved: 4,
		discarded: 2,
	});
	expect(store.getQuery(api.news.getInboxBadgeCount, {})).toEqual({
		count: 0,
		hasMore: false,
	});
});

it("restores held stacks in order when unmarked, including badge totals", () => {
	const store = localStore();
	const first = stack("first", 2);
	const second = stack("second", 1);
	store.setQuery(api.admin.getHiddenStacks, {}, [first, second]);
	store.setQuery(api.admin.getLowQualityStacks, {}, []);
	store.setQuery(api.admin.getQualityTabCount, {}, 2);
	store.setQuery(api.admin.getPendingReviewCount, {}, 4);
	markLowQuality(store, { stackId: first._id });
	expect(store.getQuery(api.admin.getHiddenStacks, {})).toEqual([second]);
	expect(store.getQuery(api.admin.getLowQualityStacks, {})).toMatchObject([
		{ _id: first._id, publicationHold: true },
	]);
	unmarkLowQuality(store, { stackId: first._id });
	expect(
		store.getQuery(api.admin.getHiddenStacks, {})?.map((row) => row.name),
	).toEqual(["first", "second"]);
	expect(store.getQuery(api.admin.getQualityTabCount, {})).toBe(2);
	expect(store.getQuery(api.admin.getPendingReviewCount, {})).toBe(4);
});
