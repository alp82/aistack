// Pure fold over parsed Claude Code transcript records. No I/O, no console.
//
// Wayfinder ticket #37 (map #29), productizing the #32 prototype. Field
// semantics come from docs/research/claude-code-transcripts-2026-07.md (#30),
// as corrected by #32 and #33. Every field is treated as untrusted and
// optional: records arrive as `unknown` and are narrowed here.
//
// The shared aggregate/finalize machinery lives in ../shared/aggregate.ts
// (#67); this file owns what is CLAUDE-specific - the record shapes, and the
// response dedup below.
//
// THE LOAD-BEARING SUBTLETY - read before touching `ingestAssistant`.
// Claude Code writes ONE API response as SEVERAL JSONL records: each carries a
// distinct content block (thinking, then tool_use, then tool_use...) and a
// *cumulative* `usage` snapshot that grows with each record. Measured on a real
// corpus: 20,073 of 44,280 response groups have differing usage across their
// records, 20,071 of them monotonically increasing.
//
// So there are three wrong ways to count and one right way:
//   - sum every record          -> ~2x over
//   - keep the first record     -> ~2.1x under
//   - keep the last record      -> right, but relies on file order
//   - keep the largest total    -> right, order-independent  <- this
// Keeping the largest total is also ccusage's documented rule
// (`should_replace_deduped_entry`).
//
// THE SECOND SUBTLETY - cost accumulates HERE, not in `finalize`.
// Decision 8 of #33 made pricing time-aware, so a response is priced at the
// rate in effect at its own timestamp. Summing tokens per model and pricing
// once at the end cannot express a mid-window rate change, so each response's
// cost is computed as it is ingested and un-applied on replace.

import {
	apiEquivalentCost,
	normalizeModel,
	type TokenCounts,
} from "@aistack/pricing";
import {
	createHarnessWorkflowReducer,
	createWorkflowLocalSources,
	type HarnessWorkflowReducer,
	type WorkflowLocalSources,
} from "../../workflow/reducer.js";
import {
	asArr,
	asName,
	asNum,
	asObj,
	asStr,
	bump,
	bumpTypedSkill,
	cleanName,
	countsTotal,
	createAggregate as createSharedAggregate,
	currentAccount,
	emptyUsage,
	noteProjectDay,
	noteSessionStart,
	noteSyntheticTokens,
	noteUsageResponse,
	type Obj,
	type Aggregate as SharedAggregate,
} from "../shared/aggregate.js";

// Re-exported for the existing import sites (tests, stage, summary); the
// definitions moved to ../shared/aggregate.ts in #67.
export {
	cleanName,
	type Finalized,
	finalize,
	isDisplaySafeName,
	type ModelRow,
	type ModelUsage,
	newestVersion,
} from "../shared/aggregate.js";

type Entry = {
	modelKey: string;
	counts: TokenCounts;
	/** `null` = no rate applied at this response's timestamp. */
	costUSD: number | null;
};

/** One API response's full contribution, kept so it can be un-applied on replace. */
type Contribution = {
	entries: Entry[];
	total: number;
	sidechain: boolean;
	/** The response's own timestamp; the day its tokens belong to (#307). */
	tsMs: number | null;
	webSearch: number;
	webFetch: number;
	/** Iteration types that mirrored top-level usage, for the diagnostics line. */
	mirroredIterationTypes: Array<[string, number]>;
	/** Iterations naming a different model, attributed to that model (#33 dec. 9). */
	fallbackAttempts: number;
	/** Mirror-suspected iterations with no `model` field - skipped, not billed. */
	untypedMirrors: number;
	/** The account folder this copy was read from; a retraction undoes it there. */
	account: string;
};

type SeenEntry = { requestId: string | null; contribution: Contribution };

/**
 * The Claude adapter's aggregate: the shared fold target, with `seen` keyed
 * by `message.id` holding this adapter's replay/continuation bookkeeping.
 */
