import { defineSchema, defineTable } from 'convex/server'
import { type Infer, v } from 'convex/values'
import { CliTokenScope } from './lib/cliScopes'
import { View as DiscordView } from './lib/discordSession'

const PageLink = v.object({
  name: v.string(),
  url: v.string(),
})

const Money = v.object({
  currency: v.string(),
  amount: v.number(),
  period: v.union(
    v.literal('month'),
    v.literal('year'),
    v.literal('one_time')
  ),
})

const UsagePricing = v.object({
  unit: v.string(),
  pricePerUnit: v.number(),
  currency: v.string(),
  notes: v.optional(v.string()),
})

export const ResourceFile = v.object({
  name: v.string(),
  content: v.string(),
  path: v.optional(v.string()),
  tags: v.optional(v.array(v.string())),
})

const ResourceUpstream = v.object({
  repoUrl: v.string(),
  path: v.optional(v.string()),
  license: v.optional(v.string()),
  stars: v.optional(v.number()),
  lastCommitSha: v.optional(v.string()),
  lastSyncAt: v.optional(v.number()),
})

// A non-repo package reference (e.g. an MCP server: an npm/PyPI package, a
// Docker image, or a remote URL). The identity lives in (registry, id).
const ResourcePackage = v.object({
  registry: v.union(
    v.literal('npm'),
    v.literal('pypi'),
    v.literal('oci'),
    v.literal('url')
  ),
  id: v.string(),
  version: v.optional(v.string()),
  transport: v.optional(
    v.union(v.literal('stdio'), v.literal('http'), v.literal('sse'))
  ),
})

// ---------------------------------------------------------------------------
// The measured layer - wire format fixed by #33, produced by
// packages/cli/src/transcripts (#37). Keep the two in lockstep: this validator
// is CLOSED on purpose. The capability research made the closed-aggregate
// schema load-bearing for the privacy story - a free-form blob would forfeit
// it, because "we only accept these exact fields" is the claim being made.
// ---------------------------------------------------------------------------

// Allowlisted names only. Freeform names are filtered CLIENT-side before the
// send (#33 decisions 2-4); this shape is the second line, not the first.
const MeasuredAtom = v.object({
  name: v.string(),
  callShare: v.number(),
  // The absolute invocation count behind the share (#213, map #121's pending
  // wire item). Optional because a pre-#213 CLI publishes the share alone, and
  // a share without its count is still a complete reading.
  //
  // The count needs its denominator to be interpretable, and the denominator is
  // NOT the sum of the published atoms - shares are computed over every
  // observed call, withheld ones included. `inventory.calls` carries the
  // per-category total, so withheld calls are that total minus the published
  // counts.
  calls: v.optional(v.number()),
  // Of `calls`, how many the user typed as a command (`/name`, `$name`); the
  // rest the model loaded on its own. Skills only, and optional because an
  // older CLI does not split them.
  typedCalls: v.optional(v.number()),
})

const MeasuredModel = v.object({
  // Vendor-assigned id, sanitized client-side. Exempt from the allowlist (#33
  // decision 3). `catalogSlug` is NOT stored: it is resolved against the models
  // catalog at READ time, so a later catalog addition retroactively resolves an
  // old snapshot without a republish.
  id: v.string(),
  tokenShare: v.number(),
  tokens: v.object({
    input: v.number(),
    output: v.number(),
    cacheWrite: v.number(),
    cacheRead: v.number(),
    // The cache-write TTL breakdown (#213, map #121's pending wire item). The
    // three sum to `cacheWrite`, which stays the total and stays required.
    //
    // Without it `convex/lib/reprice.ts` has to charge every cache write at the
    // cheap 5-minute rate, which under-reports Claude Code by roughly 8%. The
    // CLI has held the split since #126; only the wire merged it.
    //
    // ALL THREE OR NONE: an object, not three optional siblings, so a payload
    // cannot carry half a breakdown. `unsplit` is the write total a harness
    // reported without a TTL, and it prices at the 5-minute rate.
    cacheWriteTtl: v.optional(
      v.object({
        fiveMinute: v.number(),
        oneHour: v.number(),
        unsplit: v.number(),
      })
    ),
  }),
  // Absent when publishCost is off, or when the model was not fully priced -
  // never zeroed (#33 decision 11).
  apiEquivalentUSD: v.optional(v.number()),
  // The table that produced the dollars above, riding on the model (#136): one
  // opencode payload mixes vendors, so the payload-level `pricingTable` cannot
  // cite every figure. Present exactly when the dollars are. Absent on
  // payloads from before the mixed-vendor wire change.
  pricingTable: v.optional(v.string()),
})

/**
 * The inventory sets one harness reports: named atoms per category, the
 * withheld counts, and the call totals. Shared by the snapshot payload and
 * the `measuredInventory` row (ADR-0011).
 */
export const MeasuredInventory = v.object({
  builtinTools: v.array(MeasuredAtom),
  mcpServers: v.array(MeasuredAtom),
  skills: v.array(MeasuredAtom),
  subagents: v.array(MeasuredAtom),
  slashCommands: v.array(MeasuredAtom),
  // Distinct names withheld per category, so the gap in the shares above is
  // explained rather than silently absent (#33 decision 2).
  withheld: v.object({
    builtinTools: v.number(),
    mcpServers: v.number(),
    skills: v.number(),
    subagents: v.number(),
    slashCommands: v.number(),
  }),
  // Every observed call per category, withheld names included (#213). This is
  // the denominator the shares were computed over, and the one the per-atom
  // `calls` need. Optional for the same reason `calls` is.
  calls: v.optional(
    v.object({
      builtinTools: v.number(),
      mcpServers: v.number(),
      skills: v.number(),
      subagents: v.number(),
      slashCommands: v.number(),
    })
  ),
})

const MeasuredActivityFields = {
  sessions: v.number(),
  totalTokens: v.number(),
  cacheHitShare: v.number(),
  subagentShare: v.number(),
}

const MeasuredPayloadFields = {
  capturedAt: v.number(),
  window: v.object({
    days: v.number(),
    from: v.string(),
    to: v.string(),
  }),
  harness: v.object({
    name: v.string(),
    version: v.union(v.string(), v.null()),
  }),
  pricingTable: v.union(v.string(), v.null()),
  models: v.array(MeasuredModel),
  inventory: MeasuredInventory,
  // Scan health (#33 decision 10). Cheap now, impossible later: snapshots are
  // immutable, so omitting this would leave a permanent hole in the history.
  coverage: v.object({
    filesScanned: v.number(),
    filesUnreadable: v.number(),
    linesParsed: v.number(),
    linesFailed: v.number(),
  }),
  excludedTokens: v.object({
    unpriced: v.number(),
    synthetic: v.number(),
  }),
}

const MeasuredPayloadV1 = v.object({
  schemaVersion: v.literal(1),
  ...MeasuredPayloadFields,
  activity: v.object({
    ...MeasuredActivityFields,
    activeDays: v.number(),
    // COUNT only. Project directory names are munged absolute paths and are a
    // standing non-goal (#13) - they never travel.
    projects: v.number(),
  }),
})

const MeasuredPayloadV2 = v.object({
  schemaVersion: v.literal(2),
  ...MeasuredPayloadFields,
  activity: v.object({
    ...MeasuredActivityFields,
    /** Sorted, unique UTC dates inside this payload's declared window. */
    activeDayDates: v.array(v.string()),
    /** Sorted, unique project workspace identifiers. Raw paths never travel. */
    projectKeys: v.array(v.string()),
  }),
})

/** Immutable v1 counts and mergeable v2 sets, discriminated by version. */
export const MeasuredPayload = v.union(MeasuredPayloadV1, MeasuredPayloadV2)

// ---------------------------------------------------------------------------
// The measured WORKFLOW section - wire format fixed by
// docs/specs/workflow-surface.md ("The wire"), produced by
// packages/cli/src/workflow (#219) and put on the wire by #213.
//
// It rides BESIDE the payloads, never inside one. Two reasons, and both are
// structural rather than stylistic:
//
//   1. A payload is per harness. The Git half is per MACHINE (one repository is
//      touched by whichever harness happened to open it), and the metric rows
//      are computed across every synced harness at once. Neither has a harness
//      to sit under.
//   2. The payload validator is closed, and that closedness IS the privacy
//      claim (#33). Widening it to hold a section with a different owner would
//      spend the claim to save a nesting level.
//
// Closed the same way, for the same reason. Every field is additive and
// optional at the body level, so a pre-#213 CLI keeps publishing and simply
// ships no workflow section.
// ---------------------------------------------------------------------------

/** The five phase buckets, as seconds or as event counts. `unknown` is visible, never hidden. */
const PhaseTotals = v.object({
  scout: v.number(),
  build: v.number(),
  verify: v.number(),
  handoff: v.number(),
  unknown: v.number(),
})

/**
 * One bucket of measured session length (#285). Counts only, so a share over
 * any subset of buckets is a ratio of sums, and the playbook's split is a
 * median over buckets.
 */
const SessionLengthBucket = v.object({
  /** `log-buckets/v1` over measured minutes: bucket k holds [2^(k-1), 2^k). */
  bucket: v.number(),
  sessions: v.number(),
  phaseSec: PhaseTotals,
  merged: v.number(),
  verified: v.number(),
  mergedVerified: v.number(),
  openedWithScout: v.number(),
})

const EffortLevel = v.union(
  v.literal('low'),
  v.literal('medium'),
  v.literal('high'),
  v.literal('other')
)

