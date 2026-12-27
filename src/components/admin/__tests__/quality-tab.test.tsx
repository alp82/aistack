import { render, screen } from "@testing-library/react";
import { getFunctionName } from "convex/server";
import { expect, it, vi } from "vitest";
import { AdminQualityTab } from "../AdminQualityTab";

const backend = vi.hoisted(() => ({
	hidden: new Error(
		"Could not find public function for 'admin:getHiddenStacks'",
	) as unknown,
}));
vi.mock("convex/react", () => ({
	useMutation: () => ({ withOptimisticUpdate: () => vi.fn() }),
	useQuery: (query: Parameters<typeof getFunctionName>[0]) => {
		if (getFunctionName(query) === "admin:getHiddenStacks")
			throw backend.hidden;
		return [];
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