export type Aggregate = SharedAggregate<SeenEntry> & {
	/** Transcript record UUIDs shared by live profiles and saved copies. */
	recordUuids: Set<string>;
	workflow: HarnessWorkflowReducer;
	workflowLocal: WorkflowLocalSources;
	workflowSeenCalls: Set<string>;
	workflowSeenTurns: Set<string>;
	/**
	 * The `message.id` of the first API call seen per workflow session key
	 * (#358), so every record of that response carries the first-call split
	 * and no later response does. `null` marks a session whose first call was
	 * seen without an id, or before the window opened (`noteRecordBeforeWindow`).
	 */
	contextFirstCall: Map<string, string | null>;
	/**
	 * `tool_use` block id -> tool name, so a `tool_result` block in a later
	 * user record can be sized under its tool's wire name (v4). Names here are
	 * the harness's own; `toolResultName` reduces them to the fixed vocabulary
	 * before anything leaves the reducer.
	 */
	workflowToolNames: Map<string, string>;
	/**
	 * Record `uuid` -> the slash commands that record typed. A skill the user
	 * types (`/wayfinder`) is logged as a slash command, and the skill body
	 * record that follows names the command record as its parent. This is how
	 * that body finds the command to move into `skillCalls`.
	 */
	typedCommands: Map<string, string[]>;
};

export function createAggregate(): Aggregate {
	const workflowLocal = createWorkflowLocalSources();
	return Object.assign(createSharedAggregate<SeenEntry>(), {
		recordUuids: new Set<string>(),
		workflow: createHarnessWorkflowReducer("claude-code", workflowLocal),
		workflowLocal,
		workflowSeenCalls: new Set<string>(),
		workflowSeenTurns: new Set<string>(),
		contextFirstCall: new Map<string, string | null>(),
		workflowToolNames: new Map<string, string>(),
		typedCommands: new Map<string, string[]>(),
	});
}

/** The session key the workflow reducer sees: subagents get their own. */
function workflowSessionKey(rec: Obj): string | null {
	const baseSession = asStr(rec.sessionId);
	if (!baseSession) return null;
	if (rec.isSidechain !== true) return baseSession;
	return `${baseSession}:agent:${asStr(rec.agentId) ?? "unknown"}`;
}

/** True for a record that is one API call: assistant, with usage, not the harness's own pseudo-model. */
function isApiCall(rec: Obj): boolean {
	if (asStr(rec.type) !== "assistant") return false;
	const msg = asObj(rec.message);
	if (!msg || !asObj(msg.usage)) return false;
	return !(asName(msg.model) ?? "").startsWith("<");
}

/**
 * Note a record the scan skipped because it predates the window. The only
 * fact that matters here is that the session already made a call, so the
 * first call the window does see is not the session's first (#358). Without
 * this a session resumed inside the window would file a mid-conversation
 * call as its startup overhead.
 */
export function noteRecordBeforeWindow(agg: Aggregate, raw: unknown): void {
	const rec = asObj(raw);
	if (!rec || !isApiCall(rec)) return;
	const session = workflowSessionKey(rec);
	if (session && !agg.contextFirstCall.has(session)) {
		agg.contextFirstCall.set(session, null);
	}
}

// ---------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------

export type IngestContext = { projectDir?: string };

/** Read the local project workspace directory from one untrusted record. */
export function projectWorkspaceDirectory(raw: unknown): string | null {
	const rec = asObj(raw);
	return rec ? asStr(rec.cwd) : null;
}

