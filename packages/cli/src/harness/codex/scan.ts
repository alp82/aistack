import { traceError } from "../../trace.js";
// I/O shell around the pure Codex analyzer: find rollout files, stream JSONL
// (plain or zstd), hand each parsed line to ingestLine. Nothing leaves this
// machine.
//
// Wayfinder ticket #67 (map #60), semantics from #65/#66.
//
// STANDING NON-GOAL (locked in #13): raw transcripts, prompts, absolute paths,
// and repo names never leave the machine. `~/.codex/history.jsonl` holds raw
// prompt text and is NEVER opened here; read errors are swallowed rather than
// thrown, because the error object carries the absolute path.

import { type createReadStream, type Dirent, readFileSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import * as zlib from "node:zlib";

import { parse as parseToml } from "smol-toml";

import { asObj, asStr } from "../shared/aggregate.js";
import { discoverHomes, type HomeDiscovery } from "../shared/homes.js";
import { emptyScanStats, type ScanStats } from "../shared/window.js";
import {
	type Aggregate,
	createFileState,
	ingestLine,
	noteConfiguredMcpServers,
} from "./analyzer.js";

/**
 * Every Codex home on this machine: `~/.codex`, `$CODEX_HOME` and each
 * `~/.codex*` sibling a second account lives in. `$CODEX_HOME` adds a home and
 * never hides the others (see `discoverHomes`).
 */
export async function discoverCodexHomes(): Promise<HomeDiscovery> {
	const home = homedir();
	return discoverHomes({
		defaults: [path.join(home, ".codex")],
		configured: [process.env.CODEX_HOME],
		siblings: [{ parent: home, prefix: ".codex" }],
		remember: "codex",
	});
}

/**
 * Only `sessions/` is read. `archived_sessions/` is deliberately excluded: an
 * archived session was removed from the user's working set, and the rolling
 * window makes old ones irrelevant anyway. `history.jsonl` is raw prompts and
 * is out of bounds entirely.
 */
export async function rolloutRoots(): Promise<string[]> {
	return (await discoverCodexHomes()).homes.map((home) =>
		path.join(home, "sessions"),
	);
}

const ROLLOUT_RE = /^rollout-.*\.jsonl(\.zst)?$/;

/** What counts as a Codex rollout. Shared with `detect` (#101). */
export function isRolloutFile(basename: string): boolean {
	return ROLLOUT_RE.test(basename);
}

/** Recursive rollout walk - the YYYY/MM/DD nesting is real. */
async function* walkRollouts(dir: string): AsyncGenerator<string> {
	let entries: Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT")
			traceError("codex rollout discovery", error, "warn");
		return;
	}
	for (const e of entries) {
		const full = path.join(dir, e.name);
		if (e.isDirectory()) yield* walkRollouts(full);
		else if (e.isFile() && isRolloutFile(e.name)) yield full;
	}
}

/**
 * zstd support landed in node:zlib after the CLI's original Node 18 floor,
 * so it is feature-detected. On an old runtime a `.zst` rollout counts as
 * unreadable - a visible coverage figure, never a silent skip.
 */
const createZstdDecompress =
	typeof zlib.createZstdDecompress === "function"
		? zlib.createZstdDecompress
		: null;

// Bound even a corrupt or exceptionally large single JSONL record. Oversized
// records count as parse failures, and the next newline resumes the reading.
const MAX_LINE_BYTES = 64 * 1024 * 1024;

export type ScanOptions = {
	/** Only count records with a timestamp at or after this epoch ms. */
	sinceMs?: number;
	onProgress?: (files: number) => void;
	/** Override the discovered roots. Tests only. */
	roots?: string[];
	/** Override the config.toml paths. Tests only. */
	configFile?: string;
	/** Override the stream factory. Tests only; bytes still use the real decoder. */
	readStreamImpl?: typeof createReadStream;
	/** Smaller limits exercise chunk and record boundaries in tests. */
	chunkBytes?: number;
	maxLineBytes?: number;
};

export type ScanWindow = {
	aggregate: Aggregate;
	sinceMs?: number;
	onProgress?: (files: number) => void;
};

