// Synthetic Antigravity conversation stores for tests. Every byte here is
// made up: the encoder writes protobuf wire format by hand, and the builder
// creates a SQLite file with the schema `agy` 1.5 writes
// (`<home>/conversations/<cascade id>.db`). Field numbers follow the
// descriptors embedded in the `agy` binary (see `wire.ts`).

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

export type Pb = Uint8Array;

function varintBytes(value: number): number[] {
	const out: number[] = [];
	let v = value;
	while (v >= 0x80) {
		out.push((v % 0x80) | 0x80);
		v = Math.floor(v / 0x80);
	}
	out.push(v);
	return out;
}

const concat = (parts: readonly Pb[]): Pb => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
};

/** A varint field. */
export const u = (field: number, value: number): Pb =>
	Uint8Array.from([...varintBytes(field * 8), ...varintBytes(value)]);

/** A length-delimited field: a string, raw bytes or a nested message. */
export const b = (field: number, value: string | Pb): Pb => {
	const bytes =
		typeof value === "string" ? new TextEncoder().encode(value) : value;
	return concat([
		Uint8Array.from([
			...varintBytes(field * 8 + 2),
			...varintBytes(bytes.length),
		]),
		bytes,
	]);
};

/** A message from its fields, in order. */
export const msg = (...fields: Pb[]): Pb => concat(fields);

/** `google.protobuf.Timestamp` from epoch ms. */
export const ts = (ms: number): Pb =>
	msg(u(1, Math.floor(ms / 1000)), u(2, (ms % 1000) * 1_000_000));

export type UsageFixture = {
	model: number;
	input?: number;
	output?: number;
	cacheWrite?: number;
	cacheRead?: number;
	thinking?: number;
	response?: number;
	apiProvider?: number;
	messageId?: string;
};

/** `exa.codeium_common_pb.ModelUsageStats`. */
export function usageStats(x: UsageFixture): Pb {
	return msg(
		u(1, x.model),
		...(x.input !== undefined ? [u(2, x.input)] : []),
		...(x.output !== undefined ? [u(3, x.output)] : []),
		...(x.cacheWrite !== undefined ? [u(4, x.cacheWrite)] : []),
		...(x.cacheRead !== undefined ? [u(5, x.cacheRead)] : []),
		...(x.apiProvider !== undefined ? [u(6, x.apiProvider)] : []),
		...(x.messageId !== undefined ? [b(7, x.messageId)] : []),
		...(x.thinking !== undefined ? [u(9, x.thinking)] : []),
		...(x.response !== undefined ? [u(10, x.response)] : []),
	);
}

export type StepFixture = {
	idx: number;
	/** CortexStepType: 14 user input, 15 planner response, 23 checkpoint, 132 generic tool step. */
	type: number;
	createdMs?: number;
	finishedMs?: number;
	usage?: UsageFixture;
	/** `source_trajectory_step_info.metadata_index`: the gen_metadata row. */
	genIdx?: number;
	tool?: { name: string; args?: Record<string, unknown> };
	/** Raw metadata bytes, replacing everything above. */
	rawMetadata?: Pb;
	/** Content the scanner must never read. */
	payload?: string;
};

/** `exa.cortex_pb.CortexStepMetadata`. */
export function stepMetadata(step: StepFixture, cascadeId: string): Pb {
	if (step.rawMetadata) return step.rawMetadata;
	return msg(
		...(step.createdMs !== undefined ? [b(1, ts(step.createdMs))] : []),
		...(step.tool
			? [
					b(
						4,
						msg(
							b(1, `call-${step.idx}`),
							b(2, step.tool.name),
							b(3, JSON.stringify(step.tool.args ?? {})),
						),
					),
				]
			: []),
		...(step.finishedMs !== undefined ? [b(7, ts(step.finishedMs))] : []),
		...(step.usage
			? [b(9, usageStats(step.usage)), u(11, step.usage.model)]
			: []),
		b(
			20,
			msg(
				b(1, `traj-${cascadeId}`),
				u(2, step.idx),
				...(step.genIdx ? [u(3, step.genIdx)] : []),
				b(4, cascadeId),
			),
		),
	);
}