/** Fold one parsed JSONL record into the aggregate. */
export function ingestRecord(
	agg: Aggregate,
	raw: unknown,
	ctx: IngestContext,
): void {
	const rec = asObj(raw);
	if (!rec) return;

	// Copies retain Claude's record UUID. Fold each record once so backup
	// profiles cannot multiply content blocks, compactions or tool results.
	const uuid = asStr(rec.uuid);
	if (uuid) {
		if (agg.recordUuids.has(uuid)) return;
		agg.recordUuids.add(uuid);
	}

	agg.records++;
	const projectDir = projectWorkspaceDirectory(rec) ?? ctx.projectDir;

	const version = asStr(rec.version);
	if (version) agg.ccVersions.add(cleanName(version));
	const sessionId = asStr(rec.sessionId);
	if (sessionId) agg.sessions.add(sessionId);

	let tsMs: number | null = null;
	const timestamp = asStr(rec.timestamp);
	if (timestamp) {
		const ts = Date.parse(timestamp);
		if (!Number.isNaN(ts)) {
			tsMs = ts;
			agg.activeDays.add(timestamp.slice(0, 10));
			agg.firstTs = agg.firstTs === null ? ts : Math.min(agg.firstTs, ts);
			agg.lastTs = agg.lastTs === null ? ts : Math.max(agg.lastTs, ts);
		}
	}
	if (sessionId) noteSessionStart(agg, sessionId, tsMs);
	if (projectDir !== undefined) {
		agg.projectDirs.add(projectDir);
	}
	noteProjectDay(agg, projectDir, tsMs);

	const type = asStr(rec.type);
	if (type === "assistant") {
		ingestClaudeWorkflow(agg, rec, ctx, tsMs);
		ingestAssistant(agg, rec, tsMs);
	} else if (type === "user") {
		ingestUser(agg, rec);
		ingestClaudeToolResults(agg, rec, ctx, tsMs);
	} else if (type === "system") {
		ingestClaudeTurnDuration(agg, rec, ctx, tsMs);
		ingestClaudeCompaction(agg, rec, ctx, tsMs);
	}
}

/**
 * A compaction boundary: `{type: "system", subtype: "compact_boundary"}`
 * (#358). Counted on the day of the boundary; the sizes it carries are not
 * on the wire.
 */
function ingestClaudeCompaction(
	agg: Aggregate,
	rec: Obj,
	ctx: IngestContext,
	tsMs: number | null,
): void {
	if (tsMs === null || asStr(rec.subtype) !== "compact_boundary") return;
	const session = workflowSessionKey(rec);
	if (!session) return;
	agg.workflow.ingest({
		type: "compaction",
		session,
		projectWorkspace: projectWorkspaceDirectory(rec) ?? ctx.projectDir,
		tsMs,
		...(rec.isSidechain === true ? { sidechain: true } : {}),
	});
}

/** What the request carried in: fresh input plus every cache write and read. */
function contextOf(counts: TokenCounts): number {
	return (
		counts.input +
		counts.cacheWrite5m +
		counts.cacheWrite1h +
		counts.cacheWriteUnsplit +
		counts.cacheRead
	);
}

function ingestClaudeTurnDuration(
	agg: Aggregate,
	rec: Obj,
	ctx: IngestContext,
	tsMs: number | null,
): void {
	if (
		tsMs === null ||
		asStr(rec.subtype) !== "turn_duration" ||
		asNum(rec.durationMs) <= 0
	) {
		return;
	}
	const session = asStr(rec.sessionId);
	if (!session) return;
	agg.workflow.ingest({
		type: "response",
		session,
		projectWorkspace: projectWorkspaceDirectory(rec) ?? ctx.projectDir,
		tsMs,
		...(asStr(rec.uuid) ? { responseId: `duration:${asStr(rec.uuid)}` } : {}),
		durationSec: asNum(rec.durationMs) / 1000,
	});
}

