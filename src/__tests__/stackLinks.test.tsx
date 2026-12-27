import { Editor } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { StackMetadataBar } from "@/components/StackMetadataBar";
import { ToolCard } from "@/components/ToolCard";
import { UserLink } from "@/components/UserLink";

it("qualifies stored description links and newly created marks without changing internal links", () => {
	const editor = new Editor({
		extensions: [Document, Paragraph, Text, UserLink],
		content:
			'<p><a href="https://outside.example" rel="noopener noreferrer sponsored">Old</a> <a href="/tools" rel="noopener">Internal</a></p>',
	});
	try {
		const links = editor.view.dom.querySelectorAll("a");
		expect(links[0].rel).toBe("noopener noreferrer sponsored ugc nofollow");
		expect(links[1].rel).toBe("noopener");
		editor.commands.setContent("<p>New</p>");
		editor.commands.selectAll();
		editor.commands.setLink({ href: "https://new.example" });
		const link = editor.view.dom.querySelector("a");
		expect(link?.relList.contains("ugc")).toBe(true);
		expect(link?.relList.contains("nofollow")).toBe(true);
		expect(editor.getHTML()).toContain("ugc");
	} finally {
		editor.destroy();
	}
});

it("qualifies external resources and repositories while preserving catalog and own-site links", () => {
	const html = renderToStaticMarkup(
		<>
			<StackMetadataBar
				stackUrl="https://repo.example"
				resources={[
					{ url: "https://resource.example", label: "Resource" },
					{ url: "https://aistack.to/tools", label: "Tools" },
				]}
			/>
			<ToolCard
				tool={{
					_id: "1",
					name: "Vendor",
					slug: "vendor",
					websiteUrl: "https://vendor.example",
					categories: [],
					tiers: [],
					createdAt: 0,
				}}
			/>
		</>,
	);
	const doc = new DOMParser().parseFromString(html, "text/html");
	expect([...doc.links].map((link) => link.rel)).toEqual([
		"noopener noreferrer ugc nofollow",
		"noopener noreferrer ugc nofollow",
		"noopener noreferrer",
		"noopener noreferrer",
	]);
});
