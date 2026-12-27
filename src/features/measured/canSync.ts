import { HARNESS_NAMES } from "@aistack/workflow-rules";

export function canSync(slug: string) {
	return HARNESS_NAMES.some((name) => name === slug);
}