export type GenFixture = {
	idx: number;
	model: number;
	responseModel?: string;
	usage?: UsageFixture;
};

/** `exa.cortex_pb.CortexStepGeneratorMetadata`, wrapping `ChatModelMetadata` in field 1. */
export function genMetadata(gen: GenFixture): Pb {
	return msg(
		b(
			1,
			msg(
				u(3, gen.model),
				...(gen.usage ? [b(4, usageStats(gen.usage))] : []),
				...(gen.responseModel ? [b(19, gen.responseModel)] : []),
				...(gen.responseModel ? [b(21, `${gen.responseModel} (High)`)] : []),
			),
		),
	);
}

export type ConversationFixture = {
	cascadeId: string;
	parentId?: string;
	/** Absolute workspace folder. */
	workspace?: string;
	steps: StepFixture[];
	gens?: GenFixture[];
};

/** `exa.cortex_pb.CortexTrajectoryMetadata`. */
export function trajectoryMetadata(c: ConversationFixture): Pb {
	const uri = c.workspace ? pathToFileURL(c.workspace).href : undefined;
	return msg(
		...(uri
			? [
					b(
						1,
						msg(
							b(1, uri),
							b(2, uri),
							b(
								3,
								msg(b(1, "owner/repo"), b(2, "git@example.com:owner/repo.git")),
							),
						),
					),
				]
			: []),
		b(2, ts(Date.UTC(2026, 0, 1))),
		...(c.parentId ? [b(5, c.parentId)] : []),
		b(6, c.parentId ?? c.cascadeId),
		...(uri ? [b(7, uri)] : []),
		...(c.parentId ? [u(17, 1)] : []),
	);
}

/** Write one conversation store under `<home>/conversations/` and return its path. */
export function writeConversation(
	home: string,
	c: ConversationFixture,
): string {
	const dir = join(home, "conversations");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${c.cascadeId}.db`);
	const db = new DatabaseSync(file);
	try {
		db.exec(`
			CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer, PRIMARY KEY (trajectory_id));
			CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob, task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0, PRIMARY KEY (idx));
			CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx));
			CREATE TABLE executor_metadata (idx integer, data blob, PRIMARY KEY (idx));
			CREATE TABLE parent_references (idx integer, data blob, PRIMARY KEY (idx));
			CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id));
			CREATE TABLE battle_mode_infos (idx integer, data blob, PRIMARY KEY (idx));
		`);
		db.prepare("insert into trajectory_meta values (?, ?, 4, 17)").run(
			`traj-${c.cascadeId}`,
			c.cascadeId,
		);
		db.prepare("insert into trajectory_metadata_blob values ('main', ?)").run(
			trajectoryMetadata(c),
		);
		const step = db.prepare(
			"insert into steps (idx, step_type, status, metadata, step_payload) values (?, ?, 3, ?, ?)",
		);
		for (const s of c.steps)
			step.run(
				s.idx,
				s.type,
				stepMetadata(s, c.cascadeId),
				new TextEncoder().encode(s.payload ?? "PRIVATE PROMPT TEXT"),
			);
		const gen = db.prepare(
			"insert into gen_metadata (idx, data) values (?, ?)",
		);
		for (const g of c.gens ?? []) gen.run(g.idx, genMetadata(g));
	} finally {
		db.close();
	}
	return file;
}

/** The `exa.codeium_common_pb.Model` values and providers the probe store used. */
export const MODEL = {
	neon: 1532,
	argon: 1417,
	opusHigh: 1402,
} as const;

export const PROVIDER = {
	googleGemini: 24,
	anthropicVertex: 26,
} as const;
