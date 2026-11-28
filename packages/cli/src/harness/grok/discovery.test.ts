// Grok Build home discovery: `GROK_HOME` adds a home and never hides
// `~/.grok`, sibling homes are scanned, and a session copied between homes is
// read once, from its fullest copy.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { finalize } from "../shared/aggregate.js";
import { grokAdapter } from "./adapter.js";

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return { ...actual, homedir: vi.fn(actual.homedir) };
});

const sinceMs = Date.parse("2026-09-01T00:00:00Z");

let home: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "aistack-grok-discovery-"));
	vi.mocked(homedir).mockReturnValue(home);
	vi.stubEnv("GROK_HOME", "");
	vi.stubEnv("GROK_MODELS_BASE_URL", "");
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});

function session(grokHome: string, id: string, turns: number): void {
	const dir = join(grokHome, "sessions", "encoded-workspace", id);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "usage.json"),
		JSON.stringify({
			sessionId: id,
			turns: Array.from({ length: turns }, (_, index) => ({
				endedAt: `2026-09-10T12:00:0${index}Z`,
				primaryModelId: "grok",
				inputTokens: 4,
				outputTokens: 1,
			})),
		}),
	);
}

async function tokens() {
	return finalize((await grokAdapter.scan({ sinceMs })).aggregate).totalTokens;
}

describe("Grok Build home discovery", () => {
	test("GROK_HOME adds a home beside ~/.grok", async () => {
		session(join(home, ".grok"), "a", 1);
		session(join(home, "work-grok"), "b", 2);
		vi.stubEnv("GROK_HOME", join(home, "work-grok"));
		expect(await tokens()).toBe(15);
	});

	test("a plain shell scans sibling Grok homes", async () => {
		session(join(home, ".grok"), "a", 1);
		session(join(home, ".grok-work"), "b", 2);
		expect(await tokens()).toBe(15);
	});

	test("a session copied into a second home is read once, from its fullest copy", async () => {
		session(join(home, ".grok"), "a", 1);
		session(join(home, ".grok-work"), "a", 2);
		expect(await tokens()).toBe(10);
	});

	test("detect finds a relocated home when ~/.grok is empty", async () => {
		session(join(home, "work-grok"), "b", 1);
		vi.stubEnv("GROK_HOME", join(home, "work-grok"));
		expect(await grokAdapter.detect({ sinceMs })).toBe(true);
	});
});
