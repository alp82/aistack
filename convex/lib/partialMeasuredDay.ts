import { packProjectWorkspaceIds, projectWorkspaceIds } from '@aistack/workflow-rules'
import type { Infer } from 'convex/values'
import type { MeasuredDayWire } from '../schema'

type Day = Infer<typeof MeasuredDayWire>['days'][number]
type Usage = NonNullable<Day['usage']>
type Model = Usage['harnesses'][number]['models'][number]
type Account = NonNullable<Usage['harnesses'][number]['accounts']>[number]
type Tokens = Model['tokens']

/** Keep a measured model intact, including its price and cache-write split.
 * Aggregates have no response identities, so adding overlapping readings would
 * double-count. Only replace a model when every recorded token bucket is covered.
 * Incomparable readings retain the stored record until a fuller scan arrives.
 */
function coversTokens(next: Tokens, held: Tokens): boolean {
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
    if (next[key] < held[key]) return false
  }
  if (held.cacheWriteTtl) {
    const split = next.cacheWriteTtl
    if (!split) return false
    for (const key of ['fiveMinute', 'oneHour', 'unsplit'] as const) {
      if (split[key] < held.cacheWriteTtl[key]) return false
    }
  }
  return true
}

function covers(next: Model, held: Model): boolean {
  if (!coversTokens(next.tokens, held.tokens)) return false
  return held.usd === undefined || (next.usd !== undefined && next.usd >= held.usd)
}

/**
 * The account split of a partial harness, by the rule its models follow: an
 * account the new reading did not reach keeps its stored figures, a new
 * account is added, and an account both hold takes the new reading only when
 * it covers every stored bucket. Sessions never shrink. A new reading with no
 * split at all (its scan reached one account) keeps the stored split.
 */
function retainAccounts(
  held: readonly Account[] | undefined,
  next: readonly Account[] | undefined
): Account[] | undefined {
  if (!held || !next) return held || next ? [...(held ?? next ?? [])] : undefined
  const accounts = new Map(held.map((a) => [a.account, a]))
  for (const candidate of next) {
    const stored = accounts.get(candidate.account)
    if (!stored) accounts.set(candidate.account, candidate)
    else if (coversTokens(candidate.tokens, stored.tokens)) {
      accounts.set(candidate.account, {
        ...candidate,
        sessions: Math.max(stored.sessions, candidate.sessions),
      })
    }
  }
  return [...accounts.values()].sort((a, b) => (a.account < b.account ? -1 : a.account > b.account ? 1 : 0))
}

/**
 * Merge an incoming day into the stored one, harness by harness, without
 * deleting evidence the machine no longer has or summing copies.
 *
 * A harness is judged on what the incoming day says about it:
 *
 * - Not named at all (in neither half, and not cleared): NOT OBSERVED. The
 *   machine's files for it are gone, or it was never read. Both stored halves
 *   stay. A day re-sent only for its Git commits after a delete lands here.
 * - Named and complete: its reading replaces both stored halves, so a
 *   correction (a dedupe or pricing fix) still lowers the day. A half it does
 *   not carry is removed, as a full re-read would have.
 * - Named and partial (`isPartial`): it only adds. A model or account is
 *   replaced only by a reading that covers every stored bucket, sessions never
 *   shrink, workspaces union, and the stored workflow block stays (gaining any
 *   block it lacked: adding a block the stored reading never had cannot double
 *   count anything).
 * - Cleared (`cleared`): observed with nothing left. Both halves are removed.
 *
 * The Git half and the other day-level workflow fields come from the incoming
 * day unless a harness on it is partial, in which case the stored ones stay.
 */