function ingestClaudeWorkflow(
	agg: Aggregate,
	rec: Obj,
	ctx: IngestContext,
	tsMs: number | null,
): void {
	if (tsMs === null) return;
	const baseSession = asStr(rec.sessionId);
	const msg = asObj(rec.message);
	if (!baseSession || !msg) return;
	const projectWorkspace = projectWorkspaceDirectory(rec) ?? ctx.projectDir;
	const sidechain = rec.isSidechain === true;
	const agentId = asStr(rec.agentId);
	const session = sidechain
		? `${baseSession}:agent:${agentId ?? "unknown"}`
		: baseSession;
	const parentSession = sidechain ? baseSession : undefined;
	const usage = asObj(msg.usage);
	const counts = usage ? readCounts(usage) : null;
	const messageId = asStr(msg.id);
	const newTurn = messageId ? !agg.workflowSeenTurns.has(messageId) : true;
	if (messageId) agg.workflowSeenTurns.add(messageId);

	// Content blocks by type (v4): counts only, the text is never read. The
	// records of one streamed response each carry their own blocks, and the
	// reducer keeps the largest record's figures per response id.
	const blocks = { thinking: 0, text: 0 };
	for (const rawBlock of asArr(msg.content)) {
		const block = asObj(rawBlock);
		const kind = block ? asStr(block.type) : null;
		if (kind === "thinking") blocks.thinking++;
		else if (kind === "text") blocks.text++;
	}

	// Per-call context (#358). The first call of a session is the first API
	// call seen under its key; every record of that response carries the split
	// (the records of one response share one context), and a response seen
	// before the window opened has already claimed the slot with `null`.
	let context: {
		contextTokens: number;
		inputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
		cacheTtlSec?: number;
		firstCall?: { harnessTokens: number; instructionsTokens: number };
	} | null = null;
	if (counts && isApiCall(rec)) {
		const held = agg.contextFirstCall.get(session);
		let first = false;
		if (held === undefined) {
			agg.contextFirstCall.set(session, messageId);
			first = true;
		} else if (held !== null && held === messageId) first = true;
		context = {
			contextTokens: contextOf(counts),
			inputTokens: counts.input,
			cacheReadTokens: counts.cacheRead,
			cacheWriteTokens:
				counts.cacheWrite5m + counts.cacheWrite1h + counts.cacheWriteUnsplit,
			// The TTL this call wrote under (v5): a subscription within plan
			// usage writes the main conversation at one hour.
			...(counts.cacheWrite1h > 0
				? { cacheTtlSec: 3600 }
				: counts.cacheWrite5m > 0
					? { cacheTtlSec: 300 }
					: {}),
			...(first
				? {
						firstCall: {
							harnessTokens: counts.cacheRead,
							instructionsTokens: contextOf(counts) - counts.cacheRead,
						},
					}
				: {}),
		};
	}

	agg.workflow.ingest({
		type: "response",
		session,
		projectWorkspace,
		tsMs,
		sidechain,
		...(parentSession ? { parentSession } : {}),
		...(messageId ? { responseId: messageId } : {}),
		...(asName(msg.model) ? { model: asName(msg.model) as string } : {}),
		...(counts ? { responseTokens: counts.output } : {}),
		...(counts ? { routingTokens: countsTotal(counts) } : {}),
		...((asStr(rec.effort) ?? asStr(msg.effort))
			? { effort: (asStr(rec.effort) ?? asStr(msg.effort)) as string }
			: {}),
		...(context ?? {}),
		...(blocks.thinking + blocks.text > 0 && isApiCall(rec) ? { blocks } : {}),
		// A script started the session (v5). `claude -p` records carry
		// `entrypoint: "sdk-cli"` (seen in a local transcript on 2026-09-24);
		// the other SDK entrypoints share the `sdk-` prefix.
		...(asStr(rec.entrypoint)?.startsWith("sdk-") ? { headless: true } : {}),
	});

	const tools: Obj[] = [];
	for (const rawBlock of asArr(msg.content)) {
		const block = asObj(rawBlock);
		if (block && asStr(block.type) === "tool_use") tools.push(block);
	}
	for (const block of tools) {
		const id = asStr(block.id);
		const name = asName(block.name);
		if (id && name) agg.workflowToolNames.set(id, name);
		if (id) {
			if (agg.workflowSeenCalls.has(id)) continue;
			agg.workflowSeenCalls.add(id);
		}
		if (!name) continue;
		const input = asObj(block.input) ?? {};
		let arg = "";
		if (name === "Skill") arg = asStr(input.skill) ?? "";
		else if (name === "Agent" || name === "Task")
			arg = asStr(input.subagent_type) ?? "";
		else if (name === "Bash") arg = asStr(input.command) ?? "";
		agg.workflow.ingest({
			type: "event",
			session,
			projectWorkspace,
			tsMs,
			sidechain,
			...(parentSession ? { parentSession } : {}),
			tool: name === "Task" ? "Agent" : name,
			arg,
			...(messageId ? { batchId: messageId } : {}),
		});
	}
	if (tools.length > 0 || newTurn) {
		const lastTool = tools.at(-1);
		agg.workflow.ingest({
			type: "turn",
			session,
			projectWorkspace,
			tsMs,
			sidechain,
			...(parentSession ? { parentSession } : {}),
			...(messageId ? { turnId: messageId } : {}),
			questionBack: ["AskUserQuestion", "ExitPlanMode"].includes(
				asName(lastTool?.name) ?? "",
			),
		});
	}
}

