import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { childEnvironment, sweep } from "./moderation-sweep";

let dir: string;
let file: string;
const exitCode = process.exitCode;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sweep-"));
	file = join(dir, "ids.json");
	vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
	process.exitCode = exitCode;
	vi.restoreAllMocks();
	rmSync(dir, { recursive: true, force: true });
});
function fake(fn: string, args: Record<string, unknown>) {
	expect(JSON.stringify(args).length).toBeLessThan(48000);
	const ids =
		(args.ids as string[] | undefined) ??
		(args.results as { id: string }[]).map((r) => r.id);
	expect(ids.length).toBeLessThanOrEqual(25);
	return ids.map((id) => ({
		id,
		previous: { value: null, updatedAt: 123 },
		...(id === "skip"
			? { status: "skipped", reason: "missing" }
			: args.apply
				? {
						status: "changed",
						receipt: fn.endsWith("undo") ? undefined : "f".repeat(64),
					}
				: { status: "would-change" }),
	}));
}
test("hundreds of ids, preview, apply and reverse only applied changes", () => {
	const stacks = Array.from({ length: 350 }, (_, i) =>
		String(i).padStart(32, "s"),
	);
	writeFileSync(
		file,
		JSON.stringify({
			stacks: [...stacks, "skip", "skip"],
			tools: ["a", "b"],
			expectedStatus: "pending",
		}),
	);
	const run = vi.fn(fake);
	const preview = sweep(["sweep", file], run, dir);
	expect(run.mock.calls.every(([, args]) => args.apply === false)).toBe(true);
	expect(run.mock.calls.at(-1)?.[1].previewMarks).toEqual(stacks);
	expect(() => sweep(["undo", preview, "--yes"], run, dir)).toThrow();
	run.mockClear();
	const applied = sweep(["sweep", file, "--yes"], run, dir);
	expect(run.mock.calls.at(-1)).toEqual([
		"moderation:rejectTools",
		{ ids: ["a", "b"], expectedStatus: "pending", apply: true },
	]);
	const report = JSON.parse(readFileSync(applied, "utf8"));
	expect(report.complete).toBe(true);
	expect(report.pending).toBeNull();
	expect(report.stacks).toHaveLength(351);
	for (const flag of [[], ["--yes"]]) {
		run.mockClear();
		const result = sweep(["undo", applied, ...flag], run, dir);
		expect(run.mock.calls[0][1].table).toBe("tools");
		expect(
			run.mock.calls.every(([, args]) => args.apply === Boolean(flag.length)),
		).toBe(true);
		expect(JSON.parse(readFileSync(result, "utf8")).stacks).toHaveLength(350);
	}
});
test("completed batches remain undoable on interruption", () => {
	writeFileSync(
		file,
		JSON.stringify({ stacks: ["s"], tools: ["t"], expectedStatus: "approved" }),
	);
	expect(() =>
		sweep(
			["sweep", file, "--yes"],
			(fn, args) => {
				if (fn.endsWith("rejectTools")) throw new Error("interrupted");
				return fake(fn, args);
			},
			dir,
		),
	).toThrow("interrupted");
	const path = join(
		dir,
		readdirSync(dir).find((name) => name.startsWith("sweep-")) ?? "",
	);
	const report = JSON.parse(readFileSync(path, "utf8"));
	expect(report.complete).toBe(false);
	expect(report.pending).toEqual({ table: "tools", ids: ["t"] });
	const run = vi.fn(fake);
	const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
	const undoPath = sweep(["undo", path, "--yes"], run, dir);
	expect(warning).toHaveBeenCalledWith(
		expect.stringContaining("In-flight tools ids: t."),
	);
	expect(process.exitCode).toBe(1);
	expect(JSON.parse(readFileSync(undoPath, "utf8")).stacks[0].status).toBe(
		"changed",
	);
	expect(run).toHaveBeenCalledExactlyOnceWith("moderation:undo", {
		table: "stacks",
		results: report.stacks,
		apply: true,
	});
});
test("invalid plans and flags fail before any call", () => {
	const run = vi.fn(fake);
	for (const plan of [
		{ stacks: ["s"], tools: ["t"] },
		{ tools: ["t"], expectedStatus: "rejected" },
		{ stacks: [] },
	]) {
		writeFileSync(file, JSON.stringify(plan));
		expect(() => sweep(["sweep", file, "--yes"], run, dir)).toThrow();
	}
	expect(() => sweep(["sweep", file, "--y"], run, dir)).toThrow();
	expect(run).not.toHaveBeenCalled();
});
test("continues from the exact prefix returned for large documents", () => {
	const stacks = ["one", "two", "three"];
	writeFileSync(file, JSON.stringify({ stacks }));
	const path = sweep(
		["sweep", file, "--yes"],
		(fn, args) => fake(fn, args).slice(0, 1),
		dir,
	);
	expect(
		JSON.parse(readFileSync(path, "utf8")).stacks.map(
			(r: { id: string }) => r.id,
		),
	).toEqual(stacks);
});

test.each([
	{ complete: false, pending: null, detail: "No in-flight ids were recorded" },
	{
		complete: true,
		pending: { table: "stacks", ids: ["abc", "def"] },
		detail: "abc, def",
	},
])(
	"undo signals an interrupted journal even without confirmed changes ($complete)",
	({ complete, pending, detail }) => {
		writeFileSync(
			file,
			JSON.stringify({
				command: "sweep",
				apply: true,
				complete,
				pending,
				stacks: [],
				tools: [],
			}),
		);
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
		const run = vi.fn(fake);
		sweep(["undo", file, "--yes"], run, dir);
		expect(run).not.toHaveBeenCalled();
		expect(warning).toHaveBeenCalledWith(expect.stringContaining(detail));
		expect(warning).toHaveBeenCalledWith(
			expect.stringContaining(
				"may have been written and are excluded from undo",
			),
		);
		expect(process.exitCode).toBe(1);
	},
);
test("child disables forced colour without changing the parent", () => {
	vi.stubEnv("FORCE_COLOR", "1");
	try {
		const env = childEnvironment();
		expect(env.FORCE_COLOR).toBeUndefined();
		expect(env.NO_COLOR).toBe("1");
		expect(process.env.FORCE_COLOR).toBe("1");
	} finally {
		vi.unstubAllEnvs();
	}
});
