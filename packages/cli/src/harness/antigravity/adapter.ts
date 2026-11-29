// Google Antigravity behind the harness seam (#66 decision 6). The CLI
// (`agy`) and the editor share one store layout under `~/.gemini`; see
// `scan.ts` for what is read and `analyzer.ts` for how it is counted.

import type {
	HarnessAdapter,
	HarnessDetectOptions,
	HarnessScan,
	HarnessScanOptions,
} from "../types.js";
import { ANTIGRAVITY_BUILTIN_TOOLS, createAggregate } from "./analyzer.js";
import { detectAntigravity, scan } from "./scan.js";

export const ANTIGRAVITY_HARNESS_NAME = "antigravity";

export { ANTIGRAVITY_BUILTIN_TOOLS } from "./analyzer.js";

export const antigravityAdapter: HarnessAdapter = {
	name: ANTIGRAVITY_HARNESS_NAME,
	builtinTools: ANTIGRAVITY_BUILTIN_TOOLS,

	async detect(opts: HarnessDetectOptions): Promise<boolean> {
		return detectAntigravity({
			sinceMs: opts.sinceMs,
			...(opts.roots ? { roots: opts.roots } : {}),
		});
	},

	async scan(opts: HarnessScanOptions): Promise<HarnessScan> {
		const aggregate = createAggregate();
		const stats = await scan(aggregate, {
			sinceMs: opts.sinceMs,
			...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
		});
		return {
			aggregate,
			stats,
			scanComplete: stats.sourceDiscoveryComplete !== false,
			workflow: aggregate.workflow.finish(),
			workflowLocal: aggregate.workflowLocal,
		};
	},
};
