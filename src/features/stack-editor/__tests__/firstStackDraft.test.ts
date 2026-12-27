// @vitest-environment jsdom
import { expect, test } from "vitest";
import { describePicks } from "../firstStack";
import { getDraftKey, getInitialEditorState } from "../state/editorReducer";
import { selectGuestDraft, selectSavePayload } from "../state/editorSelectors";

test("picking without a plan preserves an older guest draft through sign-in", () => {
	const legacy = {
		name: "My studio",
		oneLiner: "Research for stories",
		description: "Notes",
		projects: [{ name: "Notebook", tags: [] }],
	};
	localStorage.setItem(getDraftKey(), JSON.stringify(legacy));
	const state = getInitialEditorState({ mode: "create", actor: {} });
	state.toolSubscriptions.push({
		toolSlug: "chatgpt",
		toolName: "ChatGPT",
		toolCategories: [],
		kind: "main",
		primaryUsageLabel: "",
		price: { pricingType: "fixed" },
		priceKind: "regular",
	});
	localStorage.setItem(getDraftKey(), JSON.stringify(selectGuestDraft(state)));
	const signedIn = getInitialEditorState({
		mode: "create",
		actor: {},
		creatorId: "creator",
	});
	const fallback = describePicks(signedIn.toolSubscriptions);
	expect(
		selectSavePayload({
			...signedIn,
			name: signedIn.name || fallback.name,
			oneLiner: signedIn.oneLiner || fallback.oneLiner,
		}),
	).toMatchObject({
		...legacy,
		toolSubscriptions: [
			{ toolSlug: "chatgpt", price: { pricingType: "fixed" } },
		],
	});
	localStorage.clear();
});
