// I/O shell around the pure Antigravity analyzer: find the conversation
// stores, open each read-only with node:sqlite, project NAMED COLUMNS, and
// hand the bytes to the fold. Nothing leaves this machine.
//
// THE STORE (agy 1.5.17, checked on a real machine): every conversation is
// its own SQLite file, `<home>/conversations/<cascade id>.db`, where the home
// is a folder named `antigravity*` under `~/.gemini` (`antigravity-cli` for
// the CLI, `antigravity` for the editor, plus copies the installers leave,
// such as `antigravity-backup`). One home holds every signed-in account.
// `ANTIGRAVITY_GEMINI_DIR` moves `~/.gemini` and `ANTIGRAVITY_APP_DATA_DIR`
// renames the home; both add a folder and never hide the default one.
//
// Older editor builds wrote `<cascade id>.pb` instead: an encrypted file
// (byte entropy 8.0) with no readable usage. One written inside the window is
// counted UNREADABLE, so the reading is marked partial rather than short.
//
// STANDING NON-GOAL (locked in #13): prompts, file contents, absolute paths
// and repo names never leave the machine. `steps.step_payload` holds prompts,
// tool output and file contents, so it is never selected. Errors are counted,
// not thrown or printed: a node:sqlite error message carries the store path.

import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { traceError } from "../../trace.js";
import { discoverHomes, type HomeDiscovery } from "../shared/homes.js";
import { emptyScanStats, type ScanStats } from "../shared/window.js";
import {
	type Aggregate,
	createFoldState,
	type DecodedConversation,
	decodeConversation,
	foldConversations,
} from "./analyzer.js";

/** `~/.gemini`, or where `ANTIGRAVITY_GEMINI_DIR` points (relative to the home directory). */
function geminiDirs(): string[] {
	const base = path.join(homedir(), ".gemini");
	const configured = process.env.ANTIGRAVITY_GEMINI_DIR?.trim();
	if (!configured) return [base];
	return [base, path.resolve(homedir(), configured)];
}

/**
 * Every Antigravity home on this machine: each `antigravity*` folder under
 * every Gemini folder, plus `ANTIGRAVITY_APP_DATA_DIR` when it names another.
 */
export async function antigravityHomes(): Promise<HomeDiscovery> {
	const dirs = geminiDirs();
	const appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim();
	return discoverHomes({
		defaults: [path.join(dirs[0] as string, "antigravity-cli")],
		configured: appDataDir
			? dirs.map((dir) => path.resolve(dir, appDataDir))
			: [],
		siblings: dirs.map((parent) => ({ parent, prefix: "antigravity" })),
		remember: "antigravity",
	});
}

type StoreFile = { file: string; kind: "db" | "encrypted" };

async function storeFilesIn(home: string): Promise<StoreFile[]> {
	const dir = path.join(home, "conversations");
	try {
		return (await readdir(dir, { withFileTypes: true }))
			.filter((e) => e.isFile())
			.flatMap((e): StoreFile[] => {
				if (e.name.endsWith(".db"))
					return [{ file: path.join(dir, e.name), kind: "db" }];
				if (e.name.endsWith(".pb"))
					return [{ file: path.join(dir, e.name), kind: "encrypted" }];
				return [];
			})
			.sort((a, b) => a.file.localeCompare(b.file));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code !== "ENOENT" && code !== "ENOTDIR")
			traceError("antigravity conversation discovery", error, "warn");
		return [];
	}
}

/** Every store under the homes, each real path once. */
async function storeFiles(homes: readonly string[]): Promise<StoreFile[]> {
	const out: StoreFile[] = [];
	const seen = new Set<string>();
	for (const home of homes) {
		for (const store of await storeFilesIn(home)) {
			let key = store.file;
			try {
				key = await realpath(store.file);
			} catch {
				/* vanished between readdir and realpath: the stat below reports it */
			}
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(store);
		}
	}
	return out;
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

async function loadSqlite(): Promise<((file: string) => SqliteDb) | null> {
	try {
		const mod = (await import("node:sqlite")) as {
			DatabaseSync: new (file: string, opts: { readOnly: boolean }) => SqliteDb;
		};
		if (typeof mod.DatabaseSync !== "function") return null;
		return (file) => new mod.DatabaseSync(file, { readOnly: true });
	} catch (error) {
		traceError("antigravity SQLite initialization", error, "warn");
		return null;
	}
}

/** A read failure named WITHOUT the error's message, which can carry the path. */
function errorClass(e: unknown): string {
	const code = (e as { code?: unknown } | null)?.code;
	if (typeof code === "string" && code.length > 0) return code;
	return e instanceof Error ? e.constructor.name : "unknown";
}

const readError = (reason: string): Error =>
	Object.assign(new Error(reason), { code: reason });

function closeQuietly(db: SqliteDb | null): void {
	try {
		db?.close();
	} catch {
		/* already closed or never opened fully */
	}
}

/** The named columns of one store. Never `step_payload`, never `SELECT *`. */
function readStore(db: SqliteDb): Parameters<typeof decodeConversation>[0] {
	return {
		cascadeId: db
			.prepare("select cascade_id from trajectory_meta limit 1")
			.get()?.cascade_id,
		trajectory: db
			.prepare(
				"select data from trajectory_metadata_blob order by id = 'main' desc limit 1",
			)
			.get()?.data,
		steps: db
			.prepare("select idx, step_type, metadata from steps order by idx")
			.all()
			.map((r) => ({
				idx: r.idx,
				stepType: r.step_type,
				metadata: r.metadata,
			})),
		gens: db
			.prepare("select idx, data from gen_metadata order by idx")
			.all()
			.map((r) => ({ idx: r.idx, data: r.data })),
	};
}

/**
 * `conversation_summaries.last_modified_time` ("2026-01-13 12:29:25.898367441+00:00")
 * as epoch ms. The zero time an empty conversation carries is no date.
 */
export function parseSummaryTime(value: unknown): number | null {
	if (typeof value !== "string") return null;
	const m =
		/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})?$/.exec(
			value.trim(),
		);
	if (!m) return null;
	const ms = (m[3] ?? "").padEnd(3, "0").slice(0, 3);
	const parsed = Date.parse(`${m[1]}T${m[2]}.${ms}${m[4] ?? "Z"}`);
	return Number.isFinite(parsed) && parsed > Date.UTC(2000, 0, 1)
		? parsed
		: null;
}

