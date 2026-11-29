// Pure fold over rows projected out of Antigravity's conversation stores. No
// I/O, no console: the scanner owns the SQLite files and hands this module
// plain bytes from named columns.
//
// THE LOAD-BEARING FACTS, each checked against real stores (agy 1.5.17):
//   - every model call is one step whose `CortexStepMetadata.model_usage` is
//     set: planner responses and checkpoints (compactions) alike. The step's
//     `created_at` dates the call. `gen_metadata` repeats the planner rows'
//     usage, so reading both would double count; this module reads steps.
//   - `input_tokens` EXCLUDES cache reads: one call's input plus cache reads
//     equals the next call's cache reads. `output_tokens` INCLUDES thinking
//     (thinking + response = output on every row).
//   - the model id lives on the generator row a step points at
//     (`metadata_index`, `ChatModelMetadata.response_model`). A checkpoint
//     points at the NEXT response's row, so the id is resolved through the
//     `Model` enum both rows carry, never by trusting the index alone.
//   - a subagent is its own conversation whose trajectory metadata names its
//     parent.
//
// Pricing keys carry the endpoint Antigravity called: Google's own endpoints
// (Gemini API, Vertex AI, including the Claude and OpenAI models Vertex
// re-serves) key as `google:`, anything else as `antigravity:`. The pricing
// seam then prices a Gemini model at Google's rate and leaves a re-served
// model unpriced, the rule every gateway follows (packages/pricing/table.ts).

import { fileURLToPath } from "node:url";
import {
	apiEquivalentCost,
	modelKeyFor,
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
	addModelUsage,
	bump,
	cleanName,
	createAggregate as createSharedAggregate,
	noteProjectDay,
	noteSessionStart,
	type Aggregate as SharedAggregate,
} from "../shared/aggregate.js";
import {
	decodeMessage,
	type Fields,
	firstBytes,
	firstMessage,
	firstString,
	firstUint,
	timestampMs,
} from "./wire.js";

/**
 * Antigravity's vendor-assigned tool names, each found verbatim in the `agy`
 * binary and the ones a real store recorded. A literal set, never a pattern:
 * anything outside it publishes only as a per-category count.
 */
export const ANTIGRAVITY_BUILTIN_TOOLS: ReadonlySet<string> = new Set([
	"ask_question",
	"browser_subagent",
	"command_status",
	"edit_file",
	"find_by_name",
	"generate_image",
	"grep_search",
	"list_dir",
	"list_permissions",
	"manage_task",
	"notify_user",
	"post_message",
	"read_board",
	"read_file",
	"read_url_content",
	"replace_file_content",
	"run_command",
	"schedule",
	"search_web",
	"send_command_input",
	"swarm",
	"swarm_wait",
	"task_boundary",
	"view_code_item",
	"view_file",
	"write_file",
]);

/** `CortexStepType` values this fold reads. */
const STEP_USER_INPUT = 14;
const STEP_CHECKPOINT = 23;

/** `APIProvider` values that are Google endpoints, from the binary's enum. */
const GOOGLE_API_PROVIDERS = new Set([
	3, // API_PROVIDER_GOOGLE_VERTEX
	24, // API_PROVIDER_GOOGLE_GEMINI
	26, // API_PROVIDER_ANTHROPIC_VERTEX
	30, // API_PROVIDER_GOOGLE_EVERGREEN
	31, // API_PROVIDER_OPENAI_VERTEX
	32, // API_PROVIDER_OPENAI_RESPONSES_VERTEX
]);

export type Aggregate = SharedAggregate<never> & {
	workflow: HarnessWorkflowReducer;
	workflowLocal: WorkflowLocalSources;
};

export function createAggregate(): Aggregate {
	const workflowLocal = createWorkflowLocalSources();
	return Object.assign(createSharedAggregate<never>(), {
		workflow: createHarnessWorkflowReducer("antigravity", workflowLocal),
		workflowLocal,
	});
}

