import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { Route } from "@/routes/tools_.new";

vi.mock("convex/react", () => ({ useQuery: () => null }));
vi.mock("@tanstack/react-router", () => ({
	createFileRoute: () => (options: unknown) => ({ options }),
	useNavigate: () => vi.fn(),
	Link: ({ to, children }: { to: string; children: string }) => (
		<a href={to}>{children}</a>
	),
}));
it("prompts signed-out visitors to sign in before submitting", () => {
	const Page = Route.options.component as React.ComponentType;
	render(<Page />);
	expect(
		screen.getByRole("link", { name: /sign in/i }).getAttribute("href"),
	).toBe("/signin");
	expect(screen.queryByText("Create a stack first")).toBeNull();
});
