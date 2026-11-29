import path from "node:path";
import {
	apiEquivalentCost,
	normalizeModel,
	type TokenCounts,
} from "@aistack/pricing";
import { trace, traceError } from "../../trace.js";
import {
	createHarnessWorkflowReducer,
	createWorkflowLocalSources,
} from "../../workflow/reducer.js";
import {
	addModelUsage,
	countsTotal,
	createAggregate,
	emptyUsage,
	noteProjectDay,
	noteSessionStart,
	utcDateOf,
} from "../shared/aggregate.js";
import {
	type AccountUsageMissing,
	emptyScanStats,
	type ScanStats,
} from "../shared/window.js";
import type { HarnessScan, HarnessScanOptions } from "../types.js";
import {
	type Account,
	type AccountProblem,
	existingAccount,
} from "./account.js";
import {
	type AccountRefreshState,
	cachedEvents,
	cacheFile,
	loadCache,
	refreshAccount,
	saveCache,
} from "./cache.js";
import {
	type Contribution,
	localContributions,
	messageTimes,
	reconcile,
} from "./evidence.js";
import { cursorKeychain, type KeychainReader } from "./keychain.js";
import { type LocalRead, readLocal, storeRoot } from "./local.js";
import { discoverCursorRoots } from "./roots.js";
import { projectHistory } from "./workflow.js";

export type ScanOptions = HarnessScanOptions & {
	root?: string;
	/** Read these folders instead of discovering them. */
	roots?: string[];
	/** One cache file, or one per folder. Defaults to `cacheFile(root, storeRoot())`. */
	cachePath?: string | ((root: string) => string);
	now?: number;
	readLocalImpl?: (
		root: string,
		onProgress?: (files: number, total?: number) => void,
	) => Promise<LocalRead>;
	accountImpl?: (
		root: string,
		options: { keychain?: KeychainReader },
	) => Promise<Account | AccountProblem | null>;
	/** The Keychain reader an interactive sync opens. Tests only. */
	keychainImpl?: KeychainReader;
	fetchImpl?: typeof fetch;
};
// Keep successful account reads and a failure cooldown across this process's
// recent/history passes, including when partial local reads cannot be saved.
const accountRefreshes = new Map<string, AccountRefreshState>();

/** What one Cursor data folder contributes, before folders are merged. */
type FolderRead = {
	local: LocalRead;
	api: Contribution[];
	/** Local contributions of every session, before native-id dedupe. */
	contributions: Contribution[];
	previous: Contribution[];
	complete: boolean;
	/** Why this folder's account usage was not read; absent when it was. */
	accountMissing?: AccountUsageMissing;
};

const ACCOUNT_PROBLEMS: Record<AccountProblem["problem"], string> = {
	encrypted: "Cursor keeps its sign-in encrypted in the system keychain",
	"keychain-denied": "Keychain access to Cursor Safe Storage was denied",
	"keychain-missing":
		"the Cursor Safe Storage item is missing from the Keychain",
	undecryptable: "the encrypted Cursor sign-in could not be decrypted",
	unreadable: "the stored Cursor sign-in could not be read",
};

/**
 * One folder's read, account refresh and cache, exactly as a single-folder
 * scan did it. Every folder keeps its own cache file and account: a second
 * `--user-data-dir` instance is usually a second Cursor login.
 */