// ---------------------------------------------------------------------------
// Decode: raw rows -> one compact conversation
// ---------------------------------------------------------------------------

/** Named columns only. `step_payload` holds prompts and file contents and is never selected. */
export type RawConversation = {
	cascadeId: unknown;
	/** `trajectory_metadata_blob.data`: CortexTrajectoryMetadata. */
	trajectory: unknown;
	steps: Array<{ idx: unknown; stepType: unknown; metadata: unknown }>;
	/** `gen_metadata` rows: CortexStepGeneratorMetadata. */
	gens: Array<{ idx: unknown; data: unknown }>;
};

type Response = {
	key: string;
	tsMs: number;
	finishedMs: number | null;
	modelEnum: number | null;
	/** The generator row's model id, when that row belongs to this call's model. */
	modelName: string | null;
	apiProvider: number | null;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	thinking: number | null;
	checkpoint: boolean;
};

type Tool = { key: string; tsMs: number; name: string; command: string };

export type DecodedConversation = {
	id: string;
	parentId: string | null;
	/** Local only: never published, counted and resolved to an opaque id. */
	workspace: string | null;
	responses: Response[];
	tools: Tool[];
	userTurns: Array<{ key: string; tsMs: number }>;
	/** `Model` enum -> response model id, from this conversation's generator rows. */
	modelNames: Map<number, string>;
	/** Step or generator blobs that failed to decode. */
	parseErrors: number;
};

const asBytes = (v: unknown): Uint8Array | null =>
	v instanceof Uint8Array && v.length > 0 ? v : null;

const asInt = (v: unknown): number | null => {
	if (typeof v === "number" && Number.isInteger(v)) return v;
	if (typeof v === "bigint") return Number(v);
	return null;
};

function workspaceOf(trajectory: Fields): string | null {
	const workspace = firstMessage(trajectory, 1);
	const uri =
		(workspace && firstString(workspace, 1)) ?? firstString(trajectory, 7);
	if (!uri?.startsWith("file:")) return null;
	try {
		return fileURLToPath(uri);
	} catch {
		return null;
	}
}

/** The command line of a `run_command` call, for local phase rules only. */
function commandOf(argumentsJson: string | null): string {
	if (!argumentsJson) return "";
	try {
		const args: unknown = JSON.parse(argumentsJson);
		const command = (args as { CommandLine?: unknown } | null)?.CommandLine;
		return typeof command === "string" ? command : "";
	} catch {
		return "";
	}
}