export async function scan(
	agg: Aggregate,
	opts: ScanOptions = {},
): Promise<ScanStats> {
	return (
		await scanWindows(
			[{ aggregate: agg, sinceMs: opts.sinceMs, onProgress: opts.onProgress }],
			opts,
		)
	)[0];
}

/** Validate and decode each file once for every requested window. */
export async function scanWindows(
	windows: ScanWindow[],
	opts: ScanOptions = {},
): Promise<ScanStats[]> {
	const targets = windows.map((window) => ({
		...window,
		stats: emptyScanStats(),
	}));
	const discovery = opts.roots
		? { homes: [], complete: true }
		: await discoverCodexHomes();
	for (const { stats } of targets)
		stats.sourceDiscoveryComplete = discovery.complete;
	const roots =
		opts.roots ?? discovery.homes.map((home) => path.join(home, "sessions"));
	// A rollout's name carries its session id, so the same name under two homes
	// is one session copied when a second account was set up. Rollouts only
	// grow, so the longest copy holds every response the shorter one has. The
	// plain and compressed siblings of one rollout share the key as well.
	const chosen = new Map<
		string,
		{ root: string; file: string; size: number; mtimeMs?: number }
	>();
	for (const root of roots) {
		if (!(await exists(root))) continue;
		for await (const file of walkRollouts(root)) {
			for (const { stats } of targets) stats.filesFound++;
			let size = -1;
			let mtimeMs: number | undefined;
			try {
				const st = await stat(file);
				size = st.size;
				mtimeMs = st.mtimeMs;
			} catch (error) {
				if ((error as NodeJS.ErrnoException)?.code !== "ENOENT")
					traceError("codex rollout stat", error, "warn");
			}
			const key = path.basename(file).replace(/\.zst$/, "");
			const held = chosen.get(key);
			if (held) {
				for (const { stats } of targets) stats.filesSkippedAsDuplicate++;
				if (size <= held.size) continue;
			}
			chosen.set(key, { root, file, size, mtimeMs });
		}
	}
	for (const { root, file, mtimeMs } of chosen.values()) {
		const eligible = targets.filter((target) => {
			if (
				mtimeMs !== undefined &&
				target.sinceMs !== undefined &&
				mtimeMs < target.sinceMs
			) {
				target.stats.filesSkippedByMtime++;
				return false;
			}
			return true;
		});
		if (!eligible.length) continue;
		for (const { aggregate, stats, onProgress } of eligible) {
			// The rollout's account is the home of the copy chosen above: the
			// longest copy, or the home read first when copies are equal.
			aggregate.account = root;
			aggregate.files++;
			stats.filesRead++;
			if (aggregate.files % 20 === 0) onProgress?.(aggregate.files);
		}
		const outcome = await ingestWithRetry(eligible, file, opts);
		for (const { stats } of eligible) {
			if (!outcome.ok) {
				stats.filesUnreadable++;
				stats.filesRead--;
				if (outcome.reason === "zstd-unsupported") stats.filesZstdUnsupported++;
				stats.unreadableFiles.push({
					path: path.relative(root, file),
					reason: outcome.reason,
				});
			} else if (!outcome.genuine) {
				stats.filesForeign++;
				stats.filesRead--;
				stats.foreignOriginators.set(
					outcome.originator,
					(stats.foreignOriginators.get(outcome.originator) ?? 0) + 1,
				);
			}
		}
	}
	const configFiles = opts.configFile
		? [opts.configFile]
		: discovery.homes.map((home) => path.join(home, "config.toml"));
	for (const { aggregate } of targets)
		for (const file of configFiles) readConfiguredMcpServers(aggregate, file);
	return targets.map((target) => target.stats);
}

async function exists(p: string): Promise<boolean> {
	try {
		await stat(p);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT")
			traceError("codex source stat", error, "warn");
		return false;
	}
}

type IngestOutcome =
	| { ok: true; genuine: true }
	| { ok: true; genuine: false; originator: string }
	| { ok: false; reason: string };