async function readFolder(
	root: string,
	options: ScanOptions,
	now: number,
	onProgress?: (files: number, total?: number) => void,
): Promise<FolderRead> {
	const file =
		typeof options.cachePath === "function"
			? options.cachePath(root)
			: (options.cachePath ?? cacheFile(root, storeRoot()));
	const local = await (options.readLocalImpl ?? readLocal)(root, onProgress);
	const loaded = await loadCache(file);
	let complete = local.complete && loaded.complete;
	const ids = new Set(local.sessions.map((s) => s.session.id));
	// Disappearing local history cannot prove a full replacement, even when usage is cached.
	if (
		[
			...loaded.value.local,
			...Object.values(loaded.value.windows).flatMap((w) => w.events),
		].some((row) => row.tsMs >= options.sinceMs && !ids.has(row.session))
	) {
		trace(
			"cursor history incomplete · previously dated source is missing or no longer dated",
			"warn",
		);
		complete = false;
	}
	const lookup = ids.size
		? await (options.accountImpl ?? existingAccount)(
				root,
				options.keychain
					? { keychain: options.keychainImpl ?? cursorKeychain }
					: {},
			)
		: null;
	const account = lookup && "scope" in lookup ? lookup : null;
	const refreshKey = JSON.stringify([root, storeRoot(), file]);
	let refreshState = accountRefreshes.get(refreshKey);
	if (!refreshState) {
		refreshState = {};
		accountRefreshes.set(refreshKey, refreshState);
	}
	const cache = await refreshAccount({
		cache: loaded.value,
		account,
		sinceMs: options.sinceMs,
		now,
		sessionIds: ids,
		fetchImpl: options.fetchImpl,
		state: refreshState,
	});
	// A sign-in whose usage could not be read is a partial reading: the server
	// keeps the days it already holds instead of replacing them with estimates.
	// No sign-in at all is named, but the local reading stays complete.
	let accountMissing: AccountUsageMissing | undefined;
	if (lookup && "problem" in lookup)
		accountMissing = {
			reason: ACCOUNT_PROBLEMS[lookup.problem],
			retained: true,
		};
	else if (account && refreshState.failure)
		accountMissing = { reason: refreshState.failure, retained: true };
	else if (ids.size && !account)
		accountMissing = {
			reason: "Cursor is not signed in on this machine",
			retained: false,
		};
	if (accountMissing?.retained) complete = false;
	const api = cachedEvents(cache, ids);
	const contributions = local.sessions.flatMap((s) =>
		localContributions(s, api),
	);
	const deduped = dedupeNative(contributions);
	const dated = new Set(deduped.map((row) => row.session));
	if (
		loaded.value.local.some(
			(row) => row.tsMs >= options.sinceMs && !dated.has(row.session),
		)
	) {
		trace(
			"cursor history incomplete · previously dated source is missing or no longer dated",
			"warn",
		);
		complete = false;
	}
	if (complete) {
		cache.local = deduped;
		cache.sessions = [...ids].sort();
		try {
			await saveCache(file, cache);
		} catch (error) {
			traceError("cursor cache save", error);
			complete = false;
		}
	}
	return {
		local,
		api,
		contributions,
		previous: [...loaded.value.local, ...cachedEvents(loaded.value, ids)],
		complete,
		...(accountMissing ? { accountMissing } : {}),
	};
}

/** A copied native response counts once, from its first contribution. */
function dedupeNative(rows: Contribution[]): Contribution[] {
	const native = new Set<string>();
	return rows.filter((row) => {
		if (!row.nativeId) return true;
		if (native.has(row.nativeId)) return false;
		native.add(row.nativeId);
		return true;
	});
}

function addStats(into: ScanStats, from: ScanStats): void {
	into.filesFound += from.filesFound;
	into.filesRead += from.filesRead;
	into.filesSkippedByMtime += from.filesSkippedByMtime;
	into.filesSkippedAsDuplicate += from.filesSkippedAsDuplicate;
	into.filesUnreadable += from.filesUnreadable;
	into.filesForeign += from.filesForeign;
	into.filesZstdUnsupported += from.filesZstdUnsupported;
	into.unreadableFiles.push(...from.unreadableFiles);
	for (const [name, count] of from.foreignOriginators)
		into.foreignOriginators.set(
			name,
			(into.foreignOriginators.get(name) ?? 0) + count,
		);
	if (from.sourceDiscoveryComplete === false)
		into.sourceDiscoveryComplete = false;
}

/**
 * One Cursor reading across every data folder (see `discoverCursorRoots`).
 * A composer that appears in two folders (a copied `--user-data-dir`) counts
 * once, from the copy with the most messages, and only that folder's account
 * usage enriches it. A folder that cannot be read, or a discovery error,
 * marks the reading partial.
 */
