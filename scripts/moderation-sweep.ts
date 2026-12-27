#!/usr/bin/env node
/**
 * node scripts/moderation-sweep.ts sweep ids.json [--yes]
 * node scripts/moderation-sweep.ts undo <printed-result.json> [--yes]
 * Input: {"stacks":["..."],"tools":["..."],"expectedStatus":"pending"}
 * Either list can be omitted. Tools require one explicit expectedStatus.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { lastJsonValue } from "./lib/newsDrafts.ts";

const ids = z
	.array(z.string().trim().min(1).max(128))
	.default([])
	.transform((list) => [...new Set(list)]);
const input = z.strictObject({
	stacks: ids,
	tools: ids,
	expectedStatus: z.enum(["pending", "approved"]).optional(),
});
const row = z.strictObject({
	id: z.string().min(1).max(128),
	status: z.enum(["would-change", "changed", "skipped"]),
	previous: z
		.object({
			value: z
				.union([z.boolean(), z.enum(["pending", "approved", "rejected"])])
				.nullable(),
			updatedAt: z.number(),
		})
		.nullable(),
	reason: z.string().optional(),
	receipt: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
});
const rows = z.array(row);
const journal = z.object({
	command: z.literal("sweep"),
	apply: z.literal(true),
	complete: z.boolean(),
	pending: z
		.object({ table: z.enum(["stacks", "tools"]), ids: z.array(z.string()) })
		.nullish(),
	stacks: rows,
	tools: rows,
});
type Row = z.infer<typeof row>;
type Run = (fn: string, args: Record<string, unknown>) => unknown;

export function childEnvironment(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
	delete env.FORCE_COLOR;
	return env;
}

const onProd: Run = (fn, args) => {
	const wrapper = fileURLToPath(new URL("./convex-prod.sh", import.meta.url));
	const result = spawnSync(wrapper, ["run", fn, JSON.stringify(args)], {
		encoding: "utf8",
		env: childEnvironment(),
	});
	if (result.stderr) process.stderr.write(result.stderr);
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(
			`${fn} exited ${result.status}. Check the last batch before retrying.`,
		);
	return lastJsonValue(result.stdout) ?? lastJsonValue(result.stderr);
};

export function sweep(
	argv: string[],
	run: Run,
	directory = "drafts/moderation",
) {
	const [command, file, flag] = argv;
	if (
		(command !== "sweep" && command !== "undo") ||
		!file ||
		argv.length > 3 ||
		(flag !== undefined && flag !== "--yes")
	) {
		throw new Error(
			"Usage: node scripts/moderation-sweep.ts sweep|undo FILE [--yes]",
		);
	}
	const apply = flag === "--yes";
	const data = JSON.parse(readFileSync(file, "utf8"));
	const plan = command === "sweep" ? input.parse(data) : null;
	const source = command === "undo" ? journal.parse(data) : null;
	if (plan?.tools.length && !plan.expectedStatus)
		throw new Error("Tools require expectedStatus");
	if (plan && !plan.stacks.length && !plan.tools.length)
		throw new Error("Empty sweep");
	const report = {
		command,
		apply,
		expectedStatus: plan?.expectedStatus,
		stacks: [] as Row[],
		tools: [] as Row[],
		complete: false,
		pending: null as { table: string; ids: string[] } | null,
	};
	mkdirSync(directory, { recursive: true });
	const path = join(
		directory,
		`${command}-${apply ? "apply" : "preview"}-${Date.now()}-${crypto.randomUUID()}.json`,
	);
	function save() {
		writeFileSync(`${path}.tmp`, `${JSON.stringify(report, null, 2)}\n`, {
			mode: 0o600,
			flag: "wx",
			flush: true,
		});
		renameSync(`${path}.tmp`, path);
	}
	save();
	console.log("Result file", path);
	const interrupted =
		source && (!source.complete || source.pending?.ids.length);
	if (interrupted) {
		const pending = source.pending;
		const detail = pending?.ids.length
			? `In-flight ${pending.table} ids: ${pending.ids.join(", ")}.`
			: "No in-flight ids were recorded.";
		console.warn(
			`WARNING: Interrupted sweep. Undo covers only confirmed rows. Up to 25 in-flight ids may have been written and are excluded from undo. ${detail} Check the original run manually.`,
		);
	}
	const previewMarks: string[] = [];
	const order = source
		? (["tools", "stacks"] as const)
		: (["stacks", "tools"] as const);
	for (const table of order) {
		const entries = source
			? source[table].filter((r) => r.status === "changed")
			: (plan?.[table] ?? []);
		let i = 0;
		while (i < entries.length) {
			const batch = entries.slice(i, i + 25);
			const fn = source
				? "undo"
				: table === "stacks"
					? "markStacks"
					: "rejectTools";
			const args = source
				? { table, results: batch, apply }
				: table === "stacks"
					? { ids: batch, apply }
					: {
							ids: batch,
							apply,
							expectedStatus: plan?.expectedStatus,
							...(apply ? {} : { previewMarks }),
						};
			if (Buffer.byteLength(JSON.stringify(args)) > 48000)
				throw new Error("Batch exceeds argument budget. Split the input file.");
			// If transport fails after commit, these ids need reconciliation.
			// Only a confirmed response is eligible for automatic undo.
			if (apply) {
				report.pending = {
					table,
					ids: batch.map((item) => (typeof item === "string" ? item : item.id)),
				};
				save();
			}
			const result = rows.parse(run(`moderation:${fn}`, args));
			if (
				!result.length ||
				result.length > batch.length ||
				result.some((r, index) => {
					const item = batch[index];
					return r.id !== (typeof item === "string" ? item : item.id);
				})
			)
				throw new Error(
					"Unexpected moderation response. Check the last batch.",
				);
			report.pending = null;
			i += result.length;
			report[table].push(...result);
			save();
			for (const r of result) {
				if (table === "stacks" && r.status === "would-change")
					previewMarks.push(r.id);
				console.log(table, r.id, r.status, r.reason ?? "");
			}
		}
	}
	report.complete = true;
	save();
	if (interrupted) process.exitCode = 1;
	return path;
}

if (import.meta.main) sweep(process.argv.slice(2), onProd);