/**
 * A read failure classified WITHOUT the error object's message or stack -
 * both carry the absolute path, which never leaves this module. `code` is a
 * bare class name (`ENOENT`, `EACCES`, `zstd-unsupported`, `zstd-corrupt`).
 */
function errorClass(e: unknown): string {
	const code = (e as { code?: unknown } | null)?.code;
	if (typeof code === "string" && code.length > 0) return code;
	return e instanceof Error ? e.constructor.name : "unknown";
}

const readError = (reason: string): Error =>
	Object.assign(new Error(reason), { code: reason });

/**
 * The compression race (#73 §4): codex's background worker compresses a
 * rollout to `.zst` and then unlinks the plain `.jsonl`, so a file listed by
 * the walk can be gone at read time. Mirror codex's own reader: on `ENOENT`,
 * try the `.zst` sibling once before counting the file unreadable.
 */
async function ingestWithRetry(
	windows: ScanWindow[],
	file: string,
	opts: ScanOptions,
): Promise<IngestOutcome> {
	try {
		return await ingestFile(windows, file, opts);
	} catch (e) {
		traceError("codex rollout read", e);
		if (errorClass(e) === "ENOENT" && !file.endsWith(".zst")) {
			try {
				return await ingestFile(windows, `${file}.zst`, opts);
			} catch (e2) {
				traceError("codex compressed rollout retry", e2);
				return { ok: false, reason: errorClass(e2) };
			}
		}
		return { ok: false, reason: errorClass(e) };
	}
}

/**
 * Pin the append-only file and its length across two bounded streaming passes.
 * The first validates the entire fingerprint before any measurements enter the
 * aggregate. The second ingests without keeping raw bytes or parsed records.
 * An open descriptor survives the compression worker unlinking the plain file.
 */
async function ingestFile(
	windows: ScanWindow[],
	file: string,
	opts: ScanOptions,
): Promise<IngestOutcome> {
	const compressed = file.endsWith(".zst");
	if (compressed && !createZstdDecompress) throw readError("zstd-unsupported");
	const handle = await open(file, "r");
	try {
		const { size } = await handle.stat();
		let nonEmptyLines = 0;
		let parseErrors = 0;
		async function* records(count: boolean): AsyncGenerator<unknown> {
			if (size === 0) return;
			async function* chunks() {
				for (let position = 0; position < size; ) {
					const buffer = Buffer.allocUnsafe(
						Math.min(opts.chunkBytes ?? 64 * 1024, size - position),
					);
					const { bytesRead } = await handle.read(
						buffer,
						0,
						buffer.length,
						position,
					);
					if (bytesRead === 0) throw readError("rollout-truncated");
					position += bytesRead;
					yield buffer.subarray(0, bytesRead);
				}
			}
			const source = opts.readStreamImpl
				? opts.readStreamImpl(file, {
						start: 0,
						end: size - 1,
						highWaterMark: opts.chunkBytes ?? 64 * 1024,
					})
				: Readable.from(chunks(), { objectMode: false });
			let sourceError: unknown;
			const decoder = compressed ? createZstdDecompress?.() : undefined;
			source.on("error", (error: Error) => {
				sourceError = error;
				decoder?.destroy(error);
			});
			const stream: Readable = decoder ? source.pipe(decoder) : source;
			try {
				for await (const line of boundedLines(
					stream,
					opts.maxLineBytes ?? MAX_LINE_BYTES,
				)) {
					if (line === "") continue;
					if (count) nonEmptyLines++;
					let record: unknown;
					try {
						if (line === null) throw readError("record-too-large");
						record = JSON.parse(line);
					} catch (error) {
						if (count) {
							if (parseErrors === 0)
								traceError("codex rollout JSON (first failure)", error, "warn");
							parseErrors++;
						}
						continue;
					}
					yield record;
				}
			} catch (error) {
				if (decoder && !sourceError) {
					traceError("codex zstd decompression", error);
					throw readError("zstd-corrupt");
				}
				throw sourceError ?? error;
			} finally {
				source.destroy();
				decoder?.destroy();
			}
		}
		const verdict = await classifyRollout(records(true));
		if (!verdict.genuine) return { ok: true, ...verdict };
		const targets = windows.map((window) => ({
			...window,
			state: createFileState(),
		}));
		for (const { aggregate } of targets) {
			aggregate.lines += nonEmptyLines;
			aggregate.parseErrors += parseErrors;
		}
		for await (const rec of records(false))
			for (const { aggregate, state, sinceMs } of targets)
				ingestLine(aggregate, rec, state, sinceMs);
		return { ok: true, genuine: true };
	} finally {
		await handle.close();
	}
}

