import { act, cleanup, render, screen } from "@testing-library/react";
import { getFunctionName } from "convex/server";
import type { ComponentType, ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { AUTH_TOKEN_TIMEOUT_MS } from "@/lib/convex-auth";
import { Route as profileRoute } from "@/routes/$creator";
import { Route as stackRoute } from "@/routes/stacks.$slug";

const state = vi.hoisted(() => ({
	auth: { isLoading: true, isAuthenticated: false },
	loaded: undefined as unknown,
	live: undefined as unknown,
}));
vi.mock("@tanstack/react-router", () => ({
	createFileRoute: () => (options: unknown) => ({
		options,
		useParams: () => ({ slug: "desk-abc123", creator: "@writer" }),
		useLoaderData: () => ({ stack: state.loaded, data: state.loaded }),
	}),
	useNavigate: () => vi.fn(),
	Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("convex/react", () => ({
	useConvexAuth: () => state.auth,
	useMutation: () => vi.fn(),
	useQuery: (query: Parameters<typeof getFunctionName>[0]) =>
		["stacks:getBySlug", "creators:getByHandle"].includes(
			getFunctionName(query),
		)
			? state.live
			: undefined,
}));
vi.mock("@/lib/useRecordView", () => ({ useRecordView: vi.fn() }));
vi.mock("@/components/JsonLd", () => ({ JsonLd: () => null }));
vi.mock("@/components/ProjectsSection", () => ({
	ProjectsSection: () => null,
}));
vi.mock("@/features/efficiency/TokenEfficiency", () => ({
	SaveTokensBar: () => null,
	ProfileEfficiencyPreview: () => null,
}));
vi.mock("@/features/stack-view/OwnerToolsDrawer", () => ({
	OwnerToolsDrawer: () => null,
}));
vi.mock("@/features/stack-view/PageNav", () => ({ StackPageNav: () => null }));
vi.mock("@/features/stack-view/sections", () => ({
	GuideSection: () => null,
	ToolsSection: () => null,
}));
vi.mock("@/features/usage/UsageSection", () => ({
	UsageSection: () => <div>Usage section</div>,
}));
vi.mock("@/features/usage/NotMeasured", () => ({ OwnerSyncBar: () => null }));
vi.mock("@/features/stack-view/StackHeader", () => ({
	StackHeader: ({ stack }: { stack: { name: string } }) => (
		<h1>{stack.name}</h1>
	),
}));
const stack = {
	_id: "stack",
	name: "Private desk",
	slug: "desk-abc123",
	previewAs: "owner",
	updatedAt: 1000,
	fixedTotal: { amount: 0 },
	tools: [],
	bundles: [],
	models: [],
};
const profile = {
	previewAs: "owner",
	profile: {
		_id: "writer",
		name: "Private writer",
		handle: "writer",
		personalPages: [],
		joinedAt: 1000,
	},
	stacks: [stack],
	hasIndexableStack: false,
};

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	state.auth = { isLoading: true, isAuthenticated: false };
	state.live = undefined;
});

for (const [label, route, loaded, title] of [
	["Stack", stackRoute, stack, stack.name],
	["Profile", profileRoute, profile, profile.profile.name],
] as const) {
	const Page = route.options.component as ComponentType;
	const missing = `${label} not found`;
	it(`${label} ignores an anonymous miss before the owner subscription authenticates`, () => {
		state.loaded = loaded;
		const { rerender } = render(<Page />);
		state.live = null;
		rerender(<Page />);
		expect(screen.queryByText(missing)).toBeNull();
		expect(screen.queryByText(title)).toBeNull();
		state.auth = { isLoading: false, isAuthenticated: true };
		state.live = loaded;
		rerender(<Page />);
		expect(screen.getByText(title)).toBeInTheDocument();

		// Sign-out is authoritative even though the loader still has the preview.
		state.auth = { isLoading: false, isAuthenticated: false };
		rerender(<Page />);
		expect(screen.queryByText(title)).toBeNull();
		state.live = null;
		rerender(<Page />);
		expect(screen.getByText(missing)).toBeInTheDocument();
		expect(screen.queryByText(title)).toBeNull();
	});
	it(`${label} respects a denial for a different signed-in account`, () => {
		state.loaded = loaded;
		state.auth = { isLoading: false, isAuthenticated: true };
		state.live = null;
		render(<Page />);
		expect(screen.getByText(missing)).toBeInTheDocument();
		expect(screen.queryByText(title)).toBeNull();
	});
	it(`${label} stops waiting if authentication never resolves`, () => {
		vi.useFakeTimers();
		state.loaded = loaded;
		state.live = null;
		const { rerender } = render(<Page />);
		act(() => vi.advanceTimersByTime(2 * AUTH_TOKEN_TIMEOUT_MS - 1));
		expect(screen.queryByText(missing)).toBeNull();
		act(() => vi.advanceTimersByTime(1));
		expect(screen.getByText(missing)).toBeInTheDocument();
		state.live = undefined;
		rerender(<Page />);
		expect(screen.getByText(missing)).toBeInTheDocument();
		expect(screen.queryByText(title)).toBeNull();
	});
}

for (const [label, route, loaded, title] of [
	["missing profile", profileRoute, null, "Profile not found"],
	[
		"public stack",
		stackRoute,
		{ ...stack, name: "Public desk", previewAs: undefined },
		"Public desk",
	],
	[
		"public profile",
		profileRoute,
		{
			...profile,
			previewAs: undefined,
			stacks: [],
			profile: { ...profile.profile, name: "Public writer" },
		},
		"Public writer",
	],
] as const) {
	it(`hydrates the ${label} without remounting for a signed-out visitor`, () => {
		state.loaded = loaded;
		const Page = route.options.component as ComponentType;
		const container = document.body.appendChild(document.createElement("div"));
		container.innerHTML = renderToString(<Page />);
		const heading = screen.getByText(title);
		const { rerender } = render(<Page />, { container, hydrate: true });
		state.live = loaded;
		rerender(<Page />);
		state.auth = { isLoading: false, isAuthenticated: false };
		rerender(<Page />);
		expect(screen.getByText(title)).toBe(heading);
	});
}

it("switches from a mixed profile to its public cards on sign-out", () => {
	state.loaded = profile;
	state.auth = { isLoading: false, isAuthenticated: true };
	state.live = profile;
	const Page = profileRoute.options.component as ComponentType;
	const { rerender } = render(<Page />);
	expect(screen.getByText(stack.name)).toBeInTheDocument();
	state.auth = { isLoading: false, isAuthenticated: false };
	state.live = {
		...profile,
		previewAs: undefined,
		stacks: [{ ...stack, name: "Public desk" }],
	};
	rerender(<Page />);
	expect(screen.getByText("Public desk")).toBeInTheDocument();
	expect(screen.queryByText(stack.name)).toBeNull();
});

it.each(["cursor", "claude-code", "chatgpt"])(
	"shows usage on unsynced %s only for adapters",
	(slug) => {
		const Page = stackRoute.options.component as ComponentType;
		state.auth = { isLoading: false, isAuthenticated: true };
		state.loaded = state.live = {
			...stack,
			tools: [
				{ slug, name: slug, price: { pricingType: "fixed" }, categories: [] },
			],
		};
		render(<Page />);
		expect(Boolean(screen.queryByText("Usage section"))).toBe(
			slug !== "chatgpt",
		);
	},
);
