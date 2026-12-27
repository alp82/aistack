import { SITE_URL } from "./seo";

export function userLinkRel(href: string, rel = "noopener noreferrer") {
	try {
		if (new URL(href, SITE_URL).origin === SITE_URL) return rel;
	} catch {
		// Treat malformed user input as external.
	}
	return [
		...new Set([...rel.split(/\s+/).filter(Boolean), "ugc", "nofollow"]),
	].join(" ");
}
