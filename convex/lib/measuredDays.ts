/**
 * The measured day store and the live inventory (ADR-0010, ADR-0011, #307).
 *
 * One `measuredDays` row per (stack, machine, UTC date) holds `{ usage?,
 * workflow? }` under one version and one fingerprint. A complete publish replaces
 * each day it names; partial readings retain prior evidence. New days append.
 * Nothing here prunes: the 400-day limit is the CLI's send window and the
 * page's read cap, never a delete.
 *
 * A READING IS ONE MACHINE'S, PER DAY (ADR-0009). Nothing here merges machines.
 */

import {
  type AccountUsageHarness,
  ACCOUNT_MODEL_ENTRY_LIMIT,
  foldAccountUsage,
  checkDenseMeasuredDaySize,
  DENSE_MEASURED_DAY_BYTES,
  dayFingerprint,
  HARNESS_ACCOUNT_ID_RE,
  HARNESS_ACCOUNT_LIMIT,
  INLINE_PROJECT_WORKSPACE_LIMIT,
  MEASURED_DAYS_V1,
  type MeasuredDay,
  PROJECT_WORKSPACE_ID_LENGTH,
  PROJECT_WORKSPACE_ID_RE,
  projectWorkspaceIds,
} from '@aistack/workflow-rules'
import { getDocumentSize, type Infer } from 'convex/values'
import type { Doc, Id } from '../_generated/dataModel'
import type { MutationCtx, QueryCtx } from '../_generated/server'
import type { MeasuredDayWire, MeasuredPayload, WorkflowWire } from '../schema'
import type { Pricer } from '@aistack/pricing'
import { countDayChange, applyModelCountChanges } from './measuredModelCounts'
import { mergeMeasuredDay } from './partialMeasuredDay'
import { repriceSnapshot } from './reprice'
import { sourceOrder, visibleSources } from './sources'
import {
  MODEL_ID_MAX,
  NAME_MAX,
  isDisplaySafeName,
  isSanitizedModelId,
} from './names'

export type MeasuredDayWireInput = Infer<typeof MeasuredDayWire>
type Payload = Infer<typeof MeasuredPayload>
type WorkspaceEvidence = Doc<'measuredWorkspaceEvidence'>['harnesses']
type AccountEvidence = Doc<'measuredAccountEvidence'>['harnesses']
type StoredUsage = NonNullable<MeasuredDayWireInput['days'][number]['usage']>

/** The most days one publish may carry: the CLI's send window. */
export const MEASURED_DAYS_PER_PUBLISH = 400

/** What the manifest tells a client to keep: the same window. */
export const MEASURED_DAYS_RETENTION = 400

const UTC_DATE = /^\d{4}-\d{2}-\d{2}$/

export function isUtcDate(date: unknown): date is string {
  if (typeof date !== 'string' || !UTC_DATE.test(date)) return false
  const ms = Date.parse(`${date}T00:00:00Z`)
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === date
}

const USAGE_LIMITS = {
  harnesses: 16,
  models: 64,
} as const