export function mergeMeasuredDay(
  held: Day,
  next: Day,
  options: { isPartial: (harness: string) => boolean; cleared?: ReadonlySet<string> },
): Day {
  const { isPartial } = options
  const cleared = options.cleared ?? new Set<string>()
  const harnesses = new Map((held.usage?.harnesses ?? []).map(h => [h.harness, h]))
  for (const name of cleared) harnesses.delete(name)
  for (const candidate of next.usage?.harnesses ?? []) {
    const previous = harnesses.get(candidate.harness)
    if (!previous || !isPartial(candidate.harness)) {
      harnesses.set(candidate.harness, candidate)
      continue
    }
    const models = new Map(previous.models.map(m => [m.model, m]))
    for (const model of candidate.models) {
      const previousModel = models.get(model.model)
      if (!previousModel || covers(model, previousModel)) models.set(model.model, model)
    }
    const accounts = retainAccounts(previous.accounts, candidate.accounts)
    harnesses.set(candidate.harness, {
      ...previous,
      ...(accounts ? { accounts } : {}),
      sessions: Math.max(previous.sessions, candidate.sessions),
      ...packProjectWorkspaceIds([
        ...projectWorkspaceIds(previous),
        ...projectWorkspaceIds(candidate),
      ]),
      ...(candidate.workspaceEvidenceIncomplete ? { workspaceEvidenceIncomplete: true } : {}),
      models: [...models.values()].sort((a, b) => a.model.localeCompare(b.model)),
      subagentTokens: Math.max(previous.subagentTokens, candidate.subagentTokens),
      excludedTokens: {
        unpriced: Math.max(previous.excludedTokens.unpriced, candidate.excludedTokens.unpriced),
        synthetic: Math.max(previous.excludedTokens.synthetic, candidate.excludedTokens.synthetic),
      },
    })
  }
  // Workflow histograms and session metrics cannot safely merge overlapping
  // partial sessions. A partial harness keeps its recorded block; a complete
  // one replaces it, and loses it when its usage is named without one.
  const workflowHarnesses = new Map((held.workflow?.harnesses ?? []).map(h => [h.harness, h]))
  for (const name of cleared) workflowHarnesses.delete(name)
  for (const h of next.usage?.harnesses ?? []) {
    if (!isPartial(h.harness)) workflowHarnesses.delete(h.harness)
  }
  for (const h of next.workflow?.harnesses ?? []) {
    const stored = workflowHarnesses.get(h.harness)
    if (!stored || !isPartial(h.harness)) workflowHarnesses.set(h.harness, h)
    else workflowHarnesses.set(h.harness, { ...h, ...stored })
  }
  const named = [
    ...(next.usage?.harnesses ?? []),
    ...(next.workflow?.harnesses ?? []),
  ].map(h => h.harness)
  const base = named.some(isPartial)
    ? (held.workflow ?? next.workflow)
    : (next.workflow ?? held.workflow)
  // Nothing retained: every surviving entry is the incoming one. Store the
  // incoming day exactly as sent, so its bytes and fingerprint do not move.
  const onlyIncoming = <T>(merged: Map<string, T>, incoming: readonly T[] | undefined) =>
    merged.size === (incoming?.length ?? 0) && [...merged.values()].every(h => incoming?.includes(h))
  if (
    onlyIncoming(harnesses, next.usage?.harnesses) &&
    onlyIncoming(workflowHarnesses, next.workflow?.harnesses) &&
    base === next.workflow
  ) {
    return {
      date: next.date,
      ...(next.usage ? { usage: next.usage } : {}),
      ...(next.workflow ? { workflow: next.workflow } : {}),
    }
  }
  const workflow = base ? {
    ...base,
    harnesses: [...workflowHarnesses.values()].sort((a, b) => a.harness.localeCompare(b.harness)),
  } : undefined
  const usage = harnesses.size || next.usage
    ? { harnesses: [...harnesses.values()].sort((a, b) => a.harness.localeCompare(b.harness)) }
    : undefined
  return {
    date: next.date,
    ...(usage ? { usage } : {}),
    ...(workflow ? { workflow } : {}),
  }
}
