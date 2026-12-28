import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import { getFunctionName } from "convex/server";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { AdminActions, AdminTabButton } from "../AdminActions";
import { AdminQualityTab } from "../AdminQualityTab";
import { AdminReviewTab } from "../AdminReviewTab";
import { NewsInboxSection } from "../NewsInboxSection";

function mount(children: ReactNode, results: Record<string, unknown>) {
	const client = new ConvexReactClient("http://127.0.0.1:3210");
	vi.spyOn(client, "watchQuery").mockImplementation((...[query]) => ({
		onUpdate: () => () => {},
		localQueryResult: () => results[getFunctionName(query)],
		localQueryLogs: () => undefined,
		journal: () => undefined,
	}));
	vi.spyOn(client, "query").mockResolvedValue([{ slug: "Old", count: 1 }]);
	let succeed: () => void;
	let refuse: (reason: Error) => void;
	const mutation = vi.spyOn(client, "mutation").mockImplementation(
		() =>
			new Promise((resolve, reject) => {
				succeed = () => resolve(null);
				refuse = reject;
			}),
	);
	render(
		<ConvexProvider client={client}>
			<AdminActions>{children}</AdminActions>
		</ConvexProvider>,
	);
	return {
		mutation,
		succeed: () => act(async () => succeed()),
		fail: () => act(async () => refuse(new Error("Save refused"))),
	};
}

it("keeps the review editor and draft on refusal and blocks only that decision", async () => {
	const tools = ["Old", "Another"].map((name) => ({
		_id: name,
		name,
		slug: name,
		categories: ["coding"],
		websiteUrl: "https://example.org",
		iconUrl: "https://example.org/icon.png",
		tiers: [{ tierId: "1", name: "Free", pricing: { pricingType: "usage" } }],
		stacks: [],
		createdAt: 1,
	}));
	const navigate = vi.fn();
	const { mutation, fail } = mount(
		<>
			<AdminTabButton onClick={navigate}>Quality</AdminTabButton>
			<AdminReviewTab />
			<AdminQualityTab />
		</>,
		{
			"admin:getHiddenStacks": [{ _id: "first", slug: "first", name: "First" }],
			"admin:getQualityDetails": {
				tools: [
					{ toolId: "Old", name: "Old", slug: "Old", reviewStatus: "pending" },
				],
			},
			"admin:getPendingTools": tools,
		},
	);
	await screen.findByText("Mark Low Quality + reject 1 tool");
	const box = screen.getByLabelText("Reject Old");
	fireEvent.click(box);
	fireEvent.click(box);
	fireEvent.click(screen.getAllByText("Edit")[0]);
	const dialog = within(screen.getByRole("dialog"));
	fireEvent.change(dialog.getByDisplayValue("Old"), {
		target: { value: "My corrected tool" },
	});
	fireEvent.click(dialog.getByText("Save Changes"));
	expect(dialog.getByText("Saving...")).toBeDisabled();
	expect(dialog.getByDisplayValue("My corrected tool")).toBeDisabled();
	const tab = screen.getByText("Quality");
	expect(tab).toBeDisabled();
	fireEvent.click(tab);
	tab.focus();
	expect(tab).not.toHaveFocus();
	fireEvent.keyDown(tab, { key: "Enter" });
	expect(navigate).not.toHaveBeenCalled();
	expect(screen.queryByLabelText("Reject Old")).toBeNull();
	expect(screen.getByText("Mark Low Quality")).toBeInTheDocument();
	const buttons = screen.getAllByText("Approve");
	fireEvent.click(buttons[0]);
	expect(mutation).toHaveBeenCalledTimes(1);
	expect(buttons[1]).toBeEnabled();
	await fail();
	expect(dialog.getByDisplayValue("My corrected tool")).toBeEnabled();
	expect(tab).toBeEnabled();
	expect(dialog.getByText(/Save refused/)).toBeInTheDocument();
	expect(screen.getByRole("alert")).toHaveTextContent("Old");
});

it("validates a blank news headline and protects a refused draft until discarded", async () => {
	const items = ["Story", "Another"].map((headline) => ({
		_id: headline,
		headline,
		state: "inbox",
		collectedAt: 1,
		url: "https://example.org",
	}));
	const { mutation, fail, succeed } = mount(<NewsInboxSection />, {
		"news:listTopics": [{ _id: "topic", name: "Topic one" }],
		"news:listSources": [],
		"news:inboxGroups": [{ key: "quick-add", name: "Pasted by you", count: 2 }],
		"news:listGroupItems": items,
	});
	fireEvent.click(screen.getByText("Pasted by you"));
	fireEvent.click(screen.getByText("Story"));
	const topic = screen.getByLabelText("Topic");
	fireEvent.change(topic, { target: { value: "topic" } });
	await fail();
	expect(screen.getByLabelText("Approve Story")).toBeDisabled();
	fireEvent.change(topic, { target: { value: "topic" } });
	await succeed();
	expect(screen.getByLabelText("Approve Story")).toBeEnabled();
	mutation.mockClear();
	fireEvent.change(screen.getByLabelText("Summary"), {
		target: { value: "Corrected" },
	});
	fireEvent.change(screen.getByLabelText("Headline"), {
		target: { value: " " },
	});
	fireEvent.click(screen.getByText("Save"));
	expect(screen.getByText("An item needs a headline")).toBeInTheDocument();
	expect(mutation).not.toHaveBeenCalled();
	fireEvent.change(screen.getByLabelText("Headline"), {
		target: { value: "Edited" },
	});
	fireEvent.click(screen.getByText("Save"));
	fireEvent.click(screen.getByLabelText("Approve Story"));
	expect(mutation).toHaveBeenCalledTimes(1);
	expect(screen.getByLabelText("Approve Another")).toBeEnabled();
	await fail();
	expect(screen.getByLabelText("Approve Story")).toBeDisabled();
	fireEvent.change(topic, { target: { value: "topic" } });
	await succeed();
	expect(screen.getByLabelText("Approve Story")).toBeDisabled();
	expect(screen.getByLabelText("Summary")).toHaveValue("Corrected");
	expect(screen.getByLabelText("Headline")).toHaveValue("Edited");
	fireEvent.click(screen.getByText("Story"));
	expect(screen.getByLabelText("Approve Story")).toBeEnabled();
});
