import type { Doc } from '../_generated/dataModel'
import type { MutationCtx } from '../_generated/server'
import { getDocumentSize } from 'convex/values'
import { totalOfTokens, type UsageTokens } from '@aistack/workflow-rules'

type Day = {
  usage?: {
    harnesses: readonly { models: readonly { model: string; tokens: UsageTokens }[] }[]
  }
}

export function measuredIdsWithTokens(days: readonly Day[]): string[] {
  const ids = new Set<string>()
  for (const day of days) {
    for (const harness of day.usage?.harnesses ?? []) {
      for (const { model, tokens } of harness.models) {
        if (totalOfTokens(tokens) > 0) ids.add(model)
      }
    }
  }
  return [...ids].sort()
}

// Count each model once per stored day, after harness merging and explicit clears.
export function countDayChange(
  changes: Map<string, number>,
  before: Doc<'measuredDays'> | null,
  after: Day,
) {
  for (const id of before?.modelIdsCounted ? measuredIdsWithTokens([before]) : []) {
    changes.set(id, (changes.get(id) ?? 0) - 1)
  }
  for (const id of measuredIdsWithTokens([after])) {
    changes.set(id, (changes.get(id) ?? 0) + 1)
  }
}

export async function applyModelCountChanges(ctx: MutationCtx, changes: Map<string, number>) {
  let writeBytes = 0
  for (const [model, delta] of changes) {
    if (!delta) continue
    const row = await ctx.db.query('measuredModelCounts')
      .withIndex('by_model', (q) => q.eq('model', model)).unique()
    const days = (row?.days ?? 0) + delta
    if (days < 0) throw new Error('Measured model day count underflow')
    if (row && days === 0) await ctx.db.delete(row._id)
    else if (row) await ctx.db.patch(row._id, { days })
    else await ctx.db.insert('measuredModelCounts', { model, days })
    writeBytes += getDocumentSize({ model, days })
  }
  return writeBytes
}
