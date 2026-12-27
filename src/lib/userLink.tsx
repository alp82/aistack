import { type ComponentProps, createContext, useContext } from "react";
import { SITE_URL } from "./seo";

export const FollowUserLinks = createContext(false);

export function userLinkRel(
	href: string,
	follow: boolean,
	rel = "noopener noreferrer",
) {
	try {
		if (new URL(href, SITE_URL).origin === SITE_URL) return rel;
	} catch {
		// Treat malformed user input as external.
	}
	const tokens = new Set(rel.split(/\s+/).filter(Boolean));
	// Older HTML may already include Tiptap's default nofollow or a saved ugc.
	if (follow) {
		return [...tokens]
			.filter((token) => !/^(ugc|nofollow)$/i.test(token))
			.join(" ");
	}
	return [...tokens.add("ugc").add("nofollow")].join(" ");
}

export function UserAnchor({
	href,
	rel,
	...props
}: ComponentProps<"a"> & { href: string }) {
	const follow = useContext(FollowUserLinks);
	return <a {...props} href={href} rel={userLinkRel(href, follow, rel)} />;
}
