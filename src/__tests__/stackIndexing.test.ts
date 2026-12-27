import { expect, it, vi } from "vitest";
import { Route as profileRoute } from "@/routes/$creator";
import { Route as stackRoute } from "@/routes/stacks.$slug";

vi.mock("@/lib/useRecordView", () => ({ useRecordView: vi.fn() }));

it.each([
	[true, "noindex, nofollow"],
	[false, "index, follow"],
] as const)(
	"sets stack and profile robots metadata when the only stack has isLowQuality=%s",
	async (isLowQuality, content) => {
		const stack = {
			slug: "demo-123456",
			name: "Demo",
			oneLiner: "Demo",
			tools: [],
			isLowQuality,
		};
		const profile = { handle: "owner", name: "Owner" };
		const stackHead = await stackRoute.options.head?.({
			loaderData: { stack },
		} as never);
		const profileHead = await profileRoute.options.head?.({
			loaderData: { data: { profile, hasIndexableStack: !isLowQuality } },
		} as never);
		for (const head of [stackHead, profileHead]) {
			expect(head?.meta).toContainEqual({ name: "robots", content });
		}
	},
);