/** The raw effort levels of the efficiency block (v5): `xhigh` and `max` stay apart. */
const EffortRawLevel = v.union(
  v.literal('low'),
  v.literal('medium'),
  v.literal('high'),
  v.literal('xhigh'),
  v.literal('max'),
  v.literal('other')
)

const GapBand = v.object({
  calls: v.number(),
  cacheWrite: v.number(),
  cacheRead: v.number(),
  input: v.number(),
})

/**
 * One harness's reading for ONE UTC DAY, already reduced on the machine (#285).
 *
 * ONLY COMBINABLE ATOMS: counts, sums, maxes and bucket histograms. No share,
 * no median, no mean. The server folds days into a window and computes every
 * figure the page prints over the fold, so a day that carried a share would
 * be a day the fold could not add.
 */
export const HarnessDay = v.object({
  // A plain string, not a union of the four adapter names - the same rule
  // `measuredInventory.harness` follows, so a fifth harness needs no migration.
  harness: v.string(),
  /** Sessions that STARTED on this day. */
  sessions: v.number(),
  /** Start-hour histogram, UTC. The page shifts it into the owner's local time. */
  startHours: v.array(v.object({ hourUtc: v.number(), sessions: v.number() })),
  /**
   * The phase reading, ABSENT when this harness failed its gate over the sync
   * window: the rules left more than 20% of its measured time unclassified
   * (spec, "Phases"). The gate is per harness, so an unreadable harness holds
   * back its own playbook and not the section.
   */
  phase: v.optional(
    v.object({
      /** The rule set that produced these numbers, e.g. `phase-rules/v1`. */
      ruleVersion: v.string(),
      sessions: v.number(),
      phaseSec: PhaseTotals,
      phaseEvents: PhaseTotals,
      waitingSec: v.number(),
      idleSec: v.number(),
      sessionsWithVerify: v.number(),
      sessionsWithHandoff: v.number(),
      bucketRuleVersion: v.string(),
      lengths: v.array(SessionLengthBucket),
    })
  ),
  /** Main loop against subagents, by model. Absent on a harness that records no model per response. */
  routing: v.optional(
    v.object({
      main: v.array(v.object({ model: v.string(), tokens: v.number() })),
      subagents: v.array(v.object({ model: v.string(), tokens: v.number() })),
    })
  ),
  /** Absent on a harness with no subagents at all, which is not the same as zero fan-out. */
  delegation: v.optional(
    v.object({
      mainToolCalls: v.number(),
      subagentToolCalls: v.number(),
      /** A max over the day. */
      widestFanOut: v.number(),
      /** A max over the day. */
      mostSubagents: v.number(),
    })
  ),
  /** Event cells, UTC. The weekday is the day's own and rides along so a fold needs no calendar. */
  activity: v.array(
    v.object({
      weekdayUtc: v.number(),
      hourUtc: v.number(),
      events: v.number(),
    })
  ),
  /** Responses per effort level. Absent on a harness that records no effort. */
  effort: v.optional(v.array(v.object({ level: EffortLevel, turns: v.number() }))),
  /** Absent on a harness that records no thinking tokens. */
  thinking: v.optional(
    v.object({ thinkingTokens: v.number(), responseTokens: v.number() })
  ),
  /** Turn duration histogram over `log-buckets/v1` seconds. */
  turnDurations: v.optional(
    v.object({
      bucketRuleVersion: v.string(),
      buckets: v.array(v.object({ bucket: v.number(), turns: v.number() })),
    })
  ),
  /** Turns that ended with a question back, over all turns. */
  questions: v.optional(v.object({ asked: v.number(), turns: v.number() })),
  /** Absent on a harness without a built-in web search tool. */
  webSearches: v.optional(v.number()),
  /**
   * Per-call context over `log-buckets/v2` tokens (#358, `workflow-aggregates/v3`).
   * Absent on a day from a client that predates the block. Histograms of the
   * context each API call carried in, main and subagent calls apart; the
   * first-call split summed over main sessions; a max; a compaction count;
   * and the window the harness logged, when it logs one (Codex).
   */
  context: v.optional(
    v.object({
      bucketRuleVersion: v.string(),
      calls: v.object({
        main: v.array(v.object({ bucket: v.number(), calls: v.number() })),
        subagents: v.array(v.object({ bucket: v.number(), calls: v.number() })),
      }),
      firstCalls: v.object({
        main: v.array(v.object({ bucket: v.number(), sessions: v.number() })),
      }),
      firstCallHarnessTokens: v.number(),
      firstCallInstructionsTokens: v.number(),
      firstCallCount: v.number(),
      maxContext: v.number(),
      compactions: v.number(),
      window: v.optional(v.number()),
    })
  ),
  /**
   * Token-efficiency atoms (`workflow-aggregates/v4`). Absent on a day from a
   * client that predates the block. Main-session call gaps and per-session
   * peaks as histograms; cache re-warm, orphan-write and short-session sums;
   * tool-result sizes under a fixed tool vocabulary; content block counts.
   * `workflow-aggregates/v5` adds the optional gap bands, warm orphan writes,
   * headless sessions, cold compactions and raw effort levels.
   */
  efficiency: v.optional(
    v.object({
      countBucketRuleVersion: v.string(),
      sizeBucketRuleVersion: v.string(),
      callGaps: v.array(v.object({ bucket: v.number(), calls: v.number() })),
      callsAfterGap: v.number(),
      cacheWriteAfterGap: v.number(),
      inputAfterGap: v.number(),
      orphanCacheWrites: v.number(),
      orphanCacheWriteTokens: v.number(),
      sessionMaxContext: v.array(v.object({ bucket: v.number(), sessions: v.number() })),
      sessionCalls: v.array(v.object({ bucket: v.number(), sessions: v.number() })),
      shortSessions: v.number(),
      shortSessionFirstCallTokens: v.number(),
      sessionsCompacted: v.number(),
      toolResults: v.array(
        v.object({
          tool: v.string(),
          results: v.number(),
          bytes: v.number(),
          buckets: v.array(v.object({ bucket: v.number(), results: v.number() })),
        })
      ),
      blocks: v.optional(v.object({ thinking: v.number(), text: v.number() })),
      gapBands: v.optional(v.object({ short: GapBand, long: GapBand })),
      warmOrphanCacheWrites: v.optional(v.number()),
      warmOrphanCacheWriteTokens: v.optional(v.number()),
      headlessSessions: v.optional(v.number()),
      coldCompactions: v.optional(v.number()),
      effortRaw: v.optional(
        v.array(
          v.object({
            level: EffortRawLevel,
            responses: v.number(),
            outputTokens: v.number(),
          })
        )
      ),
    })
  ),
})

/**
 * Local Git history for ONE UTC DAY, aggregated. The CLI reads only
 * repositories that windowed sessions touched, and only counts leave the
 * machine: no repository name, no path, no commit message, no sha.
 */
export const GitDay = v.object({
  testFileRuleVersion: v.string(),
  fileTypeRuleVersion: v.string(),
  commitSetRuleVersion: v.string(),
  commits: v.number(),
  lateNightCommits: v.number(),
  additions: v.number(),
  removals: v.number(),
  /** One entry per commit, for the log-scale dot strip. Order carries no meaning. */
  changedLinesPerCommit: v.array(v.number()),
  testFileCommits: v.number(),
  /** Approved extensions only; everything else sums into `withheldExtensionLines`. */
  changedLinesByExtension: v.array(
    v.object({ extension: v.string(), changedLines: v.number() })
  ),
  withheldExtensionLines: v.number(),
  /** UTC cells, like the harness activity cells; the page shifts them. */
  weekdayHourCells: v.array(
    v.object({ weekdayUtc: v.number(), hourUtc: v.number(), commits: v.number() })
  ),
})

/** One UTC day of one machine's workflow reading (#285). */
export const WorkflowDay = v.object({
  /** `YYYY-MM-DD`, UTC. A session belongs to the day it started. */
  date: v.string(),
  harnesses: v.array(HarnessDay),
  git: GitDay,
  /** Distinct project workspaces with a session that overlapped this day. */
  parallelProjects: v.optional(v.number()),
})

/**
 * The workflow section on the sync body: per-day rows plus the machine's
 * clock (#285). Every row is stored against (stack, machine, date), a
 * re-synced day replaces that day, and days append across syncs.
 */
export const WorkflowWire = v.object({
  /** The aggregate shape these rows were reduced to, e.g. `workflow-aggregates/v2`. */
  aggregateVersion: v.string(),
  /**
   * The publishing machine's offset from UTC, in minutes east (#218).
   *
   * Session hours travel in UTC, and the locked lead renders them in the
   * OWNER's local time, labeled as such: "most start around 23:00 local"
   * (spec, "The template lead"). Nothing else on the wire carries a clock, so
   * without this the rhythm clause has nothing to convert with and drops.
   *
   * A single offset, not a zone name. It is what the machine's own clock said
   * at extraction time, so a window that straddles a daylight-saving change
   * renders every hour at the current offset. That is one hour of drift on two
   * days a year against a figure the lead already prints as "around", and a
   * zone name would be a second identifying string leaving the machine.
   */
  utcOffsetMinutes: v.optional(v.number()),
  days: v.array(WorkflowDay),
})

// ---------------------------------------------------------------------------
// The measured DAY - one row per (stack, machine, UTC date) holding both
// halves of a day under ONE version, `measured-days/v1` (ADR-0010, #307).
// Shapes mirror `packages/workflow-rules/src/usage.ts`; the fold lives there.
// ---------------------------------------------------------------------------