function ingestAssistant(agg: Aggregate, rec: Obj, tsMs: number | null): void {
	agg.assistantRecords++;
	const msg = asObj(rec.message);
	if (!msg) return;

	const messageId = asStr(msg.id);
	const requestId = asStr(rec.requestId);
	const existing = messageId === null ? undefined : agg.seen.get(messageId);
	// A genuine replay is the same message.id under a NEW requestId. Its records
	// repeat content already counted; a continuation's records do not.
	const isReplay = existing !== undefined && existing.requestId !== requestId;

	// Content blocks are counted per RECORD, deliberately outside the token
	// fold: the records of ONE response carry disjoint blocks (verified across
	// 44,478 groups - zero overlap), so folding them would drop real blocks.
	// Replays are the exception and must be skipped, because `tool_use` has
	// `block.id` to dedup on but thinking/text blocks have no identity at all.
	if (!isReplay) ingestContentBlocks(agg, msg.content);

	const usage = asObj(msg.usage);
	if (!usage) return;

	const model = asName(msg.model) ?? "(unknown)";
	// `<synthetic>` is the harness's own pseudo-model for records it generates
	// itself. Not a tool the user chose - excluded from inventory and pricing,
	// but its tokens are surfaced rather than silently dropped.
	if (model.startsWith("<")) {
		agg.syntheticRecords++;
		const synthetic = countsTotal(readCounts(usage));
		agg.syntheticTokens += synthetic;
		noteSyntheticTokens(agg, tsMs, synthetic);
		return;
	}

	if (tsMs === null) agg.untimestampedResponses++;

	const sidechain = rec.isSidechain === true;
	const contribution = buildContribution(
		usage,
		model,
		sidechain,
		tsMs,
		currentAccount(agg),
	);

	if (messageId === null) {
		// No dedup key available - count it and record that we were unprotected.
		agg.unkeyedResponses++;
		acceptContribution(agg, contribution);
		return;
	}

	if (existing === undefined) {
		agg.distinctResponses++;
		acceptContribution(agg, contribution);
		agg.seen.set(messageId, { requestId, contribution });
		return;
	}

	if (isReplay) agg.realReplaysFolded++;
	else agg.continuationsFolded++;

	if (!supersedes(contribution, existing.contribution)) return;

	agg.supersededByLarger++;
	retractContribution(agg, existing.contribution);
	acceptContribution(agg, contribution);
	// Keep the FIRST-seen requestId, not this record's. If a genuine replay wins
	// on tokens, overwriting it would make the replay's own later records compare
	// equal to the stored id, read as continuations, and get their thinking/text
	// blocks counted a second time - reopening exactly what the `isReplay` gate
	// above exists to close. (tool_use survives either way via `block.id`.)
	agg.seen.set(messageId, { requestId: existing.requestId, contribution });
}

/**
 * Apply a contribution and tally its diagnostics. Paired with
 * `retractContribution` so every per-response census stays per-RESPONSE rather
 * than per-record - these used to be bumped while merely *building* a
 * contribution, which counted every folded continuation too.
 */
function acceptContribution(agg: Aggregate, c: Contribution): void {
	applyContribution(agg, c, +1);
}

function retractContribution(agg: Aggregate, c: Contribution): void {
	applyContribution(agg, c, -1);
}

/**
 * ccusage's collision rule: a non-sidechain copy beats a sidechain one;
 * otherwise the larger token total wins. Order-independent by construction,
 * so the result does not depend on filesystem traversal order.
 */
function supersedes(next: Contribution, prev: Contribution): boolean {
	if (prev.sidechain !== next.sidechain)
		return prev.sidechain && !next.sidechain;
	return next.total > prev.total;
}

