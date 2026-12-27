import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { getFunctionName } from "convex/server";
import { afterEach, expect, it, vi } from "vitest";
import { StackEditor } from "@/components/StackEditor";
import { getDraftKey } from "@/features/stack-editor/state/editorReducer";
import type { Id } from "../../../../convex/_generated/dataModel";

const save = vi.fn();
const submit = vi.fn();
const empty: never[] = [];
vi.mock("convex/react", () => ({
	useQuery: () => empty,
	useMutation: (fn: Parameters<typeof getFunctionName>[0]) =>
		getFunctionName(fn) === "stacks:create" ? save : submit,
	useAction: () => vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({
	Link: () => null,
	useNavigate: () => vi.fn(),
	useLocation: () => ({ pathname: "/stacks/new" }),
}));
vi.mock("@/components/TiptapEditor", () => ({ TiptapEditor: () => null }));
vi.mock("@/lib/analytics", () => ({ captureStackCreated: vi.fn() }));

afterEach(() => {
	cleanup();
	localStorage.clear();
});

it("keeps a new tool and subsequent edits through a failed save and reload, then clears the draft on success", async () => {
	const actor = {
		_id: "creator" as Id<"creators">,
		name: "Robin",
		slug: "robin",
	};
	const editor = <StackEditor actor={actor} mode="create" />;
	const view = render(editor);
	fireEvent.change(screen.getByPlaceholderText(/What is this stack/), {
		target: { value: "My writing setup" },
	});
	fireEvent.click(screen.getByText(/find your tool/i));
	fireEvent.change(screen.getByLabelText(/tool name/i), {
		target: { value: "Draft Pad" },
	});
	fireEvent.change(screen.getByLabelText(/website url/i), {
		target: { value: "https://draftpad.example" },
	});
	fireEvent.click(screen.getByRole("button", { name: /add to draft/i }));
	expect(submit).not.toHaveBeenCalled();
	expect(save).not.toHaveBeenCalled();
	save.mockRejectedValueOnce(new Error("Save failed"));
	fireEvent.click(screen.getByRole("button", { name: /create stack/i }));
	await screen.findByText("Save failed");
	fireEvent.change(screen.getByPlaceholderText("My AI Stack"), {
		target: { value: "Revised" },
	});
	view.unmount();
	render(editor);
	expect(screen.getByText("Draft Pad")).toBeTruthy();
	save.mockResolvedValueOnce({ slug: "my-stack" });
	fireEvent.click(screen.getByRole("button", { name: /create stack/i }));
	expect(save.mock.lastCall?.[0]).toMatchObject({
		name: "Revised",
		toolSubscriptions: [
			{
				draftTool: {
					name: "Draft Pad",
					websiteUrl: "https://draftpad.example",
				},
			},
		],
	});
	await waitFor(() =>
		expect(localStorage.getItem(getDraftKey(undefined, actor._id))).toBeNull(),
	);
	expect(submit).not.toHaveBeenCalled();
});
