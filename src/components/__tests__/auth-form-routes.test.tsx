// @vitest-environment jsdom
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import type { ComponentType, ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	getLastUsedLoginMethod: vi.fn(),
	navigate: vi.fn(),
}));

vi.mock("@/lib/auth-client", () => ({
	authClient: {
		getSession: vi.fn().mockResolvedValue({ data: null, error: null }),
		getLastUsedLoginMethod: mocks.getLastUsedLoginMethod,
		signIn: {
			email: vi.fn(),
			magicLink: vi.fn(),
			social: vi.fn(),
		},
		signUp: { email: vi.fn() },
	},
}));

vi.mock("convex/react", () => ({
	useConvexAuth: () => ({ isAuthenticated: false }),
}));

vi.mock("@tanstack/react-query", () => ({
	useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock("@tanstack/react-router", () => ({
	createFileRoute: () => (options: unknown) => ({ options }),
	Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
	useNavigate: () => mocks.navigate,
	useSearch: () => ({ redirect: undefined }),
}));

vi.mock("@/features/stack-editor/context/EditorContext", () => ({
	EditorProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("@/components/TiptapEditor", () => ({
	TiptapEditor: () => null,
}));

type TestRoute = {
	options: { component: ComponentType };
};

afterEach(() => {
	cleanup();
	localStorage.clear();
	vi.clearAllMocks();
});

test.each([
	["/signin", () => import("@/routes/signin")],
	["/signin-create", () => import("@/routes/signin-create")],
] as const)("%s renders the last-used tag", async (_path, loadRoute) => {
	mocks.getLastUsedLoginMethod.mockReturnValue("github");
	const routeModule = await loadRoute();
	const Page = (routeModule.Route as unknown as TestRoute).options.component;

	render(<Page />);

	const github = screen.getByRole("button", { name: /continue with github/i });
	expect(within(github).getByText("last used")).toBeInTheDocument();
});

test("only submitting the matching sign-in issues the stack return link", async () => {
	const { authClient } = await import("@/lib/auth-client");
	const { signInReturn, pending, handoff } = await import(
		"@/features/stack-editor/firstStackIntent"
	);
	const { AuthForm } = await import("@/components/AuthForm");
	localStorage.setItem(
		pending,
		JSON.stringify({ attempt: "guest", startedAt: Date.now() }),
	);
	expect(await signInReturn("another")).toBe("/stacks/new");
	render(<AuthForm callbackURL={() => signInReturn("guest")} />);
	expect(handoff()?.finish).toBeUndefined();
	fireEvent.click(
		screen.getByRole("button", { name: /continue with github/i }),
	);
	await waitFor(() => expect(handoff()?.finish).toBeTruthy());
	expect(handoff()?.previousSessionId).toBeNull();
	expect(handoff()?.finish).not.toBe("guest");
	expect(authClient.signIn.social).toHaveBeenCalledWith({
		provider: "github",
		callbackURL: `/stacks/new?finish=${handoff()?.finish}`,
	});
});
