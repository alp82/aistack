// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
	ToolPicker,
	type ToolSubscriptionEntry,
} from "@/components/ToolPicker";

vi.mock("convex/react", () => ({
	useQuery: () => [],
	useConvex: () => ({}),
	useMutation: () => vi.fn(),
}));
vi.mock("@/features/stack-editor/context/EditorContext", () => ({
	useEditorContext: () => ({}),
}));
vi.mock("@/components/AddItemModal", () => ({ AddItemModal: () => null }));
afterEach(cleanup);

it.each(["Sponsored", "Bundle"])(
	"restores an unpriced pick after %s",
	(label) => {
		function Editor() {
			const [tools, change] = useState<ToolSubscriptionEntry[]>([
				{
					toolName: "Cursor",
					toolSlug: "cursor",
					toolCategories: [],
					kind: "main",
					priceKind: "regular",
					price: { pricingType: "fixed" },
					primaryUsageLabel: "",
				},
			]);
			return (
				<ToolPicker
					value={tools}
					onChange={change}
					bundleSubscriptions={[{ bundleSlug: "one", bundleName: "One" }]}
				/>
			);
		}
		render(<Editor />);
		fireEvent.click(screen.getByText("Cursor"));
		const toggle = screen.getByRole("button", { name: label });
		fireEvent.click(toggle);
		fireEvent.click(toggle);
		expect(screen.getByRole("spinbutton")).toHaveValue(null);
		expect(screen.queryByText(/\$0/)).toBeNull();
	},
);
