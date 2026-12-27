import { ConvexError } from "convex/values";

export const MARKED_STACK_MESSAGE =
	"One of your stacks was marked as low quality. To submit new tools, sync measured usage to an unmarked stack. If the mark is a mistake, ask an admin to review your stack in the AI Stack Discord.";
export const MAX_DRAFT_TOOLS = 5;
export const TOOL_LIMIT_MESSAGE = `You can submit up to ${MAX_DRAFT_TOOLS} new tools with a stack.`;

export function websiteKey(url: string) {
	return url.trim().toLowerCase().replace(/\/$/, "");
}

export function submissionError(error: unknown, fallback: string) {
	if (error instanceof ConvexError && typeof error.data === "string")
		return error.data;
	if (!(error instanceof Error)) return fallback;
	const message = error.message.match(
		/Uncaught (?:Convex)?Error: ([^\n]+?)(?:\s+at\s+|\n|$)/,
	)?.[1];
	return (
		message ?? (error.message.includes("[CONVEX") ? fallback : error.message)
	);
}
