import Link from "@tiptap/extension-link";
import { userLinkRel } from "@/lib/userLink";

// Stored descriptions can supply their own rel, overriding Tiptap's defaults.
// Qualify the rendered mark on every read, including previously saved HTML.
export function descriptionLink(follow: boolean) {
	return Link.extend({
		addAttributes() {
			const attributes = this.parent?.();
			return {
				...attributes,
				rel: {
					default: this.options.HTMLAttributes.rel,
					renderHTML: ({ href, rel }) => ({
						rel: userLinkRel(href, follow, rel ?? undefined),
					}),
				},
			};
		},
	});
}
