import { fireEvent, render, screen } from "@testing-library/react";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import { getFunctionName } from "convex/server";
import { expect, it, vi } from "vitest";
import { AdminActions } from "../AdminActions";
import { AdminQualityTab } from "../AdminQualityTab";

const row = (id: string) => ({
	_id: id,
	slug: id,
	name: `Stack ${id}`,
	oneLiner: `Summary ${id}`,
});

function mount(
	results: Record<string, unknown>,
	details: Record<string, unknown> = {},
) {
	const client = new ConvexReactClient("http://127.0.0.1:3210");
	vi.spyOn(client, "query").mockResolvedValue(
		results["admin:getQualityUsage"] ?? null,
	);
	const active = new Set<string>();
	const mutate = vi.spyOn(client, "mutation").mockResolvedValue(null);
	vi.spyOn(client, "watchQuery").mockImplementation((...[query, args]) => {
		const name = getFunctionName(query);
		const id =
			name === "admin:getQualityDetails" ? String(args?.stackId) : null;
		return {
			onUpdate: () => {
				if (id) active.add(id);
				return () => {
					if (id) active.delete(id);
				};
			},
			localQueryResult: () => {
				const value = id ? details[id] : results[name];
				if (value instanceof Error) throw value;
				return value;
			},
			localQueryLogs: () => undefined,
			journal: () => undefined,
		};
	});
	render(
		<ConvexProvider client={client}>
			<AdminActions>
				<AdminQualityTab />
			</AdminActions>
		</ConvexProvider>,
	);
	return { active, mutate };
}

it("mounts with pending results using the real Convex hooks", () => {
	expect(mount({}).active.size).toBe(0);
	expect(screen.getAllByRole("heading")).toHaveLength(3);
});

it("subscribes only to visible cards and moderates the second group", () => {
	const { active, mutate } = mount({
		"admin:getLowQualityStacks": Array.from({ length: 332 }, (_, i) =>
			row(String(i)),
		),
	});
	expect(active.size).toBe(20);
	expect(active.has("20")).toBe(false);
	fireEvent.click(
		screen.getByRole("button", { name: "Show more low quality stacks" }),
	);
	expect(active.size).toBe(40);
	fireEvent.click(screen.getAllByText("Remove Low Quality Flag")[39]);
	expect(mutate.mock.calls[0][1]).toEqual({ stackId: "39" });
});

it("keeps actions and summaries when a detail or list fails", () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		const { mutate } = mount(
			{
				"admin:getHiddenStacks": [row("a"), row("b")],
				"admin:getFlaggedStacks": [{ ...row("c"), flagCount: 2 }],
				"admin:getLowQualityStacks": new Error("Unavailable"),
			},
			{
				a: new Error(
					"Could not find public function for 'admin:getQualityDetails'",
				),
				b: { tools: [], projectCount: 0 },
				c: new Error("read limit"),
			},
		);
		expect(screen.getByText("Summary a")).toBeInTheDocument();
		expect(screen.getByText("0 projects")).toBeInTheDocument();
		expect(screen.getByText("2 reports")).toBeInTheDocument();
		expect(screen.getByRole("status")).toHaveTextContent(
			"Low quality stacks are temporarily unavailable",
		);
		fireEvent.click(screen.getAllByText("Approve")[0]);
		fireEvent.click(screen.getAllByText("Mark Low Quality")[1]);
		fireEvent.click(screen.getByText("Dismiss Flags"));
		expect(
			mutate.mock.calls.map(([fn, args]) => [getFunctionName(fn), args]),
		).toEqual([
			["admin:approveStack", { stackId: "a" }],
			["admin:markStackLowQuality", { stackId: "b" }],
			["admin:dismissStackFlags", { stackId: "c" }],
		]);
	} finally {
		log.mockRestore();
	}
});

it("expands only long descriptions and labels incomplete readings", () => {
	mount(
		{ "admin:getHiddenStacks": [row("a"), row("b")] },
		{
			a: {
				description: `${"More text ".repeat(30)}https://example.org`,
				tools: [
					{ name: "Writer", slug: "writer", reviewStatus: "pending" },
					{ name: "Chat", slug: "chat", reviewStatus: "rejected" },
				],
				toolsLimited: true,
				costPartial: true,
				fixedTotal: { amount: 20 },
				projectCount: 2,
				projectCountLimited: true,
			},
			b: { tools: [], description: "Short", projectCount: 1 },
		},
	);
	for (const text of [
		"pending",
		"rejected",
		"2+ tools",
		"Partial cost",
		"$20",
		"2+ projects",
		"1 project",
		"No tools listed",
		"Cost unknown",
	])
		expect(screen.getByText(text)).toBeInTheDocument();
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

it("only preselects exclusive pending tools and confirms shared and approved names", async () => {
	const tools = ["New", "Shared", "Approved", "Rejected", "Unknown"].map(
		(name, i) => ({
			name,
			slug: name,
			toolId: name,
			reviewStatus: ["pending", "pending", "approved", "rejected", "pending"][
				i
			],
		}),
	);
	const { mutate } = mount(
		{
			"admin:getHiddenStacks": [row("a")],
			"admin:getQualityUsage": tools
				.slice(0, 4)
				.map((t) => ({ slug: t.slug, count: t.name === "Shared" ? 2 : 1 })),
		},
		{ a: { tools } },
	);
	expect(screen.getAllByRole("checkbox")).toHaveLength(4);
	await screen.findByText("Mark Low Quality + reject 1 tool");
	expect(screen.getByLabelText("Reject New")).toBeChecked();
	for (const name of ["Shared", "Approved", "Unknown"])
		expect(screen.getByLabelText(`Reject ${name}`)).not.toBeChecked();
	expect(screen.getByText("Usage unknown")).toBeInTheDocument();
	fireEvent.click(screen.getByLabelText("Reject Approved"));
	fireEvent.click(screen.getByLabelText("Reject Shared"));
	fireEvent.click(screen.getByText("Mark Low Quality + reject 3 tools"));
	expect(screen.getByRole("dialog")).toHaveTextContent("Approved");
	expect(screen.getByRole("dialog")).toHaveTextContent("Shared");
	expect(mutate).not.toHaveBeenCalled();
	fireEvent.click(screen.getByText("Cancel"));
	fireEvent.click(screen.getByText("Approve"));
	expect(mutate.mock.calls[0][1]).toEqual({ stackId: "a" });
});