function readCounts(usage: Obj): TokenCounts {
	const t: TokenCounts = {
		input: asNum(usage.input_tokens),
		output: asNum(usage.output_tokens),
		cacheWrite5m: 0,
		cacheWrite1h: 0,
		cacheWriteUnsplit: 0,
		cacheRead: asNum(usage.cache_read_input_tokens),
	};
	const cacheWriteTotal = asNum(usage.cache_creation_input_tokens);
	const cc = asObj(usage.cache_creation);
	if (cc) {
		t.cacheWrite5m = asNum(cc.ephemeral_5m_input_tokens);
		t.cacheWrite1h = asNum(cc.ephemeral_1h_input_tokens);
		const residual = cacheWriteTotal - (t.cacheWrite5m + t.cacheWrite1h);
		if (residual > 0) t.cacheWriteUnsplit = residual;
	} else {
		t.cacheWriteUnsplit = cacheWriteTotal;
	}
	return t;
}

/** `usage.speed === "fast"` prices under a separate, higher rate. */
function modelKeyFor(model: string, speed: string | null): string {
	return normalizeModel(speed === "fast" ? `${model}#fast` : model);
}

function makeEntry(
	modelKey: string,
	counts: TokenCounts,
	tsMs: number | null,
): Entry {
	return {
		modelKey,
		counts,
		costUSD: apiEquivalentCost(modelKey, counts, tsMs),
	};
}

function buildContribution(
	usage: Obj,
	model: string,
	sidechain: boolean,
	tsMs: number | null,
	account: string,
): Contribution {
	const modelKey = modelKeyFor(model, asStr(usage.speed));
	const entries: Entry[] = [makeEntry(modelKey, readCounts(usage), tsMs)];
	const mirrored = new Map<string, number>();
	let fallbackAttempts = 0;
	let untypedMirrors = 0;

	for (const rawIt of asArr(usage.iterations)) {
		const it = asObj(rawIt);
		if (!it) continue;
		const itType = asName(it.type) ?? "(untyped)";
		const itModel = asName(it.model);
		const itKey =
			itModel === null ? null : modelKeyFor(itModel, asStr(it.speed));

		// Advisor iterations are a genuinely separate billed call under their own
		// model, never a mirror of top-level usage (ccusage prices them apart).
		if (itType === "advisor_message") {
			entries.push(makeEntry(itKey ?? modelKey, readCounts(it), tsMs));
			continue;
		}

		// #33 decision 9, SHARPENED - read the whole comment before touching this.
		//
		// The prototype skipped EVERY `type: "message"` iteration as a mirror of
		// top-level usage, which was correct by luck rather than construction: a
		// real `fallback_message` record showed top-level usage equal to the
		// fallback iteration EXACTLY, while a sibling `type: message` iteration
		// named a DIFFERENT model and carried tokens recorded nowhere else. So
		// `message.model` is already the serving model, and the mirror test is the
		// MODEL, not the type.
		//
		// #33 phrased the fix as "skip it only when `iter.model === message.model`".
		// Taken literally that is a ~2x overcount, because the corpus says the
		// `model` field is almost never there: of 63,638 non-advisor iterations,
		// 63,634 carry NO `model` at all - and all 63,634 are byte-exact mirrors of
		// their record's top-level usage (measured: zero differ). They carry 7.24
		// BILLION tokens, nearly double the corpus total, so attributing them as
		// separate entries would roughly double both tokens and cost. Only 8
		// iterations name a model: 4 matching (the `fallback_message` entries) and
		// 4 differing (the real first attempts).
		//
		// So the operative rule is: SKIP UNLESS THE ITERATION NAMES A DIFFERENT
		// MODEL. Absent is treated as matching - mis-attributing is a double-bill,
		// skipping is at worst an undercount, and the measurement above says it is
		// not even that.
		if (itKey === null) {
			untypedMirrors++;
			bump(mirrored, itType);
			continue;
		}
		if (itKey === modelKey) {
			bump(mirrored, itType);
			continue;
		}
		entries.push(makeEntry(itKey, readCounts(it), tsMs));
		fallbackAttempts++;
	}

	const serverTools = asObj(usage.server_tool_use);
	return {
		entries,
		total: entries.reduce((a, e) => a + countsTotal(e.counts), 0),
		sidechain,
		tsMs,
		webSearch: serverTools ? asNum(serverTools.web_search_requests) : 0,
		webFetch: serverTools ? asNum(serverTools.web_fetch_requests) : 0,
		mirroredIterationTypes: [...mirrored],
		fallbackAttempts,
		untypedMirrors,
		account,
	};
}

