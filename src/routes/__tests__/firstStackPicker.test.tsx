// @vitest-environment jsdom
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { getFunctionName } from "convex/server";
import type { ComponentType, ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
	pending,
	signInReturn,
} from "@/features/stack-editor/firstStackIntent";
import { getDraftKey } from "@/features/stack-editor/state/editorReducer";
import { Route } from "../stacks.new";

const m = vi.hoisted(() => ({
	finish: "",
	getSession: vi.fn(),
	signed: true,
	existing: false,
	create: vi.fn().mockResolvedValue({ slug: "mine" }),
	query: vi.fn(),
	navigate: vi.fn(),
	owner: vi.fn().mockResolvedValue({ _id: "owner" }),
}));
vi.mock("@tanstack/react-router", () => ({
	createFileRoute: () => (options: unknown) => ({
		options,
		useSearch: () => ({ finish: m.finish }),
	}),
	useNavigate: () => m.navigate,
	Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("@/lib/auth-client", () => ({
	authClient: {
		getSession: m.getSession,
		useSession: () => ({
			data: m.signed
				? {
						user: { id: "owner" },
						session: { id: "current", createdAt: new Date() },
					}
				: null,
		}),
	},
}));
vi.mock("@/lib/analytics", () => ({ captureStackCreated: vi.fn() }));
vi.mock("convex/react", () => ({
	useConvexAuth: () => ({ isAuthenticated: m.signed }),
	useConvex: () => ({ query: m.query }),
	useQuery: (q: Parameters<typeof getFunctionName>[0]) =>
		getFunctionName(q) === "stacks:listMine" && m.existing
			? [{ slug: "old", shortId: "abc123" }]
			: [],
	useMutation: (q: Parameters<typeof getFunctionName>[0]) =>
		getFunctionName(q) === "stacks:create" ? m.create : m.owner,
}));
const Page = Route.options.component as ComponentType;
afterEach(() => {
	cleanup();
	localStorage.clear();
	vi.clearAllMocks();
	m.signed = true;
	m.existing = false;
	m.finish = "";
	if (vi.isMockFunction(Date.now)) Date.now.mockRestore();
});
async function restore({
	previousId,
	expired = false,
	confirmed = true,
}: {
	previousId?: string;
	expired?: boolean;
	confirmed?: boolean;
} = {}) {
	localStorage.setItem(
		pending,
		JSON.stringify({ attempt: "start", startedAt: Date.now() }),
	);
	m.getSession.mockResolvedValue({
		data: previousId ? { session: { id: previousId } } : null,
		error: null,
	});
	const destination = await signInReturn("start");
	m.finish = confirmed
		? (new URL(destination, "https://example.test").searchParams.get(
				"finish",
			) ?? "")
		: "unrelated";
	if (expired) vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3600000);
	localStorage.setItem(
		getDraftKey(),
		JSON.stringify({
			toolSubscriptions: [
				{
					toolName: "Cursor",
					toolSlug: "cursor",
					toolCategories: [],
					price: { pricingType: "fixed" },
					priceKind: "regular",
					kind: "main",
					primaryUsageLabel: "",
				},
			],
		}),
	);
	render(<Page />);
}
it("keeps picks beside My stack until an existing owner explicitly saves", async () => {
	m.existing = true;
	await restore();
	await screen.findByText(/My stack/);
	expect(m.create).not.toHaveBeenCalled();
	expect(screen.getByText("Coding with Cursor")).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: /Create another stack/ }));
	await waitFor(() => expect(m.create).toHaveBeenCalledOnce());
});
it.each(["expired", "unconfirmed"])(
	"requires a tap for an %s sign-in",
	async (kind) => {
		await restore({
			expired: kind === "expired",
			confirmed: kind !== "unconfirmed",
		});
		await screen.findByText("Coding with Cursor");
		expect(m.create).not.toHaveBeenCalled();
	},
);

it.each([5, -5])(
	"finishes a new session once with device clock offset %i minutes",
	async (minutes) => {
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + minutes * 60_000);
		await restore();
		await waitFor(() => expect(m.create).toHaveBeenCalledOnce());
		expect(m.create).toHaveBeenCalledWith(
			expect.objectContaining({ attemptId: "start" }),
		);
	},
);
it("requires a tap when the session was already signed in even on a slow clock", async () => {
	vi.spyOn(Date, "now").mockReturnValue(Date.now() - 5 * 60_000);
	await restore({ previousId: "current" });
	await screen.findByText("Coding with Cursor");
	expect(m.create).not.toHaveBeenCalled();
});
it("accepts a new session after switching from a previous session", async () => {
	await restore({ previousId: "previous" });
	await waitFor(() => expect(m.create).toHaveBeenCalledOnce());
});
it("requires a tap when the pre-sign-in session check fails", async () => {
	m.getSession.mockRejectedValueOnce(new Error("Offline"));
	await restore();
	await screen.findByText("Coding with Cursor");
	expect(m.create).not.toHaveBeenCalled();
});
it("checks missing names while signed out and keeps unavailable names out of the card", async () => {
	m.signed = false;
	m.query.mockResolvedValue("Name unavailable");
	render(<Page />);
	fireEvent.click(screen.getByText("Missing tool"));
	fireEvent.change(screen.getByPlaceholderText("Tool name"), {
		target: { value: "Other" },
	});
	fireEvent.click(screen.getByText("Add"));
	expect(m.query).toHaveBeenCalledOnce();
	expect(await screen.findByText("Name unavailable")).toBeTruthy();
	expect(screen.queryByText("Other stack")).toBeNull();
});