/** Decode only complete lines so UTF-8 characters may span stream chunks. */
async function* boundedLines(
	stream: Readable,
	limit: number,
): AsyncGenerator<string | null> {
	let parts: Buffer[] = [];
	let length = 0;
	let oversized = false;
	for await (const chunk of stream) {
		const bytes: Buffer = chunk;
		let start = 0;
		while (start < bytes.length) {
			const newline = bytes.indexOf(10, start);
			const end = newline < 0 ? bytes.length : newline;
			const part = bytes.subarray(start, end);
			if (!oversized) {
				length += part.length;
				if (length > limit) {
					oversized = true;
					parts = [];
				} else parts.push(part);
			}
			if (newline >= 0) {
				yield oversized ? null : Buffer.concat(parts, length).toString("utf8");
				parts = [];
				length = 0;
				oversized = false;
			}
			start = end + 1;
		}
	}
	if (oversized || length > 0)
		yield oversized ? null : Buffer.concat(parts, length).toString("utf8");
}

/**
 * The genuine-rollout fingerprint (#73, source-pinned at rust-v0.146.0): the
 * codex-rs recorder always writes `session_meta` first, and every real user
 * turn persists a `turn_context` before its usage lands. Newer Codex (observed
 * in 0.151.0) broke the ORDER half of that invariant: a forked thread replays
 * the parent's history - `token_count` events included - ahead of its first
 * new turn, so usage may sit before any `turn_context`. The analyzer skips
 * that replayed head; here the rule weakens to presence: a file that carries
 * a `token_count` but no `turn_context` ANYWHERE was not written by Codex
 * CLI. Negative by construction - it detects "not genuine", never "written by
 * tool X"; the originator label is diagnostic only.
 */
async function classifyRollout(
	records: AsyncIterable<unknown>,
): Promise<{ genuine: true } | { genuine: false; originator: string }> {
	let originator: string | null = null;
	let sawTurnContext = false;
	let sawTokenCount = false;
	let genuine = true;
	let count = 0;
	for await (const raw of records) {
		const rec = asObj(raw);
		const type = rec ? asStr(rec.type) : null;
		const payload = rec ? asObj(rec.payload) : null;
		if (count++ === 0 && type !== "session_meta") genuine = false;
		if (type === "session_meta" && payload && originator === null) {
			originator = asStr(payload.originator);
		} else if (type === "turn_context") {
			sawTurnContext = true;
		} else if (
			type === "event_msg" &&
			payload &&
			asStr(payload.type) === "token_count"
		) {
			sawTokenCount = true;
		}
	}
	if (count === 0 || (sawTokenCount && !sawTurnContext)) genuine = false;
	if (genuine) return { genuine: true };
	return { genuine: false, originator: originator ?? "(none)" };
}

/**
 * The static half of the MCP inventory (#66 decision 3): `[mcp_servers.*]`
 * in each home's `config.toml`. Unreadable or absent config is silence, not an
 * error - the observed half stands on its own.
 */
function readConfiguredMcpServers(agg: Aggregate, file: string): void {
	let names: string[] = [];
	try {
		const parsed = parseToml(readFileSync(file, "utf8"));
		const servers = parsed.mcp_servers;
		if (servers && typeof servers === "object" && !Array.isArray(servers)) {
			names = Object.keys(servers);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT")
			traceError("codex MCP configuration", error, "warn");
		return;
	}
	noteConfiguredMcpServers(agg, names);
}