function requireCount(value: number, where: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${where} must be a finite, non-negative number`)
  }
}

/** Bounds on one day's usage block: names, sizes, and every number finite and non-negative. */
export function checkUsageDay(
  usage: Infer<typeof MeasuredDayWire>['days'][number]['usage'] & object,
  at: string
): void {
  if (usage.harnesses.length > USAGE_LIMITS.harnesses) {
    throw new Error(`${at}.harnesses must hold at most ${USAGE_LIMITS.harnesses} entries`)
  }
  const accountModelEntries = usage.harnesses.reduce(
    (sum, h) => sum + (h.accounts ?? []).reduce((n, a) => n + a.models.length, 0),
    0
  )
  if (accountModelEntries > ACCOUNT_MODEL_ENTRY_LIMIT) {
    throw new Error(`${at} must hold at most ${ACCOUNT_MODEL_ENTRY_LIMIT} account model entries`)
  }
  const seen = new Set<string>()
  usage.harnesses.forEach((h, i) => {
    const here = `${at}.harnesses[${i}]`
    if (!isDisplaySafeName(h.harness)) {
      throw new Error(
        `${here}.harness must be 1-${NAME_MAX} characters and carry no control or bidi characters`
      )
    }
    if (seen.has(h.harness)) {
      throw new Error('Each usage harness entry must name a distinct harness')
    }
    seen.add(h.harness)
    requireCount(h.sessions, `${here}.sessions`)
    requireCount(h.subagentTokens, `${here}.subagentTokens`)
    requireCount(h.excludedTokens.unpriced, `${here}.excludedTokens.unpriced`)
    requireCount(h.excludedTokens.synthetic, `${here}.excludedTokens.synthetic`)
    if (h.projectKeys.length > INLINE_PROJECT_WORKSPACE_LIMIT) {
      throw new Error(`${here}.projectKeys must hold at most ${INLINE_PROJECT_WORKSPACE_LIMIT} entries`)
    }
    if (h.projectKeysPacked !== undefined) {
      const length = h.projectKeysPacked.length
      if (
        h.projectKeys.length !== 0 ||
        length <= INLINE_PROJECT_WORKSPACE_LIMIT * PROJECT_WORKSPACE_ID_LENGTH ||
        length % PROJECT_WORKSPACE_ID_LENGTH !== 0
      ) {
        throw new Error(`${here}.projectKeysPacked requires more than ${INLINE_PROJECT_WORKSPACE_LIMIT} fixed-width IDs and an empty projectKeys array`)
      }
    }
    let previous: string | undefined
    for (const key of projectWorkspaceIds(h)) {
      if (!PROJECT_WORKSPACE_ID_RE.test(key)) {
        throw new Error(`${here} project workspace identifiers must be 22-character base64url strings`)
      }
      if (h.projectKeysPacked !== undefined && previous !== undefined && previous >= key) {
        throw new Error(`${here}.projectKeysPacked must be sorted with no duplicates`)
      }
      previous = key
    }
    if (h.models.length > USAGE_LIMITS.models) {
      throw new Error(`${here}.models must hold at most ${USAGE_LIMITS.models} entries`)
    }
    const models = new Set<string>()
    h.models.forEach((m, j) => {
      const model = `${here}.models[${j}]`
      if (!isSanitizedModelId(m.model)) {
        throw new Error(
          `${model}.model must be 1-${MODEL_ID_MAX} characters of A-Z a-z 0-9 . _ : -`
        )
      }
      if (models.has(m.model)) {
        throw new Error('Each usage model entry must name a distinct model')
      }
      models.add(m.model)
      for (const key of ['input', 'output', 'cacheWrite', 'cacheRead'] as const) {
        requireCount(m.tokens[key], `${model}.tokens.${key}`)
      }
      if (m.tokens.cacheWriteTtl) {
        for (const key of ['fiveMinute', 'oneHour', 'unsplit'] as const) {
          requireCount(m.tokens.cacheWriteTtl[key], `${model}.tokens.cacheWriteTtl.${key}`)
        }
      }
      if (m.usd !== undefined) requireCount(m.usd, `${model}.usd`)
      if (m.pricingTable !== undefined && !isDisplaySafeName(m.pricingTable)) {
        throw new Error(
          `${model}.pricingTable must be 1-${NAME_MAX} characters and carry no control or bidi characters`
        )
      }
    })
    if (h.accounts) checkAccounts(h.accounts, models, `${here}.accounts`)
  })
}

function requireTokens(tokens: StoredUsage['harnesses'][number]['models'][number]['tokens'], at: string): void {
  for (const key of ['input', 'output', 'cacheWrite', 'cacheRead'] as const) {
    requireCount(tokens[key], `${at}.${key}`)
  }
  if (tokens.cacheWriteTtl) {
    for (const key of ['fiveMinute', 'oneHour', 'unsplit'] as const) {
      requireCount(tokens.cacheWriteTtl[key], `${at}.cacheWriteTtl.${key}`)
    }
  }
}

/**
 * Bounds on one harness's account split. Ids are opaque like workspace ids, and
 * an account names only models the harness day itself holds. The split is not
 * required to sum to the day here: a partial reading merges each side apart.
 */
function checkAccounts(
  accounts: NonNullable<StoredUsage['harnesses'][number]['accounts']>,
  harnessModels: ReadonlySet<string>,
  at: string
): void {
  if (accounts.length > HARNESS_ACCOUNT_LIMIT) {
    throw new Error(`${at} must hold at most ${HARNESS_ACCOUNT_LIMIT} entries`)
  }
  const ids = new Set<string>()
  accounts.forEach((a, i) => {
    const here = `${at}[${i}]`
    if (!HARNESS_ACCOUNT_ID_RE.test(a.account)) {
      throw new Error(`${here} account identifiers must be 22-character base64url strings`)
    }
    if (ids.has(a.account)) throw new Error('Each account entry must name a distinct account')
    ids.add(a.account)
    requireCount(a.sessions, `${here}.sessions`)
    requireTokens(a.tokens, `${here}.tokens`)
    const models = new Set<string>()
    a.models.forEach((m, j) => {
      if (!harnessModels.has(m.model)) {
        throw new Error(`${here}.models[${j}].model must be one of the harness models`)
      }
      if (models.has(m.model)) throw new Error('Each account model entry must name a distinct model')
      models.add(m.model)
      requireTokens(m.tokens, `${here}.models[${j}].tokens`)
    })
  })
}

/**
 * The day-level checks: canonical unique dates, at most one publish window of
 * days, a workflow block that agrees with its row's date, and usage bounds.
 * The workflow block's own bounds are the caller's (`checkWorkflowDays` over
 * `workflowWireOf`), because that check already exists and stays in one place.
 */
export function checkMeasuredDays(wire: MeasuredDayWireInput): void {
  if (!isDisplaySafeName(wire.aggregateVersion)) {
    throw new Error(
      `measuredDays.aggregateVersion must be 1-${NAME_MAX} characters and carry no control or bidi characters`
    )
  }
  checkMeasuredDayDates(wire.days)
  if (wire.partialHarnesses) {
    if (wire.partialHarnesses.length > USAGE_LIMITS.harnesses) {
      throw new Error(
        `measuredDays.partialHarnesses must hold at most ${USAGE_LIMITS.harnesses} entries`
      )
    }
    wire.partialHarnesses.forEach((name, i) => {
      if (!isDisplaySafeName(name)) {
        throw new Error(
          `measuredDays.partialHarnesses[${i}] must be 1-${NAME_MAX} characters and carry no control or bidi characters`
        )
      }
    })
  }
  wire.days.forEach((day, d) => {
    const at = `measuredDays.days[${d}]`
    if (day.workflow && day.workflow.date !== day.date) {
      throw new Error(`${at}.workflow.date must equal ${at}.date`)
    }
    checkDenseMeasuredDaySize(day)
    if (day.usage) checkUsageDay(day.usage, `${at}.usage`)
    checkDayMarkers(day, at)
  })
}

function checkHarnessNames(names: readonly string[], at: string): void {
  if (names.length > USAGE_LIMITS.harnesses) {
    throw new Error(`${at} must hold at most ${USAGE_LIMITS.harnesses} entries`)
  }
  if (new Set(names).size !== names.length) throw new Error(`${at} must name distinct harnesses`)
  names.forEach((name, i) => {
    if (!isDisplaySafeName(name)) {
      throw new Error(
        `${at}[${i}] must be 1-${NAME_MAX} characters and carry no control or bidi characters`
      )
    }
  })
}

/**
 * A cleared harness is one the day reports empty, so the day cannot also
 * carry it, and a harness cannot be both partial and cleared on one day.
 */
function checkDayMarkers(day: MeasuredDayWireInput['days'][number], at: string): void {
  if (day.partialHarnesses) checkHarnessNames(day.partialHarnesses, `${at}.partialHarnesses`)
  if (!day.clearedHarnesses) return
  checkHarnessNames(day.clearedHarnesses, `${at}.clearedHarnesses`)
  const carried = new Set([
    ...(day.usage?.harnesses ?? []).map((h) => h.harness),
    ...(day.workflow?.harnesses ?? []).map((h) => h.harness),
    ...(day.partialHarnesses ?? []),
  ])
  for (const name of day.clearedHarnesses) {
    if (carried.has(name)) {
      throw new Error(`${at}.clearedHarnesses names ${name}, which the day still carries or marks partial`)
    }
  }
}

/** True when the wire or the day itself marks a day's harnesses partial. */
function hasPartialEvidence(wire: MeasuredDayWireInput): boolean {
  return wire.partial === true || wire.days.some((day) => day.partialHarnesses?.length)
}

/**
 * Which harnesses of one incoming day only add evidence: the whole-sync
 * `partialHarnesses` (every harness, for an older partial client that names
 * none) and the day's own `partialHarnesses`.
 */
function partialPredicate(
  wire: MeasuredDayWireInput,
  day: MeasuredDayWireInput['days'][number]
): (harness: string) => boolean {
  const ofSync = wire.partialHarnesses ? new Set(wire.partialHarnesses) : undefined
  const ofDay = new Set(day.partialHarnesses ?? [])
  return (harness) =>
    ofDay.has(harness) || (wire.partial === true && (ofSync === undefined || ofSync.has(harness)))
}

/** Request-wide constraints that still apply when validation runs in batches. */
export function checkMeasuredDayDates(days: readonly { date: string }[]): void {
  if (days.length > MEASURED_DAYS_PER_PUBLISH) {
    throw new Error(
      `measuredDays.days must hold at most ${MEASURED_DAYS_PER_PUBLISH} entries`
    )
  }
  const seen = new Set<string>()
  days.forEach((day, i) => {
    if (!isUtcDate(day?.date)) {
      throw new Error(`measuredDays.days[${i}].date must be a UTC date as YYYY-MM-DD`)
    }
    if (seen.has(day.date)) {
      throw new Error('Each measured day must carry a distinct date')
    }
    seen.add(day.date)
  })
}

/** The workflow blocks of a day wire, in the shape `checkWorkflowDays` reads. */
export function workflowWireOf(
  wire: MeasuredDayWireInput
): Infer<typeof WorkflowWire> {
  return {
    aggregateVersion: wire.aggregateVersion,
    ...(wire.utcOffsetMinutes === undefined
      ? {}
      : { utcOffsetMinutes: wire.utcOffsetMinutes }),
    days: wire.days.flatMap((day) => (day.workflow ? [day.workflow] : [])),
  }
}

/**
 * A legacy `workflow` section as a day wire carrying ONLY workflow blocks. An
 * old client that sends this must not wipe a day's usage block, so the store
 * keeps the existing usage when the wire holds none (`keepUsage`).
 */
export function dayWireFromWorkflow(
  workflow: Infer<typeof WorkflowWire>
): MeasuredDayWireInput {
  return {
    aggregateVersion: MEASURED_DAYS_V1,
    ...(workflow.utcOffsetMinutes === undefined
      ? {}
      : { utcOffsetMinutes: workflow.utcOffsetMinutes }),
    days: workflow.days.map((day) => ({ date: day.date, workflow: day })),
  }
}

export type StoreMeasuredDaysArgs = {
  stackId: Id<'stacks'>
  machine: string | undefined
  wire: MeasuredDayWireInput
  capturedAt: number
  receivedAt: number
  cliVersion: string | undefined
  /**
   * True for a wire converted from the legacy `workflow` arg: a row's existing
   * usage block survives, because that client never carried usage at all. A
   * day wire replaces the whole row.
   */
  keepUsage?: boolean
}

export async function findMeasuredDay(
  ctx: QueryCtx | MutationCtx,
  stackId: Id<'stacks'>,
  machine: string | undefined,
  date: string
): Promise<Doc<'measuredDays'> | null> {
  return await ctx.db
    .query('measuredDays')
    .withIndex('by_stack_machine_date', (q) =>
      q.eq('stackId', stackId).eq('machine', machine).eq('date', date)
    )
    .first()
}

function packedEvidenceOf(day: MeasuredDay): { harnesses: WorkspaceEvidence; bytes: number } {
  const harnesses = day.usage?.harnesses.flatMap(({ harness, projectKeysPacked }) =>
    projectKeysPacked === undefined ? [] : [{ harness, packed: projectKeysPacked }]
  ) ?? []
  const bytes = harnesses.reduce((sum, h) => sum + h.packed.length, 0)
  if (bytes > DENSE_MEASURED_DAY_BYTES) {
    throw new Error(`Measured day ${day.date} exceeds the 768 KiB stored workspace evidence limit. Retry with a complete reading of that day to replace partial evidence.`)
  }
  return { harnesses, bytes }
}

async function findAccountEvidence(
  ctx: QueryCtx | MutationCtx,
  row: Pick<Doc<'measuredDays'>, 'stackId' | 'machine' | 'date'>
): Promise<Doc<'measuredAccountEvidence'> | null> {
  return await ctx.db
    .query('measuredAccountEvidence')
    .withIndex('by_stack_machine_date', (q) =>
      q.eq('stackId', row.stackId).eq('machine', row.machine).eq('date', row.date)
    )
    .first()
}

function withAccounts(
  usage: StoredUsage | undefined,
  evidence: Doc<'measuredAccountEvidence'> | null
): StoredUsage | undefined {
  if (!usage || !evidence) return usage
  const byHarness = new Map(evidence.harnesses.map((h) => [h.harness, h.accounts]))
  return {
    harnesses: usage.harnesses.map((harness) => {
      const accounts = byHarness.get(harness.harness)
      return accounts === undefined ? harness : { ...harness, accounts }
    }),
  }
}

/**
 * A stored day's usage exactly as the machine sent it: dense workspace ids and
 * the account split put back. Only the day store needs this; every surface
 * reads the row as stored.
 */
async function readStoredUsage(
  ctx: QueryCtx | MutationCtx,
  row: Doc<'measuredDays'>
): Promise<StoredUsage | undefined> {
  const usage = await readMeasuredWorkspaceEvidence(ctx, row)
  return withAccounts(usage, usage ? await findAccountEvidence(ctx, row) : null)
}

async function mergeDay(
  ctx: QueryCtx | MutationCtx,
  existing: Doc<'measuredDays'>,
  incoming: MeasuredDayWireInput['days'][number],
  wire: MeasuredDayWireInput,
) {
  const options = {
    isPartial: partialPredicate(wire, incoming),
    cleared: new Set(incoming.clearedHarnesses ?? []),
  }
  // Most re-synced days replace every stored harness. That outcome depends on
  // harness names alone, so decide it on the row before loading the sidecars.
  const { date, usage: rowUsage, workflow } = existing
  const replaced = mergeMeasuredDay({ date, usage: rowUsage, workflow }, incoming, options)
  if (replaced.usage === incoming.usage && replaced.workflow === incoming.workflow) return replaced
  const usage = await readStoredUsage(ctx, existing)
  const day = mergeMeasuredDay({ date, usage, workflow }, incoming, options)
  if (day.usage) checkUsageDay(day.usage, `retained day ${day.date}`)
  return day
}

/** Surface a partial union that cannot fit before the part starts writing. */
export async function checkRetainedMeasuredDays(
  ctx: QueryCtx | MutationCtx,
  stackId: Id<'stacks'>,
  machine: string | undefined,
  wire: MeasuredDayWireInput,
) {
  if (!hasPartialEvidence(wire)) return
  for (const incoming of wire.days) {
    const existing = await findMeasuredDay(ctx, stackId, machine, incoming.date)
    if (existing) packedEvidenceOf(await mergeDay(ctx, existing, incoming, wire))
  }
}

/** True when any day of the wire needs the smaller, merge-sized batches. */
export function wireRetainsEvidence(wire: MeasuredDayWireInput | undefined): boolean {
  return wire !== undefined && hasPartialEvidence(wire)
}

/**
 * Store one machine's days: a re-synced day merges into that day, a new day
 * is appended, and NO day is pruned.
 *
 * A re-synced day goes through `mergeMeasuredDay`: a harness the day names
 * replaces its stored halves, a harness it does not name keeps them, partial
 * harnesses only add, and cleared ones are removed. Deleting local files can
 * therefore never erase or shrink a published day.
 *
 * A caller that writes days also calls `scheduleRollupRefresh` for the stack,
 * once per mutation: the leaderboard reads a rollup of these rows (ADR-0014).
 */
export async function storeMeasuredDays(
  ctx: MutationCtx,
  args: StoreMeasuredDaysArgs
): Promise<{ replaced: number; inserted: number; writeBytes: number }> {
  checkMeasuredDays(args.wire)
  let replaced = 0
  let inserted = 0
  const modelChanges = new Map<string, number>()
  let writeBytes = 0
  for (const incoming of args.wire.days) {
    const existing = await findMeasuredDay(ctx, args.stackId, args.machine, incoming.date)
    if (args.keepUsage && existing?.workspaceEvidence) {
      // Legacy workflow requests never change usage. Hash their own block
      // alongside the stored usage identity without loading the sidecar.
      const workflowHash = dayFingerprint(incoming)
      const usageHash = existing.usageFingerprint ?? existing.fingerprint
      if (!existing.modelIdsCounted) countDayChange(modelChanges, null, existing)
      const patch = {
        modelIdsCounted: true as const,
        workflow: incoming.workflow,
        fingerprint: `${usageHash}:${workflowHash}`,
        readingFingerprint: undefined,
        usageFingerprint: usageHash,
        capturedAt: args.capturedAt,
        receivedAt: args.receivedAt,
        cliVersion: args.cliVersion,
        utcOffsetMinutes: args.wire.utcOffsetMinutes,
        aggregateVersion: args.wire.aggregateVersion,
      }
      await ctx.db.patch(existing._id, patch)
      writeBytes += getDocumentSize(existing) + getDocumentSize({ ...(incoming.workflow ? { workflow: incoming.workflow } : {}) })
      replaced++
      continue
    }
    const day = existing ? await mergeDay(ctx, existing, incoming, args.wire) : incoming
    const usage = day.usage
    const content: MeasuredDay = {
      date: day.date,
      ...(usage === undefined ? {} : { usage }),
      ...(day.workflow === undefined ? {} : { workflow: day.workflow }),
    }
    const { harnesses, bytes: workspaceEvidenceBytes } = packedEvidenceOf(content)
    let workspaceEvidence = existing?.workspaceEvidence
    if (harnesses.length) {
      if (workspaceEvidence) await ctx.db.replace(workspaceEvidence, { harnesses })
      else workspaceEvidence = await ctx.db.insert('measuredWorkspaceEvidence', { harnesses })
    } else if (workspaceEvidence) {
      await ctx.db.delete(workspaceEvidence)
      workspaceEvidence = undefined
    }
    const accountHarnesses: AccountEvidence = usage?.harnesses.flatMap(({ harness, accounts }) =>
      accounts === undefined ? [] : [{ harness, accounts }]
    ) ?? []
    const heldAccounts = existing ? await findAccountEvidence(ctx, existing) : null
    if (accountHarnesses.length) {
      const evidence = {
        stackId: args.stackId,
        ...(args.machine === undefined ? {} : { machine: args.machine }),
        date: day.date,
        harnesses: accountHarnesses,
      }
      if (heldAccounts) await ctx.db.replace(heldAccounts._id, evidence)
      else await ctx.db.insert('measuredAccountEvidence', evidence)
      writeBytes += getDocumentSize(evidence)
    } else if (heldAccounts) {
      await ctx.db.delete(heldAccounts._id)
    }
    // The row keeps neither dense ids nor the account split: both live in
    // their own documents, and the fingerprint below still covers them.
    // Packed ids exist only when `harnesses` (the workspace sidecar) holds them.
    const storedUsage = usage && (harnesses.length || accountHarnesses.length)
      ? {
          harnesses: usage.harnesses.map(
            ({ projectKeysPacked: _packed, accounts: _accounts, ...harness }) => harness
          ),
        }
      : usage
    const fingerprint = dayFingerprint(content)
    const readingFingerprint = dayFingerprint(incoming)
    countDayChange(modelChanges, existing, content)
    const doc = {
      modelIdsCounted: true as const,
      stackId: args.stackId,
      ...(args.machine === undefined ? {} : { machine: args.machine }),
      date: day.date,
      capturedAt: args.capturedAt,
      receivedAt: args.receivedAt,
      ...(args.cliVersion === undefined ? {} : { cliVersion: args.cliVersion }),
      aggregateVersion: args.wire.aggregateVersion,
      ...(args.wire.utcOffsetMinutes === undefined
        ? {}
        : { utcOffsetMinutes: args.wire.utcOffsetMinutes }),
      fingerprint,
      // A legacy workflow-only wire is not the machine's day reading, so the
      // manifest keeps naming the content for it.
      ...(readingFingerprint === fingerprint || args.keepUsage ? {} : { readingFingerprint }),
      ...(storedUsage === undefined ? {} : { usage: storedUsage }),
      ...(workspaceEvidence ? {
        workspaceEvidence,
        workspaceEvidenceBytes,
        usageFingerprint: dayFingerprint({ date: day.date, usage }),
        largestWorkspaceSet: Math.max(...harnesses.map((h) => h.packed.length / PROJECT_WORKSPACE_ID_LENGTH)),
      } : {}),
      ...(day.workflow === undefined ? {} : { workflow: day.workflow }),
    }
    writeBytes += getDocumentSize(doc) + (harnesses.length ? getDocumentSize({ harnesses }) : 0)
    if (existing) {
      await ctx.db.replace(existing._id, doc)
      replaced++
    } else {
      await ctx.db.insert('measuredDays', doc)
      inserted++
    }
  }
  writeBytes += await applyModelCountChanges(ctx, modelChanges)
  return { replaced, inserted, writeBytes }
}

/**
 * The owner's per-account read (`measured:getAccountUsageBySlug`): each
 * machine's days in the range, folded per harness into account totals. Days
 * without a split still count, as one `unsplit` figure per harness. Account
 * ids are per machine, so machines never fold together.
 *
 * Bounded like the usage read: at most 2,000 day rows and 12 MiB, with
 * `complete: false` when the range held more.
 */
export async function readAccountUsage(
  ctx: QueryCtx,
  stackId: Id<'stacks'>,
  range: { from: string; to: string }
): Promise<{
  complete: boolean
  machines: { machine: string | null; harnesses: AccountUsageHarness[] }[]
}> {
  const page = await ctx.db
    .query('measuredDays')
    .withIndex('by_stack_date', (q) =>
      q.eq('stackId', stackId).gte('date', range.from).lte('date', range.to)
    )
    .paginate({ cursor: null, numItems: 2_000, maximumBytesRead: 12 * 1024 * 1024 })
  const evidence = await ctx.db
    .query('measuredAccountEvidence')
    .withIndex('by_stack_date', (q) =>
      q.eq('stackId', stackId).gte('date', range.from).lte('date', range.to)
    )
    .take(2_000)
  const key = (machine: string | undefined, date: string) => `${machine ?? ''}\0${date}`
  const byDay = new Map(evidence.map((row) => [key(row.machine, row.date), row]))
  const machines = new Map<string | null, { date: string; usage: StoredUsage }[]>()
  for (const row of page.page) {
    if (!row.usage) continue
    const usage = withAccounts(row.usage, byDay.get(key(row.machine, row.date)) ?? null) ?? row.usage
    const days = machines.get(row.machine ?? null) ?? []
    days.push({ date: row.date, usage })
    machines.set(row.machine ?? null, days)
  }
  return {
    complete: page.isDone && page.pageStatus !== 'SplitRequired',
    machines: [...machines.entries()]
      .sort(([a], [b]) => (a ?? '').localeCompare(b ?? ''))
      .map(([machine, days]) => ({
        machine,
        harnesses: foldAccountUsage(days.sort((a, b) => (a.date < b.date ? -1 : 1))),
      })),
  }
}

/** Only consumers of exact workspace unions need to hydrate dense IDs. */
export async function readMeasuredWorkspaceEvidence(
  ctx: QueryCtx | MutationCtx,
  row: Doc<'measuredDays'>
): Promise<Doc<'measuredDays'>['usage']> {
  if (!row.usage || !row.workspaceEvidence) return row.usage
  const evidence = await ctx.db.get(row.workspaceEvidence)
  if (!evidence) throw new Error('Measured workspace evidence is missing')
  const byHarness = new Map(evidence.harnesses.map((h) => [h.harness, h.packed]))
  return {
    harnesses: row.usage.harnesses.map((harness) => {
      const packed = byHarness.get(harness.harness)
      return packed === undefined ? harness : { ...harness, projectKeysPacked: packed }
    }),
  }
}

/** Reserve transaction headroom for usage, workflow and ordinary DB reads. */
export function workspaceReadBudgetAllows(
  rows: readonly Doc<'measuredDays'>[],
  base: readonly Doc<'measuredDays'>[] = rows,
): boolean {
  const baseBytes = base.reduce((bytes, row) => bytes + getDocumentSize(row), 0)
  return rows.reduce((bytes, row) => bytes + (row.workspaceEvidenceBytes ?? 0), baseBytes) <= 12 * 1024 * 1024
}

/** A single known set proves a lower bound without claiming disjoint sets. */
export function workspaceCountLowerBound(rows: readonly Doc<'measuredDays'>[]): number {
  return rows.reduce((max, row) => Math.max(max, row.largestWorkspaceSet ?? 0), 0)
}

/** Every stored day row of one stack, across every machine. */
export async function measuredDaysForStack(
  ctx: QueryCtx | MutationCtx,
  stackId: Id<'stacks'>
): Promise<Doc<'measuredDays'>[]> {
  return await ctx.db
    .query('measuredDays')
    .withIndex('by_stack', (q) => q.eq('stackId', stackId))
    .collect()
}

/**
 * One stack's day rows inside an inclusive date range, across every machine,
 * in the order `measuredDaysForStack` returns them.
 *
 * This is the bounded read: `by_stack_date` loads only the rows of the range,
 * where `by_stack` loads the stack's whole history. Convex cannot project
 * fields, so a row still arrives with its `workflow` block; reading fewer rows
 * is the only lever.
 *
 * The rows are put back into creation order because a fold sums dollars as
 * floats, and float addition depends on order. Same order, same sum.
 */
export async function measuredDaysForStackInRange(
  ctx: QueryCtx | MutationCtx,
  stackId: Id<'stacks'>,
  range: { from: string; to: string }
): Promise<Doc<'measuredDays'>[]> {
  const rows = await ctx.db
    .query('measuredDays')
    .withIndex('by_stack_date', (q) =>
      q.eq('stackId', stackId).gte('date', range.from).lte('date', range.to)
    )
    .collect()
  return rows.sort(
    (a, b) =>
      a._creationTime - b._creationTime || (a._id < b._id ? -1 : a._id > b._id ? 1 : 0)
  )
}

export type LegacyFigure = NonNullable<Doc<'measuredInventory'>['legacy']>

/**
 * The 30-day totals of one payload as a LEGACY figure (ADR-0011): what a
 * stack's page prints while it has no measured days. Written by the
 * retirement migration for the snapshots it copies, and by every publish from
 * a client that sends no day wire, so an old CLI keeps its stack readable.
 */
export function legacyOf(
  payload: Payload,
  publishCost: boolean,
  pricer: Pricer
): LegacyFigure {
  const { cost } = repriceSnapshot({
    pricer,
    models: payload.models,
    window: payload.window,
    publishedTable: payload.pricingTable,
    publishCost,
  })
  return {
    tokens: payload.activity.totalTokens,
    sessions: payload.activity.sessions,
    activeDays:
      payload.schemaVersion === 2
        ? payload.activity.activeDayDates.length
        : payload.activity.activeDays,
    ...(cost ? { usd: cost.lowerBoundUSD } : {}),
    capturedAt: payload.capturedAt,
    windowDays: payload.window.days,
  }
}

export type UpsertInventoryArgs = {
  stackId: Id<'stacks'>
  machine: string | undefined
  payload: Payload
  capturedAt: number
  receivedAt: number
  cliVersion: string | undefined
  /** Present on a publish that carries no day wire. Absent clears the field. */
  legacy?: LegacyFigure
}

/**
 * Replace the (stack, machine, harness) inventory row from one snapshot
 * payload. Latest per source, never a sum (ADR-0011).
 *
 * A caller that writes inventory also calls `scheduleRollupRefresh` for the
 * stack, once per mutation: the leaderboard's rollup stores the last sync
 * time and the legacy figure read from these rows (ADR-0014).
 */
export async function upsertInventory(
  ctx: MutationCtx,
  args: UpsertInventoryArgs
): Promise<Id<'measuredInventory'>> {
  const existing = await ctx.db
    .query('measuredInventory')
    .withIndex('by_stack_machine_harness', (q) =>
      q
        .eq('stackId', args.stackId)
        .eq('machine', args.machine)
        .eq('harness', args.payload.harness.name)
    )
    .first()
  const doc = {
    stackId: args.stackId,
    ...(args.machine === undefined ? {} : { machine: args.machine }),
    harness: args.payload.harness.name,
    harnessVersion: args.payload.harness.version,
    capturedAt: args.capturedAt,
    receivedAt: args.receivedAt,
    ...(args.cliVersion === undefined ? {} : { cliVersion: args.cliVersion }),
    inventory: args.payload.inventory,
    modelsSeen: [...new Set(args.payload.models.map((m) => m.id))].sort(),
    pricingTable: args.payload.pricingTable,
    ...(args.legacy === undefined ? {} : { legacy: args.legacy }),
  }
  if (existing) {
    await ctx.db.replace(existing._id, doc)
    return existing._id
  }
  return await ctx.db.insert('measuredInventory', doc)
}

/** Every inventory row of one stack. */
export async function inventoryForStack(
  ctx: QueryCtx | MutationCtx,
  stackId: Id<'stacks'>
): Promise<Doc<'measuredInventory'>[]> {
  return await ctx.db
    .query('measuredInventory')
    .withIndex('by_stack', (q) => q.eq('stackId', stackId))
    .collect()
}

/**
 * The inventory rows a stack currently publishes from, in source order.
 *
 * The table already holds one row per source, so the only fold left is the
 * eviction rule in `convex/lib/sources.ts`: an untagged row of a harness that
 * also has a tagged one is superseded, not merged.
 */
export function newestInventoryPerSource(
  rows: readonly Doc<'measuredInventory'>[]
): Doc<'measuredInventory'>[] {
  return visibleSources(rows, (row) => row).sort(sourceOrder)
}
