// The rolling window and the scan-health shape every adapter reports.
// Shared so the payload builder and each harness scanner agree by import
// rather than by convention (#67).

/** Rolling window locked by the owner in the #32 prototype resolution. */
export const DEFAULT_WINDOW_DAYS = 30;

/**
 * UTC midnight opening a rolling window of `days` calendar days ending on the
 * day containing `now` (inclusive). `days = 30` therefore spans today plus the
 * 29 preceding days.
 *
 * Defined once and shared by the scan filter and the payload's `window.from`, so
 * the reported window and the records actually counted cannot drift apart.
 */
export function windowStartMs(now: number, days: number): number {
	const startOfToday = Date.UTC(
		new Date(now).getUTCFullYear(),
		new Date(now).getUTCMonth(),
		new Date(now).getUTCDate(),
	);
	return startOfToday - (days - 1) * 86_400_000;
}

/**
 * LOCAL-ONLY: why a harness's account usage lookup did not supply its tokens.
 * `retained` says the reading went up partial, so stored days are kept.
 */
export type AccountUsageMissing = { reason: string; retained: boolean };

export type ScanStats = {
	/** Local-only: false when profile discovery could not inspect every location. */
	sourceDiscoveryComplete?: boolean;
	/** Files found on disk before any window filter. */
	filesFound: number;
	/** Files actually opened and read. */
	filesRead: number;
	/** Files skipped because their mtime predates the window. */
	filesSkippedByMtime: number;
	/** Files skipped because a resolved path was already scanned (overlapping roots). */
	filesSkippedAsDuplicate: number;
	/**
	 * Files that could not be read (permissions, or pruned mid-scan). Counted
	 * rather than thrown: an unhandled read error would surface the absolute path
	 * AND the munged project directory in the crash output, which is exactly what
	 * this tool promises never to emit.
	 */
	filesUnreadable: number;
	/**
	 * Files excluded because they fail the genuine-rollout fingerprint (#73):
	 * another tool wrote them into the harness's log directory, so their usage
	 * would distort the numbers. Codex sets this; Claude has no known impostors.
	 */
	filesForeign: number;
	/**
	 * LOCAL-ONLY detail behind the counts above. `buildPayload` copies coverage
	 * fields one by one, so nothing below can reach the wire.
	 *
	 * `session_meta.originator` values seen on foreign files, value → file count.
	 */
	foreignOriginators: Map<string, number>;
	/** LOCAL-ONLY: one `{path relative to the scan root, error class}` per unreadable file. */
	unreadableFiles: Array<{ path: string; reason: string }>;
	/** Subset of `filesUnreadable`: `.zst` rollouts this Node runtime cannot decompress. */
	filesZstdUnsupported: number;
	/** LOCAL-ONLY: set when an account usage lookup supplied no tokens. */
	accountUsageMissing?: AccountUsageMissing;
};

export function emptyScanStats(): ScanStats {
	return {
		filesFound: 0,
		filesRead: 0,
		filesSkippedByMtime: 0,
		filesSkippedAsDuplicate: 0,
		filesUnreadable: 0,
		filesForeign: 0,
		foreignOriginators: new Map(),
		unreadableFiles: [],
		filesZstdUnsupported: 0,
	};
}
