import type { ToolSubscriptionEntry } from "@/components/ToolPicker";
import { canSync } from "@/features/measured/canSync";

const activities: Record<string, string> = {
	chatgpt: "Writing",
	claude: "Writing",
	perplexity: "Research",
	lovable: "Prototyping",
};

export function describePicks(
	picks: Pick<ToolSubscriptionEntry, "toolName" | "toolSlug">[],
) {
	if (!picks.length) return { name: "My AI stack", oneLiner: "" };
	const tasks = [
		...new Set(
			picks
				.map((t) => (canSync(t.toolSlug) ? "Coding" : activities[t.toolSlug]))
				.filter(Boolean),
		),
	];
	const names = picks.map((t) => t.toolName);
	const list =
		names.length > 3
			? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`
			: new Intl.ListFormat("en").format(names);
	const [primary, secondary] = tasks;
	const activity = secondary
		? `${primary} and ${secondary.toLowerCase()}`
		: primary;
	return {
		name: primary
			? `${tasks.slice(0, 2).join(" & ")} stack`
			: names.length === 1
				? `${names[0]} stack`
				: "My AI stack",
		oneLiner: activity ? `${activity} with ${list}` : `I use ${list}`,
	};
}
