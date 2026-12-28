import { fireEvent, render, screen } from "@testing-library/react";
import { getFunctionName } from "convex/server";
import { expect, it, vi } from "vitest";
import { AdminQualityTab } from "../AdminQualityTab";

const backend = vi.hoisted(() => ({
	queues: {} as Record<string, unknown[]>,
	hidden: new Error(
		"Could not find public function for 'admin:getHiddenStacks'",
	) as unknown,
}));
vi.mock("convex/react", () => ({
	useMutation: () => ({ withOptimisticUpdate: () => vi.fn() }),
	useQuery: (query: Parameters<typeof getFunctionName>[0]) => {
		if (getFunctionName(query) === "admin:getHiddenStacks")
			throw backend.hidden;
		return backend.queues[getFunctionName(query)] ?? [];
	},
	useQueries: () => ({ hidden: backend.hidden }),
}));

it("keeps the other queues available during a web-first deploy and recovers when the query lands", () => {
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
