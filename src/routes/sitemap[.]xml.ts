import { createFileRoute } from "@tanstack/react-router";
import { ConvexHttpClient } from "convex/browser";
import { SITE_URL } from "@/lib/seo";
import { api } from "../../convex/_generated/api";

const publicPages = [
	"/",
	"/about",
	"/activity",
	"/discord",
	"/leaderboard",
	"/stacks",
	"/sync",
	"/tools",
];

export async function sitemapGet(): Promise<Response> {
	const convexUrl = process.env.VITE_CONVEX_URL;
	if (!convexUrl)
		throw new Error("VITE_CONVEX_URL is required for the sitemap");

	const { stackSlugs, creatorHandles } = await new ConvexHttpClient(
		convexUrl,
	).query(api.stacks.listSitemapEntries, {});
	const paths = [
		...publicPages,
		...stackSlugs.map((slug) => `/stacks/${encodeURIComponent(slug)}`),
		...creatorHandles.map((handle) => `/@${encodeURIComponent(handle)}`),
	];
	const entries = paths.map(
		(path) => `<url><loc>${SITE_URL}${path}</loc></url>`,
	);
	return new Response(
		`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join("\n")}\n</urlset>\n`,
		{
			headers: {
				"Content-Type": "application/xml; charset=utf-8",
				"Cache-Control": "public, max-age=300, stale-while-revalidate=3600",
			},
		},
	);
}

export const Route = createFileRoute("/sitemap.xml")({
	server: { handlers: { GET: sitemapGet } },
});