export function decodeConversation(raw: RawConversation): DecodedConversation {
	let parseErrors = 0;
	const cascadeId =
		typeof raw.cascadeId === "string" && raw.cascadeId ? raw.cascadeId : null;

	let parentId: string | null = null;
	let workspace: string | null = null;
	const trajectoryBytes = asBytes(raw.trajectory);
	if (trajectoryBytes) {
		try {
			const trajectory = decodeMessage(trajectoryBytes);
			parentId = firstString(trajectory, 5);
			workspace = workspaceOf(trajectory);
		} catch {
			parseErrors++;
		}
	}

	// Generator rows: model enum and id per metadata index.
	const gens = new Map<
		number,
		{ modelEnum: number | null; name: string | null }
	>();
	const modelNames = new Map<number, string>();
	for (const row of raw.gens) {
		const idx = asInt(row.idx);
		const data = asBytes(row.data);
		if (idx === null || data === null) continue;
		try {
			const chat = firstMessage(decodeMessage(data), 1);
			if (!chat) continue;
			const modelEnum = firstUint(chat, 3);
			const name = firstString(chat, 19);
			gens.set(idx, { modelEnum, name });
			if (modelEnum !== null && name) modelNames.set(modelEnum, name);
		} catch {
			parseErrors++;
		}
	}

	const id = cascadeId ?? "";
	const responses: Response[] = [];
	const tools: Tool[] = [];
	const userTurns: Array<{ key: string; tsMs: number }> = [];
	for (const row of raw.steps) {
		const idx = asInt(row.idx);
		const metadata = asBytes(row.metadata);
		if (idx === null || metadata === null) continue;
		let step: Fields;
		try {
			step = decodeMessage(metadata);
		} catch {
			parseErrors++;
			continue;
		}
		try {
			const tsMs = timestampMs(firstMessage(step, 1));
			if (tsMs === null) continue;
			const key = `${id}:${idx}`;
			const stepType = asInt(row.stepType);
			if (stepType === STEP_USER_INPUT) userTurns.push({ key, tsMs });

			const usageBytes = firstBytes(step, 9);
			if (usageBytes) {
				const usage = decodeMessage(usageBytes);
				const modelEnum = firstUint(usage, 1);
				const info = firstMessage(step, 20);
				const gen = gens.get((info && firstUint(info, 3)) ?? 0);
				responses.push({
					key,
					tsMs,
					finishedMs:
						timestampMs(firstMessage(step, 7)) ??
						timestampMs(firstMessage(step, 8)),
					modelEnum,
					modelName: gen?.name && gen.modelEnum === modelEnum ? gen.name : null,
					apiProvider: firstUint(usage, 6),
					input: firstUint(usage, 2) ?? 0,
					output: firstUint(usage, 3) ?? 0,
					cacheWrite: firstUint(usage, 4) ?? 0,
					cacheRead: firstUint(usage, 5) ?? 0,
					thinking: firstUint(usage, 9),
					checkpoint: stepType === STEP_CHECKPOINT,
				});
			}

			const toolCall = firstMessage(step, 4);
			const name = toolCall && firstString(toolCall, 2);
			if (toolCall && name) {
				tools.push({
					key,
					tsMs,
					name: cleanName(name),
					command:
						name === "run_command" ? commandOf(firstString(toolCall, 3)) : "",
				});
			}
		} catch {
			parseErrors++;
		}
	}

	return {
		id,
		parentId,
		workspace,
		responses,
		tools,
		userTurns,
		modelNames,
		parseErrors,
	};
}

// ---------------------------------------------------------------------------
// Fold: decoded conversations -> the aggregate
// ---------------------------------------------------------------------------

export type FoldState = {
	/** `<cascade id>:<step idx>`: a conversation copied into a second folder counts once. */
	seen: Set<string>;
};

export function createFoldState(): FoldState {
	return { seen: new Set() };
}

/**
 * Fold conversations that were all decoded first, so a checkpoint whose own
 * conversation never named its model can borrow the id another one did.
 */
export function foldConversations(
	agg: Aggregate,
	state: FoldState,
	conversations: readonly DecodedConversation[],
	sinceMs: number,
): void {
	const modelNames = new Map<number, string>();
	for (const c of conversations)
		for (const [modelEnum, name] of c.modelNames)
			if (!modelNames.has(modelEnum)) modelNames.set(modelEnum, name);
	for (const c of conversations)
		foldConversation(agg, state, c, modelNames, sinceMs);
}

function modelKeyOf(
	response: Response,
	modelNames: Map<number, string>,
): {
	key: string;
	workflowModel?: string;
} {
	const name =
		response.modelName ??
		(response.modelEnum === null ? null : modelNames.get(response.modelEnum));
	if (!name) return { key: "(unknown)" };
	const provider =
		response.apiProvider !== null &&
		GOOGLE_API_PROVIDERS.has(response.apiProvider)
			? "google"
			: "antigravity";
	const model = cleanName(name);
	return {
		key: normalizeModel(modelKeyFor(provider, model)),
		workflowModel: `${provider}:${model}`,
	};
}

