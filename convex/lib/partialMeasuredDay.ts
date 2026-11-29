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
 * Extend a partial reading without deleting stored evidence or summing copies.
 *
 * `partialHarnesses` names the harnesses whose scan was incomplete. A harness
 * outside it scanned completely, so its incoming reading replaces the stored
 * one in both halves. `undefined` (an older client) treats every harness as
 * partial. A partial harness keeps its stored workflow reading but gains any
 * block it lacked, such as a block a newer client measures: adding a block
 * the stored reading never had cannot double count anything.
 */
export function retainPartialDay(
  held: Day,
  next: Day,
  partialHarnesses?: ReadonlySet<string>,
): Day {
  const isPartial = (harness: string) =>
    partialHarnesses === undefined || partialHarnesses.has(harness)
  const harnesses = new Map((held.usage?.harnesses ?? []).map(h => [h.harness, h]))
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
  // partial sessions. Keep recorded harnesses and Git, and add newly seen ones.
  const workflowHarnesses = new Map((held.workflow?.harnesses ?? []).map(h => [h.harness, h]))
  for (const h of next.workflow?.harnesses ?? []) {
    const stored = workflowHarnesses.get(h.harness)
    if (!stored || !isPartial(h.harness)) workflowHarnesses.set(h.harness, h)
    else workflowHarnesses.set(h.harness, { ...h, ...stored })
  }
  const previousWorkflow = held.workflow ?? next.workflow
  const workflow = previousWorkflow ? {
    ...previousWorkflow,
    harnesses: [...workflowHarnesses.values()].sort((a, b) => a.harness.localeCompare(b.harness)),
  } : undefined
  return {
    date: next.date,
    ...(held.usage || next.usage ? { usage: { harnesses: [...harnesses.values()].sort((a, b) => a.harness.localeCompare(b.harness)) } } : {}),
    ...(workflow ? { workflow } : {}),
  }
}