export const UsageTokens = v.object({
  input: v.number(),
  output: v.number(),
  cacheWrite: v.number(),
  cacheRead: v.number(),
  /** The cache-write split by TTL. `unsplit` holds writes from before the split. */
  cacheWriteTtl: v.optional(
    v.object({
      fiveMinute: v.number(),
      oneHour: v.number(),
      unsplit: v.number(),
    })
  ),
})

export const UsageModelDay = v.object({
  model: v.string(),
  tokens: UsageTokens,
  /** Exact dollars the CLI priced at ingest. Absent when unpriced or publishCost off. */
  usd: v.optional(v.number()),
  pricingTable: v.optional(v.string()),
})

/**
 * One account's share of a harness day (`workflow-rules` `UsageAccountDay`).
 * `account` is an opaque per-machine id; folder paths and names never travel.
 * The store keeps these in `measuredAccountEvidence`, never on the day row.
 */
export const UsageAccountDay = v.object({
  account: v.string(),
  sessions: v.number(),
  tokens: UsageTokens,
  models: v.array(v.object({ model: v.string(), tokens: UsageTokens })),
})

export const UsageHarnessDay = v.object({
  harness: v.string(),
  /** Sessions that STARTED this day. */
  sessions: v.number(),
  /** Opaque workspace IDs touched this day, sorted unique. */
  projectKeys: v.array(v.string()),
  /** Dense days concatenate the sorted IDs at their fixed 22-character width. */
  projectKeysPacked: v.optional(v.string()),
  workspaceEvidenceIncomplete: v.optional(v.literal(true)),
  models: v.array(UsageModelDay),
  /** Tokens spent inside subagent turns, all models. */
  subagentTokens: v.number(),
  excludedTokens: v.object({ unpriced: v.number(), synthetic: v.number() }),
  /**
   * The day split by harness account, sent only when the machine's scan saw
   * two or more accounts. Additive and optional: an older CLI never sends it.
   */
  accounts: v.optional(v.array(UsageAccountDay)),
})

/** One UTC day of one machine's usage: combinable atoms only, no share and no mean. */
export const UsageDay = v.object({ harnesses: v.array(UsageHarnessDay) })

/**
 * The per-day section on the sync body (#307). One row per date; the CLI
 * omits the block whose consent bit is off, and the server stores what it
 * gets against (stack, machine, date). A harness the day names replaces its
 * stored halves; a harness it does not name was not observed and keeps them.
 */
export const MeasuredDayWire = v.object({
  /** Partial history adds evidence without reducing stored readings. */
  partial: v.optional(v.boolean()),
  /**
   * The harnesses whose scan was incomplete, when `partial` is set. A harness
   * outside this list scanned completely and replaces its stored reading; one
   * inside it only adds evidence. Absent from an older client: every harness
   * of a partial sync is treated as partial.
   */
  partialHarnesses: v.optional(v.array(v.string())),
  /** `measured-days/v1`. */
  aggregateVersion: v.string(),
  /** Minutes east of UTC on the publishing machine; see `WorkflowWire`. */
  utcOffsetMinutes: v.optional(v.number()),
  days: v.array(
    v.object({
      /** `YYYY-MM-DD`, UTC. When `workflow` is present, `workflow.date === date`. */
      date: v.string(),
      usage: v.optional(UsageDay),
      workflow: v.optional(WorkflowDay),
      /**
       * Harnesses whose sources for THIS day were partly deleted on the
       * machine: sessions it published for the date are gone. They only add
       * evidence on this day, like `partialHarnesses` does for a whole sync.
       * Not part of the fingerprint. An older client never sends it.
       */
      partialHarnesses: v.optional(v.array(v.string())),
      /**
       * Harnesses the machine observed on this day with nothing left: every
       * session it published for the date is still on disk and none lands
       * here now. Both halves of each are removed. The day names none of them.
       * Not part of the fingerprint. An older client never sends it.
       */
      clearedHarnesses: v.optional(v.array(v.string())),
    })
  ),
})

// The authored<->measured overlap is catalog slugs only (#33 decision 2), but
// the dismissal key is kept wider than `tool` so a later surface can dismiss a
// model or an inventory atom without a migration.
export const ReconcileAtomKind = v.union(
  v.literal('model'),
  v.literal('tool'),
  v.literal('mcpServer'),
  v.literal('skill')
)

// Every class a published name can belong to. Inventory names are filtered on
// the publishing machine. Machine names are gated when the server builds a
// public measured response (#250).
export const PublishedNameCategory = v.union(
  v.literal('builtinTools'),
  v.literal('machines'),
  v.literal('mcpServers'),
  v.literal('skills'),
  v.literal('subagents'),
  v.literal('slashCommands')
)

// ---------------------------------------------------------------------------
// Instrumentation - the three signal families (#77, map #76).
// ---------------------------------------------------------------------------

/**
 * What a view counter counts. Polymorphic on purpose: all three kinds exist on
 * day one, and `aggregate` has no document to type against at all - typed
 * optional columns would force its row to carry every id field absent.
 */
export const ViewTargetKind = v.union(
  v.literal('stack'),
  v.literal('creator'),
  v.literal('aggregate')
)

/**
 * Where a session came from, decided ONCE per session from `document.referrer`
 * and carried on every later page as `internal` (#77). `ai` is split out of
 * `search` because "did an assistant send someone here" is the question the
 * aggregate page exists to answer, and it cannot be added retroactively.
 */
export const ReferrerBucket = v.union(
  v.literal('direct'),
  v.literal('search'),
  v.literal('ai'),
  v.literal('social'),
  v.literal('internal'),
  v.literal('other')
)

/**
 * A tool, model or bundle named in a composition change, with its display name
 * FROZEN at write time. The feed is a historical record, so the name at the
 * moment of the change is the correct value - and freezing it also kills a
 * per-row catalog lookup on the read path.
 */
export const ActivityAtom = v.object({
  kind: v.union(v.literal('tool'), v.literal('model'), v.literal('bundle')),
  slug: v.string(),
  name: v.string(),
})

/**
 * ONE discriminated union, not a top-level `type` plus a separate payload
 * validator (#77). Two independent discriminators make a mismatched row legal,
 * and a reader switching on `type` then gets the wrong payload shape.
 *
 * There is no cost field. `apiEquivalentUSD` is stored PER MODEL and is absent
 * when a model is unpriced, so there is no snapshot-level total to copy -
 * summing the model values would present a partial sum as a total. Adding cost
 * later needs a `costComplete` flag alongside it.
 */
export const ActivityEvent = v.union(
  v.object({
    type: v.literal('stack.created'),
    toolCount: v.number(),
  }),
  // Legacy until `20260831_stacks_always_public` has run in production.
  v.object({
    type: v.literal('stack.published'),
    toolCount: v.number(),
  }),
  v.object({
    type: v.literal('stack.composition_changed'),
    added: v.array(ActivityAtom),
    removed: v.array(ActivityAtom),
  }),
  v.object({
    type: v.literal('sync.landed'),
    // The WHOLE batch. `publishForToken` lands up to 8 payloads in one atomic
    // mutation, so a per-snapshot event would fire up to 8 times for one sync.
    harnesses: v.array(
      v.object({
        harness: v.string(),
        windowDays: v.number(),
        sessions: v.number(),
        activeDays: v.number(),
        projects: v.number(),
        totalTokens: v.number(),
      })
    ),
  })
)

/** What the CLI reports about its standing auto-sync opt-in (#77). */
export const AutoSyncState = v.object({
  enabled: v.boolean(),
  frequencyHours: v.number(),
})

/**
 * How a sync fired (#100 decision 5, built in #102).
 *
 * OPTIONAL ON THE WIRE, and absent reads as `manual`: a 0.6.x CLI sends no
 * trigger at all, and the honest reading of silence is the one that claims
 * nothing about automation.
 */
export const SyncTrigger = v.union(v.literal('manual'), v.literal('auto'))

// ---------------------------------------------------------------------------
// The news pipeline (#204, map #198). Spec: docs/specs/news-pipeline.md.
// Terms are defined in CONTEXT.md and are used here exactly as written there.
// ---------------------------------------------------------------------------

/**
 * What the collector reads, and therefore which lane reads it.
 *
 *   feed     a generic RSS/Atom reader: vendor blogs, newsletters, personal
 *            blogs, YouTube channels, the aggregator, GitHub `releases.atom`
 *   hn       the Hacker News lane (#208), through the Algolia search API
 *   sitemap  a new <loc> in the site's sitemap is a new article (#210)
 *   links    a new article href on a server-rendered index page (#210)
 *   page     a new or edited dated section on one long page (#210)
 *
 * The three scraper kinds are bound to a code registry in
 * `convex/newsScrapers.ts`, because each one needs its own filter or heading
 * rule. A speculative literal would be a kind no collector reads.
 */
export const NewsSourceKind = v.union(
  v.literal('feed'),
  v.literal('hn'),
  v.literal('sitemap'),
  v.literal('links'),
  v.literal('page')
)

export type NewsSourceKindType = Infer<typeof NewsSourceKind>

/**
 * What we may store and show for one piece of collected content. Straight from
 * the re-serving table in docs/specs/news-pipeline.md.
 *
 * It rides on the ITEM as well as the source, frozen at collection time: the
 * owner may relicense a source, and that must not retroactively change what we
 * were allowed to keep from a post collected last month.
 *
 *   cc-by                     full text with attribution
 *   permissive-release-notes  full text with attribution and license notice
 *   unlicensed-release-notes  summary in our own words plus link
 *   article                   headline, date, link, own summary, short quotes
 *   hn                        titles and links, excerpts with a link back
 *   x                         IDs and official oEmbed embeds only
 */
