import { fireEvent, render, screen } from "@testing-library/react";
import { getFunctionName } from "convex/server";
import { beforeEach, expect, it, vi } from "vitest";
import { AdminQualityTab } from "../AdminQualityTab";

const backend = vi.hoisted(() => ({
	queues: {} as Record<string, unknown>,
	hidden: [] as unknown,
	legacy: false,
	next: null as string | null,
	second: [] as unknown[],
}));

beforeEach(() => {
	backend.queues = {};
	backend.hidden = [];
	backend.legacy = false;
	backend.next = null;
	backend.second = [];
});

vi.mock("convex/react", () => ({
	useMutation: () => ({ withOptimisticUpdate: () => vi.fn() }),
	useQueries: ({
		page,
		rows,
	}: {
		page?: { args: { queue: string; cursor: string | null } };
		rows?: { query: Parameters<typeof getFunctionName>[0] };
	}) => {
		if (rows) {
			const name = getFunctionName(rows.query);
			return {
				rows:
					name === "admin:getHiddenStacks"
						? backend.hidden
						: (backend.queues[name] ?? []),
			};
		}
		if (backend.legacy)
			return {
				page: new Error(
					"Could not find public function for 'admin:getQualityPage'",
				),
			};
		if (!page) throw new Error("Missing page query");
		const { queue, cursor } = page.args;
		const cards =
			queue === "hidden"
				? backend.hidden
				: (backend.queues[
						queue === "flagged"
							? "admin:getFlaggedStacks"
							: "admin:getLowQualityStacks"
					] ?? []);
		return {
			page:
				cards instanceof Error
					? cards
					: {
							cards: cursor ? backend.second : cards,
							next: queue === "hidden" && !cursor ? backend.next : null,
						},
		};
	},
}));

it("keeps the other queues available during a web-first deploy and recovers when the query lands", () => {
	backend.legacy = true;
	backend.hidden = new Error("Missing hidden list");
	const { rerender } = render(<AdminQualityTab />);
	expect(screen.getByText("Flagged Stacks")).toBeInTheDocument();
	expect(screen.getByText("Low Quality Stacks")).toBeInTheDocument();
	expect(screen.getByRole("status")).toHaveTextContent(
		"temporarily unavailable",
	);
	expect(screen.queryByText("No hidden stacks awaiting review")).toBeNull();
	backend.hidden = [{ _id: "stack", name: "Draft", slug: "draft-abc123" }];
	rerender(<AdminQualityTab />);
	expect(screen.queryByRole("status")).toBeNull();
	expect(screen.getByText("Draft")).toBeInTheDocument();
	expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument();
});

it("expands only long descriptions and keeps submitted URLs as plain text", () => {
	backend.hidden = [
		{
			_id: "one",
			name: "Notes",
			slug: "notes-123",
			oneLiner: "Research",
			description: `${"Long description ".repeat(20)}https://example.org`,
			creatorName: "Sam",
			projectCount: 1,
			fixedTotal: { amount: 20 },
			tools: [
				{ name: "Writer", slug: "writer", reviewStatus: "pending" },
				{ name: "Chat", slug: "chat", reviewStatus: "rejected" },
			],
		},
		{
			_id: "two",
			name: "Draft",
			slug: "draft-abc",
			description: "Short text",
			projectCount: 0,
			tools: [],
		},
	];
	render(<AdminQualityTab />);
	for (const text of [
		"Short text",
		"pending",
		"rejected",
		"1 project",
		"0 projects",
		"No tools listed",
		"Cost unknown",
		"$20",
	]) {
		expect(screen.getByText(text)).toBeInTheDocument();
	}
	const toggle = screen.getByRole("button", {
		name: "Show more",
		expanded: false,
	});
	expect(screen.queryByText(/example.org/)).toBeNull();
	fireEvent.click(toggle);
	expect(screen.getByText(/example.org/)).toHaveAttribute(
		"id",
		toggle.getAttribute("aria-controls"),
	);
	expect(screen.getAllByRole("link")).toHaveLength(2);
	fireEvent.click(
		screen.getByRole("button", { name: "Show less", expanded: true }),
	);
	expect(screen.queryByText(/example.org/)).toBeNull();
});

it("shows report counts alongside details in both moderation queues during rollout", () => {
	backend.hidden = [];
	const card = {
		_id: "flagged",
		name: "Reported",
		slug: "reported-123",
		flagCount: 2,
		projectCount: 3,
		tools: [],
		description: "Notes ".repeat(45),
	};
	backend.queues = {
		"admin:getFlaggedStacks": [card],
		"admin:getLowQualityStacks": [
			{
				_id: "low",
				name: "Older row",
				slug: "older-123",
				oneLiner: "Old summary",
				flagCount: 1,
			},
		],
	};
	render(<AdminQualityTab />);
	for (const text of [
		"2 reports",
		"1 report",
		"3 projects",
		"Old summary",
		"Dismiss Flags",
		"Remove Low Quality Flag",
	]) {
		expect(screen.getByText(text)).toBeInTheDocument();
	}
	expect(screen.getByRole("link", { name: "Reported" })).toHaveAttribute(
		"target",
		"_blank",
	);
	fireEvent.click(screen.getByRole("button", { name: "Show more" }));
	expect(screen.getByRole("button", { name: "Show less" })).toBeInTheDocument();
});

it("isolates failed queues, appends pages, and distinguishes lower bounds", () => {
	backend.queues["admin:getFlaggedStacks"] = new Error("Flagged failed");
	backend.hidden = [
		{
			_id: "a",
			name: "First",
			slug: "a",
			projectCount: 2,
			projectCountLimited: true,
		},
	];
	backend.next = "cursor";
	backend.second = [{ _id: "b", name: "Next", slug: "b", projectCount: 0 }];
	const { rerender } = render(<AdminQualityTab />);
	expect(screen.getByText("2+ projects")).toBeInTheDocument();
	expect(screen.getByRole("status")).toHaveTextContent(
		"Flagged stacks are temporarily unavailable",
	);
	expect(screen.queryByText("Next")).toBeNull();
	fireEvent.click(
		screen.getByRole("button", { name: "Show more hidden stacks" }),
	);
	expect(screen.getByText("Next")).toBeInTheDocument();
	expect(screen.getAllByRole("button", { name: "Approve" })).toHaveLength(2);
	expect(
		screen.queryByRole("button", { name: "Show more hidden stacks" }),
	).toBeNull();
	backend.queues = { "admin:getLowQualityStacks": new Error("Low failed") };
	rerender(<AdminQualityTab />);
	expect(screen.getByRole("status")).toHaveTextContent(
		"Low quality stacks are temporarily unavailable",
	);
	expect(screen.getByText("Next")).toBeInTheDocument();
});
