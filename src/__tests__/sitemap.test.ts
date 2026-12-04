import { afterEach, expect, it, vi } from "vitest";
import { sitemapGet } from "../routes/sitemap[.]xml";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("convex/browser", () => ({
	ConvexHttpClient: vi.fn(() => ({ query })),
}));

afterEach(() => vi.unstubAllEnvs());

it("serves canonical page locations as sitemap XML", async () => {
	vi.stubEnv("VITE_CONVEX_URL", "https://example.convex.cloud");
	query.mockResolvedValue({
		stackSlugs: ["rustlite-5e9c8f"],
		creatorHandles: ["a&b"],
	});

	const response = await sitemapGet();
	expect(response.headers.get("content-type")).toContain("application/xml");
	const document = new DOMParser().parseFromString(
		await response.text(),
		"application/xml",
	);
	expect(document.documentElement.namespaceURI).toBe(
		"http://www.sitemaps.org/schemas/sitemap/0.9",
	);
	const urls = Array.from(
		document.querySelectorAll("url > loc"),
		(node) => node.textContent,
	);
	expect(urls).toContain("https://aistack.to/stacks/rustlite-5e9c8f");
	expect(urls).toContain("https://aistack.to/@a%26b");
	expect(urls).toContain("https://aistack.to/stacks");
});