export const NewsLicenseClass = v.union(
  v.literal('cc-by'),
  v.literal('permissive-release-notes'),
  v.literal('unlicensed-release-notes'),
  v.literal('article'),
  v.literal('hn'),
  v.literal('x')
)

export type NewsLicenseClassType = Infer<typeof NewsLicenseClass>

/**
 * Where a news item is on its way to the stream (#204).
 *
 * `approved` means the item joined the item stream. The stream is still
 * PRIVATE: each projection has its own publish act, so approval alone shows
 * nothing to anyone.
 */
export const NewsItemState = v.union(
  v.literal('inbox'),
  v.literal('approved'),
  v.literal('discarded')
)

/** How an item reached the inbox: the scheduled collector, or the owner. */
export const NewsItemIntake = v.union(
  v.literal('collector'),
  v.literal('quick-add')
)

/**
 * A preference toggle a recipient can turn off (#204). Every non-transactional
 * send belongs to exactly ONE of these, and transactional mail belongs to
 * neither: it always sends and has no toggle.
 */
export const EmailCategory = v.union(
  v.literal('newsletter'),
  v.literal('important-updates')
)

const ResourceOwner = v.union(
  v.object({ kind: v.literal('creator'), id: v.id('creators') }),
  v.object({ kind: v.literal('github'), handle: v.string() }),
  v.object({ kind: v.literal('package'), registry: v.string(), id: v.string() })
)

/**
 * @stableKey format invariants:
 *   - Authored items: `manual:${type}:${name}` via buildManualStableKey in src/lib/resource-utils.ts
 *   - CLI items: `${group}:${type}:${relPath}` via computeStableKey in packages/cli/src/stableKey.ts
 *
 * A linked reference carries exactly one of `upstream` (GitHub repo) or `pkg`
 * (a package - npm/PyPI/OCI/url, e.g. an MCP server) and no files; a hosted
 * resource carries files (per-creator). Presence of either ref => linked.
 */
export const Resource = v.object({
  type: v.string(),
  name: v.string(),
  description: v.optional(v.string()),
  group: v.string(),
  stableKey: v.string(),
  files: v.optional(v.array(ResourceFile)),
  storage: v.union(v.literal('hosted'), v.literal('linked')),
  owner: ResourceOwner,
  addedBy: v.string(),
  upstream: v.optional(ResourceUpstream),
  pkg: v.optional(ResourcePackage),
})

/**
 * Public input shape for resources. Clients supply everything except the
 * server-derived `storage`/`owner`/`addedBy`, which the mutation derives from
 * the authenticated caller and the `upstream` discriminator.
 */
export const ResourceInput = v.object({
  type: v.string(),
  name: v.string(),
  description: v.optional(v.string()),
  group: v.string(),
  stableKey: v.string(),
  files: v.optional(v.array(ResourceFile)),
  // `scope` is GONE (#213). It was tolerated here for old published CLIs, but a
  // validator is the wrong place to hold wire tolerance: it made the field read
  // as part of the contract. The HTTP edge in `httpCli.stackCollect` strips it
  // now, next to `parseAutoSync` and `parseTrigger`, so an old CLI still
  // publishes and the contract no longer names the field.
  upstream: v.optional(ResourceUpstream),
  pkg: v.optional(ResourcePackage),
})

const ModelCategory = v.union(
  v.literal('language'),
  v.literal('coding'),
  v.literal('reasoning'),
  v.literal('vision'),
  v.literal('audio'),
  v.literal('image'),
  v.literal('video'),
  v.literal('embedding'),
  v.literal('other')
)

const TierPricing = v.object({
  pricingType: v.union(
    v.literal('fixed'),
    v.literal('usage'),
    v.literal('mixed')
  ),
  fixed: v.optional(Money),
  usage: v.optional(UsagePricing),
})