/**
 * When each conversation last changed, from every home's conversation index.
 * Only two columns are read: the index also holds titles and previews.
 */
function readConversationIndex(
	open: (file: string) => SqliteDb,
	homes: readonly string[],
): Map<string, number> {
	const out = new Map<string, number>();
	for (const home of homes) {
		let db: SqliteDb | null = null;
		try {
			db = open(path.join(home, "conversation_summaries.db"));
			for (const row of db
				.prepare(
					"select conversation_id, last_modified_time from conversation_summaries",
				)
				.all()) {
				const id = row.conversation_id;
				const at = parseSummaryTime(row.last_modified_time);
				if (typeof id !== "string" || at === null) continue;
				out.set(id, Math.max(out.get(id) ?? at, at));
			}
		} catch {
			/* no index in this home: mtimes decide */
		} finally {
			closeQuietly(db);
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

export type ScanOptions = {
	/** Only count steps created at or after this epoch ms. */
	sinceMs?: number;
	onProgress?: (files: number, total?: number) => void;
	/** Override the discovered homes. Tests only. */
	roots?: string[];
};

export async function scan(
	agg: Aggregate,
	opts: ScanOptions = {},
): Promise<ScanStats> {
	const stats: ScanStats = emptyScanStats();
	const sinceMs = opts.sinceMs ?? 0;
	const discovery = opts.roots
		? { homes: opts.roots, complete: true }
		: await antigravityHomes();
	if (!discovery.complete) stats.sourceDiscoveryComplete = false;
	const stores = await storeFiles(discovery.homes);
	const open = await loadSqlite();
	const index = open ? readConversationIndex(open, discovery.homes) : new Map();

	const conversations: DecodedConversation[] = [];
	let done = 0;
	for (const store of stores) {
		stats.filesFound++;
		const name = path.basename(store.file);
		try {
			// A store's mtime moves with every write, so an older file holds no
			// step inside the window. An encrypted file is dated by the index
			// when it can be: installers copy old ones into new folders.
			const indexed =
				store.kind === "encrypted"
					? index.get(path.basename(store.file, ".pb"))
					: undefined;
			const changedMs = indexed ?? (await stat(store.file)).mtimeMs;
			if (changedMs < sinceMs) {
				stats.filesSkippedByMtime++;
				continue;
			}
			if (store.kind === "encrypted") throw readError("encrypted");
			if (open === null) throw readError("sqlite-unsupported");
			let db: SqliteDb | null = null;
			try {
				db = open(store.file);
				conversations.push(decodeConversation(readStore(db)));
			} finally {
				closeQuietly(db);
			}
			agg.files++;
			stats.filesRead++;
		} catch (e) {
			traceError("antigravity conversation read", e, "warn");
			stats.filesUnreadable++;
			stats.unreadableFiles.push({ path: name, reason: errorClass(e) });
		} finally {
			done++;
			opts.onProgress?.(done, stores.length);
		}
	}

	foldConversations(agg, createFoldState(), conversations, sinceMs);
	return stats;
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/**
 * Present when a store written inside the window holds at least one step.
 * Every `agy` start creates an empty store, so the file alone is not use.
 */
export async function detectAntigravity(opts: {
	sinceMs: number;
	roots?: string[];
}): Promise<boolean> {
	const homes = opts.roots ?? (await antigravityHomes()).homes;
	const stores = (await storeFiles(homes)).filter((s) => s.kind === "db");
	if (stores.length === 0) return false;
	const open = await loadSqlite();
	if (open === null) return false;
	for (const store of stores) {
		try {
			if ((await stat(store.file)).mtimeMs < opts.sinceMs) continue;
		} catch {
			continue;
		}
		let db: SqliteDb | null = null;
		try {
			db = open(store.file);
			if (db.prepare("select 1 as hit from steps limit 1").get() !== undefined)
				return true;
		} catch (error) {
			traceError("antigravity detection", error, "warn");
		} finally {
			closeQuietly(db);
		}
	}
	return false;
}
