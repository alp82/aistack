import { expect, test } from "vitest";
import { describePicks } from "./firstStack";

const chat = { toolName: "ChatGPT", toolSlug: "chatgpt" };
const other = { toolName: "Paperloom", toolSlug: "draft:1" };
test("stack copy names real picks without inventing unknown tools' roles", () => {
	expect(describePicks([chat])).toEqual({
		name: "Writing stack",
		oneLiner: "Writing with ChatGPT",
	});
	expect(describePicks([other])).toEqual({
		name: "Paperloom stack",
		oneLiner: "I use Paperloom",
	});
	expect(
		describePicks([chat, { toolName: "Cursor", toolSlug: "cursor" }, other])
			.oneLiner,
	).toBe("Writing and coding with ChatGPT, Cursor, and Paperloom");
});

test("many picks keep a short summary", () => {
	expect(
		describePicks([
			chat,
			other,
			{ toolSlug: "claude", toolName: "Claude" },
			{ toolSlug: "other", toolName: "Quill" },
		]).oneLiner,
	).toBe("Writing with ChatGPT, Paperloom and 2 more");
});