export default defineSchema({
  creators: defineTable({
    profileHold: v.optional(v.literal(true)),
    deletedMarkedStack: v.optional(v.literal(true)),
    name: v.string(),
    slug: v.string(),
    userId: v.optional(v.string()),
    xHandle: v.optional(v.string()),
    avatarUrl: v.optional(v.string()),
    avatarStorageId: v.optional(v.id('_storage')),
    verified: v.boolean(),
    personalPages: v.array(PageLink),
    projectPages: v.array(PageLink),
    bio: v.optional(v.string()),
    discordUserId: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index('by_slug', ['slug'])
    .index('by_userId', ['userId'])
    .index('by_discordUserId', ['discordUserId'])
    .index('by_verified', ['verified']),

  discordSessions: defineTable({
    requester: v.string(), applicationId: v.string(), messageId: v.optional(v.string()),
    initialInteraction: v.string(), expiresAt: v.number(),
    revision: v.number(), status: v.union(v.literal('ready'), v.literal('busy'), v.literal('failed')),
    view: DiscordView, pending: v.optional(DiscordView),
    operation: v.optional(v.string()), startedAt: v.optional(v.number()),
    workerClaimed: v.optional(v.boolean()),
    seen: v.array(v.string()), private: v.boolean(),
    modal: v.optional(v.object({ id: v.string(), kind: v.string(), revision: v.number() })),
  }).index('by_initial', ['initialInteraction']).index('by_expiry', ['expiresAt']),

  discordLinkTokens: defineTable({
    tokenIdHash: v.string(),
    discordUserId: v.string(),
    expiresAt: v.number(),
  })
    .index('by_tokenIdHash', ['tokenIdHash'])
    .index('by_expiresAt', ['expiresAt']),

  tools: defineTable({
    name: v.string(),
    slug: v.string(),
    shortId: v.string(),
    aliases: v.optional(v.array(v.string())),
    categories: v.array(v.string()),
    iconUrl: v.optional(v.string()),
    iconStorageId: v.optional(v.id('_storage')),
    websiteUrl: v.optional(v.string()),
    affiliateUrl: v.optional(v.string()),
    tiers: v.array(
      v.object({
        tierId: v.string(),
        name: v.string(),
        pricing: TierPricing,
        isDefault: v.optional(v.boolean()),
        updatedAt: v.optional(v.number()),
      })
    ),
    reviewStatus: v.union(
      v.literal('approved'),
      v.literal('pending'),
      v.literal('rejected')
    ),
    createdBy: v.optional(v.string()), // userId of creator
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_slug', ['slug'])
    .index('by_shortId', ['shortId'])
    .index('by_reviewStatus', ['reviewStatus']),

  // The result id survives deletion to distinguish a late retry from a new stack.
  stackCreationReceipts: defineTable({
    creatorId: v.id('creators'),
    attemptId: v.string(),
    stackId: v.id('stacks'),
  }).index('by_creator_attempt', ['creatorId', 'attemptId']),

  pendingStackDeletions: defineTable({
    stackId: v.id('stacks'),
    retryAt: v.number(),
    retries: v.number(),
  })
    .index('by_stack', ['stackId'])
    .index('by_retryAt', ['retryAt']),

  stacks: defineTable({
    name: v.string(),
    slug: v.string(),
    shortId: v.string(),
    creatorId: v.id('creators'),
    teamSize: v.optional(v.number()),
    oneLiner: v.string(),
    description: v.optional(v.string()),
    accentPreset: v.optional(v.string()),
    toolSubscriptions: v.array(
      v.object({
        toolSlug: v.string(),
        tierId: v.optional(v.string()),
        kind: v.union(v.literal('main'), v.literal('misc')),
        primaryUsageLabel: v.string(),
        price: TierPricing,
        priceKind: v.union(
          v.literal('regular'),
          v.literal('discounted'),
          v.literal('bundle'),
          v.literal('usage_based'),
          v.literal('sponsored')
        ),
        bundleSlug: v.optional(v.string()),
        description: v.optional(v.string()),
      })
    ),
    bundleSubscriptions: v.optional(
      v.array(
        v.object({
          bundleSlug: v.string(),
          tierId: v.string(),
          description: v.optional(v.string()),
        }),
      ),
    ),
    // Manual picks: the models no adapter sees (#338). The list the page shows
    // is DERIVED: measured models from the 30-day fold first, sorted by token
    // share, then these picks in stored order. `role` is retired; it stays
    // optional here until `migrations/20260829_merge_model_picks` has run on
    // prod, then a follow-up revision removes it.
    modelSubscriptions: v.optional(
      v.array(
        v.object({
          modelSlug: v.string(),
          role: v.optional(
            v.union(v.literal('primary'), v.literal('secondary'), v.literal('specialized'))
          ),
          description: v.optional(v.string()),
        }),
      ),
    ),
    // Catalog slugs the owner hid from the model list (#338). Display only:
    // a hidden model still counts in tokens, spend and the leaderboard.
    hiddenModelSlugs: v.optional(v.array(v.string())),
    fixedTotal: v.optional(Money),
    usageTotalNotes: v.optional(v.string()),
    hasUsageComponent: v.boolean(),
    // One opt-out bit, not a control panel (#33 decision 11). Applied
    // CLIENT-side: off means the cost fields are absent from the payload, never
    // transmitted, so there is nothing to "reveal" server-side. Absent reads as
    // opted IN - cost is the default, and this field only records a refusal.
    publishCost: v.optional(v.boolean()),
    // Whether the machine stages its kept-private names here so the owner can
    // tick them on the web (#48). Absent reads as ON, mirroring `publishCost`
    // field-for-field: default-off would reproduce the very complaint #48 was
    // opened for - "publishes less, forever" - one layer later. Default-on
    // survives ONLY because the approve gate names the switch before the first
    // upload, so the two hold each other up.
    reviewKeptPrivate: v.optional(v.boolean()),
    // Whether the measured WORKFLOW section publishes (#213, spec "The wire").
    // The third bit in the same family, and it mirrors `publishCost` field for
    // field: absent reads as ON, and the refusal is applied CLIENT-side, so off
    // means the section never enters the body and there is nothing to reveal
    // server-side. The approve gate names this switch too, before the first
    // upload, which is what a default-on opt-out has to earn.
    publishWorkflow: v.optional(v.boolean()),
    // Legacy rollout field for ADR-0013. Visibility no longer reads it.
    // A migration clears it before this field is removed from the schema.
    published: v.optional(v.boolean()),
    // WHO MAY AUTO-SYNC INTO THIS STACK, and how often (#100 decision 2, built
    // in #102). The permission used to live only in the machine's settings file
    // and its hook, so the web could not read it and could not revoke it.
    //
    // The server is now the authority: `sync --auto` asks before it publishes,
    // and off means every stale hook on every machine publishes nothing.
    //
    // Absent means "never set", which is what the seed reads (#102): the first
    // sync from a machine whose local flag is ON writes the field. After that
    // the server always wins, so a machine can no longer turn itself back on.
    autoSync: v.optional(AutoSyncState),
    // When a sync last arrived stamped `trigger: "auto"` (#100 decision 5).
    //
    // A FACT, not a preference, so it sits beside the flag and not inside it: a
    // revoke clears the permission and must not erase what already happened.
    // The switch reads the pair - on with a stamp is on-and-working, on without
    // one is on-but-never-fired, which is the state an unupgraded CLI leaves.
    lastAutoSyncAt: v.optional(v.number()),
    publicationHold: v.optional(v.literal(true)),
    inheritedQualityMark: v.optional(v.literal(true)),
    isLowQuality: v.optional(v.boolean()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_slug', ['slug'])
    .index('by_shortId', ['shortId'])
    // TODO: enforce one-stack-per-creator invariant
    .index('by_creatorId', ['creatorId'])
    .index('by_published', ['published'])
    .index('by_publicationHold', ['publicationHold'])
    .index('by_isLowQuality', ['isLowQuality']),

  stackFlags: defineTable({
    stackId: v.id('stacks'),
    userId: v.string(),
    createdAt: v.number(),
  })
    .index('by_stackId', ['stackId'])
    .index('by_stackId_userId', ['stackId', 'userId']),

  bundles: defineTable({
    name: v.string(),
    slug: v.string(),
    shortId: v.string(),
    aliases: v.optional(v.array(v.string())),
    description: v.optional(v.string()),
    iconUrl: v.optional(v.string()),
    iconStorageId: v.optional(v.id('_storage')),
    websiteUrl: v.optional(v.string()),
    toolSlugs: v.array(v.string()),
    tiers: v.array(
      v.object({
        tierId: v.string(),
        name: v.string(),
        pricing: TierPricing,
        isDefault: v.optional(v.boolean()),
      })
    ),
    reviewStatus: v.union(
      v.literal('approved'),
      v.literal('pending'),
      v.literal('rejected')
    ),
    createdBy: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_slug', ['slug'])
    .index('by_shortId', ['shortId'])
    .index('by_reviewStatus', ['reviewStatus']),

  waitlist: defineTable({
    email: v.string(),
    userId: v.optional(v.string()),
    provider: v.union(v.literal('email'), v.literal('google')),
    status: v.union(v.literal('pending'), v.literal('registered')),
    joinedAt: v.number(),
    source: v.optional(v.string()),
    lookupId: v.string(), // UUID for secure public status page access
  })
    .index('by_email', ['email'])
    .index('by_userId', ['userId'])
    .index('by_status', ['status'])
    .index('by_lookupId', ['lookupId']),

  stackUpvotes: defineTable({
    stackId: v.id('stacks'),
    userId: v.string(),
    createdAt: v.number(),
  })
    .index('by_stackId', ['stackId'])
    .index('by_userId', ['userId'])
    .index('by_stackId_userId', ['stackId', 'userId'])
    .index('by_stackId_createdAt', ['stackId', 'createdAt']),

  models: defineTable({
    name: v.string(),
    slug: v.string(),
    shortId: v.string(),
    aliases: v.optional(v.array(v.string())),
    provider: v.string(),
    category: ModelCategory,
    iconUrl: v.optional(v.string()),
    iconStorageId: v.optional(v.id('_storage')),
    websiteUrl: v.optional(v.string()),
    contextWindow: v.optional(v.number()),
    description: v.optional(v.string()),
    reviewStatus: v.union(
      v.literal('approved'),
      v.literal('pending'),
      v.literal('rejected')
    ),
    createdBy: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_slug', ['slug'])
    .index('by_shortId', ['shortId'])
    .index('by_provider', ['provider'])
    .index('by_category', ['category'])
    .index('by_reviewStatus', ['reviewStatus']),

  // One dated price period per row (ADR-0012 decision 2, #336). A period runs
  // from `from` until the next period's `from` for the same (modelSlug,
  // provider); there is no `to`. `provider` unset is the vendor's own rate; a
  // gateway that re-serves a model gets its own row or stays unpriced. Cache
  // tiers are absolute USD per million tokens. `source` is the citation every
  // dollar figure prints. Read ONLY through `convex/lib/modelCatalog.ts`.
  modelPrices: defineTable({
    modelSlug: v.string(),
    provider: v.optional(v.string()),
    from: v.number(),
    input: v.number(),
    output: v.number(),
    cacheRead: v.optional(v.number()),
    cacheWrite5m: v.optional(v.number()),
    cacheWrite1h: v.optional(v.number()),
    source: v.string(),
    createdAt: v.number(),
  })
    .index('by_model', ['modelSlug', 'provider', 'from'])
    .index('by_from', ['from']),

  // The import's admin log (#337): one line per thing the price and model
  // import did. A run that changes nothing writes only its `run` line.
  importLog: defineTable({
    at: v.number(),
    kind: v.union(
      v.literal('run'),
      v.literal('price'),
      v.literal('model'),
      v.literal('icon'),
      v.literal('window'),
      v.literal('error')
    ),
    modelSlug: v.optional(v.string()),
    detail: v.string(),
  }).index('by_at', ['at']),

  cliSessions: defineTable({
    userCode: v.string(),
    secretId: v.string(),
    status: v.union(v.literal('pending'), v.literal('approved'), v.literal('expired')),
    userId: v.optional(v.string()),
    // Chosen on the approval page and carried into the issued token. Optional
    // permanently: a session is created BEFORE the user picks, and a profile
    // with no stack yet can still authenticate.
    stackId: v.optional(v.id('stacks')),
    // Present when this device-code session is replacing an existing machine
    // credential. The old row is deleted in the same mutation that issues the
    // new token, so relinking never leaves a duplicate machine behind.
    replacesTokenId: v.optional(v.id('cliTokens')),
    // `sync` requires a destination before it can continue. Standalone login
    // may still authorize account-level CLI commands without a stack.
    destinationRequired: v.optional(v.boolean()),
    // What this machine calls itself, so `/settings/machines` can tell three
    // rows apart (#49). The approval page always shows the stored string. An
    // automatic hostname stays editable, while an explicit `--label` is fixed.
    // Optional permanently: an older CLI sends nothing, and an editable field
    // may be cleared.
    machineName: v.optional(v.string()),
    // True only when the caller supplied `aistack login --label`. Unlike the
    // automatically proposed hostname, that explicit label is fixed on the
    // confirmation page and must survive approval unchanged.
    machineNameReadOnly: v.optional(v.boolean()),
    // What the CLI calls itself, carried from `authStart` to the token exchange
    // so `cli_login_completed` can report it (#77). Optional permanently: an
    // older CLI sends nothing, and the login must still work.
    //
    // Recorded HERE and not on the poll, because the poll is a bare GET with a
    // secretId - adding a query parameter to it would be a second wire change
    // for a field the session already had a place to hold.
    cliVersion: v.optional(v.string()),
    createdAt: v.number(),
    expiresAt: v.number(),
  })
    .index('by_stack', ['stackId'])
    .index('by_userCode', ['userCode'])
    .index('by_secretId', ['secretId'])
    // Feeds the hourly cleanup cron (#52). `authStart` is unauthenticated and
    // inserts one row per call with a 15-minute TTL, and nothing ever collected
    // them - so this table grew without bound. The index also lets the cron GC
    // the machine name an abandoned login left behind.
    .index('by_expiresAt', ['expiresAt']),

  cliTokens: defineTable({
    // Unsalted SHA-256 of the bearer, lowercase hex, and the ONLY form of the
    // credential this table holds - PHASE C of the hash-at-rest migration
    // landed (#49 shipped A+B, #52 narrows). A database read no longer
    // discloses a working token.
    //
    // Unsalted is correct here and not an oversight: the token is 256 bits of
    // `crypto.getRandomValues`, so there is no dictionary to attack and nothing
    // for a salt to defeat. Password stretching would only make every request
    // slower.
    //
    // Hashing happens in the `httpAction` (`convex/httpCli.ts`), so the
    // plaintext never crosses into the database layer at all.
    //
    // DEPLOY ORDER IS NOT OPTIONAL. The digest is derived FROM the plaintext,
    // so a column already dropped cannot be backfilled from - deploy a revision
    // that still has `token`, run
    // `migrations/20260729_cli_token_hash:backfill`, and only then deploy this.
    tokenHash: v.string(),
    userId: v.string(),
    // What the user called this machine at link time (#49), carried from
    // `cliSessions.machineName`. Optional: an older CLI proposes nothing and
    // the field can be cleared, so `/settings/machines` falls back to the
    // linked date.
    name: v.optional(v.string()),
    // Target stack, bound to the token AT LINK TIME (#33 decision 7). Every
    // sync is then unambiguous and the approve gate can name its destination
    // before the send. Most-recent-wins was rejected as a footgun: editing a
    // second stack would silently redirect the measured layer.
    //
    // PHASE A of a three-phase migration - optional first, because the table
    // has live rows and the repo's migration gotcha is that the dirty-row check
    // must test field PRESENCE, not truthiness. Narrowing to required waits
    // until every live token is relinked; see convex/migrations/20260725_cli_token_stack.ts.
    stackId: v.optional(v.id('stacks')),
    // What this machine is allowed to do (#52). Every token is minted with the
    // full set, so no request is refused today - the value here is the
    // enforcement point and the display line, not a live restriction.
    //
    // REQUIRED, batched into the same narrow as `tokenHash` above, which is the
    // whole reason #49 split this ticket off: one deploy cycle instead of two.
    // Run `migrations/20260729_cli_token_scopes:backfill` before deploying
    // this. An absent array would otherwise read as full access forever, which
    // is a permanent bypass rather than a migration step.
    scopes: v.array(CliTokenScope),
    // The last auto-sync opt-in state this machine reported (#77). The opt-in
    // itself lives in `~/.config/aistack/settings.json` and the backend never
    // learned about it, so `auto_sync_enabled` had nothing to fire on.
    //
    // Held per TOKEN and not per stack, because the opt-in is a property of a
    // machine. Absent means "never reported", which is what makes the
    // unknown-or-off → on transition detectable exactly once.
    autoSync: v.optional(AutoSyncState),
    createdAt: v.number(),
    expiresAt: v.number(),
    lastUsedAt: v.number(),
  })
    .index('by_stack', ['stackId'])
    .index('by_tokenHash', ['tokenHash'])
    .index('by_userId', ['userId']),

  projects: defineTable({
    name: v.string(),
    slug: v.string(),
    shortId: v.string(),
    creatorId: v.id('creators'),
    stackId: v.id('stacks'),
    description: v.optional(v.string()),
    url: v.optional(v.string()),
    tags: v.optional(v.array(v.string())),
    order: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_slug', ['slug'])
    .index('by_shortId', ['shortId'])
    .index('by_creatorId', ['creatorId'])
    .index('by_stackId', ['stackId']),

  // A linked row carries exactly one of `upstream` (GitHub) or `pkg` (package)
  // and no files; a hosted row carries files. Linked rows are shared globally -
  // deduped by `by_upstream` (repo) or `by_pkg` (package); hosted by creator.
  resources: defineTable({
    type: v.string(),
    name: v.string(),
    description: v.optional(v.string()),
    group: v.string(),
    stableKey: v.string(),
    files: v.optional(v.array(ResourceFile)),
    storage: v.union(v.literal('hosted'), v.literal('linked')),
    owner: ResourceOwner,
    addedBy: v.string(),
    upstream: v.optional(ResourceUpstream),
    pkg: v.optional(ResourcePackage),
    deletedAt: v.union(v.number(), v.null()),
    shortId: v.string(),
  })
    .index('by_addedBy_stableKey', ['addedBy', 'stableKey'])
    .index('by_upstream', ['upstream.repoUrl', 'upstream.path'])
    .index('by_pkg', ['pkg.registry', 'pkg.id'])
    .index('by_shortId', ['shortId']),

  resourceLinks: defineTable({
    resourceId: v.id('resources'),
    ownerKind: v.literal('stack'),
    ownerId: v.string(),
    order: v.number(),
    addedAt: v.number(),
  })
    .index('by_resourceId', ['resourceId'])
    .index('by_owner', ['ownerKind', 'ownerId']),

  toolEditSuggestions: defineTable({
    toolId: v.id('tools'),
    suggestedName: v.string(),
    suggestedCategories: v.array(v.string()),
    suggestedWebsiteUrl: v.optional(v.string()),
    suggestedIconStorageId: v.optional(v.id('_storage')),
    suggestedIconUrl: v.optional(v.string()),
    suggestedTiers: v.array(
      v.object({
        name: v.string(),
        pricingType: v.union(v.literal('fixed'), v.literal('usage'), v.literal('mixed')),
        fixedAmount: v.optional(v.number()),
        fixedPeriod: v.optional(v.union(v.literal('month'), v.literal('year'), v.literal('one_time'))),
      })
    ),
    reason: v.optional(v.string()),
    status: v.union(
      v.literal('pending'),
      v.literal('approved'),
      v.literal('rejected')
    ),
    submittedBy: v.optional(v.string()),
    createdAt: v.number(),
    reviewedAt: v.optional(v.number()),
    reviewedBy: v.optional(v.string()),
  })
    .index('by_toolId', ['toolId'])
    .index('by_status', ['status']),

  // One fixed window per caller. The caller used to be an IP and only an IP;
  // #52 adds bearer-token buckets, so the column names what it holds - an
  // opaque namespaced key (`ip:1.2.3.4`, `cli-token:<id>`) - rather than one of
  // the things it can hold.
  //
  // The rename rode along with the `cliTokens` narrow, because it gates the
  // same deploy. The usual three-phase DATA migration did not apply: every row
  // is dead 60 seconds after it is written, so there was nothing to preserve -
  // `migrations/20260729_cli_token_scopes:purgeKeylessRateLimits` deletes the
  // stragglers, and the hourly cron would have drained them anyway.
  apiRateLimits: defineTable({
    key: v.string(),
    windowStart: v.number(),
    count: v.number(),
  })
    .index('by_key', ['key'])
    .index('by_windowStart', ['windowStart']),

  // The measured DAY (ADR-0010, ADR-0011, #307). One row per (stack, machine,
  // UTC date) holding both halves of the day: the usage atoms and the workflow
  // atoms, under one version and one content fingerprint. A re-synced day
  // REPLACES the row. Days are NEVER pruned server-side: the 400-day limit is
  // the CLI's send window and the page's read cap, and the database keeps
  // every day a machine ever published.
  //
  // It absorbed the retired `measuredWorkflowDays` table (20260828, ADR-0010).
  measuredModelCounts: defineTable({ model: v.string(), days: v.number() })
    .index('by_model', ['model']),

  measuredDays: defineTable({
    modelIdsCounted: v.optional(v.literal(true)),
    stackId: v.id('stacks'),
    /** The publishing token's name (the CLI token's name, see convex/lib/sources.ts). */
    machine: v.optional(v.string()),
    /** `YYYY-MM-DD`, UTC. */
    date: v.string(),
    /** Client clock of the publish that wrote this row. */
    capturedAt: v.number(),
    /** Server clock of the publish that wrote this row. */
    receivedAt: v.number(),
    cliVersion: v.optional(v.string()),
    /** `measured-days/v1`. */
    aggregateVersion: v.string(),
    utcOffsetMinutes: v.optional(v.number()),
    /** `dayFingerprint` over both blocks: the manifest's identity for a diff-only sync. */
    fingerprint: v.string(),
    /**
     * `dayFingerprint` of the reading the machine last sent, when the store
     * merged it with held evidence and so holds different content. The
     * manifest names this one, so an unchanged local reading is not re-sent.
     */
    readingFingerprint: v.optional(v.string()),
    workspaceEvidence: v.optional(v.id('measuredWorkspaceEvidence')),
    workspaceEvidenceBytes: v.optional(v.number()),
    usageFingerprint: v.optional(v.string()),
    largestWorkspaceSet: v.optional(v.number()),
    usage: v.optional(UsageDay),
    workflow: v.optional(WorkflowDay),
  })
    .index('by_modelIdsCounted', ['modelIdsCounted'])
    .index('by_stack', ['stackId'])
    .index('by_stack_machine_date', ['stackId', 'machine', 'date'])
    .index('by_stack_date', ['stackId', 'date']),

  // Both legacy and multipart CLI sends fence writes to the same machine.
  measuredSyncState: defineTable({
    stackId: v.id('stacks'),
    machine: v.optional(v.string()),
    tokenId: v.id('cliTokens'),
    uploadId: v.string(),
    retiredUploadIds: v.array(v.string()),
    capturedAt: v.number(),
    parts: v.number(),
    next: v.number(),
    nextBatch: v.number(),
    batchCount: v.number(),
    metadataDigest: v.string(),
    dayCount: v.number(),
    lastDate: v.optional(v.string()),
    digest: v.optional(v.string()),
    receivedAt: v.optional(v.number()),
    keptPrivate: v.optional(v.object({
      stored: v.number(), machineStored: v.number(), refused: v.boolean(),
    })),
  }).index('by_stack_machine', ['stackId', 'machine']),

  // Dense IDs have no role in manifest, inventory, token or workflow reads.
  // The day owns this document and replaces/deletes it in the same mutation.
  measuredWorkspaceEvidence: defineTable({
    harnesses: v.array(v.object({ harness: v.string(), packed: v.string() })),
  }),

  // The per-account split of one stored day (`usage.harnesses[].accounts`),
  // one row per (stack, machine, date) that has one. It sits apart from
  // `measuredDays` so no Stats, Usage, manifest or leaderboard read loads it;
  // only the owner's internal read and the day store touch it. The day's
  // fingerprint still covers it, so the manifest diff sees it.
  measuredAccountEvidence: defineTable({
    stackId: v.id('stacks'),
    machine: v.optional(v.string()),
    date: v.string(),
    harnesses: v.array(v.object({
      harness: v.string(),
      accounts: v.array(UsageAccountDay),
    })),
  })
    .index('by_stack_machine_date', ['stackId', 'machine', 'date'])
    .index('by_stack_date', ['stackId', 'date']),

  // The live inventory (ADR-0011): one row per (stack, machine, harness),
  // REPLACED on every sync. What the day wire does not carry: the installed
  // tools, MCP servers, skills, the models seen and the harness kit, which are
  // "latest per source" and not a sum.
  measuredInventory: defineTable({
    stackId: v.id('stacks'),
    machine: v.optional(v.string()),
    harness: v.string(),
    harnessVersion: v.union(v.string(), v.null()),
    capturedAt: v.number(),
    receivedAt: v.number(),
    cliVersion: v.optional(v.string()),
    inventory: MeasuredInventory,
    /** Model ids the harness reported in its last sync. */
    modelsSeen: v.array(v.string()),
    pricingTable: v.union(v.string(), v.null()),
    /**
     * The retirement migration's fallback for a stack with no days: the last
     * snapshot's 30-day totals. Absent on a row written by a sync.
     */
    legacy: v.optional(
      v.object({
        tokens: v.number(),
        sessions: v.number(),
        activeDays: v.number(),
        usd: v.optional(v.number()),
        capturedAt: v.number(),
        windowDays: v.number(),
      })
    ),
  })
    .index('by_stack', ['stackId'])
    .index('by_stack_machine_harness', ['stackId', 'machine', 'harness']),

  // The leaderboard's per-stack rollup (ADR-0014): what `/leaderboard` needs
  // from one stack's 30-day fold, written at sync time and by an hourly cron,
  // so the board reads one small row per measured stack and folds no days.
  //
  // DERIVED, never a source of truth. `measuredDays` and `measuredInventory`
  // stay the measured data (ADR-0011) and a row here can be dropped and
  // recomputed at any time by `leaderboard.refreshStack`.
  //
  // A row exists only while the stack has a board reading: at least one
  // inventory row, and either a usage day inside the window or a legacy
  // figure. Nothing that changes outside a sync is stored: the stack's name,
  // slug, quality flag, `publishCost` and its creator are read live, and
  // `living` is evaluated against `lastSyncMs` at read time.
  leaderboardRollups: defineTable({
    stackId: v.id('stacks'),
    /** The inclusive UTC dates the figures fold: today minus 29 through today. */
    windowFrom: v.string(),
    windowTo: v.string(),
    /** Server clock of the refresh that last CHANGED this row. An unchanged recompute writes nothing. */
    computedAt: v.number(),
    /** Newest `receivedAt` among the stack's visible inventory rows. */
    lastSyncMs: v.number(),
    tokens: v.number(),
    sessions: v.number(),
    /** One point per measured UTC date in the window, oldest first. At most 30. */
    points: v.array(v.object({ at: v.number(), tokens: v.number() })),
    /** Harnesses with tokens, in source order. */
    activeHarnesses: v.array(v.object({ name: v.string(), tokens: v.number() })),
    /** Per measured model id, in fold order, `unknown` kept for the totals. */
    modelTokens: v.array(v.object({ id: v.string(), tokens: v.number() })),
    /**
     * Priced as if `publishCost` were on. The board checks the stack's flag at
     * read time and drops this when it is off, so a toggle needs no refresh.
     */
    spend: v.union(
      v.object({
        lowerBoundUSD: v.number(),
        coverage: v.number(),
        exact: v.boolean(),
      }),
      v.null()
    ),
    pricingTables: v.array(v.string()),
    /**
     * The stack's skill inventory, combined across machines by call counts.
     * Stored whatever `publishWorkflow` says; the board checks the flag at read
     * time. Optional because a row written before this field has none until
     * its next refresh, which the hourly cron runs.
     */
    skills: v.optional(
      v.object({
        /** Every skill call, withheld names included. Null when a source has no count. */
        totalCalls: v.union(v.number(), v.null()),
        atoms: v.array(
          v.object({
            name: v.string(),
            knownCalls: v.number(),
            countsComplete: v.boolean(),
          })
        ),
      })
    ),
  }).index('by_stack', ['stackId']),

  // Private registry for the public machine position (#250). The machine name
  // remains the source key on snapshots. This table only preserves the first
  // position assigned to that name when retention removes its earliest row.
  measuredMachineOrdinals: defineTable({
    stackId: v.id('stacks'),
    machine: v.string(),
    /** Stable, one-based position. Removed machines leave gaps. */
    ordinal: v.number(),
    /** Server time when this position was first assigned. */
    assignedAt: v.number(),
  })
    .index('by_stack', ['stackId'])
    .index('by_stack_machine', ['stackId', 'machine']),

  // The ONLY durable reconcile state (#33 decision 12). Suggestions themselves
  // are derived on read from (latest snapshot x authored toolSubscriptions), so
  // a new sync needs no merge logic - it simply recomputes.
  reconcileDismissals: defineTable({
    stackId: v.id('stacks'),
    atomKind: ReconcileAtomKind,
    atomKey: v.string(),
    dismissedAt: v.number(),
  })
    .index('by_stack', ['stackId'])
    .index('by_stack_atom', ['stackId', 'atomKind', 'atomKey']),

  // Names the owner ticked for publication at the approve gate (#42 decision 2).
  // The curated allowlist is a convenience default; this table is where coverage
  // actually comes from, because every user-chosen name class is unbounded.
  //
  // ONE ROW PER NAME, never a pattern (#42 decision 3). The gate groups the
  // review list by plugin prefix and offers a bulk tick, but a stored `foo:*`
  // would be a standing grant to names that do not exist yet, and nobody can
  // consent to a name they have not thought of.
  //
  // A TABLE AND NOT A FIELD ON `stacks`, for two reasons. The set only ever
  // grows - one row per artifact its owner has ever ticked - and a ticked name
  // that the newest snapshot no longer carries is NOT public; parked on the
  // stack document it would ride along with every public stack read.
  publishedNameOptIns: defineTable({
    stackId: v.id('stacks'),
    category: PublishedNameCategory,
    name: v.string(),
    optedInAt: v.number(),
  })
    .index('by_stack', ['stackId'])
    .index('by_stack_name', ['stackId', 'category', 'name']),

  // Names the owner has NOT published, staged so they can be ticked on the web
  // (#48). This is the one store in the measured layer that holds strings the
  // owner never agreed to publish, and everything about it is shaped by that.
  //
  // A TABLE AND NOT A FIELD ON `stacks`, for the #44 reason exactly: this is the
  // mechanism that holds names back, so it must never ride along on a public
  // stack read. It is owner-only and joins into NO public query.
  //
  // THROWN AWAY, NOT ACCUMULATED. The whole list is replaced on every sync,
  // deleted the moment the switch flips off, and aged out after 30 days idle -
  // a name outside the rolling window is not in the snapshot either, so ticking
  // it would publish nothing. That is what makes the list mean exactly "names in
  // your current window you have not published". Ticks in `publishedNameOptIns`
  // survive all of it, which is why read-time promotion was rejected: it would
  // read from the one store designed to be discarded.
  keptPrivateNames: defineTable({
    stackId: v.id('stacks'),
    category: PublishedNameCategory,
    name: v.string(),
    /** How often it ran in the reported window - the gate's ordering signal. */
    count: v.number(),
    /** Plugin prefix, for the grouped bulk tick. `null` when standalone. */
    group: v.union(v.string(), v.null()),
    /** When the sync that staged this list arrived. Drives the 30-day expiry. */
    stagedAt: v.number(),
  })
    .index('by_stack', ['stackId'])
    // The expiry sweep's index. Age is the only thing it asks about.
    .index('by_stagedAt', ['stagedAt']),

  // -------------------------------------------------------------------------
  // Views (#77). Two tables: a PERMANENT counter and a DISPOSABLE marker.
  //
  // Deduping one visitor per target per day already forces one marker row per
  // (visitor, target, day), so a counter saves no rows. What it buys is the
  // right to throw the markers away after a day - which keeps the permanent
  // table bounded by `targets x days x buckets` instead of by traffic, and
  // keeps the visitor hash out of the permanent record entirely.
  // -------------------------------------------------------------------------
  viewCounters: defineTable({
    targetKind: ViewTargetKind,
    // The DOCUMENT id, never the slug, so a rename does not orphan history.
    // The aggregate page has no document and uses the sentinel `'global'`.
    targetId: v.string(),
    /** UTC midnight of the day being counted. */
    dayStartMs: v.number(),
    referrerBucket: ReferrerBucket,
    count: v.number(),
  }).index('by_target_day', ['targetKind', 'targetId', 'dayStartMs']),

  // The dedupe marker. Names its target in real columns rather than burying it
  // in an opaque digest, so the query semantics are visible in the index.
  //
  // `visitorHash` is HMAC(secret, ip + userAgent + target + day) computed in the
  // web server. The raw IP never reaches Convex.
  viewDedupe: defineTable({
    targetKind: ViewTargetKind,
    targetId: v.string(),
    dayStartMs: v.number(),
    visitorHash: v.string(),
  })
    .index('by_target_day_hash', ['targetKind', 'targetId', 'dayStartMs', 'visitorHash'])
    // The hourly GC's index. Age is the only thing it asks about.
    .index('by_day', ['dayStartMs']),

  // -------------------------------------------------------------------------
  // The activity feed (#77). Append-only, written at the moment things happen -
  // NOT derived at read time from `measuredInventory`/`stacks`, because
  // derivation gets expensive and cannot express "tool X added" at all.
  //
  // Visibility is enforced at read time. Deleting or quality-filtering a stack
  // after an event is written hides its append-only history.
  // -------------------------------------------------------------------------
  activityEvents: defineTable({
    stackId: v.id('stacks'),
    // EXPLICIT, not Convex's implicit `_creationTime`: seeding the feed from
    // existing snapshots is likely, and backfilled rows would all carry today's
    // insert time and sort wrong.
    createdAt: v.number(),
    event: ActivityEvent,
  })
    .index('by_stack', ['stackId'])
    .index('by_createdAt', ['createdAt']),

  // -------------------------------------------------------------------------
  // The news pipeline (#204, map #198). One item stream, two projections.
  // -------------------------------------------------------------------------

  // A place the collector reads. Owner-managed from the admin News tab.
  newsSources: defineTable({
    name: v.string(),
    slug: v.string(),
    /**
     * The registry entry in `convex/newsScrapers.ts` this row stands for (#210).
     *
     * Absent on a feed row, which the owner types in whole. Present on a
     * scraper row, whose URL and parsing rule are code: the row exists so that
     * enable, health and the last error sit in the same Sources view as the
     * feeds. It is a separate field from `slug` on purpose, because a feed the
     * owner names "Anthropic news" would otherwise claim a scraper's identity.
     */
    scraperSlug: v.optional(v.string()),
    kind: NewsSourceKind,
    url: v.string(),
    licenseClass: NewsLicenseClass,
    /** The license notice a permissive release-notes source must carry. */
    attribution: v.optional(v.string()),
    enabled: v.boolean(),
    /**
     * The collector ignores every item published before this moment.
     *
     * A feed serves its archive, not its news: the OpenAI feed returned 1139
     * items to the prototype (#177). Without a floor, adding one source floods
     * the inbox with years of posts nobody will ever work through. Set to the
     * moment the source was added, so a source starts empty and collects
     * forward. The owner can move it back to backfill on purpose.
     */
    collectFrom: v.number(),
    /**
     * The points a Hacker News story needs before the lane collects it (#208).
     * Only a `hn` source reads it. Absent means the proved default of 20, which
     * left 97 items a week in the prototype (#178).
     *
     * It sits on the row, not in the code, because it is the one dial that
     * moves inbox VOLUME. The keyword tiers beside it are regular expressions a
     * test proves, so those stay in convex/lib/hackerNews.ts.
     */
    minPoints: v.optional(v.number()),
    /** Health, written by every poll. The Sources view reads these four. */
    lastPolledAt: v.optional(v.number()),
    lastOkAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
    consecutiveFailures: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_slug', ['slug'])
    .index('by_enabled', ['enabled'])
    .index('by_scraperSlug', ['scraperSlug']),

  // What the last scraper run saw (#210). One row per scraped source.
  newsScraperState: defineTable({
    sourceId: v.id('newsSources'),
    /**
     * Every entry this source has ever shown us. A URL for the sitemap and
     * link lanes, and `<sectionId>@<contentHash>` for the page lane.
     *
     * This is the whole newness test: an entry in here is old, and an entry
     * that is not is news. It also answers the flood question, because the
     * first read of a page seeds this list and emits nothing. Keys are never
     * dropped, so a post pulled and restored does not arrive twice.
     *
     * A Convex array holds 8192 elements. The busiest source listed 255 entries
     * in 2026, so the ceiling is decades away, and the run logs a warning long
     * before it.
     */
    keys: v.array(v.string()),
    /** When the baseline was first written. The source collects from here. */
    seededAt: v.number(),
    updatedAt: v.number(),
  }).index('by_source', ['sourceId']),

  // An owner-managed label. Flat, and it evolves. One topic per item.
  newsTopics: defineTable({
    name: v.string(),
    slug: v.string(),
    /** The owner's order, which is the order both projections group by. */
    order: v.number(),
    createdAt: v.number(),
  })
    .index('by_slug', ['slug'])
    .index('by_order', ['order']),

  // One collected link. The inbox is the rows in state `inbox`, and the item
  // stream is the rows in state `approved`.
  newsItems: defineTable({
    /** The link as it arrived. This is the one shown and followed. */
    url: v.string(),
    /**
     * The dedupe key, from `newsUrlKey` in convex/lib/feed.ts. Lossy and never
     * displayed: one post reaches the collector through a vendor feed and
     * through the aggregator that reposted it, and those are one item.
     */
    urlKey: v.string(),
    headline: v.string(),
    /** The source's own date. Absent when the feed carried none. */
    publishedAt: v.optional(v.number()),
    collectedAt: v.number(),
    /** Absent on a quick-add item, which has no source row behind it. */
    sourceId: v.optional(v.id('newsSources')),
    intake: NewsItemIntake,
    /** FROZEN from the source at collection time. See NewsLicenseClass. */
    licenseClass: NewsLicenseClass,
    /**
     * The body as plain text, kept ONLY when the license class allows full-text
     * re-serving. Absent is the normal state. Written at collection because a
     * feed drops old entries and a dormant source cannot be read again.
     */
    sourceText: v.optional(v.string()),
    /**
     * The Hacker News story id, when the lane found this link on Hacker News
     * (#208). The discussion page is `hnDiscussionUrl(hnItemId)`, derived and
     * never stored twice.
     *
     * It rides on ITEMS FROM ANY LANE. A story usually points at an article a
     * feed already collected, and that is one item with two links, not a twin.
     * The first discussion to carry the item keeps the row.
     */
    hnItemId: v.optional(v.string()),
    /**
     * The points and the comment count at the last read. Points SETTLE over
     * about two days, so every run of the trailing window refreshes them.
     */
    hnPoints: v.optional(v.number()),
    hnComments: v.optional(v.number()),
    /**
     * The official oEmbed embed of one X post (#208), stored at paste time.
     * License class `x` allows the ID and this embed, and nothing else, so this
     * is the whole of what a projection may re-serve. See convex/lib/xPaste.ts.
     */
    xEmbed: v.optional(
      v.object({
        statusId: v.string(),
        html: v.string(),
        authorName: v.optional(v.string()),
        authorUrl: v.optional(v.string()),
      })
    ),
    state: NewsItemState,
    /**
     * The summary in our own words. The drafting skill writes it (#233, ADR
     * 0003) and the owner edits it. Absent means undrafted, which is the state
     * the next drafting run looks for. An item can sit in the inbox forever
     * without one, because drafting never blocks collection.
     */
    summary: v.optional(v.string()),
    topicId: v.optional(v.id('newsTopics')),
    /** When a drafting run last wrote this item. Absent means undrafted. */
    draftedAt: v.optional(v.number()),
    /** When the owner last moved this item out of the inbox. */
    decidedAt: v.optional(v.number()),
    /** The send that published this item and its durable license notice. */
    knowledgeBasePublication: v.optional(
      v.object({
        publishedAt: v.number(),
        attribution: v.optional(v.string()),
      })
    ),
    updatedAt: v.number(),
  })
    // Dedupe. Every write path asks this one question first.
    .index('by_urlKey', ['urlKey'])
    // The inbox list and the stream list, newest first.
    .index('by_state_collectedAt', ['state', 'collectedAt'])
    // Per-source health and the cascade when a source is deleted.
    .index('by_source', ['sourceId'])
    // What a topic holds. The Topics view refuses to delete a topic in use.
    .index('by_topic', ['topicId']),

  // One week's composed newsletter. The compose flow itself is settled in the
  // prototype (#202) and built in #201, which is why nothing here describes it.
  newsIssues: defineTable({
    /** 1, 2, 3. The public archive page is addressed by `slug`, not by this. */
    number: v.number(),
    slug: v.string(),
    subject: v.string(),
    intro: v.optional(v.string()),
    /** The items, IN SEND ORDER. The order is the composition. */
    itemIds: v.array(v.id('newsItems')),
    status: v.union(v.literal('draft'), v.literal('sent')),
    sentAt: v.optional(v.number()),
    sentCount: v.optional(v.number()),
    failedCount: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_slug', ['slug'])
    .index('by_number', ['number'])
    .index('by_status', ['status']),

  // Per-category mail preferences (#204). It replaced a global unsubscribe list
  // that could only say "never mail me again"; that table was migrated and
  // dropped on 2026-08-23, and it carried no rows.
  //
  // ABSENT READS AS SUBSCRIBED TO BOTH. The audience is members and waitlist,
  // subscribed by default, so a row records a REFUSAL and nothing else.
  //
  // Transactional mail never consults this table. It has no toggle.
  emailPreferences: defineTable({
    /** Trimmed and lowercased on every write. The address is the identity. */
    email: v.string(),
    newsletter: v.boolean(),
    importantUpdates: v.boolean(),
    updatedAt: v.number(),
  }).index('by_email', ['email']),

  // A newcomer who asked for the newsletter on the public subscribe page
  // (#201). The audience is members and waitlist, subscribed by default, and a
  // visitor who is neither still has to be able to ask. This table is that ask.
  //
  // It ADDS to the audience and never overrides `emailPreferences`: a row here
  // says "mail me", and a preferences row with `newsletter: false` still wins.
  // So a subscriber unsubscribes through the same link a member does.
  newsletterSubscribers: defineTable({
    /** Trimmed and lowercased on every write. The address is the identity. */
    email: v.string(),
    /** Where the address came from: `subscribe-page`, or an issue's slug. */
    source: v.optional(v.string()),
    createdAt: v.number(),
  }).index('by_email', ['email']),
})
