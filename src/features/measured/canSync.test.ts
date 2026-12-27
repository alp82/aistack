import { HARNESS_NAMES } from "@aistack/workflow-rules";
import { expect, test } from "vitest";
import { HARNESS_ADAPTERS } from "../../../packages/cli/src/harness";
import { canSync } from "./canSync";

test("stack sync targets match the CLI adapters exactly", () => {
	expect(new Set(HARNESS_NAMES)).toEqual(
		new Set(HARNESS_ADAPTERS.map((adapter) => adapter.name)),
	);
	expect(canSync("claude")).toBe(false);
	expect(canSync("chatgpt")).toBe(false);
	expect(canSync("claude-code")).toBe(true);
});
