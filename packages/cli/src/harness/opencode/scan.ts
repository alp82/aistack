import { traceError } from "../../trace.js";
// I/O shell around the pure opencode analyzer: find `opencode*.db`, open it
// read-only with node:sqlite, project NAMED COLUMNS through json_extract, and
// hand plain values to the fold. Nothing leaves this machine.
//
// Wayfinder ticket #124 (map #121), semantics from
// docs/research/harness-adapters-2026-08.md (§opencode).
//
// STANDING NON-GOAL (locked in #13): raw transcripts, prompts, absolute paths
// and repo names never leave the machine. The SAME FILE this module opens
// also holds `account.refresh_token`, `credential.value`,
// `session_input.prompt` and full file contents in `session.summary_diffs`
// and `part.data.state.output`. The rule that keeps them out: never
// `SELECT *` - every query names its columns, and `part.data` reaches JS only
// as json_extract'ed scalars and one skill directory line. Errors are swallowed, not thrown, because
// a node:sqlite error message carries the DB path.

import { readFileSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { discoverHomes, type HomeDiscovery } from "../shared/homes.js";
import { emptyScanStats, type ScanStats } from "../shared/window.js";
import {
	type Aggregate,
	createDbFoldState,
	type DbFoldState,
	ingestMessageRow,
	ingestToolPart,
	ingestTypedSkill,
	noteConfiguredMcpServers,
	noteSessions,
} from "./analyzer.js";

/**
 * Newest migration id this build understands, from the probe DB (research
 * §1). A DB migrated past it may hold the same table names with different
 * semantics, so it counts as UNREADABLE - a visible coverage figure - rather
 * than being read on the guess that nothing moved.
 */
export const OPENCODE_MIGRATION_CEILING = 20260622202450;

/**
 * `~/.local/share/opencode` and `$XDG_DATA_HOME/opencode` - opencode's own
 * rule. A relocated data home adds a folder and never hides the default one
 * (see `discoverHomes`).
 */
export async function opencodeDataDirs(): Promise<HomeDiscovery> {
	const xdg = process.env.XDG_DATA_HOME?.trim();
	return discoverHomes({
		defaults: [path.join(homedir(), ".local", "share", "opencode")],
		configured: [xdg ? path.join(xdg, "opencode") : undefined],
		remember: "opencode",
	});
}

/**
 * The store is `opencode.db` on release channels, `opencode-<channel>.db`
 * otherwise, and `$OPENCODE_DB` names another. WAL siblings (`-wal`,
 * `-shm`) are opened by SQLite itself, never listed as stores.
 */
function isStoreFile(basename: string): boolean {
	return basename === "opencode.db" || /^opencode-[^/]+\.db$/.test(basename);
}

async function dbFilesIn(root: string): Promise<string[]> {
	try {
		const entries = await readdir(root, { withFileTypes: true });
		return entries
			.filter((e) => e.isFile() && isStoreFile(e.name))
			.map((e) => path.join(root, e.name))
			.sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT")
			traceError("opencode database discovery", error, "warn");
		return [];
	}
}

/**
 * Every store on this machine, each once. `$OPENCODE_DB` names one more store
 * beside the discovered ones: the shell that set it is one account of several.
 * One store reached by two paths is read once; the fold's message-id dedup
 * covers a store copied for a second account.
 *
 * `account` is the data folder a store was found in (channel stores such as
 * `opencode-beta.db` share their folder's account), or the store itself for
 * `$OPENCODE_DB`. A message copied into two stores counts under the store
 * read first.
 */
async function storeFiles(
	roots?: string[],
): Promise<{ file: string; account: string }[]> {
	const dirs = roots ?? (await opencodeDataDirs()).homes;
	const candidates: { file: string; account: string }[] = [];
	for (const root of dirs)
		for (const file of await dbFilesIn(root))
			candidates.push({ file, account: root });
	const override = roots ? undefined : process.env.OPENCODE_DB?.trim();
	// opencode resolves a relative override under the active data home.
	if (override) {
		const file = path.resolve(
			process.env.XDG_DATA_HOME?.trim() ||
				path.join(homedir(), ".local", "share"),
			"opencode",
			override,
		);
		candidates.push({ file, account: file });
	}
	const files: { file: string; account: string }[] = [];
	const seen = new Set<string>();
	for (const candidate of candidates) {
		let key = candidate.file;
		try {
			key = await realpath(candidate.file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "ENOENT")
				traceError("opencode database path resolution", error, "warn");
		}
		if (seen.has(key)) continue;
		seen.add(key);
		files.push(candidate);
	}
	return files;
}

// ---------------------------------------------------------------------------
// node:sqlite
// ---------------------------------------------------------------------------

type SqliteDb = {
	prepare(sql: string): {
		all(...params: unknown[]): Record<string, unknown>[];
		get(...params: unknown[]): Record<string, unknown> | undefined;
	};
	close(): void;
};

/**
 * `node:sqlite` landed in Node 22.5, which is also this CLI's runtime floor.
 * Keep the import guarded so a damaged or nonstandard runtime reports the DB
 * as unreadable instead of crashing sync.
 */
async function loadSqlite(): Promise<((file: string) => SqliteDb) | null> {
	try {
		const mod = (await import("node:sqlite")) as {
			DatabaseSync: new (file: string, opts: { readOnly: boolean }) => SqliteDb;
		};
		if (typeof mod.DatabaseSync !== "function") return null;
		return (file) => new mod.DatabaseSync(file, { readOnly: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT")
			traceError("opencode SQLite initialization", error, "warn");
		return null;
	}
}

/**
 * A read failure classified WITHOUT the error object's message or stack -
 * both can carry the absolute DB path, which never leaves this module.
 */
function errorClass(e: unknown): string {
	const code = (e as { code?: unknown } | null)?.code;
	if (typeof code === "string" && code.length > 0) return code;
	return e instanceof Error ? e.constructor.name : "unknown";
}

const readError = (reason: string): Error =>
	Object.assign(new Error(reason), { code: reason });

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

export type ScanOptions = {
	/** Only count records with a timestamp at or after this epoch ms. */
	sinceMs?: number;
	onProgress?: (files: number) => void;
	/** Override the discovered data dirs. Tests only. */
	roots?: string[];
	/** Override the opencode.json path. Tests only. */
	configFile?: string;
};

export async function scan(
	agg: Aggregate,
	opts: ScanOptions = {},
): Promise<ScanStats> {
	const stats: ScanStats = emptyScanStats();
	const open = await loadSqlite();
	const sinceMs = opts.sinceMs ?? 0;

	const state = createDbFoldState();
	readConfiguredMcpServers(agg, state, opts.configFile);

	for (const { file, account } of await storeFiles(opts.roots)) {
		stats.filesFound++;
		agg.files++;
		agg.account = account;
		try {
			if (open === null) throw readError("sqlite-unsupported");
			readDb(agg, state, open, file, sinceMs);
			stats.filesRead++;
		} catch (e) {
			traceError("opencode database read", e);
			stats.filesUnreadable++;
			stats.unreadableFiles.push({
				path: path.basename(file),
				reason: errorClass(e),
			});
		}
		if (opts.onProgress) opts.onProgress(stats.filesFound);
	}
	return stats;
}

/** Refuse a DB whose newest migration this build has never seen. */
function checkMigrationCeiling(db: SqliteDb): void {
	let newest: unknown;
	try {
		newest = db.prepare("select max(id) as id from migration").get()?.id;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT")
			traceError("opencode database close", error, "warn");
		throw readError("schema-unversioned");
	}
	const prefix = Number.parseInt(String(newest ?? ""), 10);
	if (!Number.isFinite(prefix)) throw readError("schema-unversioned");
	if (prefix > OPENCODE_MIGRATION_CEILING) throw readError("schema-too-new");
}

function readDb(
	agg: Aggregate,
	state: DbFoldState,
	open: (file: string) => SqliteDb,
	file: string,
	sinceMs: number,
): void {
	const db = open(file);
	try {
		checkMigrationCeiling(db);

		noteSessions(
			state,
			db
				.prepare("select id, parent_id, version from session")
				.all()
				.map((r) => ({ id: r.id, parentId: r.parent_id, version: r.version })),
		);

		// v1 messages. `time.created` (epoch ms, in the blob) prices the
		// response; the indexed integer column runs the window filter and backs
		// a blob whose clock field is missing or malformed.
		const v1 = db.prepare(
			`select id, session_id, time_created,
				json_extract(data, '$.role') as role,
				json_extract(data, '$.providerID') as provider_id,
				json_extract(data, '$.modelID') as model_id,
				json_extract(data, '$.time.created') as ts_ms,
				json_extract(data, '$.tokens.input') as tok_input,
				json_extract(data, '$.tokens.output') as tok_output,
				json_extract(data, '$.tokens.reasoning') as tok_reasoning,
				json_extract(data, '$.tokens.cache.read') as tok_cache_read,
				json_extract(data, '$.tokens.cache.write') as tok_cache_write,
				json_extract(data, '$.time.completed') as completed_ts_ms,
				json_extract(data, '$.path.cwd') as cwd
			from message where time_created >= ?`,
		);
		for (const r of v1.all(sinceMs)) {
			agg.lines++;
			ingestMessageRow(agg, state, {
				id: r.id,
				sessionId: r.session_id,
				role: r.role,
				providerId: r.provider_id,
				modelId: r.model_id,
				tsMs: pickTs(r.ts_ms, r.time_created),
				input: r.tok_input,
				output: r.tok_output,
				cacheRead: r.tok_cache_read,
				cacheWrite: r.tok_cache_write,
				cwd: r.cwd,
				reasoning: r.tok_reasoning,
				completedTsMs: r.completed_ts_ms,
			});
		}

		// v2 (`session_message`) - the other live generation (research §1: which
		// one current opencode writes is unproven, so both are read and message
		// ids dedup across them). The assistant shape differs: `model: {id,
		// providerID}`, role in the `type` column.
		const v2 = db.prepare(
			`select id, session_id, type, time_created,
				json_extract(data, '$.model.providerID') as provider_id,
				json_extract(data, '$.model.id') as model_id,
				json_extract(data, '$.time.created') as ts_ms,
				json_extract(data, '$.tokens.input') as tok_input,
				json_extract(data, '$.tokens.output') as tok_output,
				json_extract(data, '$.tokens.reasoning') as tok_reasoning,
				json_extract(data, '$.tokens.cache.read') as tok_cache_read,
				json_extract(data, '$.tokens.cache.write') as tok_cache_write,
				json_extract(data, '$.time.completed') as completed_ts_ms,
				json_extract(data, '$.path.cwd') as cwd
			from session_message where time_created >= ?`,
		);
		for (const r of v2.all(sinceMs)) {
			agg.lines++;
			ingestMessageRow(agg, state, {
				id: r.id,
				sessionId: r.session_id,
				role: r.type,
				providerId: r.provider_id,
				modelId: r.model_id,
				tsMs: pickTs(r.ts_ms, r.time_created),
				input: r.tok_input,
				output: r.tok_output,
				cacheRead: r.tok_cache_read,
				cacheWrite: r.tok_cache_write,
				cwd: r.cwd,
				reasoning: r.tok_reasoning,
				completedTsMs: r.completed_ts_ms,
			});
		}

		// v1 tool parts. Only named scalar paths reach JavaScript.
		// `$.state.output` holds full command output and stays in SQLite.
		const parts = db.prepare(
			`select id, message_id, session_id, time_created,
				json_extract(data, '$.type') as part_type,
				json_extract(data, '$.tool') as tool,
				json_extract(data, '$.callID') as call_id,
				json_extract(data, '$.state.input.name') as input_name,
				json_extract(data, '$.state.input.subagent_type') as subagent_type,
				json_extract(data, '$.state.input.command') as command
			from part
			where time_created >= ? and json_extract(data, '$.type') = 'tool'
			order by time_created, message_id, id`,
		);
		for (const r of parts.all(sinceMs)) {
			agg.lines++;
			ingestToolPart(agg, state, {
				id: r.id,
				partType: r.part_type,
				tool: r.tool,
				callId: r.call_id,
				inputName: r.input_name,
				subagentType: r.subagent_type,
				sessionId: r.session_id,
				tsMs: pickTs(null, r.time_created),
				command: r.command,
				messageId: r.message_id,
			});
		}

		// v1 skills typed as a command. The text stays in SQLite: only the line
		// after the marker (the skill's directory) is projected, and the
		// analyzer keeps its last segment. 31 is the marker's length.
		const typedSkills = db.prepare(
			`select id, substr(rest, 1, case when instr(rest, char(10)) > 0
					then instr(rest, char(10)) - 1 else 512 end) as skill_dir
			from (
				select p.id as id, substr(json_extract(p.data, '$.text'),
					instr(json_extract(p.data, '$.text'), 'Base directory for this skill: ') + 31) as rest
				from part p join message m on m.id = p.message_id
				where p.time_created >= ?
					and json_extract(p.data, '$.type') = 'text'
					and json_extract(m.data, '$.role') = 'user'
					and instr(json_extract(p.data, '$.text'), 'Base directory for this skill: ') > 0
			)`,
		);
		for (const r of typedSkills.all(sinceMs))
			ingestTypedSkill(agg, { id: r.id, skillDir: r.skill_dir });

		// v2 inline tool content, same named-scalar rule via json_each. The v2
		// content shape is unverified on any real machine, so a query error here
		// is tolerated - the tokens above are the load-bearing read.
		try {
			const v2parts = db.prepare(
				`select sm.id || ':' || je.key as id, sm.id as message_id,
					sm.session_id, sm.time_created,
					json_extract(je.value, '$.type') as part_type,
					json_extract(je.value, '$.tool') as tool,
					json_extract(je.value, '$.callID') as call_id,
					json_extract(je.value, '$.state.input.name') as input_name,
					json_extract(je.value, '$.state.input.subagent_type') as subagent_type,
					json_extract(je.value, '$.state.input.command') as command
				from session_message sm, json_each(sm.data, '$.content') je
				where sm.time_created >= ? and sm.type = 'assistant'
				order by sm.time_created, sm.seq, sm.id, cast(je.key as integer)`,
			);
			for (const r of v2parts.all(sinceMs)) {
				ingestToolPart(agg, state, {
					id: r.id,
					partType: r.part_type,
					tool: r.tool,
					callId: r.call_id,
					inputName: r.input_name,
					subagentType: r.subagent_type,
					sessionId: r.session_id,
					tsMs: pickTs(null, r.time_created),
					command: r.command,
					messageId: r.message_id,
				});
			}
		} catch (error) {
			traceError("opencode v2 content", error, "warn");
			/* v2 content unreadable - the message tokens already counted */
		}
	} finally {
		try {
			db.close();
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "ENOENT")
				traceError("opencode MCP configuration", error, "warn");
			/* already closed or never opened fully */
		}
	}
}

/** The blob's own clock when it is a finite number, else the indexed column. */
function pickTs(jsonTs: unknown, columnTs: unknown): number | null {
	if (typeof jsonTs === "number" && Number.isFinite(jsonTs)) return jsonTs;
	if (typeof columnTs === "number" && Number.isFinite(columnTs))
		return columnTs;
	// node:sqlite may hand integers back as bigint depending on flags.
	if (typeof columnTs === "bigint") return Number(columnTs);
	if (typeof jsonTs === "bigint") return Number(jsonTs);
	return null;
}

// ---------------------------------------------------------------------------
// Config - the static MCP inventory
// ---------------------------------------------------------------------------

/** `$XDG_CONFIG_HOME/opencode/opencode.json` or `~/.config/opencode/opencode.json`. */
export function opencodeConfigFile(): string {
	const xdg = process.env.XDG_CONFIG_HOME;
	const base = xdg || path.join(homedir(), ".config");
	return path.join(base, "opencode", "opencode.json");
}

/**
 * The real config is JSONC - comments and trailing commas (research
 * §inventory) - so `JSON.parse` alone throws on it. The strip below is
 * string-aware: a `//` inside a quoted URL survives. Any remaining parse
 * failure is silence, not an error: the observed half of the MCP inventory
 * stands on its own.
 */
function readConfiguredMcpServers(
	agg: Aggregate,
	state: DbFoldState,
	configFile?: string,
): void {
	const file = configFile ?? opencodeConfigFile();
	try {
		const parsed: unknown = JSON.parse(stripJsonc(readFileSync(file, "utf8")));
		const mcp = (parsed as { mcp?: unknown } | null)?.mcp;
		if (mcp && typeof mcp === "object" && !Array.isArray(mcp)) {
			noteConfiguredMcpServers(agg, state, Object.keys(mcp));
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT")
			traceError("opencode detection database close", error, "warn");
		return;
	}
}

export function stripJsonc(text: string): string {
	let out = "";
	let i = 0;
	let inString = false;
	while (i < text.length) {
		const ch = text[i];
		const next = text[i + 1];
		if (inString) {
			out += ch;
			if (ch === "\\") {
				out += next ?? "";
				i += 2;
				continue;
			}
			if (ch === '"') inString = false;
			i++;
		} else if (ch === '"') {
			inString = true;
			out += ch;
			i++;
		} else if (ch === "/" && next === "/") {
			while (i < text.length && text[i] !== "\n") i++;
		} else if (ch === "/" && next === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
			i += 2;
		} else {
			out += ch;
			i++;
		}
	}
	// Trailing commas: `, }` and `, ]` with any whitespace between.
	return out.replace(/,(\s*[}\]])/g, "$1");
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/**
 * Detection is a QUERY, not a stat walk (#101, research §6): every opencode
 * start - including `opencode --version` - touches the DB file, and the probe
 * machine showed a four-month gap between the file's mtime and the newest
 * real message. The indexed probe costs 0.02 ms.
 */
export async function detectOpencode(opts: {
	sinceMs: number;
	roots?: string[];
}): Promise<boolean> {
	const open = await loadSqlite();
	if (open === null) return false;

	for (const { file } of await storeFiles(opts.roots)) {
		if (!(await exists(file))) continue;
		let db: SqliteDb | null = null;
		try {
			db = open(file);
			checkMigrationCeiling(db);
			const probe = (table: string) =>
				db
					?.prepare(
						`select 1 as hit from ${table} where time_created >= ? limit 1`,
					)
					.get(opts.sinceMs) !== undefined;
			if (probe("message") || probe("session_message")) return true;
		} catch (error) {
			traceError("opencode detection", error, "warn");
			/* unreadable or foreign DB - not detection */
		} finally {
			try {
				db?.close();
			} catch (error) {
				if ((error as NodeJS.ErrnoException)?.code !== "ENOENT")
					traceError("opencode source stat", error, "warn");
				/* ignore */
			}
		}
	}
	return false;
}

async function exists(p: string): Promise<boolean> {
	try {
		await stat(p);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT")
			traceError("opencode source discovery or metadata", error, "warn");
		return false;
	}
}
