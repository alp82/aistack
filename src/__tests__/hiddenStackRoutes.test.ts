import { getFunctionName } from "convex/server";
import { afterAll, expect, it, vi } from "vitest";
import { api } from "../../convex/_generated/api";

const query = vi.fn();
vi.mock("convex/browser", async (importOriginal) => ({
	...(await importOriginal<typeof import("convex/browser")>()),
	ConvexHttpClient: class {
		query = query;
		mutation = async () => ({
			allowed: true,
			limit: 1,
			remaining: 0,
			retryAfterSeconds: 1,
		});
	},
}));
vi.mock("@takumi-rs/image-response", () => ({ ImageResponse: vi.fn() }));
vi.stubEnv("VITE_CONVEX_URL", "http://localhost:3210");
afterAll(() => vi.unstubAllEnvs());

type Handlers = {
	GET: (args: {
		request: Request;
		params: { slug: string };
	}) => Promise<Response>;
};

// The Convex tests cover both viewer identities. The HTTP routes must never
// forward the browser's identity or turn a missing result into a preview.
it.each([false, true])(
	"public API and OG return only the missing response with a browser cookie=%s",
	async (signedIn) => {
		const apiRoute = (await import("@/routes/api.stacks.$slug")).Route;
		const ogRoute = (await import("@/routes/api.og.stack.$slug")).Route;
		const slug = "hidden-abc123";
		for (const [route, path, fn, body] of [
			[
				apiRoute,
				"stacks",
				api.stacks.getPublicSummary,
				'{"error":"Stack not found"}',
			],
			[ogRoute, "og/stack", api.stacks.getBySlug, "Stack not found"],
		] as const) {
			const handlers = route.options.server?.handlers as unknown as Handlers;
			const request = new Request(`http://localhost/api/${path}/${slug}`, {
				headers: {
					"x-forwarded-for": "127.0.0.1",
					...(signedIn ? { cookie: "viewer=other" } : {}),
				},
			});
			query.mockResolvedValueOnce(null);
			const response = await handlers.GET({ request, params: { slug } });
			expect(getFunctionName(query.mock.lastCall?.[0])).toBe(
				getFunctionName(fn),
			);
			expect(response.status).toBe(404);
			expect(await response.text()).toBe(body);
		}
	},
);