export async function scan(options: ScanOptions): Promise<HarnessScan> {
	const now = options.now ?? Date.now();
	let discoveryComplete = true;
	let roots = options.roots ?? (options.root ? [options.root] : undefined);
	if (!roots) {
		const discovered = await discoverCursorRoots();
		roots = discovered.homes;
		discoveryComplete = discovered.complete;
	}
	const folders: FolderRead[] = [];
	let filesBefore = 0;
	for (const root of roots) {
		const offset = filesBefore;
		const folder = await readFolder(
			root,
			options,
			now,
			options.onProgress &&
				((files, total) =>
					options.onProgress?.(
						offset + files,
						total === undefined ? undefined : offset + total,
					)),
		);
		filesBefore += folder.local.stats.filesRead;
		folders.push(folder);
	}
	const complete = discoveryComplete && folders.every((f) => f.complete);
	// Each composer belongs to the folder holding its fullest copy.
	const owner = new Map<string, { folder: number; messages: number }>();
	for (const [index, folder] of folders.entries())
		for (const { session } of folder.local.sessions) {
			const held = owner.get(session.id);
			if (!held || session.messages.length > held.messages)
				owner.set(session.id, {
					folder: index,
					messages: session.messages.length,
				});
		}
	const owns = (index: number) => (row: { session: string }) =>
		owner.get(row.session)?.folder === index;
	// A second data folder is usually a second Cursor login, so each folder is
	// one account, and a composer counts under the folder that owns it.
	const folderRoots = roots;
	const accountOf = (session: string): string => {
		const folder = owner.get(session)?.folder;
		return folder === undefined ? "" : (folderRoots[folder] ?? "");
	};
	const local: LocalRead = {
		sessions: folders.flatMap((f, index) =>
			f.local.sessions.filter(
				({ session }) => owner.get(session.id)?.folder === index,
			),
		),
		complete: folders.every((f) => f.local.complete),
		stats: emptyScanStats(),
	};
	for (const folder of folders) addStats(local.stats, folder.local.stats);
	// A failed read outranks a folder with no sign-in, which only counts when
	// no folder read its account usage.
	const missing = folders.flatMap((f) =>
		f.local.sessions.length ? [f.accountMissing] : [],
	);
	const accountMissing =
		missing.find((m) => m?.retained) ??
		(missing.length && missing.every(Boolean) ? missing[0] : undefined);
	if (accountMissing) local.stats.accountUsageMissing = accountMissing;
	if (!discoveryComplete) local.stats.sourceDiscoveryComplete = false;
	const api = folders.flatMap((f, index) => f.api.filter(owns(index)));
	const contributions = dedupeNative(
		folders.flatMap((f, index) => f.contributions.filter(owns(index))),
	);
	const previousDates = new Map<string, Set<string>>();
	for (const row of folders.flatMap((f) => f.previous)) {
		const dates = previousDates.get(row.session) ?? new Set();
		dates.add(utcDateOf(row.tsMs));
		previousDates.set(row.session, dates);
	}
	if (folders.length > 1)
		trace(
			`cursor · ${folders.length} data folders · ${local.sessions.length} sessions`,
		);
	const aggregate = createAggregate();
	const workflowLocal = createWorkflowLocalSources();
	const workflow = createHarnessWorkflowReducer("cursor", workflowLocal);
	const sessions = new Map(local.sessions.map((s) => [s.session.id, s]));
	const sessionDates = previousDates;
	for (const { session } of local.sessions) {
		for (const message of session.messages)
			if (message.model) {
				const model = normalizeModel(message.model);
				if (!aggregate.byModel.has(model))
					aggregate.byModel.set(model, emptyUsage());
			}
		const project = session.canonicalWorkspacePath;
		if (project && path.isAbsolute(project)) aggregate.projectDirs.add(project);
		if (session.metadata?.cursorVersion)
			aggregate.ccVersions.add(session.metadata.cursorVersion);
		let firstTime: number | null = null;
		for (const time of messageTimes(session, api)) {
			if (time === null || time < options.sinceMs || time > now) continue;
			firstTime = firstTime === null ? time : Math.min(firstTime, time);
		}
		if (firstTime !== null) {
			aggregate.sessions.add(session.id);
			aggregate.account = accountOf(session.id);
			noteSessionStart(aggregate, session.id, firstTime);
		}
	}
	const usage = reconcile(contributions, api);
	projectHistory({
		locals: local.sessions,
		api,
		usage,
		aggregate,
		workflow: options.publishWorkflow === false ? undefined : workflow,
		sinceMs: options.sinceMs,
		now,
	});
	for (const contribution of usage) {
		const { tsMs, buckets, session, sidechain } = contribution;
		const dates = sessionDates.get(session) ?? new Set();
		dates.add(utcDateOf(tsMs));
		sessionDates.set(session, dates);
		if (tsMs < options.sinceMs || tsMs > now) continue;
		const model = normalizeModel(contribution.model);
		aggregate.account = accountOf(session);
		const counts: TokenCounts = {
			input: buckets.input ?? 0,
			output: buckets.output ?? 0,
			cacheRead: buckets.cacheRead ?? 0,
			cacheWrite5m: 0,
			cacheWrite1h: 0,
			cacheWriteUnsplit: buckets.cacheWrite ?? 0,
		};
		// Value the reported model at shared API rates. Cursor account charges
		// include plan accounting and never substitute for token valuation.
		addModelUsage(
			aggregate,
			model,
			counts,
			apiEquivalentCost(model, counts, tsMs),
			1,
			{ tsMs, sidechain },
		);
		aggregate.records++;
		aggregate.assistantRecords++;
		aggregate.distinctResponses++;
		aggregate.sessions.add(session);
		aggregate.activeDays.add(utcDateOf(tsMs));
		aggregate.firstTs = Math.min(aggregate.firstTs ?? tsMs, tsMs);
		aggregate.lastTs = Math.max(aggregate.lastTs ?? tsMs, tsMs);
		if (sidechain) aggregate.sidechainTokens += countsTotal(counts);
		else aggregate.mainTokens += countsTotal(counts);
		noteSessionStart(aggregate, session, tsMs);
		const project = sessions.get(session)?.session.canonicalWorkspacePath;
		if (project && path.isAbsolute(project))
			noteProjectDay(aggregate, project, tsMs);
	}
	aggregate.files = local.stats.filesRead;
	return {
		aggregate,
		stats: local.stats,
		workflow: workflow.finish(),
		workflowLocal,
		scanComplete: complete,
		sessionDates,
	};
}
