import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { Route } from "@/routes/tools_.new";

const query = vi.fn();
vi.mock("convex/react", () => ({ useQuery: () => query() }));
vi.mock("@tanstack/react-router", () => ({
	createFileRoute: () => (options: unknown) => ({ options }),
	useNavigate: () => vi.fn(),
	Link: ({ to, children }: { to: string; children: string }) => (
		<a href={to}>{children}</a>
	),
}));
it("prompts signed-out visitors to sign in before submitting", () => {
	query.mockReturnValue(null);
	const Page = Route.options.component as React.ComponentType;
	render(<Page />);
	expect(
		screen.getByRole("link", { name: /sign in/i }).getAttribute("href"),
	).toBe("/signin");
	expect(screen.queryByText("Create a stack first")).toBeNull();
});

it("offers a review path instead of another stack when submission is restricted", () => {
	query.mockReturnValueOnce(false).mockReturnValueOnce([{ name: "Existing" }]);
	const Page = Route.options.component as React.ComponentType;
	render(<Page />);
	expect(
		screen.getByText(/sync measured usage to an unmarked stack/i),
	).toBeTruthy();
	expect(screen.getByRole("link", { name: /Discord/ })).toBeTruthy();
	expect(screen.queryByText("Create a stack first")).toBeNull();
});