/** Add (sign +1) or remove (sign -1) a response's contribution from the totals. */
function applyContribution(
	agg: Aggregate,
	c: Contribution,
	sign: 1 | -1,
): void {
	c.entries.forEach(({ modelKey, counts, costUSD }, i) => {
		let m = agg.byModel.get(modelKey);
		if (!m) {
			m = emptyUsage();
			agg.byModel.set(modelKey, m);
		}
		// One response is one message, even when a fallback attempt or an advisor
		// iteration attributes tokens to a second model - counting per entry would
		// inflate the response total past distinctResponses.
		if (i === 0) m.messages += sign;
		m.input += sign * counts.input;
		m.output += sign * counts.output;
		m.cacheWrite5m += sign * counts.cacheWrite5m;
		m.cacheWrite1h += sign * counts.cacheWrite1h;
		m.cacheWriteUnsplit += sign * counts.cacheWriteUnsplit;
		m.cacheRead += sign * counts.cacheRead;
		if (costUSD === null) m.unpricedTokens += sign * countsTotal(counts);
		else m.costUSD += sign * costUSD;
		noteUsageResponse(
			agg,
			{
				tsMs: c.tsMs,
				modelKey,
				counts,
				costUSD,
				sidechain: c.sidechain,
				account: c.account,
			},
			sign,
		);
	});
	if (c.sidechain) agg.sidechainTokens += sign * c.total;
	else agg.mainTokens += sign * c.total;
	agg.webSearchRequests += sign * c.webSearch;
	agg.webFetchRequests += sign * c.webFetch;
	agg.fallbackAttempts += sign * c.fallbackAttempts;
	agg.untypedMirrors += sign * c.untypedMirrors;
	for (const [type, count] of c.mirroredIterationTypes) {
		bump(agg.mirroredIterationTypes, type, sign * count);
	}
}

function ingestContentBlocks(agg: Aggregate, content: unknown): void {
	for (const rawBlock of asArr(content)) {
		const block = asObj(rawBlock);
		if (!block) continue;
		const type = asStr(block.type);
		if (type === "thinking") agg.thinkingBlocks++;
		else if (type === "text") agg.textBlocks++;
		else if (type === "tool_use") ingestToolUse(agg, block);
	}
}

function ingestToolUse(agg: Aggregate, block: Obj): void {
	const name = asName(block.name);
	if (!name) return;

	// `toolu_...` block ids are globally unique, which makes this key both
	// collision-proof and replay-proof without a record-level prefix. A block
	// with no id is skipped rather than folded under a name-only key, which
	// would silently collapse every call to that tool into one.
	const blockId = asStr(block.id);
	if (!blockId) {
		agg.toolBlocksWithoutId++;
		return;
	}
	if (agg.toolCallDedup.has(blockId)) return;
	agg.toolCallDedup.add(blockId);

	const input = asObj(block.input) ?? {};

	if (name.startsWith("mcp__")) {
		const parts = name.slice("mcp__".length).split("__");
		bump(agg.mcpServerCalls, parts[0] || "(unknown)");
		bump(agg.mcpToolCalls, name);
		return;
	}
	if (name === "Skill") {
		bump(agg.skillCalls, asName(input.skill) ?? "(unnamed)");
		bump(agg.toolCalls, "Skill");
		return;
	}
	// `Task` is the pre-rename spelling of `Agent`.
	if (name === "Agent" || name === "Task") {
		bump(agg.subagentCalls, asName(input.subagent_type) ?? "(default)");
		bump(agg.toolCalls, "Agent");
		return;
	}
	bump(agg.toolCalls, name);
}

const SLASH_RE = /<command-name>\/?([^<\n\r]{1,64})<\/command-name>/g;

/**
 * Size every `tool_result` block of a user record (v4). Only the byte length
 * of the content reaches the reducer, under the tool name the matching
 * `tool_use` block carried; the content itself is measured and dropped here.
 */