function foldConversation(
	agg: Aggregate,
	state: FoldState,
	c: DecodedConversation,
	modelNames: Map<number, string>,
	sinceMs: number,
): void {
	agg.parseErrors += c.parseErrors;
	if (!c.id) return;
	const parentSession = c.parentId ?? undefined;
	const projectWorkspace = c.workspace ?? undefined;
	const fresh = (key: string, tsMs: number): boolean => {
		if (tsMs < sinceMs || state.seen.has(key)) return false;
		state.seen.add(key);
		return true;
	};
	const noteActivity = (tsMs: number) => {
		agg.sessions.add(c.id);
		noteSessionStart(agg, c.id, tsMs);
		agg.activeDays.add(new Date(tsMs).toISOString().slice(0, 10));
		agg.firstTs = agg.firstTs === null ? tsMs : Math.min(agg.firstTs, tsMs);
		agg.lastTs = agg.lastTs === null ? tsMs : Math.max(agg.lastTs, tsMs);
		if (c.workspace) {
			agg.projectDirs.add(c.workspace);
			noteProjectDay(agg, c.workspace, tsMs);
		}
	};

	for (const turn of c.userTurns) {
		if (!fresh(`turn:${turn.key}`, turn.tsMs)) continue;
		agg.records++;
		noteActivity(turn.tsMs);
		agg.workflow.ingest({
			type: "turn",
			session: c.id,
			turnId: turn.key,
			projectWorkspace,
			parentSession,
			tsMs: turn.tsMs,
			questionBack: false,
		});
	}

	for (const r of c.responses) {
		if (!fresh(r.key, r.tsMs)) continue;
		agg.records++;
		agg.assistantRecords++;
		agg.distinctResponses++;
		noteActivity(r.tsMs);
		const counts: TokenCounts = {
			input: r.input,
			output: r.output,
			cacheWrite5m: 0,
			cacheWrite1h: 0,
			cacheWriteUnsplit: r.cacheWrite,
			cacheRead: r.cacheRead,
		};
		const total = r.input + r.output + r.cacheWrite + r.cacheRead;
		if (parentSession) agg.sidechainTokens += total;
		else agg.mainTokens += total;
		const { key, workflowModel } = modelKeyOf(r, modelNames);
		addModelUsage(agg, key, counts, apiEquivalentCost(key, counts, r.tsMs), 1, {
			tsMs: r.tsMs,
			sidechain: Boolean(parentSession),
		});
		agg.workflow.ingest({
			type: "response",
			session: c.id,
			responseId: r.key,
			projectWorkspace,
			parentSession,
			tsMs: r.tsMs,
			...(workflowModel ? { model: workflowModel } : {}),
			...(r.thinking !== null ? { thinkingTokens: r.thinking } : {}),
			responseTokens: r.output,
			routingTokens: total,
			contextTokens: r.input + r.cacheRead + r.cacheWrite,
			inputTokens: r.input,
			cacheReadTokens: r.cacheRead,
			cacheWriteTokens: r.cacheWrite,
			...(r.finishedMs !== null && r.finishedMs > r.tsMs
				? { durationSec: (r.finishedMs - r.tsMs) / 1000 }
				: {}),
		});
		if (r.checkpoint)
			agg.workflow.ingest({
				type: "compaction",
				session: c.id,
				projectWorkspace,
				parentSession,
				tsMs: r.tsMs,
			});
	}

	for (const t of c.tools) {
		if (!fresh(`tool:${t.key}`, t.tsMs)) continue;
		agg.records++;
		noteActivity(t.tsMs);
		bump(agg.toolCalls, t.name);
		agg.workflow.ingest({
			type: "event",
			session: c.id,
			projectWorkspace,
			parentSession,
			tsMs: t.tsMs,
			tool: t.name,
			arg: t.command,
		});
		if (t.name === "ask_question")
			agg.workflow.ingest({
				type: "turn",
				session: c.id,
				turnId: `question:${t.key}`,
				projectWorkspace,
				parentSession,
				tsMs: t.tsMs,
				questionBack: true,
			});
	}
}