function ingestClaudeToolResults(
	agg: Aggregate,
	rec: Obj,
	ctx: IngestContext,
	tsMs: number | null,
): void {
	if (tsMs === null) return;
	const session = workflowSessionKey(rec);
	const msg = asObj(rec.message);
	if (!session || !msg) return;
	const sidechain = rec.isSidechain === true;
	const parentSession = sidechain ? asStr(rec.sessionId) : null;
	for (const rawBlock of asArr(msg.content)) {
		const block = asObj(rawBlock);
		if (!block || asStr(block.type) !== "tool_result") continue;
		const toolUseId = asStr(block.tool_use_id);
		const bytes = toolResultBytes(block.content);
		agg.workflow.ingest({
			type: "toolResult",
			session,
			projectWorkspace: projectWorkspaceDirectory(rec) ?? ctx.projectDir,
			tsMs,
			sidechain,
			...(parentSession ? { parentSession } : {}),
			tool: (toolUseId && agg.workflowToolNames.get(toolUseId)) || "other",
			bytes,
		});
	}
}

/**
 * The byte length of a tool result's content (v5). An image block counts no
 * bytes: its base64 source is hundreds of KB, but the model bills it by
 * pixels, so its size says nothing about the tokens it cost.
 */
export function toolResultBytes(content: unknown): number {
	if (typeof content === "string") return Buffer.byteLength(content);
	if (content === undefined || content === null) return 0;
	if (!Array.isArray(content))
		return Buffer.byteLength(JSON.stringify(content));
	let bytes = 0;
	for (const rawBlock of content) {
		const block = asObj(rawBlock);
		if (block && asStr(block.type) === "image") continue;
		if (block && asStr(block.type) === "text" && typeof block.text === "string")
			bytes += Buffer.byteLength(block.text);
		else bytes += Buffer.byteLength(JSON.stringify(rawBlock));
	}
	return bytes;
}

/**
 * The first line of the record Claude Code writes when it loads a skill body.
 * The model's `Skill` tool writes one too, but that record carries
 * `sourceToolUseID`; a skill the user typed as `/name` does not.
 */
const SKILL_BODY_PREFIX = "Base directory for this skill:";

function ingestUser(agg: Aggregate, rec: Obj): void {
	const msg = asObj(rec.message);
	if (!msg) return;
	const content = msg.content;

	let text = "";
	if (typeof content === "string") text = content;
	else {
		for (const rawBlock of asArr(content)) {
			const block = asObj(rawBlock);
			if (!block) continue;
			if (asStr(block.type) === "text") text += asStr(block.text) ?? "";
		}
	}
	if (
		rec.isMeta === true &&
		!asStr(rec.sourceToolUseID) &&
		text.startsWith(SKILL_BODY_PREFIX)
	) {
		ingestTypedSkill(agg, rec, text);
		return;
	}
	if (!text.includes("<command-name>")) return;

	// `matchAll` over `exec` in a loop: the regex is module-level and `g`-flagged,
	// so an `exec` loop carries a shared `lastIndex` that a forgotten reset turns
	// into records being skipped at random.
	const names: string[] = [];
	for (const match of text.matchAll(SLASH_RE)) {
		const name = cleanName(match[1]);
		bump(agg.slashCommands, name);
		names.push(name);
	}
	const uuid = asStr(rec.uuid);
	if (uuid && names.length > 0) agg.typedCommands.set(uuid, names);
}

/**
 * A skill the user typed as `/name`. Claude Code logs the command first and
 * the skill body second, so the command was already counted as a slash
 * command; it moves to `skillCalls` here under the name the user typed. With
 * no command record to point at, the skill directory names it.
 */
function ingestTypedSkill(agg: Aggregate, rec: Obj, text: string): void {
	const parent = asStr(rec.parentUuid);
	const typed = parent ? agg.typedCommands.get(parent) : undefined;
	if (typed?.length === 1) {
		const name = typed[0];
		const left = (agg.slashCommands.get(name) ?? 0) - 1;
		if (left > 0) agg.slashCommands.set(name, left);
		else agg.slashCommands.delete(name);
		bumpTypedSkill(agg, name);
		return;
	}
	const dir = text.slice(SKILL_BODY_PREFIX.length).split("\n")[0].trim();
	const base = dir.split(/[\\/]/).filter(Boolean).pop();
	bumpTypedSkill(agg, base ? cleanName(base) : "(unnamed)");
}
